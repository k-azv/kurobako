import type { NodeDraft, ReferenceSlot } from "@/mygo";
import { cloneDraft, mergeConcurrentDraft } from "./draftHelpers";
import { isRevisionConflict } from "@/lib/errorMessages";
import type { EditCheckpoint, ServerMutationLease } from "./draftControllerTypes";
import { coupledUndoSkip, staleUndoSkip, errorMessage } from "./draftControllerTypes";
import {
  advanceQueueEpoch,
  enqueueOperation,
  isEpochStale,
  rethrowFirstRejection,
  waitForBackgroundBarriers,
} from "./draftControllerQueue";
import type { DraftSession } from "./nodeDraftController";

export async function performRetry(state: DraftSession, epoch?: number): Promise<void> {
  if (!state.failedSave || isEpochStale(state, epoch)) {
    return;
  }

  const retryResetEpoch = state.resetEpoch;
  state.clearPromptDebounce();
  state.failedSave = undefined;
  state.pendingCount = Math.max(1, state.pendingCount);
  state.notify();
  // 仅以 resetEpoch 校验外部生命周期重置，保留本轮重试内部冲突读回写入的 failedSave 与报错传播
  if (state.disposed || state.resetEpoch !== retryResetEpoch) {
    return;
  }
  await startDrain(state);
  if (state.disposed || state.resetEpoch !== retryResetEpoch) {
    return;
  }
  const failure = state.snapshot.failedSave;
  if (failure) {
    throw new Error(failure.error);
  }
}

export async function discard(state: DraftSession): Promise<void> {
  if (state.disposed) return;
  state.clearPromptDebounce();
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
  state.clearPromptDebounce();
  const conflictBefore = state.conflictEpoch;
  const flushResetEpoch = state.resetEpoch;
  const priorEdits = [...state.pendingEdits];
  return enqueueOperation(state, async (epoch) => {
    await rethrowFirstRejection(state, priorEdits, epoch);
    if (state.disposed || state.resetEpoch !== flushResetEpoch) return;
    state.undoHistory.throwIfFailed();
    await flushLocal(state, conflictBefore);
    if (state.disposed || state.resetEpoch !== flushResetEpoch) return;
    state.undoHistory.throwIfFailed();
  });
}

export async function flushLocal(
  state: DraftSession,
  conflictBefore = state.conflictEpoch,
  epoch?: number,
): Promise<void> {
  state.clearPromptDebounce();
  const flushResetEpoch = state.resetEpoch;
  const checkActive = (): boolean => {
    if (state.disposed || state.resetEpoch !== flushResetEpoch) {
      if (epoch !== undefined && isEpochStale(state, epoch)) throw staleUndoSkip;
      return false;
    }
    if (state.conflictEpoch !== conflictBefore) {
      if (state.failedSave) throw new Error(state.failedSave.error);
      throw new Error(state.conflictNotice || "检测到草稿版本冲突，已刷新为最新保存版本");
    }
    if (epoch !== undefined && isEpochStale(state, epoch)) throw staleUndoSkip;
    return true;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!checkActive()) return;
    await state.activeDrain;
    if (!checkActive()) return;
    if (state.failedSave) {
      await performRetry(state, epoch);
    }
    if (!checkActive()) return;
    if (!state.failedSave && state.pendingCount === 0 && !state.saving) {
      return;
    }
    await startDrain(state);
  }
  if (!checkActive()) return;
  if (state.failedSave) throw new Error(state.failedSave.error);
  if (state.pendingCount > 0 || state.saving) {
    throw new Error("节点草稿仍有未保存的变更");
  }
}

