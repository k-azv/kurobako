import type { Asset, NodeDraft } from "@/mygo";
import { AsyncBarrier, SerialQueue } from "@/lib/asyncQueue";
import { cloneDraft } from "./draftHelpers";
import { DraftUndoHistory } from "./draftUndoHistory";
import { DraftUploadTracker } from "./draftUploadTracker";
import type {
  DraftControllerDependencies,
  DraftControllerSnapshot,
  DraftEditOptions,
  DraftRefreshToken,
} from "./draftControllerTypes";
import { enqueueDraftEdit, applyReferenceSlotEdit } from "./draftEditPlanner";
import {
  beginUpload,
  cancelUpload,
  reservedKinds,
  authorizeUpload,
  commitUploadedAsset,
} from "./draftReferenceUploads";
import {
  performRetryUndo,
  applyVersionConfig,
  undoDockEdit,
  tryUndoCoupledApply,
} from "./draftControllerUndo";
import { applyServerDraft, discard, flush, performRetry, startDrain } from "./draftPersistence";
import {
  advanceQueueEpoch,
  enqueueOperation,
  isEpochStale,
  rethrowFirstRejection,
} from "./draftControllerQueue";

export type {
  DraftControllerSnapshot,
  DraftEditMergeStrategy,
  DraftEditOptions,
  DraftRefreshToken,
  DraftSaveFailure,
  DraftPreviewChangedError,
} from "./draftControllerTypes";
export type { DraftUndoEntry } from "./draftUndoHistory";

const PROMPT_SAVE_DEBOUNCE_MS = 300;

export class NodeDraftController {
  readonly nodeID: string;
  readonly dependencies: DraftControllerDependencies;

  // 草稿基准与当前可编辑内容
  confirmedDraft?: NodeDraft;
  pendingDraft?: NodeDraft;
  failedSave?: { error: string };

  // 保存排水与防抖状态
  saving = false;
  pendingCount = 0;
  saveAttempts = 0;
  lastExpectedRevision = 0;
  activeDrain: Promise<void> | null = null;
  private promptDebounceTimer?: ReturnType<typeof setTimeout>;

  // 串行队列、纪元与并发屏障
  queueEpoch = 0;
  epochAbort = new AbortController();
  // resetEpoch 仅由 discard()/reset()/dispose() 推进，用于区分外部生命周期重置与内部冲突刷新
  resetEpoch = 0;
  localEditSeq = 0;
  promptEditSeq = 0;
  referenceEditSeq = 0;
  confirmedReferenceEditSeq = 0;
  skippedRefresh = false;
  rejectedRefreshToken?: DraftRefreshToken;
  refreshEpoch = 0;
  promptEpoch = 0;
  conflictEpoch = 0;
  conflictNotice = "";
  disposed = false;
  // 节点内所有异步修改、撤销、服务端应用与保存门禁共享单条 FIFO 串行队列，避免跨队列互相等待
  readonly operationQueue = new SerialQueue();
  readonly pendingEdits = new Set<Promise<unknown>>();
  pendingEditCount = 0;
  readonly serverMutationBarrier = new AsyncBarrier();
  serverApplySeq = 0;
  readonly conflictBarrier = new AsyncBarrier();
  // serverMutation 在服务端保存收尾完成时早于 serverMutationBarrier 释放，
  // 以便后续 startDrain() 同步接续，同时屏障仍阻止其他入队任务并发插入
  serverMutation = false;

  readonly undoHistory: DraftUndoHistory;
  readonly uploads: DraftUploadTracker;

  private cachedSnapshot?: DraftControllerSnapshot;
  private version = 0;
  private lastExternalFailureKey = "";
  private readonly listeners = new Set<() => void>();

  constructor(nodeID: string, dependencies: DraftControllerDependencies) {
    this.nodeID = nodeID;
    this.dependencies = dependencies;
    this.undoHistory = new DraftUndoHistory(nodeID);
    this.uploads = new DraftUploadTracker(nodeID, dependencies.deleteAsset);
  }

  get hasPendingReferenceEdit(): boolean {
    return this.referenceEditSeq !== this.confirmedReferenceEditSeq;
  }

