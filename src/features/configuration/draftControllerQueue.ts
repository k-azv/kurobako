import { cloneDraft } from "./draftHelpers";
import type { DraftSaveFailure } from "./draftControllerTypes";
import { staleUndoSkip } from "./draftControllerTypes";
import type { DraftSession } from "./draftSession";

export function beginPlanningOperation(state: DraftSession): number {
  // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
  const epoch = state.queueEpoch;
  state.pendingEditCount += 1;
  return epoch;
}

export function registerTrackedEdit<Value>(
  state: DraftSession,
  result: Promise<Value>,
): Promise<Value> {
  // 必须在完成入队与 pendingEdits 登记后再 notify()，防止订阅回调抢在当前任务之前插队入列
  state.pendingEdits.add(result);
  state.notify();
  return result;
}

export function finishTrackedEdit(state: DraftSession, result: Promise<unknown>): void {
  state.pendingEdits.delete(result);
  finishDraftWork(state);
}

export function isEpochStale(state: DraftSession, epoch?: number): boolean {
  return state.disposed || (epoch !== undefined && epoch !== state.queueEpoch);
}

// reset 与 dispose 同步推进队列纪元并中断旧信号；
// 异步回调恢复后必须在无 await 前校验纪元，确保过期编辑与服务端视图不会回写当前草稿
export function advanceQueueEpoch(state: DraftSession, reason: unknown = staleUndoSkip): void {
  state.queueEpoch += 1;
  state.epochAbort.abort(reason);
  state.epochAbort = new AbortController();
}

export async function retry(state: DraftSession): Promise<void> {
  const retryResetEpoch = state.resetEpoch;
  const priorEdits = [...state.pendingEdits];
  return enqueueOperation(state, async (epoch) => {
    if (isEpochStale(state, epoch) || state.resetEpoch !== retryResetEpoch) return;
    await rethrowFirstRejection(state, priorEdits, epoch);
    if (isEpochStale(state, epoch) || state.resetEpoch !== retryResetEpoch) return;
    if (state.failedSave) {
      await performRetry(state, epoch);
    }
    if (isEpochStale(state, epoch) || state.resetEpoch !== retryResetEpoch) return;
    if (state.undoHistory.failedUndo) {
      await state.performRetryUndo(epoch);
    }
  });
}

export async function performRetry(state: DraftSession, epoch?: number): Promise<void> {
  if (!state.failedSave || isEpochStale(state, epoch)) {
    return;
  }

  const retryResetEpoch = state.resetEpoch;
  state.failedSave = undefined;
  state.pendingCount = Math.max(1, state.pendingCount);
  state.notify();
  // 仅以 resetEpoch 校验外部生命周期重置，保留本轮重试内部冲突读回写入的 failedSave 与报错传播
  if (state.disposed || state.resetEpoch !== retryResetEpoch) {
    return;
  }
  await state.startDrain();
  if (state.disposed || state.resetEpoch !== retryResetEpoch) {
    return;
  }
  const failure = state.failedSave as DraftSaveFailure | undefined;
  if (failure) {
    throw new Error(failure.error);
  }
}

export async function discard(state: DraftSession): Promise<void> {
  if (state.disposed) return;
  state.resetEpoch += 1;
  advanceQueueEpoch(state);
  state.uploads.retireInFlight();
  const discardResetEpoch = state.resetEpoch;
  state.pendingCount = 0;
  state.failedSave = undefined;
  state.conflictNotice = "";
  state.rejectedRefreshToken = undefined;
  state.confirmedReferenceEditSeq = state.referenceEditSeq;
  state.undoHistory.reset();
  state.pendingDraft = state.confirmedDraft ? cloneDraft(state.confirmedDraft) : undefined;
  state.invalidateSnapshot();
  await state.uploads.cleanupUnretained(state.confirmedDraft);
  // cleanupUnretained() 等待期间若发生 reset()/dispose()，不得再由旧 discard(state) 推进 refreshEpoch
  if (state.disposed || state.resetEpoch !== discardResetEpoch) return;
  state.skippedRefresh = false;
  state.refreshEpoch += 1;
  state.notify();
}

export async function flush(state: DraftSession): Promise<void> {
  const conflictBefore = state.conflictEpoch;
  const flushResetEpoch = state.resetEpoch;
  const priorEdits = [...state.pendingEdits];
  return enqueueOperation(state, async (epoch) => {
    await rethrowFirstRejection(state, priorEdits, epoch);
    if (state.disposed || state.resetEpoch !== flushResetEpoch) return;
    state.undoHistory.throwIfFailed();
    await state.flushLocal(conflictBefore);
    if (state.disposed || state.resetEpoch !== flushResetEpoch) return;
    state.undoHistory.throwIfFailed();
  });
}

/**
 * 屏障释放期间后台保存或冲突读回可能重新激活另一道屏障，
 * 使用 while 复检直至冲突刷新与服务端写入均退出
 */
export async function waitForBackgroundBarriers(state: DraftSession): Promise<void> {
  while (state.conflictBarrier.isActive || state.serverMutationBarrier.isActive) {
    if (state.conflictBarrier.current) await state.conflictBarrier.current;
    if (state.serverMutationBarrier.current) {
      await state.serverMutationBarrier.current;
    }
  }
}

export async function rethrowFirstRejection(
  state: DraftSession,
  edits: Promise<unknown>[],
  epoch?: number,
): Promise<void> {
  if (edits.length === 0 || isEpochStale(state, epoch)) return;
  const results = await Promise.allSettled(edits);
  if (isEpochStale(state, epoch)) return;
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

export function enqueueOperation<Value>(
  state: DraftSession,
  work: (epoch: number) => Promise<Value>,
  options: { trackPlanning?: boolean; trackEdit?: boolean } = {},
): Promise<Value> {
  // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
  const epoch = state.queueEpoch;
  const trackPlanning = options.trackPlanning ?? false;
  if (trackPlanning) {
    state.pendingEditCount += 1;
  }
  const result = state.operationQueue.enqueue(async () => {
    try {
      await waitForBackgroundBarriers(state);
      return await work(epoch);
    } finally {
      if (options.trackEdit) {
        state.pendingEdits.delete(result);
      }
      if (trackPlanning) {
        finishDraftWork(state);
      }
    }
  });
  if (options.trackEdit) {
    state.pendingEdits.add(result);
  }
  // 必须在完成入队与 pendingEdits 登记后再 notify()，防止订阅回调抢在当前任务之前插队入列
  if (trackPlanning) {
    state.notify();
  }
  return result;
}

function finishDraftWork(state: DraftSession): void {
  state.pendingEditCount = Math.max(0, state.pendingEditCount - 1);
  if (state.pendingEditCount === 0 && state.skippedRefresh && state.canRefresh()) {
    state.skippedRefresh = false;
    state.refreshEpoch += 1;
  }
  state.notify();
}

function extractOutcomeError(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return undefined;
  }
  const error = (value as { error?: unknown }).error;
  return typeof error === "string" && error.length > 0 ? error : undefined;
}
