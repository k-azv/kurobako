import type { Asset, NodeDraft } from "./mygo";
import { AsyncBarrier, SerialQueue } from "./asyncQueue";
import {
  cloneDraft,
  mergeConcurrentDraft,
  mergeUndoReferences,
  referencesDiffer,
} from "./draftHelpers";
import { DraftUndoHistory, type DraftUndoEntry } from "./draftUndoHistory";
import { DraftUploadTracker } from "./draftUploadTracker";
import { isRevisionConflict } from "./errorMessages";

export type { DraftUndoEntry } from "./draftUndoHistory";

export interface DraftSaveFailure {
  draft: NodeDraft;
  error: string;
}

export interface DraftControllerSnapshot {
  version: number;
  confirmedDraft?: NodeDraft;
  pendingDraft?: NodeDraft;
  failedSave?: DraftSaveFailure;
  failedUndoError?: string;
  planning: boolean;
  saving: boolean;
  pendingCount: number;
  localEditSeq: number;
  undoEpoch: number;
  refreshEpoch: number;
  promptEpoch: number;
  conflictNotice: string;
  applyNotice: string;
  canUndo: boolean;
  saveAttempts: number;
  lastExpectedRevision: number;
}

export interface DraftEditOptions {
  accepts?: (base: NodeDraft) => boolean;
  rebase?: (planned: NodeDraft, latest: NodeDraft) => NodeDraft;
  referencesEdited?: boolean | ((previous: NodeDraft, next: NodeDraft) => boolean);
  restoreNodeReferences?: boolean;
  onApplied?: (applied: NodeDraft, previous: NodeDraft) => void;
}

interface ApplyServerDraftOptions {
  preserveCoupledUndo?: boolean;
  skipLocalFlush?: boolean;
}

interface DraftControllerDependencies {
  load: (nodeID: string) => Promise<NodeDraft>;
  save: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  refreshView: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  deleteAsset: (assetID: string) => Promise<void>;
  onChange: () => void;
  isLive: () => boolean;
}

export class NodeDraftController {
  readonly nodeID: string;

  private readonly dependencies: DraftControllerDependencies;
  private confirmedDraft?: NodeDraft;
  private pendingDraft?: NodeDraft;
  private failedSave?: DraftSaveFailure;
  private saving = false;
  private pendingCount = 0;
  private queueEpoch = 0;
  // resetEpoch 仅由 discard()/reset()/dispose() 推进，用于区分外部生命周期重置与内部冲突刷新
  private resetEpoch = 0;
  private localEditSeq = 0;
  private promptEditSeq = 0;
  private referenceEditSeq = 0;
  private confirmedReferenceEditSeq = 0;
  private skippedRefresh = false;
  private refreshEpoch = 0;
  private promptEpoch = 0;
  private conflictEpoch = 0;
  private conflictNotice = "";
  private saveAttempts = 0;
  private lastExpectedRevision = 0;
  private version = 0;
  private disposed = false;
  private activeDrain: Promise<void> | null = null;
  // 节点内所有异步修改、撤销、服务端应用与保存门禁共享单条 FIFO 串行队列，避免跨队列互相等待
  private readonly operationQueue = new SerialQueue();
  private readonly pendingEdits = new Set<Promise<unknown>>();
  private pendingEditCount = 0;
  private readonly serverMutationBarrier = new AsyncBarrier();
  private serverApplySeq = 0;
  private readonly conflictBarrier = new AsyncBarrier();
  private serverMutation = false;
  private readonly listeners = new Set<() => void>();
  private readonly undoHistory: DraftUndoHistory;
  private readonly uploads: DraftUploadTracker;

  constructor(nodeID: string, dependencies: DraftControllerDependencies) {
    this.nodeID = nodeID;
    this.dependencies = dependencies;
    this.undoHistory = new DraftUndoHistory(nodeID);
    this.uploads = new DraftUploadTracker(nodeID, dependencies.deleteAsset);
  }

  private get hasPendingReferenceEdit(): boolean {
    return this.referenceEditSeq !== this.confirmedReferenceEditSeq;
  }

