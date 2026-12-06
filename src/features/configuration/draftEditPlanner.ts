import type { NodeDraft } from "@/mygo";
import { cloneDraft, referencesDiffer } from "./draftHelpers";
import type { DraftEditMergeStrategy, DraftEditOptions } from "./draftControllerTypes";
import {
  beginPlanningOperation,
  finishTrackedEdit,
  isEpochStale,
  registerTrackedEdit,
  waitForBackgroundBarriers,
} from "./draftControllerQueue";
import type { DraftSession } from "./nodeDraftController";

export function enqueueDraftEdit(
  state: DraftSession,
  plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
  options: DraftEditOptions = {},
): Promise<NodeDraft | undefined> {
  if (state.disposed) return Promise.resolve(undefined);
  const epoch = beginPlanningOperation(state);
  const result = state.operationQueue.enqueue(async () => {
    try {
      return await runDraftEditLoop(state, epoch, plan, options);
    } finally {
      finishTrackedEdit(state, result);
    }
  });
  return registerTrackedEdit(state, result);
}

/**
 * 专为参考槽位编辑器提供的单步排空修改入口：将槽位身份映射作为返回值传回调用方，
 * 并在并行服务端写入或参考列表变化时按最新草稿重新规划
 */
export function applyReferenceSlotEdit<Meta>(
  state: DraftSession,
  plan: (base: NodeDraft) => Promise<{ draft: NodeDraft; meta: Meta } | undefined>,
  restoreNodeReferences = false,
): Promise<{ draft: NodeDraft; meta: Meta } | undefined> {
  if (state.disposed) return Promise.resolve(undefined);
  const epoch = beginPlanningOperation(state);
  const result = state.operationQueue.enqueue(async () => {
    try {
      return await runReferenceSlotEditLoop(state, epoch, plan, restoreNodeReferences);
    } finally {
      finishTrackedEdit(state, result);
    }
  });
  return registerTrackedEdit(state, result);
}

// 必须在无后续 await 的同步路径上调用，保证校验与 plan()/提交 之间不会被 reset() 插队
function captureEditAttempt(
  state: DraftSession,
  epoch: number,
): { base: NodeDraft; seqBefore: number; refSeqBefore: number } | undefined {
  if (isEpochStale(state, epoch)) return undefined;
  const base = state.effectiveDraft();
  if (!base) return undefined;
  return {
    base: cloneDraft(base),
    seqBefore: state.serverApplySeq,
    refSeqBefore: state.referenceEditSeq,
  };
}

function commitPlannedDraft(
  state: DraftSession,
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
  state.recordLocalEdit(latest, next, referencesEdited, options.restoreNodeReferences);
  return cloneDraft(next);
}

async function runDraftEditLoop(
  state: DraftSession,
  epoch: number,
  plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
  options: DraftEditOptions,
): Promise<NodeDraft | undefined> {
  const mergeStrategy = options.mergeStrategy ?? "replace";
  const restoreNodeReferences = options.restoreNodeReferences ?? false;
  while (true) {
    await waitForBackgroundBarriers(state);
    const attempt = captureEditAttempt(state, epoch);
    if (!attempt) return undefined;
    if (options.accepts && !options.accepts(attempt.base)) {
      return undefined;
    }
    let planned: NodeDraft;
    try {
      planned = await plan(attempt.base);
    } catch (cause) {
      await waitForBackgroundBarriers(state);
      if (isEpochStale(state, epoch)) return undefined;
      throw cause;
    }
    await waitForBackgroundBarriers(state);
    // 以下纪元复核、serverApplySeq 校验到 commitPlannedDraft 全程同步无 await，覆盖从推演恢复到写入待保存草稿的全过程，
    // 防止微任务 reset() 插队污染重置后状态。serverApplySeq 仅在服务端提交后递增；未发生服务端提交时，
    // 由 mergePlannedDraft 按策略合入本地并发变更（replace 保留最新提示词与修订号，input_mode_switch 额外保留最新 params 与 param_stash）
    if (isEpochStale(state, epoch)) return undefined;
    if (state.serverApplySeq !== attempt.seqBefore) {
      continue;
    }
    const latest = state.effectiveDraft();
    if (!latest) return undefined;
    if (options.accepts && !options.accepts(cloneDraft(latest))) {
      return undefined;
    }
    return commitPlannedDraft(state, latest, planned, {
      mergeStrategy,
      alwaysMarkReferencesEdited: false,
      restoreNodeReferences,
    });
  }
}

async function runReferenceSlotEditLoop<Meta>(
  state: DraftSession,
  epoch: number,
  plan: (base: NodeDraft) => Promise<{ draft: NodeDraft; meta: Meta } | undefined>,
  restoreNodeReferences: boolean,
): Promise<{ draft: NodeDraft; meta: Meta } | undefined> {
  while (true) {
    await waitForBackgroundBarriers(state);
    const attempt = captureEditAttempt(state, epoch);
    if (!attempt) return undefined;
    let planned: { draft: NodeDraft; meta: Meta } | undefined;
    try {
      planned = await plan(attempt.base);
    } catch (cause) {
      await waitForBackgroundBarriers(state);
      if (isEpochStale(state, epoch)) return undefined;
      throw cause;
    }
    await waitForBackgroundBarriers(state);
    // 以下纪元复核、序号校验到 commitPlannedDraft 全程同步无 await，覆盖从推演恢复到写入槽位变更的全过程：
    // serverApplySeq（服务端写入）或 referenceEditSeq（本地增删改槽位及连线）任一推进都可能使槽位下标失效，必须重算
    if (isEpochStale(state, epoch)) return undefined;
    if (
      state.serverApplySeq !== attempt.seqBefore ||
      state.referenceEditSeq !== attempt.refSeqBefore
    ) {
      continue;
    }
    const latest = state.effectiveDraft();
    if (!latest || !planned) return undefined;
    const committed = commitPlannedDraft(state, latest, planned.draft, {
      mergeStrategy: "replace",
      alwaysMarkReferencesEdited: true,
      restoreNodeReferences,
    });
    return { draft: committed, meta: planned.meta };
  }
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