export function applyServerDraft(
  state: DraftSession,
  execute: (
    expectedRevision: number,
    baseDraft: NodeDraft,
    signal: AbortSignal,
  ) => Promise<NodeDraft>,
): Promise<NodeDraft> {
  state.clearPromptDebounce();
  // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
  const epoch = state.queueEpoch;
  const signal = state.epochAbort.signal;
  const priorEdits = [...state.pendingEdits];
  return state.operationQueue.enqueue(async () => {
    await waitForBackgroundBarriers(state);
    assertServerFresh(state, epoch);
    await rethrowFirstRejection(state, priorEdits, epoch);
    await flushLocal(state, state.conflictEpoch, epoch);
    assertServerFresh(state, epoch);
    // 仅在轮到当前任务且前置本地变更已排空后才清除关联撤销标记，避免后发入队抢先失效先发撤销
    state.undoHistory.invalidateCoupledLink();
    if (!state.confirmedDraft) {
      applyLoadedDraft(state, await state.dependencies.load(state.nodeID), epoch);
    }
    // 读取 baseDraft、捕获 checkpoint、进入屏障到派发服务端写入全程同步无 await，
    // 防止微任务 editDraft()/reset() 插入造成旧修订并发保存或吞掉并发输入
    const lease = enterServerMutation(state, epoch);
    try {
      prepareServerDispatch(state, lease.baseDraft, epoch);
      const saved = await execute(lease.baseDraft.revision, cloneDraft(lease.baseDraft), signal);
      commitServerMutation(state, saved, lease, epoch);
      return saved;
    } catch (cause) {
      return await handleServerDraftError(state, cause, epoch);
    } finally {
      exitServerMutation(state, lease);
    }
  });
}

export function startDrain(state: DraftSession): Promise<void> {
  state.clearPromptDebounce();
  // 冲突读回与服务端写入期间禁止启动后台保存，避免基于过期 revision 重复派发
  if (state.conflictBarrier.isActive) {
    return state.conflictBarrier.current ?? Promise.resolve();
  }
  if (state.serverMutation) {
    return state.serverMutationBarrier.current ?? Promise.resolve();
  }
  if (state.activeDrain || state.disposed) return state.activeDrain ?? Promise.resolve();
  state.activeDrain = drain(state).finally(() => {
    state.activeDrain = null;
    if (
      !state.disposed &&
      !state.failedSave &&
      state.pendingCount > 0 &&
      !state.hasPendingDebounce()
    ) {
      void startDrain(state);
    }
  });
  return state.activeDrain;
}

export function assertServerFresh(state: DraftSession, epoch?: number): void {
  if (state.disposed) throw new Error("节点草稿已释放");
  if (isEpochStale(state, epoch)) throw staleUndoSkip;
}

function resumeDrainIfNeeded(state: DraftSession): void {
  if (
    !state.disposed &&
    !state.failedSave &&
    state.pendingCount > 0 &&
    !state.hasPendingDebounce()
  ) {
    void startDrain(state);
  }
}

function captureEditCheckpoint(state: DraftSession): EditCheckpoint {
  return {
    localEditSeq: state.localEditSeq,
    promptEditSeq: state.promptEditSeq,
    referenceEditSeq: state.referenceEditSeq,
  };
}

function reconcileServerSnapshot(
  state: DraftSession,
  serverDraft: NodeDraft,
  baseReferences: ReferenceSlot[],
  checkpoint: EditCheckpoint,
): boolean {
  const promptEdited = state.promptEditSeq !== checkpoint.promptEditSeq;
  const refsEdited = state.referenceEditSeq !== checkpoint.referenceEditSeq;
  if (
    state.localEditSeq === checkpoint.localEditSeq ||
    !state.pendingDraft ||
    (!promptEdited && !refsEdited)
  ) {
    state.pendingDraft = cloneDraft(serverDraft);
    state.pendingCount = 0;
    state.confirmedReferenceEditSeq = state.referenceEditSeq;
    return false;
  }
  // 服务端请求或冲突读回在途期间仅按实际增删的提示词与节点连线增量合并，
  // 避免未改提示词的纯连线操作覆盖服务端提示词
  state.pendingDraft = mergeConcurrentDraft(serverDraft, baseReferences, state.pendingDraft, {
    promptEdited,
    referencesEdited: refsEdited,
  });
  if (!refsEdited) {
    state.confirmedReferenceEditSeq = state.referenceEditSeq;
  }
  state.pendingCount = Math.max(1, state.pendingCount);
  return true;
}

