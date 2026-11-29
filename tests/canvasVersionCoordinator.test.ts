import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import {
  CanvasVersionCoordinator,
  formatVersionApplyNotice,
  type VersionDraftController,
} from "@/features/canvas/canvasVersionCoordinator";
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

function createHarness({
  node,
  controller = new TestVersionDraftController(),
  initialApplyResult = applyResult(nodeDraft(2, "version prompt")),
  initialDeleteVersions = [],
}: {
  node?: Partial<Node>;
  controller?: VersionDraftController;
  initialApplyResult?: ApplyVersionConfigResult;
  initialDeleteVersions?: NodeVersion[];
} = {}) {
  const calls = {
    events: [] as string[],
    notices: [] as string[],
    undoNotices: [] as string[],
    errors: [] as string[],
    queueErrors: [] as unknown[],
    controllerRequests: [] as string[],
    selects: [] as Array<{ nodeID: string; versionID: string }>,
    contentSets: [] as Array<{ nodeID: string; assetID: string }>,
    deletes: [] as Array<{ nodeID: string; versionID: string }>,
    reloads: [] as string[],
    expectedRevisions: [] as number[],
    collapsed: [] as string[],
    getNodeCalls: 0,
  };
  const state = {
    node: nodeValue(node),
    applyResult: initialApplyResult,
    deleteRemaining: initialDeleteVersions,
    selectErrors: new Map<string, unknown>(),
    contentErrors: new Map<string, unknown>(),
    deleteError: undefined as unknown,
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

describe("formatVersionApplyNotice", () => {
  test("returns an empty string when nothing was skipped", () => {
    expect(
      formatVersionApplyNotice(
        applyResult(nodeDraft(), {
          skipped_removed_names: ["ignored"],
          skipped_unwired_text_names: ["ignored"],
        }),
      ),
    ).toBe("");
  });

  test("formats removed references and unwired text inputs in order", () => {
    expect(
      formatVersionApplyNotice(
        applyResult(nodeDraft(), {
          skipped_removed_count: 2,
          skipped_removed_names: ["旧图", "旧视频"],
          skipped_unwired_text_count: 1,
          skipped_unwired_text_names: ["提示词"],
        }),
      ),
    ).toBe("已跳过 2 项已删除参考（旧图、旧视频）、1 项未连线文本输入（提示词）");
  });
});

describe("CanvasVersionCoordinator applyVersionConfig", () => {
  test("applies the version through the draft controller without registering canvas undo", async () => {
    const harness = createHarness({
      initialApplyResult: applyResult(nodeDraft(2), {
        skipped_removed_count: 1,
        skipped_removed_names: ["旧图"],
        skipped_unwired_text_count: 2,
        skipped_unwired_text_names: ["提示 A", "提示 B"],
      }),
    });

    const notice = await harness.coordinator.applyVersionConfig("node", "new-version");

    expect(notice).toBe(
      "已应用到草稿；已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）",
    );
    expect(harness.calls.notices).toEqual([notice]);
    expect(harness.calls.expectedRevisions).toEqual([9]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.calls.controllerRequests).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(0);
    const controller = harness.controller as TestVersionDraftController;
    expect(controller.applyCalls[0]).toEqual({
      expectedRevision: 9,
      notice: "已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）",
      options: {},
    });
  });

  test("uses the plain applied notice when no configuration was skipped", async () => {
    const harness = createHarness();

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toBe(
      "已应用到草稿",
    );
    expect(harness.calls.notices).toEqual(["已应用到草稿"]);
  });

  test("checks the task lock before applying a configuration", async () => {
    const harness = createHarness();
    harness.lockedNodes.add("node");

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).rejects.toThrow(
      taskLockedContentMessage,
    );
    expect(harness.calls.controllerRequests).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
  });

  test("wraps an application failure with the injected formatter", async () => {
    const harness = createHarness();
    const controller = harness.controller as TestVersionDraftController;
    controller.applyFailure = new Error("配置读取失败");

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).rejects.toThrow(
      "配置读取失败",
    );
    expect(harness.calls.notices).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });
});

