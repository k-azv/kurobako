import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import {
  CanvasVersionCoordinator,
  type CanvasVersionCoordinatorDependencies,
  type VersionDraftController,
} from "@/features/canvas/canvasVersionCoordinator";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import type {
  DraftOverwritePreview,
  DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftApplyNotice";
import type { ApplyVersionConfigResult, Node, NodeDraft, NodeVersion } from "@/mygo";

export const taskLockedContentMessage = "节点存在未结束的生成任务，暂时无法修改内容";

export function nodeDraft(revision = 1, prompt = "initial"): NodeDraft {
  return {
    revision,
    expected_revision: revision,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt,
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}

export function nodeValue(overrides: Partial<Node> = {}): Node {
  return {
    node_references: [],
    draft_assets: [],
    id: "node",
    project_id: "project",
    type: "image",
    type_locked: false,
    current_asset_id: "",
    selected_version_id: "",
    next_version_number: 3,
    version_count: 2,
    text_body: "",
    ...overrides,
  };
}

export function versionValue(id: string): NodeVersion {
  return {
    id,
    project_id: "project",
    node_id: "node",
    task_id: `task-${id}`,
    version_number: 1,
    output_asset_id: `asset-${id}`,
    created_at: 0,
    selected: false,
  };
}

export function applyResult(
  draft: NodeDraft,
  overrides: Partial<ApplyVersionConfigResult> = {},
): ApplyVersionConfigResult {
  return {
    draft,
    skipped_removed_count: 0,
    skipped_removed_names: [],
    skipped_unwired_text_count: 0,
    skipped_unwired_text_names: [],
    ...overrides,
  };
}

export function overwritePreview(_draftRevision: number): DraftOverwritePreview {
  return {
    sourceLabel: "版本 V2",
    beforeModel: {
      providerID: "provider",
      providerLabel: "服务商",
      modelID: "model",
      modelLabel: "模型",
      inputMode: "text-to-video",
      inputModeLabel: "文生视频",
    },
    afterModel: {
      providerID: "provider",
      providerLabel: "服务商",
      modelID: "model",
      modelLabel: "模型",
      inputMode: "text-to-video",
      inputModeLabel: "文生视频",
    },
    modelChanged: false,
    promptBefore: "当前提示词",
    promptAfter: "版本提示词",
    promptChanged: true,
    changedParameterKeys: [],
    preservedWireCount: 0,
    replaced: [],
    added: [],
    skipped: [],
  };
}

export class TestVersionDraftController implements VersionDraftController {
  snapshot: { failedUndoError?: string } = {};
  applyCalls: Array<{
    expectedRevision: number;
    notice: string;
    options?: { coupledToken?: string; expectedRevision?: number };
  }> = [];
  undoTokens: string[] = [];
  executeRevision = 9;
  applyFailure: unknown;
  undoFailure: unknown;
  trackCoupled = true;
  respectExpectedRevision = false;
  undoResult: {
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  } = {
    reverted: true,
    skippedDueToIndependentEdit: false,
  };

  async applyVersionConfig(
    execute: (expectedRevision: number) => Promise<{ draft: NodeDraft; notice: string }>,
    options?: { coupledToken?: string; expectedRevision?: number },
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }> {
    if (
      this.respectExpectedRevision &&
      options?.expectedRevision !== undefined &&
      options.expectedRevision !== this.executeRevision
    ) {
      throw new DraftPreviewChangedError();
    }
    if (this.applyFailure) throw this.applyFailure;
    const applied = await execute(this.executeRevision);
    this.applyCalls.push({
      expectedRevision: this.executeRevision,
      notice: applied.notice,
      options,
    });
    return {
      draft: applied.draft,
      appliedRevision: applied.draft.revision,
      notice: applied.notice,
      coupledTracked: this.trackCoupled && Boolean(options?.coupledToken),
    };
  }

  async tryUndoCoupledApply(coupledToken: string): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    this.undoTokens.push(coupledToken);
    if (this.undoFailure) throw this.undoFailure;
    return this.undoResult;
  }
}

interface HarnessOptions {
  node?: Partial<Node>;
  controller?: VersionDraftController;
  initialApplyResult?: ApplyVersionConfigResult;
  initialVersions?: NodeVersion[];
  initialDeleteVersions?: NodeVersion[];
  previewVersionConfig?: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  confirmDraftOverwrite?: (preview: DraftOverwritePreview) => Promise<boolean>;
  getNodeDraftRevision?: () => number;
  getNodeDraft?: () => NodeDraft;
  onDraftApplied?: (receipt: DraftApplicationReceipt) => void;
}

interface CanvasVersionHarness {
  coordinator: CanvasVersionCoordinator;
  controller: VersionDraftController;
  queue: CanvasSerialQueue;
  undoHistory: CanvasUndoHistory;
  calls: ReturnType<typeof createCalls>;
  state: ReturnType<typeof createState>;
  lockedNodes: Set<string>;
  setNode: (next: Partial<Node>) => void;
}

export function createHarness({
  node,
  controller = new TestVersionDraftController(),
  initialApplyResult = applyResult(nodeDraft(2, "version prompt")),
  initialVersions = [versionValue("version"), versionValue("other")],
  initialDeleteVersions = [],
  previewVersionConfig,
  confirmDraftOverwrite,
  getNodeDraftRevision,
  getNodeDraft,
  onDraftApplied,
}: HarnessOptions = {}): CanvasVersionHarness {
  const calls = createCalls();
  const state = createState(node, initialVersions, initialApplyResult, initialDeleteVersions);
  const lockedNodes = new Set<string>();
  const formatError = (cause: unknown) => (cause instanceof Error ? cause.message : "未知错误");
  const queue = new CanvasSerialQueue((cause) => calls.queueErrors.push(cause));
  const undoHistory = new CanvasUndoHistory({
    queue,
    formatError,
    onNotice: (message) => calls.undoNotices.push(message),
  });
  const coordinator = new CanvasVersionCoordinator(
    createDependencies({
      calls,
      state,
      lockedNodes,
      controller,
      undoHistory,
      formatError,
      previewVersionConfig,
      confirmDraftOverwrite,
      getNodeDraftRevision,
      getNodeDraft,
      onDraftApplied,
    }),
  );
  return {
    coordinator,
    controller,
    queue,
    undoHistory,
    calls,
    state,
    lockedNodes,
    setNode(next: Partial<Node>): void {
      state.node = { ...state.node, ...next };
    },
  };
}

function createState(
  node: Partial<Node> | undefined,
  initialVersions: NodeVersion[],
  initialApplyResult: ApplyVersionConfigResult,
  initialDeleteVersions: NodeVersion[],
) {
  return {
    node: nodeValue(node),
    nodeDraftRevision: 9,
    nodeVersions: initialVersions,
    applyResult: initialApplyResult,
    deleteRemaining: initialDeleteVersions,
    selectErrors: new Map<string, unknown>(),
    contentErrors: new Map<string, unknown>(),
    deleteError: undefined as unknown,
    listVersionsError: undefined as unknown,
    getNodeError: undefined as unknown,
    selectBarrier: undefined as ((versionID: string) => Promise<void>) | undefined,
    reloadBarrier: undefined as ((changedNodeID?: string) => Promise<void>) | undefined,
    reloadError: undefined as unknown,
  };
}

function createCalls() {
  return {
    events: [] as string[],
    notices: [] as string[],
    undoNotices: [] as string[],
    errors: [] as string[],
    queueErrors: [] as unknown[],
    controllerRequests: [] as string[],
    selects: [] as Array<{ nodeID: string; versionID: string }>,
    contentSets: [] as Array<{ nodeID: string; assetID: string }>,
    deletes: [] as Array<{ nodeID: string; versionID: string }>,
    versionLists: [] as string[],
    reloads: [] as string[],
    expectedRevisions: [] as number[],
    collapsed: [] as string[],
    previews: [] as string[],
    confirmations: [] as DraftOverwritePreview[],
    appliedReceipts: [] as DraftApplicationReceipt[],
    getNodeCalls: 0,
  };
}

function createDependencies({
  calls,
  state,
  lockedNodes,
  controller,
  undoHistory,
  formatError,
  previewVersionConfig,
  confirmDraftOverwrite,
  getNodeDraftRevision,
  getNodeDraft,
  onDraftApplied,
}: {
  calls: ReturnType<typeof createCalls>;
  state: ReturnType<typeof createState>;
  lockedNodes: Set<string>;
  controller: VersionDraftController;
  undoHistory: CanvasUndoHistory;
  formatError: (cause: unknown) => string;
  previewVersionConfig?: HarnessOptions["previewVersionConfig"];
  confirmDraftOverwrite?: HarnessOptions["confirmDraftOverwrite"];
  getNodeDraftRevision?: HarnessOptions["getNodeDraftRevision"];
  getNodeDraft?: HarnessOptions["getNodeDraft"];
  onDraftApplied?: HarnessOptions["onDraftApplied"];
}): CanvasVersionCoordinatorDependencies {
  return {
    undoHistory,
    getDraftController: (nodeID) => {
      calls.controllerRequests.push(nodeID);
      return controller;
    },
    isTaskLocked: (nodeID) => lockedNodes.has(nodeID),
    getNode: async () => {
      calls.getNodeCalls += 1;
      if (state.getNodeError) throw state.getNodeError;
      return { ...state.node };
    },
    selectNodeVersion: async (nodeID, versionID) => {
      calls.selects.push({ nodeID, versionID });
      if (state.selectBarrier) await state.selectBarrier(versionID);
      const failure = state.selectErrors.get(versionID);
      if (failure) throw failure;
      state.node = { ...state.node, selected_version_id: versionID };
      return { ...state.node };
    },
    setNodeContent: async (nodeID, assetID) => {
      calls.contentSets.push({ nodeID, assetID });
      const failure = state.contentErrors.get(assetID);
      if (failure) throw failure;
      state.node = { ...state.node, current_asset_id: assetID };
      return { ...state.node };
    },
    applyVersionConfigToDraft: async (_nodeID, _versionID, expectedRevision) => {
      calls.expectedRevisions.push(expectedRevision);
      return state.applyResult;
    },
    getNodeDraft: async () =>
      getNodeDraft?.() ?? nodeDraft(getNodeDraftRevision?.() ?? state.nodeDraftRevision),
    deleteGenerationVersion: async (nodeID, versionID) => {
      calls.deletes.push({ nodeID, versionID });
      if (state.deleteError) throw state.deleteError;
      return state.deleteRemaining;
    },
    listNodeVersions: async (nodeID) => {
      calls.versionLists.push(nodeID);
      if (state.listVersionsError) throw state.listVersionsError;
      return state.nodeVersions;
    },
    reloadCanvas: async (changedNodeID) => {
      calls.reloads.push(changedNodeID ?? "");
      calls.events.push(`reload:${changedNodeID ?? "all"}`);
      if (state.reloadBarrier) await state.reloadBarrier(changedNodeID);
      if (state.reloadError) throw state.reloadError;
    },
    onCollapseVersionUI: (nodeID) => {
      calls.collapsed.push(nodeID);
    },
    onNotice: (message) => {
      calls.notices.push(message);
      calls.events.push(`notice:${message}`);
    },
    onError: (message) => {
      calls.errors.push(message);
      calls.events.push(`error:${message}`);
    },
    formatError,
    previewVersionConfig: async (nodeID, versionID) => {
      calls.previews.push(`${nodeID}:${versionID}`);
      if (previewVersionConfig) return previewVersionConfig(nodeID, versionID);
      return {
        basis: { revision: state.nodeDraftRevision, wires: [] },
        preview: null,
      };
    },
    confirmDraftOverwrite: async (preview) => {
      calls.confirmations.push(preview);
      return confirmDraftOverwrite ? confirmDraftOverwrite(preview) : true;
    },
    onDraftApplied: (receipt) => {
      calls.appliedReceipts.push(receipt);
      onDraftApplied?.(receipt);
    },
    now: () => 123,
  };
}
