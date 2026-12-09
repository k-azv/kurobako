import { describe, expect, test } from "bun:test";
import { createVersionCoordinatorHarness } from "./helpers/coordinators";
import { makeVersion } from "./helpers/factories";

const taskLockedMsg = "节点存在未结束的生成任务，暂时无法修改内容";

describe("CanvasVersionCoordinator deleteGenerationVersion & reload recovery", () => {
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

  test("retries canvas reload and reports reload errors cleanly", async () => {
    const har = createVersionCoordinatorHarness();
    har.state.reloadError = new Error("画布离线");
    await expect(har.coordinator.retryVersionCanvasReload("node")).resolves.toEqual({
      status: "reload-failed",
      message: "画布重读失败：画布离线",
    });
    har.state.reloadError = undefined;
    await expect(har.coordinator.retryVersionCanvasReload("node")).resolves.toEqual({
      status: "applied",
      message: "已重新读取画布",
    });
  });
});
