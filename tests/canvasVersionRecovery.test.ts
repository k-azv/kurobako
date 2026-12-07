import { describe, expect, test } from "bun:test";
import {
  createVersionCoordinatorHarness,
  StubVersionDraftController,
} from "./helpers/coordinators";
import { makeVersion } from "./helpers/factories";

const taskLockedMsg = "节点存在未结束的生成任务，暂时无法修改内容";
const newVer = makeVersion({ id: "new-version" });
const baseHar = () =>
  createVersionCoordinatorHarness({
    node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
  });
const stub = (har: ReturnType<typeof baseHar>) => har.controller as StubVersionDraftController;

describe("CanvasVersionCoordinator version restore fallbacks", () => {
  test("falls back to old asset when old version was deleted, or rethrows if no fallback exists", async () => {
    const withFallback = baseHar();
    await withFallback.coordinator.switchVersion("node", newVer);
    withFallback.state.selectErrors.set("old-version", new Error("版本已删除"));
    await withFallback.undoHistory.undo();
    expect(withFallback.calls.contentSets).toEqual([{ nodeID: "node", assetID: "old-asset" }]);
    expect(withFallback.calls.reloads).toEqual(["node", "node"]);
    expect(withFallback.undoHistory.size).toBe(0);
    expect(withFallback.calls.queueErrors).toEqual([]);

    const noFallback = createVersionCoordinatorHarness({
      node: { selected_version_id: "old-version" },
    });
    await noFallback.coordinator.switchVersion("node", newVer);
    noFallback.state.selectErrors.set("old-version", new Error("版本已删除"));
    await expect(noFallback.undoHistory.undo()).rejects.toThrow("版本已删除");
    await Promise.resolve();
    expect(noFallback.calls.contentSets).toEqual([]);
    expect(noFallback.calls.reloads).toEqual(["node"]);
    expect(noFallback.undoHistory.size).toBe(1);
    expect(noFallback.calls.queueErrors).toHaveLength(1);
  });

  test("restores empty prior selection through current asset", async () => {
    const har = createVersionCoordinatorHarness({
      node: { selected_version_id: "", current_asset_id: "old-asset" },
    });
    await har.coordinator.switchVersion("node", newVer);
    await har.undoHistory.undo();
    expect(har.calls.contentSets).toEqual([{ nodeID: "node", assetID: "old-asset" }]);
    expect(har.calls.selects).toEqual([{ nodeID: "node", versionID: "new-version" }]);
    expect(har.undoHistory.size).toBe(0);
  });
});

describe("CanvasVersionCoordinator coupled draft undo", () => {
  test.each<
    [string, StubVersionDraftController["undoResult"], string | undefined, string[], string[]]
  >([
    [
      "independent edit notice",
      { reverted: false, skippedDueToIndependentEdit: true },
      undefined,
      ["已恢复选用版本，保留后续草稿修改"],
      [],
    ],
    [
      "untracked error",
      { reverted: false, skippedDueToIndependentEdit: false, error: "草稿撤销写入失败" },
      undefined,
      [],
      ["草稿撤销写入失败"],
    ],
    [
      "tracked failure dedup",
      { reverted: false, skippedDueToIndependentEdit: false, error: "草稿撤销写入失败" },
      "草稿撤销写入失败",
      [],
      [],
    ],
  ])("handles %s", async (_label, undoResult, failedUndoError, notices, errors) => {
    const har = baseHar();
    await har.coordinator.switchVersionAndApplyConfig("node", newVer);
    const ctrl = stub(har);
    if (failedUndoError) ctrl.snapshot = { failedUndoError };
    ctrl.undoResult = undoResult;
    await har.undoHistory.undo();
    expect(har.calls.notices).toEqual(notices);
    expect(har.calls.errors).toEqual(errors);
    expect(har.calls.reloads).toEqual(["node", "node"]);
    expect(har.undoHistory.size).toBe(0);
  });
});

describe("CanvasVersionCoordinator deleteGenerationVersion", () => {
  test.each<
    [string, (har: ReturnType<typeof createVersionCoordinatorHarness>) => void, string, number]
  >([
    ["task lock", (har) => har.lockedNodes.add("node"), taskLockedMsg, 0],
    [
      "selected version",
      (har) => {
        har.state.node.selected_version_id = "removed";
      },
      "当前选用的生成版本不能删除",
      0,
    ],
    [
      "missing version",
      (har) => {
        har.state.nodeVersions = [makeVersion({ id: "other" })];
      },
      "该生成版本已不存在，请刷新后重试",
      0,
    ],
    [
      "deletion error",
      (har) => {
        har.state.nodeVersions = [makeVersion({ id: "removed" })];
        har.state.deleteError = new Error("删除版本失败");
      },
      "删除版本失败",
      1,
    ],
  ])("guards %s", async (_label, setup, errMsg, expectedDeletes) => {
    const har = createVersionCoordinatorHarness();
    setup(har);
    await expect(har.coordinator.deleteGenerationVersion("node", "removed")).rejects.toThrow(
      errMsg,
    );
    expect(har.calls.deletes).toHaveLength(expectedDeletes);
    expect(har.calls.reloads).toEqual([]);
    expect(har.calls.collapsed).toEqual([]);
  });

  test("collapses version UI only when fewer than two versions remain", async () => {
    const har = createVersionCoordinatorHarness({
      initialVersions: [makeVersion({ id: "removed" }), makeVersion({ id: "removed-again" })],
      initialDeleteVersions: [makeVersion({ id: "first" }), makeVersion({ id: "second" })],
    });
    await har.coordinator.deleteGenerationVersion("node", "removed");
    expect(har.calls.collapsed).toEqual([]);
    har.state.deleteRemaining = [makeVersion({ id: "first" })];
    await har.coordinator.deleteGenerationVersion("node", "removed-again");
    expect(har.calls.collapsed).toEqual(["node"]);
    expect(har.calls.reloads).toEqual(["node", "node"]);
  });
});