export async function handleServerDraftError(
  state: DraftSession,
  cause: unknown,
  epoch?: number,
): Promise<never> {
  const error = errorMessage(cause);
  state.serverMutation = false;
  state.saving = false;
  if (cause === coupledUndoSkip || cause === staleUndoSkip || isEpochStale(state, epoch)) {
    state.notify();
    resumeDrainIfNeeded(state);
    if (state.disposed) throw new Error("节点草稿已释放");
    throw cause === coupledUndoSkip ? cause : staleUndoSkip;
  }
  if (isRevisionConflict(error)) {
    const applied = await handleConflict(state, error);
    state.notify();
    if (!applied) {
      resumeDrainIfNeeded(state);
      if (state.disposed) throw new Error("节点草稿已释放");
      throw staleUndoSkip;
    }
    throw new Error(
      state.failedSave?.error ??
        (state.conflictNotice || "检测到草稿版本冲突，已刷新为最新保存版本"),
    );
  }
  if (state.skippedRefresh && state.pendingCount === 0) {
    state.skippedRefresh = false;
    state.refreshEpoch += 1;
  }
  state.notify();
  resumeDrainIfNeeded(state);
  throw cause;
}

export function applyLoadedDraft(state: DraftSession, loaded: NodeDraft, epoch?: number): void {
  assertServerFresh(state, epoch);
  state.confirmedDraft = cloneDraft(loaded);
  state.pendingDraft = cloneDraft(loaded);
  state.pendingCount = 0;
  state.confirmedReferenceEditSeq = state.referenceEditSeq;
  state.failedSave = undefined;
  state.lastExpectedRevision = loaded.revision;
  state.notify();
}

export function enterServerMutation(state: DraftSession, epoch?: number): ServerMutationLease {
  assertServerFresh(state, epoch);
  const baseDraft = state.effectiveDraft();
  if (!baseDraft) throw new Error("节点草稿尚未加载");
  const checkpoint = captureEditCheckpoint(state);
  // serverMutationBarrier 由调用方的 try/finally 独占释放，保证队列内任务与服务端写入互斥
  const release = state.serverMutationBarrier.enter();
  state.serverMutation = true;
  state.saving = true;
  state.notify();
  return {
    baseDraft: cloneDraft(baseDraft),
    checkpoint,
    release,
  };
}

export function prepareServerDispatch(
  state: DraftSession,
  baseDraft: NodeDraft,
  epoch?: number,
): void {
  state.lastExpectedRevision = baseDraft.revision;
  state.saveAttempts += 1;
  state.notify();
  // subscribe() 回调可能同步触发 reset()，派发前必须立即同步校验纪元
  assertServerFresh(state, epoch);
}

export function commitServerMutation(
  state: DraftSession,
  saved: NodeDraft,
  lease: ServerMutationLease,
  epoch?: number,
): void {
  assertServerFresh(state, epoch);
  state.serverApplySeq += 1;
  state.serverMutation = false;
  state.saving = false;
  assertServerFresh(state, epoch);
  state.confirmedDraft = cloneDraft(saved);
  state.failedSave = undefined;
  state.undoHistory.clearFailure();
  state.conflictNotice = "";
  state.promptEpoch += 1;
  if (state.skippedRefresh) {
    state.skippedRefresh = false;
    state.refreshEpoch += 1;
  }
  state.uploads.releaseConfirmed(saved);
  if (
    reconcileServerSnapshot(state, saved, lease.baseDraft.references, lease.checkpoint) &&
    !state.hasPendingDebounce()
  ) {
    void startDrain(state);
  }
  state.notify();
}

export function exitServerMutation(state: DraftSession, lease: ServerMutationLease): void {
  state.serverMutation = false;
  lease.release();
}

