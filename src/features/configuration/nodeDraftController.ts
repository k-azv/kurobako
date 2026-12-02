import type { Asset, NodeDraft, ReferenceSlot } from "@/mygo";
import { AsyncBarrier, SerialQueue } from "@/lib/asyncQueue";
import {
  cloneDraft,
  mergeConcurrentDraft,
  mergeUndoReferences,
  referencesDiffer,
} from "./draftHelpers";
import { DraftUndoHistory, type DraftUndoEntry } from "./draftUndoHistory";
import { DraftUploadTracker } from "./draftUploadTracker";
import { isRevisionConflict } from "@/lib/errorMessages";

export type { DraftUndoEntry } from "./draftUndoHistory";

export type DraftEditMergeStrategy = "replace" | "input_mode_switch";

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
  readonly hasFailure: boolean;
  readonly failureError?: string;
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
  mergeStrategy?: DraftEditMergeStrategy;
  restoreNodeReferences?: boolean;
}

export interface DraftRefreshToken {
  localEditSeq: number;
  serverApplySeq: number;
  resetEpoch: number;
  confirmedRevision: number;
}

interface EditCheckpoint {
  localEditSeq: number;
  promptEditSeq: number;
  referenceEditSeq: number;
}

interface ServerMutationLease {
  baseDraft: NodeDraft;
  checkpoint: EditCheckpoint;
  release: () => void;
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
  private cachedSnapshot?: DraftControllerSnapshot;
  private saving = false;
  private pendingCount = 0;
  private queueEpoch = 0;
  private epochAbort = new AbortController();
  // resetEpoch 仅由 discard()/reset()/dispose() 推进，用于区分外部生命周期重置与内部冲突刷新
  private resetEpoch = 0;
  private localEditSeq = 0;
  private promptEditSeq = 0;
  private referenceEditSeq = 0;
  private confirmedReferenceEditSeq = 0;
  private skippedRefresh = false;
  private rejectedRefreshToken?: DraftRefreshToken;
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
  // serverMutation 在服务端保存收尾完成时早于 serverMutationBarrier 释放，
  // 以便后续 startDrain() 同步接续，同时屏障仍阻止其他入队任务并发插入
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

  private invalidateSnapshot(): void {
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
      failedSave: this.failedSave,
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
    return Boolean(this.confirmedDraft || this.pendingDraft);
  }

  effectiveDraft(): NodeDraft | undefined {
    return this.failedSave?.draft ?? this.pendingDraft ?? this.confirmedDraft;
  }

  initialize(draft: NodeDraft, token?: DraftRefreshToken): boolean {
    if (this.confirmedDraft || this.pendingDraft) {
      if (this.rejectsRefresh(draft, token) || !this.canRefresh()) return false;
      this.confirmedDraft = cloneDraft(draft);
      this.pendingDraft = cloneDraft(draft);
      this.rejectedRefreshToken = undefined;
      this.notify();
      return true;
    }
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
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    const epoch = this.beginPlanningOperation();
    const result = this.operationQueue.enqueue(async () => {
      try {
        return await this.runDraftEditLoop(epoch, plan, options);
      } finally {
        this.finishTrackedEdit(result);
      }
    });
    return this.registerTrackedEdit(result);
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
    const epoch = this.beginPlanningOperation();
    const result = this.operationQueue.enqueue(async () => {
      try {
        return await this.runReferenceSlotEditLoop(epoch, plan, restoreNodeReferences);
      } finally {
        this.finishTrackedEdit(result);
      }
    });
    return this.registerTrackedEdit(result);
  }

  private beginPlanningOperation(): number {
    // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
    const epoch = this.queueEpoch;
    this.pendingEditCount += 1;
    return epoch;
  }

  private registerTrackedEdit<Value>(result: Promise<Value>): Promise<Value> {
    // 必须在完成入队与 pendingEdits 登记后再 notify()，防止订阅回调抢在当前任务之前插队入列
    this.pendingEdits.add(result);
    this.notify();
    return result;
  }

  private finishTrackedEdit(result: Promise<unknown>): void {
    this.pendingEdits.delete(result);
    this.finishDraftWork();
  }

  private isEpochStale(epoch?: number): boolean {
    return this.disposed || (epoch !== undefined && epoch !== this.queueEpoch);
  }

