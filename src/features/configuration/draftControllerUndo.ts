import type { NodeDraft } from "@/mygo";
import { cloneDraft, mergeUndoReferences, referencesDiffer } from "./draftHelpers";
import { type DraftUndoEntry } from "./draftUndoHistory";
import {
  coupledUndoSkip,
  staleUndoSkip,
  errorMessage,
  DraftPreviewChangedError,
} from "./draftControllerTypes";
import {
  enqueueOperation,
  isEpochStale,
  rethrowFirstRejection,
  waitForBackgroundBarriers,
} from "./draftControllerQueue";
import {
  applyLoadedDraft,
  assertServerFresh,
  commitServerMutation,
  enterServerMutation,
  exitServerMutation,
  flushLocal,
  handleServerDraftError,
  prepareServerDispatch,
} from "./draftPersistence";
import type { DraftSession } from "./nodeDraftController";

export async function performRetryUndo(state: DraftSession, epoch: number): Promise<void> {
  const failed = state.undoHistory.failedUndo;
  if (!failed || isEpochStale(state, epoch)) return;
  const retryResetEpoch = state.resetEpoch;
  if (failed.coupledToken) {
    const result = await performCoupledUndo(state, failed.coupledToken, epoch);
    if (state.disposed || state.resetEpoch !== retryResetEpoch) return;
    if (result.error) {
      throw new Error(result.error);
    }
    if (
      !isEpochStale(state, epoch) &&
      result.skippedDueToIndependentEdit &&
      state.undoHistory.clearFailure()
    ) {
      state.notify();
    }
    return;
  }
  const top = state.undoHistory.top();
  if (!top || top.id !== failed.entryID || !top.fromServerApply) {
    if (state.undoHistory.clearFailure()) state.notify();
    return;
  }
  const result = await performServerUndo(state, top, epoch);
  if (state.disposed || state.resetEpoch !== retryResetEpoch) return;
  if (result.error) {
    throw new Error(result.error);
  }
}

export function applyVersionConfig(
  state: DraftSession,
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
  state.clearPromptDebounce();
  // 在入队瞬间捕获 queueEpoch，确保 reset/discard/dispose 后排队中的旧操作自动失效
  const epoch = state.queueEpoch;
  const priorEdits = [...state.pendingEdits];
  return state.operationQueue.enqueue(async () => {
    await waitForBackgroundBarriers(state);
    assertServerFresh(state, epoch);
    await rethrowFirstRejection(state, priorEdits, epoch);
    await flushLocal(state, state.conflictEpoch, epoch);
    assertServerFresh(state, epoch);
    if (!state.confirmedDraft) {
      applyLoadedDraft(state, await state.dependencies.load(state.nodeID), epoch);
    }
    if (
      options.expectedRevision !== undefined &&
      state.confirmedDraft?.revision !== options.expectedRevision
    ) {
      throw new DraftPreviewChangedError();
    }
    state.undoHistory.invalidateCoupledLink();
    // 读取 baseDraft、捕获 checkpoint、进入屏障到派发服务端写入全程同步无 await，
    // 防止微任务 editDraft()/reset() 插入造成旧修订并发保存或吞掉并发输入
    const lease = enterServerMutation(state, epoch);
    let result: { draft: NodeDraft; notice: string };
    try {
      prepareServerDispatch(state, lease.baseDraft, epoch);
      result = await execute(lease.baseDraft.revision, cloneDraft(lease.baseDraft));
      commitServerMutation(state, result.draft, lease, epoch);
    } catch (cause) {
      return await handleServerDraftError(state, cause, epoch);
    } finally {
      exitServerMutation(state, lease);
    }
    if (isEpochStale(state, epoch)) {
      throw staleUndoSkip;
    }
    let coupledTracked = false;
    if (state.localEditSeq === lease.checkpoint.localEditSeq) {
      state.undoHistory.pushServerApply({
        draft: lease.baseDraft,
        coupledToken: options.coupledToken,
        appliedRevision: result.draft.revision,
        editSeqAtApply: lease.checkpoint.localEditSeq,
      });
      coupledTracked = true;
    }
    state.undoHistory.setApplyNotice(result.notice);
    state.notify();
    return {
      draft: cloneDraft(result.draft),
      appliedRevision: result.draft.revision,
      notice: result.notice,
      coupledTracked,
    };
  });
}