  get snapshot(): DraftControllerSnapshot {
    return {
      version: this.version,
      confirmedDraft: this.confirmedDraft,
      pendingDraft: this.pendingDraft,
      failedSave: this.failedSave,
      failedUndoError: this.undoHistory.failedUndoError,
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
      saveAttempts: this.saveAttempts,
      lastExpectedRevision: this.lastExpectedRevision,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  hasDraft(): boolean {
    return Boolean(this.confirmedDraft || this.pendingDraft);
  }

  effectiveDraft(): NodeDraft | undefined {
    return this.failedSave?.draft ?? this.pendingDraft ?? this.confirmedDraft;
  }

  initialize(draft: NodeDraft): void {
    if (this.confirmedDraft || this.pendingDraft) {
      if (this.canRefresh()) {
        this.confirmedDraft = cloneDraft(draft);
        this.pendingDraft = cloneDraft(draft);
        this.notify();
      }
      return;
    }
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.notify();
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

  syncFromServer(draft: NodeDraft): boolean {
    if (!this.canRefresh()) return false;
    const promptChanged = draft.prompt !== this.confirmedDraft?.prompt;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.skippedRefresh = false;
    if (promptChanged) this.promptEpoch += 1;
    this.notify();
    return true;
  }

  editDraft(draft: NodeDraft, referencesEdited = false): void {
    if (this.disposed) return;
    const previousPrompt = (this.pendingDraft ?? this.confirmedDraft)?.prompt;
    const promptChanged =
      previousPrompt === undefined ? draft.prompt !== "" : draft.prompt !== previousPrompt;
    this.undoHistory.invalidateCoupledLink();
    this.localEditSeq += 1;
    if (promptChanged) this.promptEditSeq += 1;
    if (referencesEdited) this.referenceEditSeq += 1;
    this.pendingCount += 1;
    this.pendingDraft = cloneDraft(draft);
    this.conflictNotice = "";
    if (this.failedSave) {
      this.failedSave = {
        draft: cloneDraft(this.pendingDraft),
        error: this.failedSave.error,
      };
      this.notify();
      return;
    }
    this.notify();
    this.startDrain();
  }

  enqueueDraftEdit(
    plan: (base: NodeDraft) => Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    return this.enqueueOperation(
      async (_epoch, isStale) => {
        while (true) {
          await this.waitForBackgroundBarriers();
          if (isStale()) return undefined;
          const seqBefore = this.serverApplySeq;
          const base = this.effectiveDraft();
          if (!base) return undefined;
          if (options.accepts && !options.accepts(cloneDraft(base))) {
            return undefined;
          }
          let planned: NodeDraft;
          try {
            planned = await plan(cloneDraft(base));
          } catch (cause) {
            await this.waitForBackgroundBarriers();
            if (isStale()) return undefined;
            throw cause;
          }
          await this.waitForBackgroundBarriers();
          if (isStale()) return undefined;
          if (this.serverApplySeq !== seqBefore) continue;
          const latest = this.effectiveDraft();
          if (!latest) return undefined;
          if (options.accepts && !options.accepts(cloneDraft(latest))) {
            return undefined;
          }
          const next = options.rebase
            ? options.rebase(cloneDraft(planned), cloneDraft(latest))
            : {
                ...cloneDraft(planned),
                revision: latest.revision,
                expected_revision: latest.expected_revision,
                prompt: latest.prompt,
              };
          let referencesEdited: boolean;
          if (options.referencesEdited === undefined) {
            referencesEdited = referencesDiffer(latest.references, next.references);
          } else if (typeof options.referencesEdited === "function") {
            referencesEdited = options.referencesEdited(latest, next);
          } else {
            referencesEdited = options.referencesEdited;
          }
          this.recordLocalEdit(
            latest,
            next,
            referencesEdited,
            options.restoreNodeReferences ?? false,
          );
          options.onApplied?.(cloneDraft(next), cloneDraft(latest));
          return cloneDraft(next);
        }
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  /**
   * 专为参考槽位编辑器提供的单步排空修改入口：将槽位身份映射作为返回值传回调用方，
   * 并在并行服务端写入或参考列表变化时按最新草稿重新规划
   */
  applyReferenceSlotEdit<Meta>(
    plan: (base: NodeDraft) => Promise<{ draft: NodeDraft; meta: Meta } | undefined>,
    restoreNodeReferences = false,
  ): Promise<{ draft: NodeDraft; meta: Meta } | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    return this.enqueueOperation(
      async (_epoch, isStale) => {
        while (true) {
          await this.waitForBackgroundBarriers();
          if (isStale()) return undefined;
          const seqBefore = this.serverApplySeq;
          const refSeqBefore = this.referenceEditSeq;
          const base = this.effectiveDraft();
          if (!base) return undefined;
          let planned: { draft: NodeDraft; meta: Meta } | undefined;
          try {
            planned = await plan(cloneDraft(base));
          } catch (cause) {
            await this.waitForBackgroundBarriers();
            if (isStale()) return undefined;
            throw cause;
          }
          await this.waitForBackgroundBarriers();
          if (isStale()) return undefined;
          if (this.serverApplySeq !== seqBefore || this.referenceEditSeq !== refSeqBefore) {
            continue;
          }
          const latest = this.effectiveDraft();
          if (!latest || !planned) return undefined;
          const next: NodeDraft = {
            ...cloneDraft(planned.draft),
            revision: latest.revision,
            expected_revision: latest.expected_revision,
            prompt: latest.prompt,
          };
          this.recordLocalEdit(latest, next, true, restoreNodeReferences);
          return { draft: cloneDraft(next), meta: planned.meta };
        }
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  async retry(): Promise<void> {
    const retryResetEpoch = this.resetEpoch;
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(async (_epoch, isStale) => {
      if (isStale() || this.resetEpoch !== retryResetEpoch) return;
      await this.rethrowFirstRejection(priorEdits, isStale);
      if (isStale() || this.resetEpoch !== retryResetEpoch) return;
      if (this.failedSave) {
        await this.performRetry(isStale);
      }
      if (isStale() || this.resetEpoch !== retryResetEpoch) return;
      if (this.undoHistory.failedUndo) {
        await this.performRetryUndo(isStale);
      }
    });
  }

  private async performRetry(isStale?: () => boolean): Promise<void> {
    if (!this.failedSave || this.disposed || isStale?.()) {
      return;
    }

    const retryResetEpoch = this.resetEpoch;
    this.failedSave = undefined;
    this.pendingCount = Math.max(1, this.pendingCount);
    this.notify();
    // 仅以 resetEpoch 校验外部生命周期重置，保留本轮重试内部冲突读回写入的 failedSave 与报错传播
    if (this.disposed || this.resetEpoch !== retryResetEpoch) {
      return;
    }
    await this.startDrain();
    if (this.disposed || this.resetEpoch !== retryResetEpoch) {
      return;
    }
    const failure = this.failedSave as DraftSaveFailure | undefined;
    if (failure) {
      throw new Error(failure.error);
    }
  }

  private async performRetryUndo(isStale: () => boolean): Promise<void> {
    const failed = this.undoHistory.failedUndo;
    if (!failed || this.disposed || isStale()) return;
    const retryResetEpoch = this.resetEpoch;
    if (failed.coupledToken) {
      const result = await this.performCoupledUndo(failed.coupledToken, isStale);
      if (this.disposed || this.resetEpoch !== retryResetEpoch) return;
      if (result.error) {
        throw new Error(result.error);
      }
      if (!isStale() && result.skippedDueToIndependentEdit && this.undoHistory.clearFailure()) {
        this.notify();
      }
      return;
    }
    const top = this.undoHistory.top();
    if (!top || top.id !== failed.entryID || !top.fromServerApply) {
      if (this.undoHistory.clearFailure()) this.notify();
      return;
    }
    const result = await this.performServerUndo(top, isStale);
    if (this.disposed || this.resetEpoch !== retryResetEpoch) return;
    if (result.error) {
      throw new Error(result.error);
    }
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    this.resetEpoch += 1;
    this.queueEpoch += 1;
    const discardResetEpoch = this.resetEpoch;
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.conflictNotice = "";
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.undoHistory.reset();
    this.pendingDraft = this.confirmedDraft ? cloneDraft(this.confirmedDraft) : undefined;
    await this.uploads.cleanupUnretained(this.confirmedDraft);
    // cleanupUnretained() 等待期间若发生 reset()/dispose()，不得再由旧 discard() 推进 refreshEpoch
    if (this.disposed || this.resetEpoch !== discardResetEpoch) return;
    this.skippedRefresh = false;
    this.refreshEpoch += 1;
    this.notify();
  }

  async flush(): Promise<void> {
    const conflictBefore = this.conflictEpoch;
    const flushResetEpoch = this.resetEpoch;
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(async (_epoch, isStale) => {
      await this.rethrowFirstRejection(priorEdits, isStale);
      if (this.disposed || this.resetEpoch !== flushResetEpoch) return;
      this.undoHistory.throwIfFailed();
      await this.flushLocal(conflictBefore);
      if (this.disposed || this.resetEpoch !== flushResetEpoch) return;
      this.undoHistory.throwIfFailed();
    });
  }

  /**
   * 屏障释放期间后台保存或冲突读回可能重新激活另一道屏障，
   * 使用 while 复检直至冲突刷新与服务端写入均退出
   */
  private async waitForBackgroundBarriers(): Promise<void> {
    while (this.conflictBarrier.isActive || this.serverMutationBarrier.isActive) {
      if (this.conflictBarrier.current) await this.conflictBarrier.current;
      if (this.serverMutationBarrier.current) {
        await this.serverMutationBarrier.current;
      }
    }
  }

  private async rethrowFirstRejection(
    edits: Promise<unknown>[],
    isStale: () => boolean,
  ): Promise<void> {
    if (edits.length === 0 || isStale()) return;
    const results = await Promise.allSettled(edits);
    if (isStale()) return;
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
      const outcomeError = extractOutcomeError(result.value);
      if (outcomeError) {
        throw new Error(outcomeError);
      }
    }
  }

  private enqueueOperation<Value>(
    work: (epoch: number, isStale: () => boolean) => Promise<Value>,
    options: { trackPlanning?: boolean; trackEdit?: boolean } = {},
  ): Promise<Value> {
    // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
    const epoch = this.queueEpoch;
    const trackPlanning = options.trackPlanning ?? false;
    if (trackPlanning) {
      this.pendingEditCount += 1;
    }
    const result = this.operationQueue.enqueue(async () => {
      try {
        await this.waitForBackgroundBarriers();
        return await work(epoch, () => this.disposed || epoch !== this.queueEpoch);
      } finally {
        if (options.trackEdit) {
          this.pendingEdits.delete(result);
        }
        if (trackPlanning) {
          this.finishDraftWork();
        }
      }
    });
    if (options.trackEdit) {
      this.pendingEdits.add(result);
    }
    // 必须在完成入队与 pendingEdits 登记后再 notify()，防止订阅回调抢在当前任务之前插队入列
    if (trackPlanning) {
      this.notify();
    }
    return result;
  }

  private finishDraftWork() {
    this.pendingEditCount = Math.max(0, this.pendingEditCount - 1);
    if (this.pendingEditCount === 0 && this.skippedRefresh && this.canRefresh()) {
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
    }
    this.notify();
  }

  private async flushLocal(
    conflictBefore = this.conflictEpoch,
    isStale?: () => boolean,
  ): Promise<void> {
    const flushResetEpoch = this.resetEpoch;
    const checkActive = (): boolean => {
      if (this.disposed || this.resetEpoch !== flushResetEpoch) {
        if (isStale?.()) throw staleUndoSkip;
        return false;
      }
      if (this.conflictEpoch !== conflictBefore) {
        if (this.failedSave) throw new Error(this.failedSave.error);
        throw new Error(this.conflictNotice || "检测到草稿版本冲突，已刷新为最新保存版本");
      }
      if (isStale?.()) throw staleUndoSkip;
      return true;
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!checkActive()) return;
      await this.activeDrain;
      if (!checkActive()) return;
      if (this.failedSave) {
        await this.performRetry(isStale);
      }
      if (!checkActive()) return;
      if (!this.failedSave && this.pendingCount === 0 && !this.saving) {
        return;
      }
      await this.startDrain();
    }
    if (!checkActive()) return;
    if (this.failedSave) throw new Error(this.failedSave.error);
    if (this.pendingCount > 0 || this.saving) {
      throw new Error("节点草稿仍有未保存的变更");
    }
  }

  applyServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
      editSeqBefore: number,
    ) => Promise<NodeDraft>,
    options: ApplyServerDraftOptions = {},
  ): Promise<NodeDraft> {
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(async (_epoch, isStale) => {
      this.assertServerFresh(isStale);
      await this.rethrowFirstRejection(priorEdits, isStale);
      return this.performServerDraft(execute, options, isStale);
    });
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

  async applyVersionConfig(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
    ) => Promise<{ draft: NodeDraft; notice: string }>,
    options: { coupledToken?: string } = {},
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }> {
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(async (_epoch, isStale) => {
      this.assertServerFresh(isStale);
      await this.rethrowFirstRejection(priorEdits, isStale);
      let baseDraft: NodeDraft | undefined;
      let editSeqBefore = 0;
      let result: { draft: NodeDraft; notice: string } | undefined;
      await this.performServerDraft(
        async (expectedRevision, base, sequence) => {
          baseDraft = cloneDraft(base);
          editSeqBefore = sequence;
          result = await execute(expectedRevision, base);
          return result.draft;
        },
        {},
        isStale,
      );
      if (isStale()) {
        throw staleUndoSkip;
      }
      if (!result || !baseDraft) {
        throw new Error("版本配置未返回草稿");
      }
      let coupledTracked = false;
      if (this.localEditSeq === editSeqBefore) {
        this.undoHistory.pushServerApply({
          draft: baseDraft,
          coupledToken: options.coupledToken,
          appliedRevision: result.draft.revision,
          editSeqAtApply: editSeqBefore,
        });
        coupledTracked = true;
      }
      this.undoHistory.setApplyNotice(result.notice);
      this.notify();
      return {
        draft: cloneDraft(result.draft),
        appliedRevision: result.draft.revision,
        notice: result.notice,
        coupledTracked,
      };
    });
  }

  undoDockEdit(): Promise<{ undone: boolean; error?: string }> {
    if (this.disposed) return Promise.resolve({ undone: false });
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(
      async (_epoch, isStale) => {
        // 先检查入队时已在途的前序推演/撤销结果，失败时中止本次撤销并保留当前草稿与撤销栈
        await this.rethrowFirstRejection(priorEdits, isStale);
        await this.waitForBackgroundBarriers();
        if (isStale()) return { undone: false };
        const entry = this.undoHistory.top();
        if (!entry) return { undone: false };
        if (entry.fromServerApply) {
          return this.performServerUndo(entry, isStale);
        }
        return this.performLocalUndo(entry, isStale);
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  private async performServerUndo(
    entry: DraftUndoEntry,
    isStale: () => boolean,
  ): Promise<{ undone: boolean; error?: string }> {
    // 进入新一轮版本撤销尝试时先清除上次撤销错误；若本次非冲突失败且条目仍在栈顶则记录错误，阻塞后续 flush()
    this.undoHistory.clearFailure();
    try {
      await this.performServerDraft(
        async (expectedRevision, baseDraft) => {
          if (isStale() || this.undoHistory.top()?.id !== entry.id) {
            throw staleUndoSkip;
          }
          const references = mergeUndoReferences(
            entry.draft.references,
            baseDraft.references,
            entry.restoreNodeReferences,
          );
          return this.dependencies.save(this.nodeID, {
            ...cloneDraft(entry.draft),
            expected_revision: expectedRevision,
            references,
          });
        },
        { preserveCoupledUndo: true },
        isStale,
      );
    } catch (cause) {
      if (cause === staleUndoSkip) return { undone: false };
      const error = errorMessage(cause);
      if (this.undoHistory.recordFailure(entry.id, error)) {
        this.notify();
      }
      return { undone: false, error };
    }
    if (isStale()) return { undone: false };
    this.undoHistory.clearFailure();
    this.undoHistory.popIfTop(entry.id);
    this.undoHistory.clearApplyNotice();
    this.notify();
    return { undone: true };
  }

  private async performLocalUndo(
    entry: DraftUndoEntry,
    isStale: () => boolean,
  ): Promise<{ undone: boolean; error?: string }> {
    while (true) {
      await this.waitForBackgroundBarriers();
      if (isStale()) return { undone: false };
      const currentEntry = this.undoHistory.top();
      if (currentEntry?.id !== entry.id) {
        return { undone: false };
      }
      const seqBefore = this.serverApplySeq;
      const live = this.effectiveDraft();
      if (!live) return { undone: false };
      const mergedDraft = {
        ...cloneDraft(currentEntry.draft),
        prompt: live.prompt,
        references: mergeUndoReferences(
          currentEntry.draft.references,
          live.references,
          currentEntry.restoreNodeReferences,
        ),
      };
      let refreshed: NodeDraft;
      try {
        refreshed = await this.dependencies.refreshView(this.nodeID, cloneDraft(mergedDraft));
      } catch (cause) {
        await this.waitForBackgroundBarriers();
        if (isStale()) return { undone: false };
        return {
          undone: false,
          error: errorMessage(cause),
        };
      }
      await this.waitForBackgroundBarriers();
      if (isStale()) return { undone: false };
      if (this.serverApplySeq !== seqBefore) continue;
      if (!this.undoHistory.popIfTop(currentEntry.id)) {
        return { undone: false };
      }
      const latest = this.effectiveDraft();
      if (!latest) return { undone: false };
      const latestReferences = latest.references;
      const nextDraft = {
        ...cloneDraft(refreshed),
        revision: latest.revision,
        expected_revision: latest.expected_revision,
        prompt: latest.prompt,
      };
      this.editDraft(
        nextDraft,
        currentEntry.restoreNodeReferences ||
          referencesDiffer(latestReferences, nextDraft.references),
      );
      return { undone: true };
    }
  }

  tryUndoCoupledApply(coupledToken: string): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    if (this.disposed) {
      return Promise.resolve({
        reverted: false,
        skippedDueToIndependentEdit: true,
      });
    }

    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(
      async (_epoch, isStale) => {
        // 先检查入队时已在途的前序编辑结果，避免推演失败后仍回退前序历史状态
        await this.rethrowFirstRejection(priorEdits, isStale);
        return this.performCoupledUndo(coupledToken, isStale);
      },
      { trackEdit: true },
    );
  }

  private async performCoupledUndo(
    coupledToken: string,
    isStale: () => boolean,
  ): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    const targetEntry = this.coupledUndoEntry(coupledToken);
    if (isStale() || !targetEntry) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    this.undoHistory.clearFailure();
    let undoneEntry: DraftUndoEntry | undefined;
    let savedDraft: NodeDraft | undefined;
    try {
      savedDraft = await this.performServerDraft(
        async (expectedRevision, baseDraft) => {
          const entry = this.coupledUndoEntry(coupledToken);
          if (!entry) throw coupledUndoSkip;
          undoneEntry = entry;
          const references = mergeUndoReferences(
            entry.draft.references,
            baseDraft.references,
            false,
          );
          return this.dependencies.save(this.nodeID, {
            ...cloneDraft(entry.draft),
            expected_revision: expectedRevision,
            references,
          });
        },
        {
          preserveCoupledUndo: true,
          skipLocalFlush: true,
        },
        isStale,
      );
    } catch (cause) {
      if (cause === coupledUndoSkip || cause === staleUndoSkip) {
        return {
          reverted: false,
          skippedDueToIndependentEdit: true,
        };
      }
      const error = errorMessage(cause);
      const failedID = undoneEntry?.id ?? targetEntry.id;
      if (this.undoHistory.recordFailure(failedID, error, coupledToken)) {
        this.notify();
      }
      return {
        reverted: false,
        skippedDueToIndependentEdit: false,
        error,
      };
    }
    if (isStale()) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    this.undoHistory.clearFailure();
    if (undoneEntry) {
      this.undoHistory.popIfTop(undoneEntry.id);
    }
    if (savedDraft) {
      this.undoHistory.relinkPreviousCoupled(savedDraft.revision, this.localEditSeq);
    } else {
      this.undoHistory.invalidateCoupledLink();
    }
    this.undoHistory.clearApplyNotice();
    this.notify();
    return {
      reverted: true,
      skippedDueToIndependentEdit: false,
    };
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
    const token = this.uploads.begin(kind);
    this.notify();
    return token;
  }

  cancelUpload(token: string): void {
    if (this.uploads.cancel(token)) this.notify();
  }

  reservedKinds(): Record<string, number> {
    return this.uploads.reservedKinds();
  }

  async commitUploadedAsset(
    token: string,
    asset: Asset,
    build: (base: NodeDraft) => NodeDraft,
  ): Promise<void> {
    await this.enqueueOperation(
      async (_epoch, isStale) => {
        this.uploads.completeInFlight(token);
        if (isStale()) {
          await this.dependencies.deleteAsset(asset.id).catch(() => {});
          this.notify();
          throw new Error(this.disposed ? "节点草稿已释放" : "节点草稿已重置");
        }
        let next: NodeDraft;
        try {
          const base = this.effectiveDraft();
          if (!base) throw new Error("节点草稿尚未加载");
          next = build(cloneDraft(base));
          if (!this.dependencies.isLive()) {
            throw new Error("节点已删除");
          }
        } catch (cause) {
          await this.dependencies.deleteAsset(asset.id).catch(() => {});
          this.notify();
          throw cause;
        }
        this.uploads.trackPending(asset.id);
        this.editDraft(next, true);
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  reset(draft: NodeDraft): void {
    this.resetEpoch += 1;
    this.queueEpoch += 1;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.conflictNotice = "";
    this.pendingCount = 0;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.skippedRefresh = false;
    this.undoHistory.reset();
    this.refreshEpoch += 1;
    void this.uploads.cleanupUnretained(draft);
    this.notify();
  }

  dispose(): void {
    this.disposed = true;
    this.resetEpoch += 1;
    this.queueEpoch += 1;
    this.listeners.clear();
  }

  private startDrain() {
    // 冲突读回与服务端写入期间禁止启动后台保存，避免基于过期 revision 重复派发
    if (this.conflictBarrier.isActive) {
      return this.conflictBarrier.current ?? Promise.resolve();
    }
    if (this.serverMutation) {
      return this.serverMutationBarrier.current ?? Promise.resolve();
    }
    if (this.activeDrain || this.disposed) return this.activeDrain ?? Promise.resolve();
    this.activeDrain = this.drain().finally(() => {
      this.activeDrain = null;
      if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
        this.startDrain();
      }
    });
    return this.activeDrain;
  }

  private assertServerFresh(isStale: () => boolean) {
    if (this.disposed) throw new Error("节点草稿已释放");
    if (isStale()) throw staleUndoSkip;
  }

  private resumeDrainIfNeeded() {
    if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
      this.startDrain();
    }
  }

  private async handleServerDraftError(cause: unknown, isStale: () => boolean): Promise<never> {
    const error = errorMessage(cause);
    this.serverMutation = false;
    this.saving = false;
    if (cause === coupledUndoSkip || cause === staleUndoSkip || isStale()) {
      this.notify();
      this.resumeDrainIfNeeded();
      if (this.disposed) throw new Error("节点草稿已释放");
      throw cause === coupledUndoSkip ? cause : staleUndoSkip;
    }
    if (isRevisionConflict(error)) {
      const applied = await this.handleConflict(error);
      this.notify();
      if (!applied) {
        this.resumeDrainIfNeeded();
        if (this.disposed) throw new Error("节点草稿已释放");
        throw staleUndoSkip;
      }
      throw new Error(
        this.failedSave?.error ??
          (this.conflictNotice || "检测到草稿版本冲突，已刷新为最新保存版本"),
      );
    }
    if (this.skippedRefresh && this.pendingCount === 0) {
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
    }
    this.notify();
    this.resumeDrainIfNeeded();
    throw cause;
  }

  private async performServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
      editSeqBefore: number,
    ) => Promise<NodeDraft>,
    options: ApplyServerDraftOptions,
    isStale: () => boolean = () => this.disposed,
  ): Promise<NodeDraft> {
    this.assertServerFresh(isStale);
    if (!options.skipLocalFlush) {
      await this.flushLocal(this.conflictEpoch, isStale);
    }
    this.assertServerFresh(isStale);
    // 仅在轮到当前任务且前置本地变更已排空后才清除关联撤销标记，避免后发入队抢先失效先发撤销
    if (!options.preserveCoupledUndo) {
      this.undoHistory.invalidateCoupledLink();
    }
    if (!this.confirmedDraft) {
      const loaded = await this.dependencies.load(this.nodeID);
      this.assertServerFresh(isStale);
      this.confirmedDraft = cloneDraft(loaded);
      this.pendingDraft = cloneDraft(loaded);
      this.pendingCount = 0;
      this.confirmedReferenceEditSeq = this.referenceEditSeq;
      this.failedSave = undefined;
      this.lastExpectedRevision = loaded.revision;
      this.notify();
    }
    const baseDraft = this.pendingDraft ?? this.confirmedDraft;
    if (!baseDraft) throw new Error("节点草稿尚未加载");
    const editSeqBefore = this.localEditSeq;
    const promptSeqBefore = this.promptEditSeq;
    const refSeqBefore = this.referenceEditSeq;
    // serverMutationBarrier 由 performServerDraft 独占并在 finally 释放，保证队列内任务与服务端写入互斥
    const releaseMutation = this.serverMutationBarrier.enter();
    this.serverMutation = true;
    this.saving = true;
    this.notify();
    try {
      let saved: NodeDraft;
      try {
        this.lastExpectedRevision = baseDraft.revision;
        this.saveAttempts += 1;
        this.notify();
        // subscribe() 回调可能同步触发 reset()，发请求前必须再次校验纪元
        this.assertServerFresh(isStale);
        saved = await execute(baseDraft.revision, cloneDraft(baseDraft), editSeqBefore);
        this.assertServerFresh(isStale);
        this.serverApplySeq += 1;
      } catch (cause) {
        return await this.handleServerDraftError(cause, isStale);
      }
      this.serverMutation = false;
      this.saving = false;
      this.assertServerFresh(isStale);
      this.confirmedDraft = cloneDraft(saved);
      this.failedSave = undefined;
      this.undoHistory.clearFailure();
      this.conflictNotice = "";
      this.promptEpoch += 1;
      if (this.skippedRefresh) {
        this.skippedRefresh = false;
        this.refreshEpoch += 1;
      }
      this.uploads.releaseConfirmed(saved);
      const promptEditedDuringExecute = this.promptEditSeq !== promptSeqBefore;
      const refsEditedDuringExecute = this.referenceEditSeq !== refSeqBefore;
      if (
        this.localEditSeq === editSeqBefore ||
        !this.pendingDraft ||
        (!promptEditedDuringExecute && !refsEditedDuringExecute)
      ) {
        this.pendingDraft = cloneDraft(saved);
        this.pendingCount = 0;
        this.confirmedReferenceEditSeq = this.referenceEditSeq;
      } else {
        // 服务端请求在途期间仅按实际增删的提示词与节点连线增量合并，避免仅连线操作覆盖服务端提示词
        this.pendingDraft = mergeConcurrentDraft(saved, baseDraft.references, this.pendingDraft, {
          promptEdited: promptEditedDuringExecute,
          referencesEdited: refsEditedDuringExecute,
        });
        if (!refsEditedDuringExecute) {
          this.confirmedReferenceEditSeq = this.referenceEditSeq;
        }
        this.pendingCount = Math.max(1, this.pendingCount);
        this.startDrain();
      }
      this.notify();
      return saved;
    } finally {
      this.serverMutation = false;
      releaseMutation();
    }
  }

  private async drain() {
    if (this.saving || this.failedSave || this.disposed) return;
    this.saving = true;
    this.notify();
    try {
      while (!this.disposed && !this.failedSave && this.pendingDraft && this.pendingCount > 0) {
        const epoch = this.queueEpoch;
        const editSeq = this.localEditSeq;
        const base = this.confirmedDraft;
        const request = cloneDraft(this.pendingDraft);
        request.expected_revision = base?.revision ?? 0;
        if (base && !this.hasPendingReferenceEdit) {
          request.references = cloneDraft(base).references;
        }
        let saved: NodeDraft;
        try {
          this.saveAttempts += 1;
          this.lastExpectedRevision = request.expected_revision;
          this.notify();
          // subscribe() 回调可能同步触发 reset()，发请求前必须再次复核纪元
          if (epoch !== this.queueEpoch || this.disposed) return;
          saved = await this.dependencies.save(this.nodeID, request);
        } catch (cause) {
          if (epoch !== this.queueEpoch || this.disposed) return;
          const error = errorMessage(cause);
          if (isRevisionConflict(error)) {
            await this.handleConflict(error);
            return;
          }
          this.failedSave = {
            draft: cloneDraft(this.pendingDraft),
            error,
          };
          return;
        }
        if (epoch !== this.queueEpoch || this.disposed) return;
        this.confirmedDraft = cloneDraft(saved);
        this.uploads.releaseConfirmed(saved);
        if (editSeq === this.localEditSeq) {
          this.pendingDraft = cloneDraft(saved);
          this.pendingCount = 0;
          this.confirmedReferenceEditSeq = this.referenceEditSeq;
        } else {
          this.pendingCount = Math.max(0, this.pendingCount - 1);
          if (this.pendingDraft) {
            this.pendingDraft.revision = saved.revision;
            this.pendingDraft.expected_revision = saved.revision;
          }
        }
        this.failedSave = undefined;
        if (this.skippedRefresh) {
          this.skippedRefresh = false;
          this.refreshEpoch += 1;
        }
        this.notify();
      }
    } finally {
      this.saving = false;
      this.notify();
    }
  }

  private async handleConflict(error: string): Promise<boolean> {
    this.conflictEpoch += 1;
    this.queueEpoch += 1;
    const conflictResetEpoch = this.resetEpoch;
    const conflictEditSeq = this.localEditSeq;
    const conflictPromptSeq = this.promptEditSeq;
    const conflictRefSeq = this.referenceEditSeq;
    // 在进入异步 load() 前快照读回基准引用列表，供三路合并识别读回期间本地新增或断开的连线
    const preConflictReferences = this.pendingDraft ? cloneDraft(this.pendingDraft).references : [];
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.undoHistory.reset();
    // 冲突读回期间持有 conflictBarrier，阻止后台 drain() 用旧 revision 继续发送无效写请求
    const releaseConflict = this.conflictBarrier.enter();
    try {
      const latest = await this.dependencies.load(this.nodeID);
      if (this.disposed || this.resetEpoch !== conflictResetEpoch) {
        return false;
      }
      this.queueEpoch += 1;
      this.confirmedDraft = cloneDraft(latest);
      const promptEditedDuringLoad = this.promptEditSeq !== conflictPromptSeq;
      const refsEditedDuringLoad = this.referenceEditSeq !== conflictRefSeq;
      if (
        this.localEditSeq === conflictEditSeq ||
        !this.pendingDraft ||
        (!promptEditedDuringLoad && !refsEditedDuringLoad)
      ) {
        this.pendingDraft = cloneDraft(latest);
        this.pendingCount = 0;
        this.confirmedReferenceEditSeq = this.referenceEditSeq;
      } else {
        this.pendingDraft = mergeConcurrentDraft(latest, preConflictReferences, this.pendingDraft, {
          promptEdited: promptEditedDuringLoad,
          referencesEdited: refsEditedDuringLoad,
        });
        this.pendingCount = Math.max(1, this.pendingCount);
      }
      await this.uploads.cleanupUnretained(latest);
      // cleanupUnretained() 等待期间若发生 reset()/discard()，不得再发布旧冲突通知或推进 refreshEpoch
      if (this.disposed || this.resetEpoch !== conflictResetEpoch) {
        return false;
      }
      this.conflictNotice = "检测到草稿版本冲突，已刷新为最新保存版本";
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
      this.notify();
      return true;
    } catch (cause) {
      if (this.disposed || this.resetEpoch !== conflictResetEpoch) {
        return false;
      }
      if (this.pendingDraft) {
        this.failedSave = {
          draft: cloneDraft(this.pendingDraft),
          error: `${error}: ${errorMessage(cause)}`,
        };
      } else {
        this.conflictNotice = `${error}: ${errorMessage(cause)}`;
      }
      this.notify();
      return true;
    } finally {
      releaseConflict();
      this.resumeDrainIfNeeded();
    }
  }

  private notify() {
    if (this.disposed) return;
    this.version += 1;
    this.dependencies.onChange();
    for (const listener of this.listeners) listener();
  }

  private coupledUndoEntry(coupledToken: string) {
    return this.undoHistory.resolveCoupledEntry({
      coupledToken,
      localEditSeq: this.localEditSeq,
      confirmedRevision: this.confirmedDraft?.revision,
      hasFailedSave: Boolean(this.failedSave),
      pendingCount: this.pendingCount,
    });
  }
}

const coupledUndoSkip = Symbol("coupledUndoSkip");
const staleUndoSkip = Symbol("staleUndoSkip");

function extractOutcomeError(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return undefined;
  }
  const error = (value as { error?: unknown }).error;
  return typeof error === "string" && error.length > 0 ? error : undefined;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "节点草稿保存失败";
}
