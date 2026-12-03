import { describe, expect, test } from "bun:test";
import { createHarness, versionValue } from "./canvasVersionCoordinatorHarness";

describe("CanvasVersionCoordinator queue handoff", () => {
  test("runs version actions outside the canvas queue while undo waits inside it", async () => {
    const harness = createHarness({
      node: { selected_version_id: "old-version", current_asset_id: "old-asset" },
      initialVersions: [versionValue("unused-version")],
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
    await expect(harness.coordinator.applyVersionConfig("node", "new-version")).resolves.toEqual({
      status: "applied",
      message: "已应用到草稿",
    });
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
    await blocker;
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
