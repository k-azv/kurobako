import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import { CanvasVersionCoordinator, type VersionDraftController } from "@/features/canvas/canvasVersionCoordinator";
import type { ApplyVersionConfigResult, Node, NodeDraft, NodeVersion } from "@/mygo";

const taskLockedContentMessage = "节点存在未结束的生成任务，暂时无法修改内容";

function nodeDraft(revision = 1, prompt = "initial"): NodeDraft {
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

function nodeValue(overrides: Partial<Node> = {}): Node {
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

function versionValue(id: string): NodeVersion {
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

function applyResult(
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

class TestVersionDraftController implements VersionDraftController {
  snapshot: { failedUndoError?: string } = {};
  applyCalls: Array<{
    expectedRevision: number;
    notice: string;
    options?: { coupledToken?: string };
  }> = [];
  undoTokens: string[] = [];
  executeRevision = 9;
  applyFailure: unknown;
  undoFailure: unknown;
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
    options?: { coupledToken?: string },
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }> {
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
      coupledTracked: Boolean(options?.coupledToken),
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
    getNodeCalls: 0,
  };
}

function createHarness({
  node,
  controller = new TestVersionDraftController(),
  initialApplyResult = applyResult(nodeDraft(2, "version prompt")),
  initialVersions = [versionValue("removed"), versionValue("removed-again")],
  initialDeleteVersions = [],
}: {
  node?: Partial<Node>;
  controller?: VersionDraftController;
  initialApplyResult?: ApplyVersionConfigResult;
  initialVersions?: NodeVersion[];
  initialDeleteVersions?: NodeVersion[];
} = {}) {
  const calls = createCalls();
  const state = {
    node: nodeValue(node),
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
  };
  const lockedNodes = new Set<string>();
  const formatError = (cause: unknown) => (cause instanceof Error ? cause.message : "未知错误");
  const queue = new CanvasSerialQueue((cause) => calls.queueErrors.push(cause));
  const undoHistory = new CanvasUndoHistory({
    queue,
    formatError,
    onNotice: (message) => calls.undoNotices.push(message),
  });
  const coordinator = new CanvasVersionCoordinator({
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
    previewVersionConfig: async () => ({
      basis: { revision: 1, wires: [] },
      preview: null,
    }),
    getNodeDraft: async () => nodeDraft(),
    confirmDraftOverwrite: async () => true,
    onDraftApplied: () => {},
    now: () => 123,
  });
  return {
    coordinator,
    controller,
    queue,
    undoHistory,
    calls,
    state,
    lockedNodes,
    setNode(next: Partial<Node>) {
      state.node = { ...state.node, ...next };
    },
  };
}

describe("CanvasVersionCoordinator version restore fallbacks", () => {
  test("falls back to the old asset when the old version was deleted", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersion("node", versionValue("new-version"));
    harness.state.selectErrors.set("old-version", new Error("版本已删除"));

    await harness.undoHistory.undo();

    expect(harness.calls.contentSets).toEqual([{ nodeID: "node", assetID: "old-asset" }]);
    expect(harness.calls.reloads).toEqual(["node", "node"]);
    expect(harness.undoHistory.size).toBe(0);
    expect(harness.calls.queueErrors).toEqual([]);
  });

  test("rethrows the old-version failure when no fallback asset exists", async () => {
    const harness = createHarness({ node: { selected_version_id: "old-version" } });
    await harness.coordinator.switchVersion("node", versionValue("new-version"));
    harness.state.selectErrors.set("old-version", new Error("版本已删除"));

    await expect(harness.undoHistory.undo()).rejects.toThrow("版本已删除");
    await Promise.resolve();

    expect(harness.calls.contentSets).toEqual([]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(1);
    expect(harness.calls.queueErrors).toHaveLength(1);
  });

  test("restores an empty prior selection through the current asset", async () => {
    const harness = createHarness({
      node: { selected_version_id: "", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersion("node", versionValue("new-version"));

    await harness.undoHistory.undo();

    expect(harness.calls.contentSets).toEqual([{ nodeID: "node", assetID: "old-asset" }]);
    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(harness.undoHistory.size).toBe(0);
  });
});

describe("CanvasVersionCoordinator coupled draft undo", () => {
  test("emits the exact notice when an independent edit prevents draft undo", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));
    const controller = harness.controller as TestVersionDraftController;
    controller.undoResult = {
      reverted: false,
      skippedDueToIndependentEdit: true,
    };

    await harness.undoHistory.undo();

    expect(harness.calls.notices).toEqual(["已恢复选用版本，保留后续草稿修改"]);
    expect(harness.calls.errors).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });

  test("reports a coupled draft undo failure when it is not already tracked", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));
    const controller = harness.controller as TestVersionDraftController;
    controller.undoResult = {
      reverted: false,
      skippedDueToIndependentEdit: false,
      error: "草稿撤销写入失败",
    };

    await harness.undoHistory.undo();

    expect(harness.calls.errors).toEqual(["草稿撤销写入失败"]);
    expect(harness.calls.reloads).toEqual(["node", "node"]);
    expect(harness.undoHistory.size).toBe(0);
  });

  test("does not repeat a coupled draft undo error already held by the controller", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));
    const controller = harness.controller as TestVersionDraftController;
    controller.snapshot = { failedUndoError: "草稿撤销写入失败" };
    controller.undoResult = {
      reverted: false,
      skippedDueToIndependentEdit: false,
      error: "草稿撤销写入失败",
    };

    await harness.undoHistory.undo();

    expect(harness.calls.errors).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });
});