async function drain(state: DraftSession): Promise<void> {
  if (state.saving || state.failedSave || state.disposed) return;
  if (!state.pendingDraft || state.pendingCount <= 0) return;
  state.saving = true;
  try {
    while (
      !state.disposed &&
      !state.failedSave &&
      state.pendingDraft &&
      state.pendingCount > 0 &&
      !state.hasPendingDebounce()
    ) {
      const epoch = state.queueEpoch;
      const editSeq = state.localEditSeq;
      const base = state.confirmedDraft;
      const request = cloneDraft(state.pendingDraft);
      request.expected_revision = base?.revision ?? 0;
      if (base && !state.hasPendingReferenceEdit) {
        request.references = cloneDraft(base).references;
      }
      let saved: NodeDraft;
      try {
        state.saveAttempts += 1;
        state.lastExpectedRevision = request.expected_revision;
        state.notify();
        // subscribe() 回调可能同步触发 reset()，发请求前必须再次复核纪元
        if (epoch !== state.queueEpoch || state.disposed) return;
        saved = await state.dependencies.save(state.nodeID, request);
      } catch (cause) {
        if (epoch !== state.queueEpoch || state.disposed) return;
        const error = errorMessage(cause);
        if (isRevisionConflict(error)) {
          await handleConflict(state, error);
          return;
        }
        state.failedSave = { error };
        return;
      }
      if (epoch !== state.queueEpoch || state.disposed) return;
      state.confirmedDraft = cloneDraft(saved);
      state.uploads.releaseConfirmed(saved);
      if (editSeq === state.localEditSeq) {
        state.pendingDraft = cloneDraft(saved);
        state.pendingCount = 0;
        state.confirmedReferenceEditSeq = state.referenceEditSeq;
      } else {
        state.pendingCount = Math.max(0, state.pendingCount - 1);
        if (state.pendingDraft) {
          // 不可原地改写 pendingDraft，避免污染此前通过 getSnapshot() 发布的已缓存快照对象
          state.pendingDraft = {
            ...state.pendingDraft,
            revision: saved.revision,
            expected_revision: saved.revision,
          };
        }
      }
      state.failedSave = undefined;
      if (state.skippedRefresh) {
        state.skippedRefresh = false;
        state.refreshEpoch += 1;
      }
      // 若后续仍有待排空变更则先广播当前进度；否则交由 finally 合并 saving=false 一次通知
      if (state.pendingCount > 0 && !state.hasPendingDebounce()) {
        state.notify();
      }
    }
  } finally {
    state.saving = false;
    state.notify();
  }
}

async function handleConflict(state: DraftSession, error: string): Promise<boolean> {
  state.clearPromptDebounce();
  state.conflictEpoch += 1;
  advanceQueueEpoch(state);
  state.uploads.retireInFlight();
  const conflictResetEpoch = state.resetEpoch;
  const checkpoint = captureEditCheckpoint(state);
  // 在进入异步 load() 前快照读回基准引用列表，供三路合并识别读回期间本地新增或断开的连线
  const preConflictReferences = state.pendingDraft ? cloneDraft(state.pendingDraft).references : [];
  state.pendingCount = 0;
  state.failedSave = undefined;
  state.confirmedReferenceEditSeq = state.referenceEditSeq;
  state.undoHistory.reset();
  state.invalidateSnapshot();
  // 冲突读回期间持有 conflictBarrier，阻止后台 drain(state) 用旧 revision 继续发送无效写请求
  const releaseConflict = state.conflictBarrier.enter();
  try {
    const latest = await state.dependencies.load(state.nodeID);
    if (state.disposed || state.resetEpoch !== conflictResetEpoch) {
      return false;
    }
    advanceQueueEpoch(state);
    state.uploads.retireInFlight();
    state.confirmedDraft = cloneDraft(latest);
    reconcileServerSnapshot(state, latest, preConflictReferences, checkpoint);
    state.invalidateSnapshot();
    await state.uploads.cleanupUnretained(latest);
    // cleanupUnretained() 等待期间若发生 reset()/discard()，不得再发布旧冲突通知或推进 refreshEpoch
    if (state.disposed || state.resetEpoch !== conflictResetEpoch) {
      return false;
    }
    state.conflictNotice = "检测到草稿版本冲突，已刷新为最新保存版本";
    state.skippedRefresh = false;
    state.refreshEpoch += 1;
    state.notify();
    return true;
  } catch (cause) {
    if (state.disposed || state.resetEpoch !== conflictResetEpoch) {
      return false;
    }
    if (state.pendingDraft) {
      state.failedSave = {
        error: `${error}: ${errorMessage(cause)}`,
      };
    } else {
      state.conflictNotice = `${error}: ${errorMessage(cause)}`;
    }
    state.notify();
    return true;
  } finally {
    releaseConflict();
    resumeDrainIfNeeded(state);
  }
}