  // reset 与 dispose 同步推进队列纪元并中断旧信号；
  // 异步回调恢复后必须在无 await 前校验纪元，确保过期编辑与服务端视图不会回写当前草稿
  private advanceQueueEpoch(reason: unknown = staleUndoSkip): void {
    this.queueEpoch += 1;
    this.epochAbort.abort(reason);
    this.epochAbort = new AbortController();
  }

  // 必须在无后续 await 的同步路径上调用，保证校验与 plan()/提交 之间不会被 reset() 插队
  private captureEditAttempt(
    epoch: number,
  ): { base: NodeDraft; seqBefore: number; refSeqBefore: number } | undefined {
    if (this.isEpochStale(epoch)) return undefined;
    const base = this.effectiveDraft();
    if (!base) return undefined;
    return {
      base: cloneDraft(base),
      seqBefore: this.serverApplySeq,
      refSeqBefore: this.referenceEditSeq,
    };
  }

  private commitPlannedDraft(
    latest: NodeDraft,
    plannedDraft: NodeDraft,
    options: {
      mergeStrategy: DraftEditMergeStrategy;
      alwaysMarkReferencesEdited: boolean;
      restoreNodeReferences: boolean;
    },
  ): NodeDraft {
    const next = mergePlannedDraft(options.mergeStrategy, plannedDraft, latest);
    const referencesEdited =
      options.alwaysMarkReferencesEdited || referencesDiffer(latest.references, next.references);
    this.recordLocalEdit(latest, next, referencesEdited, options.restoreNodeReferences);
    return cloneDraft(next);
  }

  private async runDraftEditLoop(
    epoch: number,
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions,
  ): Promise<NodeDraft | undefined> {
    const mergeStrategy = options.mergeStrategy ?? "replace";
    const restoreNodeReferences = options.restoreNodeReferences ?? false;
    while (true) {
      await this.waitForBackgroundBarriers();
      const attempt = this.captureEditAttempt(epoch);
      if (!attempt) return undefined;
      if (options.accepts && !options.accepts(attempt.base)) {
        return undefined;
      }
      let planned: NodeDraft;
      try {
        planned = await plan(attempt.base);
      } catch (cause) {
        await this.waitForBackgroundBarriers();
        if (this.isEpochStale(epoch)) return undefined;
        throw cause;
      }
      await this.waitForBackgroundBarriers();
      // 以下纪元复核、serverApplySeq 校验到 commitPlannedDraft 全程同步无 await，覆盖从推演恢复到写入待保存草稿的全过程，
      // 防止微任务 reset() 插队污染重置后状态。serverApplySeq 仅在服务端提交后递增；未发生服务端提交时，
      // 由 mergePlannedDraft 按策略合入本地并发变更（replace 保留最新提示词与修订号，input_mode_switch 额外保留最新 params 与 param_stash）
      if (this.isEpochStale(epoch)) return undefined;
      if (this.serverApplySeq !== attempt.seqBefore) {
        continue;
      }
      const latest = this.effectiveDraft();
      if (!latest) return undefined;
      if (options.accepts && !options.accepts(cloneDraft(latest))) {
        return undefined;
      }
      return this.commitPlannedDraft(latest, planned, {
        mergeStrategy,
        alwaysMarkReferencesEdited: false,
        restoreNodeReferences,
      });
    }
  }

  private async runReferenceSlotEditLoop<Meta>(
    epoch: number,
    plan: (base: NodeDraft) => Promise<{ draft: NodeDraft; meta: Meta } | undefined>,
    restoreNodeReferences: boolean,
  ): Promise<{ draft: NodeDraft; meta: Meta } | undefined> {
    while (true) {
      await this.waitForBackgroundBarriers();
      const attempt = this.captureEditAttempt(epoch);
      if (!attempt) return undefined;
      let planned: { draft: NodeDraft; meta: Meta } | undefined;
      try {
        planned = await plan(attempt.base);
      } catch (cause) {
        await this.waitForBackgroundBarriers();
        if (this.isEpochStale(epoch)) return undefined;
        throw cause;
      }
      await this.waitForBackgroundBarriers();
      // 以下纪元复核、序号校验到 commitPlannedDraft 全程同步无 await，覆盖从推演恢复到写入槽位变更的全过程：
      // serverApplySeq（服务端写入）或 referenceEditSeq（本地增删改槽位及连线）任一推进都可能使槽位下标失效，必须重算
      if (this.isEpochStale(epoch)) return undefined;
      if (
        this.serverApplySeq !== attempt.seqBefore ||
        this.referenceEditSeq !== attempt.refSeqBefore
      ) {
        continue;
      }
      const latest = this.effectiveDraft();
      if (!latest || !planned) return undefined;
      const committed = this.commitPlannedDraft(latest, planned.draft, {
        mergeStrategy: "replace",
        alwaysMarkReferencesEdited: true,
        restoreNodeReferences,
      });
      return { draft: committed, meta: planned.meta };
    }
  }