describe("CanvasVersionCoordinator deleteGenerationVersion", () => {
  test("rejects the task lock without reading or deleting the version", async () => {
    const harness = createHarness();
    harness.lockedNodes.add("node");

    await expect(
      harness.coordinator.deleteGenerationVersion("node", "removed"),
    ).rejects.toThrow(taskLockedContentMessage);

    expect(harness.calls.versionLists).toEqual([]);
    expect(harness.calls.deletes).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.calls.collapsed).toEqual([]);
  });

  test("rechecks the selected version before deleting", async () => {
    const harness = createHarness({
      node: { selected_version_id: "removed" },
    });

    await expect(
      harness.coordinator.deleteGenerationVersion("node", "removed"),
    ).rejects.toThrow("当前选用的生成版本不能删除");

    expect(harness.calls.versionLists).toEqual([]);
    expect(harness.calls.deletes).toEqual([]);
  });

  test("rechecks that the target version still exists", async () => {
    const harness = createHarness({
      initialVersions: [versionValue("other")],
    });

    await expect(
      harness.coordinator.deleteGenerationVersion("node", "removed"),
    ).rejects.toThrow("该生成版本已不存在，请刷新后重试");

    expect(harness.calls.deletes).toEqual([]);
  });

  test("collapses the version UI only when fewer than two versions remain", async () => {
    const harness = createHarness({
      initialDeleteVersions: [versionValue("first"), versionValue("second")],
    });

    await harness.coordinator.deleteGenerationVersion("node", "removed");
    expect(harness.calls.collapsed).toEqual([]);

    harness.state.deleteRemaining = [versionValue("first")];
    await harness.coordinator.deleteGenerationVersion("node", "removed-again");
    expect(harness.calls.collapsed).toEqual(["node"]);
    expect(harness.calls.reloads).toEqual(["node", "node"]);
  });

  test("wraps a deletion failure without reloading", async () => {
    const harness = createHarness();
    harness.state.deleteError = new Error("删除版本失败");

    await expect(
      harness.coordinator.deleteGenerationVersion("node", "removed"),
    ).rejects.toThrow("删除版本失败");

    expect(harness.calls.reloads).toEqual([]);
    expect(harness.calls.collapsed).toEqual([]);
  });
});