describe("CanvasVersionCoordinator switchVersion", () => {
  test("checks the task lock before reading the node", async () => {
    const harness = createHarness({ node: { selected_version_id: "old-version" } });
    harness.lockedNodes.add("node");

    await expect(
      harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version")),
    ).rejects.toThrow(taskLockedContentMessage);
    expect(harness.calls.getNodeCalls).toBe(0);
    expect(harness.calls.selects).toEqual([]);
  });

  test("returns early when the requested version is already selected", async () => {
    const harness = createHarness({ node: { selected_version_id: "new-version" } });

    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));

    expect(harness.calls.getNodeCalls).toBe(1);
    expect(harness.calls.controllerRequests).toEqual([]);
    expect(harness.calls.selects).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });

  test("preserves the first node read rejection without wrapping it", async () => {
    const harness = createHarness({ node: { selected_version_id: "old-version" } });
    const failure = new Error("节点读取失败");
    harness.state.getNodeError = failure;

    await expect(
      harness.coordinator.switchVersion("node", versionValue("new-version")),
    ).rejects.toBe(failure);
  });

  test("wraps a version selection failure and does not register undo", async () => {
    const harness = createHarness({ node: { selected_version_id: "old-version" } });
    harness.state.selectErrors.set("new-version", new Error("版本不可用"));

    await expect(
      harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version")),
    ).rejects.toThrow("版本不可用");
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
    expect(harness.calls.controllerRequests).toEqual(["node"]);
  });

  test("switches a version and restores it through the same canvas history", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });

    await harness.coordinator.switchVersion("node", versionValue("new-version"));

    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(1);
    expect((harness.controller as TestVersionDraftController).applyCalls).toEqual([]);

    await harness.undoHistory.undo();

    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
    expect(harness.calls.contentSets).toEqual([]);
    expect(harness.calls.reloads).toEqual(["node", "node"]);
    expect(harness.calls.errors).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });

  test("applies configuration with a coupled token and undoes it with the same token", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });

    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));
    const controller = harness.controller as TestVersionDraftController;
    expect(controller.applyCalls[0]?.options).toEqual({
      coupledToken: "node:switch:new-version:123",
    });
    expect(harness.calls.notices).toEqual([]);

    await harness.undoHistory.undo();

    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
    expect(controller.undoTokens).toEqual(["node:switch:new-version:123"]);
    expect(harness.calls.reloads).toEqual(["node", "node"]);
    expect(harness.calls.errors).toEqual([]);
  });

  test("preserves the selected version and reports configuration failure after reload", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    const controller = harness.controller as TestVersionDraftController;
    controller.applyFailure = new Error("配置应用失败");

    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));

    expect(controller.applyCalls).toEqual([]);
    expect(harness.state.node.selected_version_id).toBe("new-version");
    expect(harness.undoHistory.size).toBe(1);
    expect(harness.calls.events).toEqual(["reload:node", "error:配置应用失败"]);

    await harness.undoHistory.undo();

    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
    expect(controller.undoTokens).toEqual([]);
    expect(harness.calls.errors).toEqual(["配置应用失败"]);
  });

  test("runs version actions outside the canvas queue while undo waits inside it", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
      initialDeleteVersions: [versionValue("remaining-a"), versionValue("remaining-b")],
    });
    const blockerStarted = Promise.withResolvers<void>();
    const releaseBlocker = Promise.withResolvers<void>();
    const blocker = harness.queue.enqueue(async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;

    await harness.coordinator.switchVersion("node", versionValue("new-version"));
    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toBe(
      "已应用到草稿",
    );
    await harness.coordinator.deleteGenerationVersion("node", "unused-version");

    const undo = harness.undoHistory.undo();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);

    releaseBlocker.resolve();
    await blocker;
    await undo;
    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
  });

  test("lets a queued undo read the switch entry registered right after selection", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    const previous: string[] = [];
    harness.undoHistory.push(async () => {
      previous.push("previous");
    });
    const blockerStarted = Promise.withResolvers<void>();
    const releaseBlocker = Promise.withResolvers<void>();
    const blocker = harness.queue.enqueue(async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;

    const selectStarted = Promise.withResolvers<void>();
    const releaseSelect = Promise.withResolvers<void>();
    harness.state.selectBarrier = async (versionID) => {
      if (versionID !== "new-version") return;
      selectStarted.resolve();
      await releaseSelect.promise;
    };
    const reloadStarted = Promise.withResolvers<void>();
    const releaseReload = Promise.withResolvers<void>();
    harness.state.reloadBarrier = async () => {
      harness.state.reloadBarrier = undefined;
      reloadStarted.resolve();
      await releaseReload.promise;
    };

    const switching = harness.coordinator.switchVersion("node", versionValue("new-version"));
    await selectStarted.promise;
    const undo = harness.undoHistory.undo();

    releaseSelect.resolve();
    await reloadStarted.promise;
    releaseBlocker.resolve();
    await undo;

    expect(previous).toEqual([]);
    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
    expect(harness.undoHistory.size).toBe(1);

    releaseReload.resolve();
    await switching;
  });

  test("returns without restoring when the target version is no longer selected", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    await harness.coordinator.switchVersion("node", versionValue("new-version"));
    harness.setNode({ selected_version_id: "other-version" });

    await harness.undoHistory.undo();

    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(harness.calls.contentSets).toEqual([]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(0);
  });
});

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
  test("reports the task lock without deleting or reloading", async () => {
    const harness = createHarness();
    harness.lockedNodes.add("node");

    await harness.coordinator.deleteGenerationVersion("node", "version");

    expect(harness.calls.errors).toEqual([taskLockedContentMessage]);
    expect(harness.calls.deletes).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.calls.collapsed).toEqual([]);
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

  test("reports a deletion failure without reloading", async () => {
    const harness = createHarness();
    harness.state.deleteError = new Error("删除版本失败");

    await harness.coordinator.deleteGenerationVersion("node", "version");

    expect(harness.calls.errors).toEqual(["删除版本失败"]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.calls.collapsed).toEqual([]);
  });
});