export function undoDockEdit(state: DraftSession): Promise<{ undone: boolean; error?: string }> {
  if (state.disposed) return Promise.resolve({ undone: false });
  state.clearPromptDebounce();
  const priorEdits = [...state.pendingEdits];
  return enqueueOperation(
    state,
    async (epoch) => {
      // 先检查入队时已在途的前序推演/撤销结果，失败时中止本次撤销并保留当前草稿与撤销栈
      await rethrowFirstRejection(state, priorEdits, epoch);
      await waitForBackgroundBarriers(state);
      if (isEpochStale(state, epoch)) return { undone: false };
      const entry = state.undoHistory.top();
      if (!entry) return { undone: false };
      if (entry.fromServerApply) {
        return performServerUndo(state, entry, epoch);
      }
      return performLocalUndo(state, entry, epoch);
    },
    { trackPlanning: true, trackEdit: true },
  );
}

function saveUndoEntry(
  state: DraftSession,
  expectedRevision: number,
  baseDraft: NodeDraft,
  entry: DraftUndoEntry,
): Promise<NodeDraft> {
  const references = mergeUndoReferences(
    entry.draft.references,
    baseDraft.references,
    entry.restoreNodeReferences,
  );
  return state.dependencies.save(state.nodeID, {
    ...cloneDraft(entry.draft),
    expected_revision: expectedRevision,
    references,
  });
}

async function commitServerUndoMutation(
  state: DraftSession,
  entry: DraftUndoEntry,
  epoch: number,
): Promise<NodeDraft> {
  assertServerFresh(state, epoch);
  await flushLocal(state, state.conflictEpoch, epoch);
  assertServerFresh(state, epoch);
  if (!state.confirmedDraft) {
    applyLoadedDraft(state, await state.dependencies.load(state.nodeID), epoch);
  }
  // 同步捕获基准与编辑序号并立即派发保存，防止微任务插入竞争旧修订
  const lease = enterServerMutation(state, epoch);
  try {
    prepareServerDispatch(state, lease.baseDraft, epoch);
    if (state.undoHistory.top()?.id !== entry.id) {
      throw staleUndoSkip;
    }
    const saved = await saveUndoEntry(state, lease.baseDraft.revision, lease.baseDraft, entry);
    commitServerMutation(state, saved, lease, epoch);
    return saved;
  } catch (cause) {
    return await handleServerDraftError(state, cause, epoch);
  } finally {
    exitServerMutation(state, lease);
  }
}

async function performServerUndo(
  state: DraftSession,
  entry: DraftUndoEntry,
  epoch: number,
): Promise<{ undone: boolean; error?: string }> {
  // 进入新一轮版本撤销尝试时先清除上次撤销错误；仅状态实际变更时才失效快照缓存，避免无失败时破坏引用稳定性
  if (state.undoHistory.clearFailure()) {
    state.invalidateSnapshot();
  }
  try {
    await commitServerUndoMutation(state, entry, epoch);
  } catch (cause) {
    if (cause === staleUndoSkip) return { undone: false };
    const error = errorMessage(cause);
    if (state.undoHistory.recordFailure(entry.id, error)) {
      state.notify();
    }
    return { undone: false, error };
  }
  if (isEpochStale(state, epoch)) return { undone: false };
  state.undoHistory.clearFailure();
  state.undoHistory.popIfTop(entry.id);
  state.undoHistory.clearApplyNotice();
  state.notify();
  return { undone: true };
}

async function performLocalUndo(
  state: DraftSession,
  entry: DraftUndoEntry,
  epoch: number,
): Promise<{ undone: boolean; error?: string }> {
  while (true) {
    await waitForBackgroundBarriers(state);
    if (isEpochStale(state, epoch)) return { undone: false };
    const currentEntry = state.undoHistory.top();
    if (currentEntry?.id !== entry.id) {
      return { undone: false };
    }
    const seqBefore = state.serverApplySeq;
    const live = state.effectiveDraft();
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
      refreshed = await state.dependencies.refreshView(state.nodeID, cloneDraft(mergedDraft));
    } catch (cause) {
      await waitForBackgroundBarriers(state);
      if (isEpochStale(state, epoch)) return { undone: false };
      return {
        undone: false,
        error: errorMessage(cause),
      };
    }
    await waitForBackgroundBarriers(state);
    if (isEpochStale(state, epoch)) return { undone: false };
    if (state.serverApplySeq !== seqBefore) continue;
    if (!state.undoHistory.popIfTop(currentEntry.id)) {
      return { undone: false };
    }
    const latest = state.effectiveDraft();
    if (!latest) {
      state.invalidateSnapshot();
      return { undone: false };
    }
    const latestReferences = latest.references;
    const nextDraft = {
      ...cloneDraft(refreshed),
      revision: latest.revision,
      expected_revision: latest.expected_revision,
      prompt: latest.prompt,
    };
    state.editDraft(
      nextDraft,
      currentEntry.restoreNodeReferences ||
        referencesDiffer(latestReferences, nextDraft.references),
    );
    return { undone: true };
  }
}

