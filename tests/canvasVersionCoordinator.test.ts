import { describe, expect, test } from "bun:test";
import { formatVersionApplyNotice } from "@/features/canvas/canvasVersionCoordinator";
import {
  applyResult,
  createHarness,
  nodeDraft,
  taskLockedContentMessage,
  TestVersionDraftController,
  versionValue,
} from "./canvasVersionCoordinatorHarness";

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

    const result = await harness.coordinator.applyVersionConfig("node", "new-version");

    expect(result).toEqual({
      status: "applied",
      message: "已应用到草稿；已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）",
    });
    expect(harness.calls.notices).toEqual([result.message]);
    expect(harness.calls.expectedRevisions).toEqual([9]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.calls.controllerRequests).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(0);
    const controller = harness.controller as TestVersionDraftController;
    expect(controller.applyCalls[0]).toEqual({
      expectedRevision: 9,
      notice: "已跳过 1 项已删除参考（旧图）、2 项未连线文本输入（提示 A、提示 B）",
      options: {
        basis: { revision: 9, wires: [] },
        coupledToken: "node:application:version:123:1",
        expectedRevision: 9,
      },
    });
  });

  test("uses the plain applied notice when no configuration was skipped", async () => {
    const harness = createHarness();

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });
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

  test("returns a write failure with the injected formatter", async () => {
    const harness = createHarness();
    const controller = harness.controller as TestVersionDraftController;
    controller.applyFailure = new Error("配置读取失败");

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toEqual({
      status: "write-failed",
      message: "配置读取失败",
    });
    expect(harness.calls.notices).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
    expect(harness.undoHistory.size).toBe(0);
  });

  test("reports a committed draft whose canvas reread failed", async () => {
    const harness = createHarness();
    harness.state.reloadError = new Error("画布读取失败");

    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toEqual({
      status: "reload-failed",
      message: "配置已写入草稿，但画布重读失败：画布读取失败",
    });
    expect(harness.calls.notices).toEqual([]);
    expect(harness.calls.reloads).toEqual(["node"]);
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
});

describe("CanvasVersionCoordinator switchVersion with configuration", () => {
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

  test("keeps a committed switch recoverable when the canvas reread fails", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    harness.state.reloadError = new Error("画布读取失败");

    await expect(
      harness.coordinator.switchVersion("node", versionValue("new-version")),
    ).resolves.toEqual({
      apply: {
        status: "reload-failed",
        message: "版本已选用，但画布重读失败：画布读取失败",
      },
    });
    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(harness.calls.reloads).toEqual(["node"]);
    expect(harness.undoHistory.size).toBe(1);
  });

  test("applies configuration with a coupled token and undoes it with the same token", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });

    await expect(
      harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version")),
    ).resolves.toEqual({
      apply: { status: "applied", message: "已应用到草稿" },
    });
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

  test("returns a structured partial failure without reporting it globally", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    const controller = harness.controller as TestVersionDraftController;
    controller.applyFailure = new Error("配置应用失败");

    await expect(
      harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version")),
    ).resolves.toEqual({
      apply: { status: "write-failed", message: "配置应用失败" },
    });

    expect(controller.applyCalls).toEqual([]);
    expect(harness.state.node.selected_version_id).toBe("new-version");
    expect(harness.undoHistory.size).toBe(1);
    expect(harness.calls.events).toEqual(["reload:node"]);

    await harness.undoHistory.undo();

    expect(harness.calls.selects).toEqual([
      { nodeID: "node", versionID: "new-version" },
      { nodeID: "node", versionID: "old-version" },
    ]);
    expect(controller.undoTokens).toEqual([]);
    expect(harness.calls.errors).toEqual([]);
  });

  test("does not couple switch undo when the controller cannot track the draft apply", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    const controller = harness.controller as TestVersionDraftController;
    controller.trackCoupled = false;

    await harness.coordinator.switchVersionAndApplyConfig("node", versionValue("new-version"));
    await harness.undoHistory.undo();

    expect(controller.undoTokens).toEqual([]);
    expect(harness.state.node.selected_version_id).toBe("old-version");
  });
});

describe("CanvasVersionCoordinator version configuration retry", () => {
  test("retries only the draft application and registers its own undo", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
    });
    const controller = harness.controller as TestVersionDraftController;
    controller.applyFailure = new Error("配置应用失败");
    const version = versionValue("new-version");

    await harness.coordinator.switchVersionAndApplyConfig("node", version);
    controller.applyFailure = undefined;

    await expect(harness.coordinator.retryVersionConfig("node", version)).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });

    expect(harness.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(controller.applyCalls).toHaveLength(1);
    expect(controller.applyCalls[0]?.options?.coupledToken).toMatch(/^node:retry:new-version:/);
    expect(harness.undoHistory.size).toBe(2);

    await harness.undoHistory.undo();
    expect(controller.undoTokens).toHaveLength(1);
    expect(harness.state.node.selected_version_id).toBe("new-version");

    await harness.undoHistory.undo();
    expect(harness.state.node.selected_version_id).toBe("old-version");
  });

  test("does not retry a draft application after the selected version changed", async () => {
    const harness = createHarness({
      node: { selected_version_id: "other-version", current_asset_id: "old-asset" },
    });

    await expect(
      harness.coordinator.retryVersionConfig("node", versionValue("new-version")),
    ).resolves.toEqual({
      status: "write-failed",
      message: "当前选用版本已变化，无法继续应用该版本配置",
    });
    expect(harness.calls.expectedRevisions).toEqual([]);
    expect(harness.calls.reloads).toEqual([]);
  });
});