  hasPendingDebounce(): boolean {
    return this.promptDebounceTimer !== undefined;
  }

  clearPromptDebounce(): void {
    if (this.promptDebounceTimer === undefined) return;
    clearTimeout(this.promptDebounceTimer);
    this.promptDebounceTimer = undefined;
  }

  flushDebounced(): void {
    if (this.promptDebounceTimer === undefined) return;
    this.clearPromptDebounce();
    if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
      void startDrain(this);
    }
  }

  invalidateSnapshot(): void {
    this.cachedSnapshot = undefined;
  }

  get snapshot(): DraftControllerSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const hasFailure = Boolean(this.failedSave || this.undoHistory.failedUndo);
    const failureError = this.failedSave ? this.failedSave.error : this.undoHistory.failedUndoError;
    this.cachedSnapshot = {
      version: this.version,
      confirmedDraft: this.confirmedDraft,
      pendingDraft: this.pendingDraft,
      effectiveDraft: this.effectiveDraft(),
      failedSave:
        this.failedSave && this.pendingDraft
          ? { draft: this.pendingDraft, error: this.failedSave.error }
          : undefined,
      failedUndoError: this.undoHistory.failedUndoError,
      hasFailure,
      failureError,
      planning: this.pendingEditCount > 0,
      saving: this.saving,
      pendingCount: this.pendingCount,
      localEditSeq: this.localEditSeq,
      undoEpoch: this.undoHistory.undoEpoch,
      refreshEpoch: this.refreshEpoch,
      promptEpoch: this.promptEpoch,
      conflictNotice: this.conflictNotice,
      applyNotice: this.undoHistory.applyNotice,
      canUndo: this.undoHistory.canUndo,
      undoableApplicationToken: this.undoHistory.undoableApplicationToken({
        localEditSeq: this.localEditSeq,
        confirmedRevision: this.confirmedDraft?.revision,
        hasFailedSave: Boolean(this.failedSave),
        pendingCount: this.pendingCount,
      }),
      saveAttempts: this.saveAttempts,
      lastExpectedRevision: this.lastExpectedRevision,
    };
    return this.cachedSnapshot;
  }

  getSnapshot = (): DraftControllerSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  hasDraft(): boolean {
    return this.pendingDraft !== undefined;
  }

  effectiveDraft(): NodeDraft | undefined {
    return this.pendingDraft;
  }

  initialize(draft: NodeDraft, token?: DraftRefreshToken): boolean {
    if (this.hasDraft() && (this.rejectsRefresh(draft, token) || !this.canRefresh())) return false;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.rejectedRefreshToken = undefined;
    this.notify();
    return true;
  }

  captureRefreshToken(): DraftRefreshToken {
    return {
      localEditSeq: this.localEditSeq,
      serverApplySeq: this.serverApplySeq,
      resetEpoch: this.resetEpoch,
      confirmedRevision: this.confirmedDraft?.revision ?? 0,
    };
  }

  canRefresh(): boolean {
    return (
      !this.failedSave &&
      !this.undoHistory.failedUndo &&
      this.pendingCount === 0 &&
      this.pendingEditCount === 0 &&
      !this.saving
    );
  }

  deferRefresh(): void {
    this.skippedRefresh = true;
    this.notify();
  }

  scheduleRefreshRetry(token: DraftRefreshToken): void {
    if (this.disposed) return;
    if (!this.canRefresh()) {
      this.deferRefresh();
      return;
    }
    // 空闲时的过期刷新先合并重读一次；同一检查点再次过期说明快照本身无法前进，停止重试
    if (this.rejectedRefreshToken && sameRefreshToken(this.rejectedRefreshToken, token)) {
      this.rejectedRefreshToken = undefined;
      return;
    }
    this.rejectedRefreshToken = token;
    this.refreshEpoch += 1;
    this.notify();
  }

  syncFromServer(draft: NodeDraft, token?: DraftRefreshToken): boolean {
    if (!this.canRefresh()) return false;
    if (this.rejectsRefresh(draft, token)) return false;
    const promptChanged = draft.prompt !== this.confirmedDraft?.prompt;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.skippedRefresh = false;
    this.rejectedRefreshToken = undefined;
    if (promptChanged) this.promptEpoch += 1;
    this.notify();
    return true;
  }

  private rejectsRefresh(draft: NodeDraft, token?: DraftRefreshToken): boolean {
    if (this.confirmedDraft && draft.revision < this.confirmedDraft.revision) return true;
    if (!token) return false;
    if (
      this.localEditSeq !== token.localEditSeq ||
      this.serverApplySeq !== token.serverApplySeq ||
      this.resetEpoch !== token.resetEpoch
    ) {
      return true;
    }
    return Boolean(this.confirmedDraft && this.confirmedDraft.revision > token.confirmedRevision);
  }

  private stageLocalDraft(draft: NodeDraft, referencesEdited: boolean): void {
    const previousPrompt = this.pendingDraft?.prompt;
    const promptChanged =
      previousPrompt === undefined ? draft.prompt !== "" : draft.prompt !== previousPrompt;
    this.undoHistory.invalidateCoupledLink();
    this.localEditSeq += 1;
    if (promptChanged) this.promptEditSeq += 1;
    if (referencesEdited) this.referenceEditSeq += 1;
    this.pendingCount += 1;
    this.pendingDraft = cloneDraft(draft);
    this.conflictNotice = "";
    this.notify();
  }

  editDraft(draft: NodeDraft, referencesEdited = false): void {
    if (this.disposed) return;
    this.clearPromptDebounce();
    this.stageLocalDraft(draft, referencesEdited);
    if (!this.failedSave) void startDrain(this);
  }

  // 纯提示词输入按 300ms 防抖合批落盘；仅浅拷贝顶层以保持 params/references 等未变子树引用稳定
  editPrompt(nextPrompt: string): boolean {
    if (this.disposed || !this.pendingDraft || this.pendingDraft.prompt === nextPrompt) {
      return false;
    }
    this.undoHistory.invalidateCoupledLink();
    this.localEditSeq += 1;
    this.promptEditSeq += 1;
    this.pendingCount += 1;
    this.pendingDraft = { ...this.pendingDraft, prompt: nextPrompt };
    this.conflictNotice = "";
    this.notify();
    if (this.failedSave) return true;
    this.clearPromptDebounce();
    this.promptDebounceTimer = setTimeout(() => {
      this.promptDebounceTimer = undefined;
      if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
        void startDrain(this);
      }
    }, PROMPT_SAVE_DEBOUNCE_MS);
    return true;
  }

  enqueueDraftEdit(
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> {
    this.clearPromptDebounce();
    return enqueueDraftEdit(this, plan, options);
  }

  applyReferenceSlotEdit<Meta>(
    plan: (base: NodeDraft) => Promise<{ draft: NodeDraft; meta: Meta } | undefined>,
    restoreNodeReferences = false,
  ): Promise<{ draft: NodeDraft; meta: Meta } | undefined> {
    this.clearPromptDebounce();
    return applyReferenceSlotEdit<Meta>(this, plan, restoreNodeReferences);
  }

  retry(): Promise<void> {
    this.clearPromptDebounce();
    const retryResetEpoch = this.resetEpoch;
    const priorEdits = [...this.pendingEdits];
    return enqueueOperation(this, async (epoch) => {
      if (isEpochStale(this, epoch) || this.resetEpoch !== retryResetEpoch) return;
      await rethrowFirstRejection(this, priorEdits, epoch);
      if (isEpochStale(this, epoch) || this.resetEpoch !== retryResetEpoch) return;
      if (this.failedSave) {
        await performRetry(this, epoch);
      }
      if (isEpochStale(this, epoch) || this.resetEpoch !== retryResetEpoch) return;
      if (this.undoHistory.failedUndo) {
        await performRetryUndo(this, epoch);
      }
    });
  }

  discard(): Promise<void> {
    return discard(this);
  }

  flush(): Promise<void> {
    return flush(this);
  }

  applyServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
      signal: AbortSignal,
    ) => Promise<NodeDraft>,
  ): Promise<NodeDraft> {
    return applyServerDraft(this, execute);
  }

  recordLocalEdit(
    previous: NodeDraft,
    next: NodeDraft,
    referencesEdited = false,
    restoreNodeReferences = referencesEdited,
  ): void {
    if (this.disposed) return;
    this.undoHistory.pushLocal(previous, restoreNodeReferences);
    this.editDraft(next, referencesEdited);
  }

  applyVersionConfig(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
    ) => Promise<{ draft: NodeDraft; notice: string }>,
    options: { coupledToken?: string; expectedRevision?: number } = {},
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }> {
    return applyVersionConfig(this, execute, options);
  }

  undoDockEdit(): Promise<{ undone: boolean; error?: string }> {
    return undoDockEdit(this);
  }

  tryUndoCoupledApply(coupledToken: string): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    return tryUndoCoupledApply(this, coupledToken);
  }

  setApplyNotice(notice: string): void {
    if (this.undoHistory.setApplyNotice(notice)) {
      this.notify();
    }
  }

  clearApplyNotice(): void {
    if (this.undoHistory.clearApplyNotice()) {
      this.notify();
    }
  }

  beginUpload(kind: string): string {
    return beginUpload(this, kind);
  }

  cancelUpload(token: string): void {
    return cancelUpload(this, token);
  }

  reservedKinds(excludeToken?: string): Record<string, number> {
    return reservedKinds(this, excludeToken);
  }

  authorizeUpload(
    token: string,
    assess: (
      base: NodeDraft,
      reservedKinds: Record<string, number>,
    ) => Promise<{ allowed: boolean; reason?: string }>,
  ): Promise<void> {
    return authorizeUpload(this, token, assess);
  }

  commitUploadedAsset(
    token: string,
    asset: Asset,
    plan: (
      base: NodeDraft,
      reservedKinds: Record<string, number>,
    ) => NodeDraft | Promise<NodeDraft>,
  ): Promise<void> {
    return commitUploadedAsset(this, token, asset, plan);
  }

  reset(draft: NodeDraft): void {
    this.clearPromptDebounce();
    this.resetEpoch += 1;
    advanceQueueEpoch(this);
    this.uploads.retireInFlight();
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.conflictNotice = "";
    this.rejectedRefreshToken = undefined;
    this.pendingCount = 0;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.skippedRefresh = false;
    this.undoHistory.reset();
    this.refreshEpoch += 1;
    void this.uploads.cleanupUnretained(draft);
    this.notify();
  }

  dispose(): void {
    this.clearPromptDebounce();
    this.disposed = true;
    this.resetEpoch += 1;
    advanceQueueEpoch(this, new Error("节点草稿已释放"));
    this.uploads.clearAllInFlight();
    this.invalidateSnapshot();
    this.listeners.clear();
  }

  private externalFailureKey(): string {
    const hasFailure = Boolean(this.failedSave || this.undoHistory.failedUndo);
    if (!hasFailure) return "";
    const error = this.failedSave
      ? this.failedSave.error
      : (this.undoHistory.failedUndoError ?? "");
    const assets = (this.failedSave && this.pendingDraft ? this.pendingDraft.references : [])
      .filter((slot) => slot.kind === "independent_asset")
      .map((slot) => slot.asset_id)
      .join(",");
    return `1|${error}|${assets}`;
  }

  notify(): void {
    this.invalidateSnapshot();
    if (this.disposed) return;
    this.version += 1;
    // 仅当画布可见的失败状态或失败关联素材变化时通知上层，避免打字与正常保存触发整棵 Canvas 重渲染
    const nextFailureKey = this.externalFailureKey();
    if (nextFailureKey !== this.lastExternalFailureKey) {
      this.lastExternalFailureKey = nextFailureKey;
      this.dependencies.onChange();
    }
    for (const listener of this.listeners) listener();
  }
}

export type DraftSession = NodeDraftController;

function sameRefreshToken(left: DraftRefreshToken, right: DraftRefreshToken): boolean {
  return (
    left.localEditSeq === right.localEditSeq &&
    left.serverApplySeq === right.serverApplySeq &&
    left.resetEpoch === right.resetEpoch &&
    left.confirmedRevision === right.confirmedRevision
  );
}