export function tryUndoCoupledApply(
  state: DraftSession,
  coupledToken: string,
): Promise<{
  reverted: boolean;
  skippedDueToIndependentEdit: boolean;
  error?: string;
}> {
  if (state.disposed) {
    return Promise.resolve({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  }

  state.clearPromptDebounce();
  const priorEdits = [...state.pendingEdits];
  return enqueueOperation(
    state,
    async (epoch) => {
      // 先检查入队时已在途的前序编辑结果，避免推演失败后仍回退前序历史状态
      await rethrowFirstRejection(state, priorEdits, epoch);
      return performCoupledUndo(state, coupledToken, epoch);
    },
    { trackEdit: true },
  );
}

async function commitCoupledUndoMutation(
  state: DraftSession,
  coupledToken: string,
  epoch: number,
  resolved: { entry?: DraftUndoEntry },
): Promise<NodeDraft> {
  assertServerFresh(state, epoch);
  if (!state.confirmedDraft) {
    applyLoadedDraft(state, await state.dependencies.load(state.nodeID), epoch);
  }
  // 同步捕获基准与编辑序号并立即派发保存，防止微任务插入竞争旧修订
  const lease = enterServerMutation(state, epoch);
  try {
    prepareServerDispatch(state, lease.baseDraft, epoch);
    const entry = coupledUndoEntry(state, coupledToken);
    if (!entry) throw coupledUndoSkip;
    resolved.entry = entry;
    const saved = await saveUndoEntry(state, lease.baseDraft.revision, lease.baseDraft, entry);
    commitServerMutation(state, saved, lease, epoch);
    return saved;
  } catch (cause) {
    return await handleServerDraftError(state, cause, epoch);
  } finally {
    exitServerMutation(state, lease);
  }
}

async function performCoupledUndo(
  state: DraftSession,
  coupledToken: string,
  epoch: number,
): Promise<{
  reverted: boolean;
  skippedDueToIndependentEdit: boolean;
  error?: string;
}> {
  const targetEntry = coupledUndoEntry(state, coupledToken);
  if (isEpochStale(state, epoch) || !targetEntry) {
    return {
      reverted: false,
      skippedDueToIndependentEdit: true,
    };
  }
  if (state.undoHistory.clearFailure()) {
    state.invalidateSnapshot();
  }
  const resolved: { entry?: DraftUndoEntry } = {};
  let savedDraft: NodeDraft | undefined;
  try {
    savedDraft = await commitCoupledUndoMutation(state, coupledToken, epoch, resolved);
  } catch (cause) {
    if (cause === coupledUndoSkip || cause === staleUndoSkip) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    const error = errorMessage(cause);
    const failedID = resolved.entry?.id ?? targetEntry.id;
    if (state.undoHistory.recordFailure(failedID, error, coupledToken)) {
      state.notify();
    }
    return {
      reverted: false,
      skippedDueToIndependentEdit: false,
      error,
    };
  }
  if (isEpochStale(state, epoch)) {
    return {
      reverted: false,
      skippedDueToIndependentEdit: true,
    };
  }
  state.undoHistory.clearFailure();
  if (resolved.entry) {
    state.undoHistory.popIfTop(resolved.entry.id);
  }
  if (savedDraft) {
    state.undoHistory.relinkPreviousCoupled(savedDraft.revision, state.localEditSeq);
  } else {
    state.undoHistory.invalidateCoupledLink();
  }
  state.undoHistory.clearApplyNotice();
  state.notify();
  return {
    reverted: true,
    skippedDueToIndependentEdit: false,
  };
}

function coupledUndoEntry(state: DraftSession, coupledToken: string): DraftUndoEntry | undefined {
  return state.undoHistory.resolveCoupledEntry({
    coupledToken,
    localEditSeq: state.localEditSeq,
    confirmedRevision: state.confirmedDraft?.revision,
    hasFailedSave: Boolean(state.failedSave),
    pendingCount: state.pendingCount,
  });
}