  async retry(): Promise<void> {
    const retryResetEpoch = this.resetEpoch;
    const priorEdits = [...this.pendingEdits];
    return this.enqueueOperation(async (epoch) => {
      if (this.isEpochStale(epoch) || this.resetEpoch !== retryResetEpoch) return;
      await this.rethrowFirstRejection(priorEdits, epoch);
      if (this.isEpochStale(epoch) || this.resetEpoch !== retryResetEpoch) return;
      if (this.failedSave) {
        await this.performRetry(epoch);
      }
      if (this.isEpochStale(epoch) || this.resetEpoch !== retryResetEpoch) return;
      if (this.undoHistory.failedUndo) {
        await this.performRetryUndo(epoch);
      }
    });
  }

  private async performRetry(epoch?: number): Promise<void> {
    if (!this.failedSave || this.isEpochStale(epoch)) {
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

  private async performRetryUndo(epoch: number): Promise<void> {
    const failed = this.undoHistory.failedUndo;
    if (!failed || this.isEpochStale(epoch)) return;
    const retryResetEpoch = this.resetEpoch;
    if (failed.coupledToken) {
      const result = await this.performCoupledUndo(failed.coupledToken, epoch);
      if (this.disposed || this.resetEpoch !== retryResetEpoch) return;
      if (result.error) {
        throw new Error(result.error);
      }
      if (
        !this.isEpochStale(epoch) &&
        result.skippedDueToIndependentEdit &&
        this.undoHistory.clearFailure()
      ) {
        this.notify();
      }
      return;
    }
    const top = this.undoHistory.top();
    if (!top || top.id !== failed.entryID || !top.fromServerApply) {
      if (this.undoHistory.clearFailure()) this.notify();
      return;
    }
    const result = await this.performServerUndo(top, epoch);
    if (this.disposed || this.resetEpoch !== retryResetEpoch) return;
    if (result.error) {
      throw new Error(result.error);
    }
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    this.resetEpoch += 1;
    this.advanceQueueEpoch();
    this.uploads.retireInFlight();
    const discardResetEpoch = this.resetEpoch;
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.conflictNotice = "";
    this.rejectedRefreshToken = undefined;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.undoHistory.reset();
    this.pendingDraft = this.confirmedDraft ? cloneDraft(this.confirmedDraft) : undefined;
    this.invalidateSnapshot();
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
    return this.enqueueOperation(async (epoch) => {
      await this.rethrowFirstRejection(priorEdits, epoch);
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

  private async rethrowFirstRejection(edits: Promise<unknown>[], epoch?: number): Promise<void> {
    if (edits.length === 0 || this.isEpochStale(epoch)) return;
    const results = await Promise.allSettled(edits);
    if (this.isEpochStale(epoch)) return;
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
    work: (epoch: number) => Promise<Value>,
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
        return await work(epoch);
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

  private finishDraftWork(): void {
    this.pendingEditCount = Math.max(0, this.pendingEditCount - 1);
    if (this.pendingEditCount === 0 && this.skippedRefresh && this.canRefresh()) {
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
    }
    this.notify();
  }

  private async flushLocal(conflictBefore = this.conflictEpoch, epoch?: number): Promise<void> {
    const flushResetEpoch = this.resetEpoch;
    const checkActive = (): boolean => {
      if (this.disposed || this.resetEpoch !== flushResetEpoch) {
        if (epoch !== undefined && this.isEpochStale(epoch)) throw staleUndoSkip;
        return false;
      }
      if (this.conflictEpoch !== conflictBefore) {
        if (this.failedSave) throw new Error(this.failedSave.error);
        throw new Error(this.conflictNotice || "检测到草稿版本冲突，已刷新为最新保存版本");
      }
      if (epoch !== undefined && this.isEpochStale(epoch)) throw staleUndoSkip;
      return true;
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!checkActive()) return;
      await this.activeDrain;
      if (!checkActive()) return;
      if (this.failedSave) {
        await this.performRetry(epoch);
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
      signal: AbortSignal,
    ) => Promise<NodeDraft>,
  ): Promise<NodeDraft> {
    // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
    const epoch = this.queueEpoch;
    const signal = this.epochAbort.signal;
    const priorEdits = [...this.pendingEdits];
    return this.operationQueue.enqueue(async () => {
      await this.waitForBackgroundBarriers();
      this.assertServerFresh(epoch);
      await this.rethrowFirstRejection(priorEdits, epoch);
      await this.flushLocal(this.conflictEpoch, epoch);
      this.assertServerFresh(epoch);
      // 仅在轮到当前任务且前置本地变更已排空后才清除关联撤销标记，避免后发入队抢先失效先发撤销
      this.undoHistory.invalidateCoupledLink();
      if (!this.confirmedDraft) {
        this.applyLoadedDraft(await this.dependencies.load(this.nodeID), epoch);
      }
      // 读取 baseDraft、捕获 checkpoint、进入屏障到派发服务端写入全程同步无 await，
      // 防止微任务 editDraft()/reset() 插入造成旧修订并发保存或吞掉并发输入
      const lease = this.enterServerMutation(epoch);
      try {
        this.prepareServerDispatch(lease.baseDraft, epoch);
        const saved = await execute(lease.baseDraft.revision, cloneDraft(lease.baseDraft), signal);
        this.commitServerMutation(saved, lease, epoch);
        return saved;
      } catch (cause) {
        return await this.handleServerDraftError(cause, epoch);
      } finally {
        this.exitServerMutation(lease);
      }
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

  applyVersionConfig(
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
    // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
    const epoch = this.queueEpoch;
    const priorEdits = [...this.pendingEdits];
    return this.operationQueue.enqueue(async () => {
      await this.waitForBackgroundBarriers();
      this.assertServerFresh(epoch);
      await this.rethrowFirstRejection(priorEdits, epoch);
      await this.flushLocal(this.conflictEpoch, epoch);
      this.assertServerFresh(epoch);
      this.undoHistory.invalidateCoupledLink();
      if (!this.confirmedDraft) {
        this.applyLoadedDraft(await this.dependencies.load(this.nodeID), epoch);
      }
      // 读取 baseDraft、捕获 checkpoint、进入屏障到派发服务端写入全程同步无 await，
      // 防止微任务 editDraft()/reset() 插入造成旧修订并发保存或吞掉并发输入
      const lease = this.enterServerMutation(epoch);
      let result: { draft: NodeDraft; notice: string };
      try {
        this.prepareServerDispatch(lease.baseDraft, epoch);
        result = await execute(lease.baseDraft.revision, cloneDraft(lease.baseDraft));
        this.commitServerMutation(result.draft, lease, epoch);
      } catch (cause) {
        return await this.handleServerDraftError(cause, epoch);
      } finally {
        this.exitServerMutation(lease);
      }
      if (this.isEpochStale(epoch)) {
        throw staleUndoSkip;
      }
      let coupledTracked = false;
      if (this.localEditSeq === lease.checkpoint.localEditSeq) {
        this.undoHistory.pushServerApply({
          draft: lease.baseDraft,
          coupledToken: options.coupledToken,
          appliedRevision: result.draft.revision,
          editSeqAtApply: lease.checkpoint.localEditSeq,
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
      async (epoch) => {
        // 先检查入队时已在途的前序推演/撤销结果，失败时中止本次撤销并保留当前草稿与撤销栈
        await this.rethrowFirstRejection(priorEdits, epoch);
        await this.waitForBackgroundBarriers();
        if (this.isEpochStale(epoch)) return { undone: false };
        const entry = this.undoHistory.top();
        if (!entry) return { undone: false };
        if (entry.fromServerApply) {
          return this.performServerUndo(entry, epoch);
        }
        return this.performLocalUndo(entry, epoch);
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  private saveUndoEntry(
    expectedRevision: number,
    baseDraft: NodeDraft,
    entry: DraftUndoEntry,
  ): Promise<NodeDraft> {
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
  }

  private async commitServerUndoMutation(entry: DraftUndoEntry, epoch: number): Promise<NodeDraft> {
    this.assertServerFresh(epoch);
    await this.flushLocal(this.conflictEpoch, epoch);
    this.assertServerFresh(epoch);
    if (!this.confirmedDraft) {
      this.applyLoadedDraft(await this.dependencies.load(this.nodeID), epoch);
    }
    // 同步捕获基准与编辑序号并立即派发保存，防止微任务插入竞争旧修订
    const lease = this.enterServerMutation(epoch);
    try {
      this.prepareServerDispatch(lease.baseDraft, epoch);
      if (this.undoHistory.top()?.id !== entry.id) {
        throw staleUndoSkip;
      }
      const saved = await this.saveUndoEntry(lease.baseDraft.revision, lease.baseDraft, entry);
      this.commitServerMutation(saved, lease, epoch);
      return saved;
    } catch (cause) {
      return await this.handleServerDraftError(cause, epoch);
    } finally {
      this.exitServerMutation(lease);
    }
  }

  private async performServerUndo(
    entry: DraftUndoEntry,
    epoch: number,
  ): Promise<{ undone: boolean; error?: string }> {
    // 进入新一轮版本撤销尝试时先清除上次撤销错误；仅状态实际变更时才失效快照缓存，避免无失败时破坏引用稳定性
    if (this.undoHistory.clearFailure()) {
      this.invalidateSnapshot();
    }
    try {
      await this.commitServerUndoMutation(entry, epoch);
    } catch (cause) {
      if (cause === staleUndoSkip) return { undone: false };
      const error = errorMessage(cause);
      if (this.undoHistory.recordFailure(entry.id, error)) {
        this.notify();
      }
      return { undone: false, error };
    }
    if (this.isEpochStale(epoch)) return { undone: false };
    this.undoHistory.clearFailure();
    this.undoHistory.popIfTop(entry.id);
    this.undoHistory.clearApplyNotice();
    this.notify();
    return { undone: true };
  }

  private async performLocalUndo(
    entry: DraftUndoEntry,
    epoch: number,
  ): Promise<{ undone: boolean; error?: string }> {
    while (true) {
      await this.waitForBackgroundBarriers();
      if (this.isEpochStale(epoch)) return { undone: false };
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
        if (this.isEpochStale(epoch)) return { undone: false };
        return {
          undone: false,
          error: errorMessage(cause),
        };
      }
      await this.waitForBackgroundBarriers();
      if (this.isEpochStale(epoch)) return { undone: false };
      if (this.serverApplySeq !== seqBefore) continue;
      if (!this.undoHistory.popIfTop(currentEntry.id)) {
        return { undone: false };
      }
      const latest = this.effectiveDraft();
      if (!latest) {
        this.invalidateSnapshot();
        return { undone: false };
      }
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
      async (epoch) => {
        // 先检查入队时已在途的前序编辑结果，避免推演失败后仍回退前序历史状态
        await this.rethrowFirstRejection(priorEdits, epoch);
        return this.performCoupledUndo(coupledToken, epoch);
      },
      { trackEdit: true },
    );
  }

  private async commitCoupledUndoMutation(
    coupledToken: string,
    epoch: number,
    resolved: { entry?: DraftUndoEntry },
  ): Promise<NodeDraft> {
    this.assertServerFresh(epoch);
    if (!this.confirmedDraft) {
      this.applyLoadedDraft(await this.dependencies.load(this.nodeID), epoch);
    }
    // 同步捕获基准与编辑序号并立即派发保存，防止微任务插入竞争旧修订
    const lease = this.enterServerMutation(epoch);
    try {
      this.prepareServerDispatch(lease.baseDraft, epoch);
      const entry = this.coupledUndoEntry(coupledToken);
      if (!entry) throw coupledUndoSkip;
      resolved.entry = entry;
      const saved = await this.saveUndoEntry(lease.baseDraft.revision, lease.baseDraft, entry);
      this.commitServerMutation(saved, lease, epoch);
      return saved;
    } catch (cause) {
      return await this.handleServerDraftError(cause, epoch);
    } finally {
      this.exitServerMutation(lease);
    }
  }

  private async performCoupledUndo(
    coupledToken: string,
    epoch: number,
  ): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    const targetEntry = this.coupledUndoEntry(coupledToken);
    if (this.isEpochStale(epoch) || !targetEntry) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    if (this.undoHistory.clearFailure()) {
      this.invalidateSnapshot();
    }
    const resolved: { entry?: DraftUndoEntry } = {};
    let savedDraft: NodeDraft | undefined;
    try {
      savedDraft = await this.commitCoupledUndoMutation(coupledToken, epoch, resolved);
    } catch (cause) {
      if (cause === coupledUndoSkip || cause === staleUndoSkip) {
        return {
          reverted: false,
          skippedDueToIndependentEdit: true,
        };
      }
      const error = errorMessage(cause);
      const failedID = resolved.entry?.id ?? targetEntry.id;
      if (this.undoHistory.recordFailure(failedID, error, coupledToken)) {
        this.notify();
      }
      return {
        reverted: false,
        skippedDueToIndependentEdit: false,
        error,
      };
    }
    if (this.isEpochStale(epoch)) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    this.undoHistory.clearFailure();
    if (resolved.entry) {
      this.undoHistory.popIfTop(resolved.entry.id);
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
    // 令牌登记时捕获 queueEpoch；reset/discard/冲突只退役预留并保留该纪元，
    // 仍在传输的旧上传进入 authorize/commit 时据此判定过期并清理孤立素材
    const token = this.uploads.begin(kind, this.queueEpoch);
    this.notify();
    return token;
  }

  cancelUpload(token: string): void {
    // 已退役的令牌不再占用配额，移除时无需触发界面通知
    if (this.uploads.cancel(token)) this.notify();
  }

  reservedKinds(excludeToken?: string): Record<string, number> {
    return this.uploads.reservedKinds(excludeToken);
  }

  // 上传前准入在串行队列内复检；成功仅结束预检，token 预留由后续导入与 commitUploadedAsset 继续持有
  authorizeUpload(
    token: string,
    assess: (
      base: NodeDraft,
      reservedKinds: Record<string, number>,
    ) => Promise<{ allowed: boolean; reason?: string }>,
  ): Promise<void> {
    if (this.disposed) {
      this.releaseInFlightUpload(token);
      return Promise.reject(this.staleDraftError());
    }
    const uploadEpoch = this.uploads.epochOf(token);
    return this.enqueueOperation(
      async (epoch) => {
        try {
          while (true) {
            const { base, seqBefore } = await this.awaitStableUploadBase(epoch, uploadEpoch);
            const result = await assess(base, this.uploads.reservedKinds(token));
            await this.waitForBackgroundBarriers();
            if (!this.verifyUploadCommitReady(epoch, uploadEpoch, seqBefore)) continue;
            if (!result.allowed) {
              throw new Error(result.reason || "没有可用的参考角色");
            }
            return;
          }
        } catch (cause) {
          this.releaseInFlightUpload(token);
          this.notify();
          throw cause;
        }
      },
      { trackPlanning: true },
    );
  }

  // 完成上传：plan 等待期间持续占用 token 预留以防并发超额；
  // 任何失败或纪元过期分支都必须释放预留并清理已落库资产，正常提交则在无 await 的同步段解除预留并转交 pendingAssets
  async commitUploadedAsset(
    token: string,
    asset: Asset,
    plan: (
      base: NodeDraft,
      reservedKinds: Record<string, number>,
    ) => NodeDraft | Promise<NodeDraft>,
  ): Promise<void> {
    const uploadEpoch = this.uploads.epochOf(token);
    await this.enqueueOperation(
      async (epoch) => {
        try {
          while (true) {
            const { base, seqBefore } = await this.awaitStableUploadBase(epoch, uploadEpoch);
            const planned = await plan(base, this.uploads.reservedKinds(token));
            await this.waitForBackgroundBarriers();
            // 以下检查、读取最新草稿、清理预留、登记待确认素材与写入待保存草稿全程同步无 await，
            // 保证过期重置不能在预留已解除但素材尚未纳入草稿的间隙插入
            const latest = this.verifyUploadCommitReady(epoch, uploadEpoch, seqBefore);
            if (!latest) continue;
            const committedDraft = {
              ...cloneDraft(planned),
              revision: latest.revision,
              expected_revision: latest.expected_revision,
              prompt: latest.prompt,
            };
            this.releaseInFlightUpload(token);
            this.uploads.trackPending(asset.id);
            this.editDraft(committedDraft, true);
            return;
          }
        } catch (cause) {
          this.releaseInFlightUpload(token);
          await this.dependencies.deleteAsset(asset.id).catch(() => {});
          this.notify();
          if (this.isUploadStale(epoch, uploadEpoch)) throw this.staleDraftError();
          throw cause;
        }
      },
      { trackPlanning: true, trackEdit: true },
    );
  }

  private async awaitStableUploadBase(
    epoch: number,
    uploadEpoch: number | undefined,
  ): Promise<{ base: NodeDraft; seqBefore: number }> {
    await this.waitForBackgroundBarriers();
    if (this.isUploadStale(epoch, uploadEpoch)) throw this.staleDraftError();
    if (!this.dependencies.isLive()) throw new Error("节点已删除");
    const base = this.effectiveDraft();
    if (!base) throw new Error("节点草稿尚未加载");
    return { base: cloneDraft(base), seqBefore: this.serverApplySeq };
  }

  private verifyUploadCommitReady(
    epoch: number,
    uploadEpoch: number | undefined,
    seqBefore: number,
  ): NodeDraft | undefined {
    if (this.isUploadStale(epoch, uploadEpoch)) throw this.staleDraftError();
    if (!this.dependencies.isLive()) throw new Error("节点已删除");
    if (this.serverApplySeq !== seqBefore) return undefined;
    const latest = this.effectiveDraft();
    if (!latest) throw new Error("节点草稿尚未加载");
    return latest;
  }

  private isUploadStale(queueEpoch: number, uploadEpoch?: number): boolean {
    return (
      this.isEpochStale(queueEpoch) || (uploadEpoch !== undefined && this.isEpochStale(uploadEpoch))
    );
  }

  private releaseInFlightUpload(token: string): void {
    this.uploads.completeInFlight(token);
  }

  private staleDraftError(): Error {
    return new Error(this.disposed ? "节点草稿已释放" : "节点草稿已重置");
  }

  reset(draft: NodeDraft): void {
    this.resetEpoch += 1;
    this.advanceQueueEpoch();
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
    this.disposed = true;
    this.resetEpoch += 1;
    this.advanceQueueEpoch(new Error("节点草稿已释放"));
    this.uploads.clearAllInFlight();
    this.invalidateSnapshot();
    this.listeners.clear();
  }

  private startDrain(): Promise<void> {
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

  private assertServerFresh(epoch?: number): void {
    if (this.disposed) throw new Error("节点草稿已释放");
    if (this.isEpochStale(epoch)) throw staleUndoSkip;
  }

  private resumeDrainIfNeeded(): void {
    if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
      this.startDrain();
    }
  }

  private captureEditCheckpoint(): EditCheckpoint {
    return {
      localEditSeq: this.localEditSeq,
      promptEditSeq: this.promptEditSeq,
      referenceEditSeq: this.referenceEditSeq,
    };
  }

  private reconcileServerSnapshot(
    serverDraft: NodeDraft,
    baseReferences: ReferenceSlot[],
    checkpoint: EditCheckpoint,
  ): boolean {
    const promptEdited = this.promptEditSeq !== checkpoint.promptEditSeq;
    const refsEdited = this.referenceEditSeq !== checkpoint.referenceEditSeq;
    if (
      this.localEditSeq === checkpoint.localEditSeq ||
      !this.pendingDraft ||
      (!promptEdited && !refsEdited)
    ) {
      this.pendingDraft = cloneDraft(serverDraft);
      this.pendingCount = 0;
      this.confirmedReferenceEditSeq = this.referenceEditSeq;
      return false;
    }
    // 服务端请求或冲突读回在途期间仅按实际增删的提示词与节点连线增量合并，
    // 避免未改提示词的纯连线操作覆盖服务端提示词
    this.pendingDraft = mergeConcurrentDraft(serverDraft, baseReferences, this.pendingDraft, {
      promptEdited,
      referencesEdited: refsEdited,
    });
    if (!refsEdited) {
      this.confirmedReferenceEditSeq = this.referenceEditSeq;
    }
    this.pendingCount = Math.max(1, this.pendingCount);
    return true;
  }

  private async handleServerDraftError(cause: unknown, epoch?: number): Promise<never> {
    const error = errorMessage(cause);
    this.serverMutation = false;
    this.saving = false;
    if (cause === coupledUndoSkip || cause === staleUndoSkip || this.isEpochStale(epoch)) {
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

  private applyLoadedDraft(loaded: NodeDraft, epoch?: number): void {
    this.assertServerFresh(epoch);
    this.confirmedDraft = cloneDraft(loaded);
    this.pendingDraft = cloneDraft(loaded);
    this.pendingCount = 0;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.failedSave = undefined;
    this.lastExpectedRevision = loaded.revision;
    this.notify();
  }

  private enterServerMutation(epoch?: number): ServerMutationLease {
    this.assertServerFresh(epoch);
    const baseDraft = this.pendingDraft ?? this.confirmedDraft;
    if (!baseDraft) throw new Error("节点草稿尚未加载");
    const checkpoint = this.captureEditCheckpoint();
    // serverMutationBarrier 由调用方的 try/finally 独占释放，保证队列内任务与服务端写入互斥
    const release = this.serverMutationBarrier.enter();
    this.serverMutation = true;
    this.saving = true;
    this.notify();
    return {
      baseDraft: cloneDraft(baseDraft),
      checkpoint,
      release,
    };
  }

  private prepareServerDispatch(baseDraft: NodeDraft, epoch?: number): void {
    this.lastExpectedRevision = baseDraft.revision;
    this.saveAttempts += 1;
    this.notify();
    // subscribe() 回调可能同步触发 reset()，派发前必须立即同步校验纪元
    this.assertServerFresh(epoch);
  }

  private commitServerMutation(saved: NodeDraft, lease: ServerMutationLease, epoch?: number): void {
    this.assertServerFresh(epoch);
    this.serverApplySeq += 1;
    this.serverMutation = false;
    this.saving = false;
    this.assertServerFresh(epoch);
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
    if (this.reconcileServerSnapshot(saved, lease.baseDraft.references, lease.checkpoint)) {
      this.startDrain();
    }
    this.notify();
  }

  private exitServerMutation(lease: ServerMutationLease): void {
    this.serverMutation = false;
    lease.release();
  }

  private async drain(): Promise<void> {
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
            // 不可原地改写 pendingDraft，避免污染此前通过 getSnapshot() 发布的已缓存快照对象
            this.pendingDraft = {
              ...this.pendingDraft,
              revision: saved.revision,
              expected_revision: saved.revision,
            };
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
    this.advanceQueueEpoch();
    this.uploads.retireInFlight();
    const conflictResetEpoch = this.resetEpoch;
    const checkpoint = this.captureEditCheckpoint();
    // 在进入异步 load() 前快照读回基准引用列表，供三路合并识别读回期间本地新增或断开的连线
    const preConflictReferences = this.pendingDraft ? cloneDraft(this.pendingDraft).references : [];
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.confirmedReferenceEditSeq = this.referenceEditSeq;
    this.undoHistory.reset();
    this.invalidateSnapshot();
    // 冲突读回期间持有 conflictBarrier，阻止后台 drain() 用旧 revision 继续发送无效写请求
    const releaseConflict = this.conflictBarrier.enter();
    try {
      const latest = await this.dependencies.load(this.nodeID);
      if (this.disposed || this.resetEpoch !== conflictResetEpoch) {
        return false;
      }
      this.advanceQueueEpoch();
      this.uploads.retireInFlight();
      this.confirmedDraft = cloneDraft(latest);
      this.reconcileServerSnapshot(latest, preConflictReferences, checkpoint);
      this.invalidateSnapshot();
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

  private notify(): void {
    this.invalidateSnapshot();
    if (this.disposed) return;
    this.version += 1;
    this.dependencies.onChange();
    for (const listener of this.listeners) listener();
  }

  private coupledUndoEntry(coupledToken: string): DraftUndoEntry | undefined {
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

function mergePlannedDraft(
  strategy: DraftEditMergeStrategy,
  planned: NodeDraft,
  latest: NodeDraft,
): NodeDraft {
  const clonedPlanned = cloneDraft(planned);
  switch (strategy) {
    case "replace":
      // 异步推演往返期间可能并发输入提示词或由后台保存推进修订号，
      // 统一保留最新提示词与修订号以避免覆盖在途输入或触发虚假冲突
      return {
        ...clonedPlanned,
        revision: latest.revision,
        expected_revision: latest.expected_revision,
        prompt: latest.prompt,
      };
    case "input_mode_switch":
      // 输入模式切换只接管模式与可用性相关字段，保留并发修改的 params 与 param_stash
      return {
        ...cloneDraft(latest),
        provider_name: clonedPlanned.provider_name,
        provider_available: clonedPlanned.provider_available,
        model_available: clonedPlanned.model_available,
        ordered_image_mode: Boolean(clonedPlanned.ordered_image_mode),
        reference_admission: clonedPlanned.reference_admission,
        input_mode: clonedPlanned.input_mode,
        references: clonedPlanned.references,
        errors: clonedPlanned.errors,
        warnings: clonedPlanned.warnings,
      };
  }
}

function sameRefreshToken(left: DraftRefreshToken, right: DraftRefreshToken): boolean {
  return (
    left.localEditSeq === right.localEditSeq &&
    left.serverApplySeq === right.serverApplySeq &&
    left.resetEpoch === right.resetEpoch &&
    left.confirmedRevision === right.confirmedRevision
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "节点草稿保存失败";
}
