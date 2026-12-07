import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory, restoreSkipNotice } from "@/features/canvas/canvasUndoHistory";
import type { RestoreNodesResult } from "@/mygo";
import { createVersionCoordinatorHarness } from "./helpers/coordinators";
import { makeVersion } from "./helpers/factories";

const fmtErr = (cause: unknown) => (cause instanceof Error ? cause.message : "未知错误");
const restoreRes = (ov: Partial<RestoreNodesResult> = {}): RestoreNodesResult => ({
  restored_node_ids: [],
  updated_node_ids: [],
  skipped_asset_count: 0,
  skipped_version_count: 0,
  skipped_reference_count: 0,
  skipped_node_count: 0,
  ...ov,
});

function createUndo() {
  const [queueErrors, notices]: [unknown[], string[]] = [[], []];
  const queue = new CanvasSerialQueue((cause) => queueErrors.push(cause));
  const history = new CanvasUndoHistory({
    queue,
    formatError: fmtErr,
    onNotice: (msg) => notices.push(msg),
  });
  return { queue, history, queueErrors, notices };
}

describe("CanvasUndoHistory stack and shared canvas operations", () => {
  test("executes LIFO, reads top on start, pops only matching top, and no-ops when empty", async () => {
    const empty = createUndo();
    await empty.history.undo();
    expect(empty.history.size).toBe(0);
    expect(empty.queueErrors).toEqual([]);
    expect(empty.notices).toEqual([]);

    const lifo: string[] = [];
    empty.history.push(async () => void lifo.push("first"));
    empty.history.push(async () => void lifo.push("second"));
    await Promise.all([empty.history.undo(), empty.history.undo()]);
    expect(lifo).toEqual(["second", "first"]);
    expect(empty.history.size).toBe(0);

    const { queue, history } = createUndo();
    const [bStart, bRel] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const executed: string[] = [];
    const blocker = queue.enqueue(async () => (bStart.resolve(), bRel.promise));
    await bStart.promise;
    history.push(async () => void executed.push("first"));
    const pendingUndo = history.undo();
    history.push(async () => void executed.push("late"));
    bRel.resolve();
    await blocker;
    await pendingUndo;
    expect(executed).toEqual(["late"]);
    await history.undo();
    expect(executed).toEqual(["late", "first"]);

    const nested = createUndo().history;
    const nestedOrder: string[] = [];
    nested.push(
      async () => (
        nested.push(async () => void nestedOrder.push("new")),
        void nestedOrder.push("first")
      ),
    );
    await nested.undo();
    expect(nestedOrder).toEqual(["first"]);
    expect(nested.size).toBe(2);
    await nested.undo();
    expect(nestedOrder).toEqual(["first", "new"]);
    expect(nested.size).toBe(1);
  });

  test("unwinds creation, movement, connection, content, deletion, and version switch in LIFO order", async () => {
    const har = createVersionCoordinatorHarness({
      node: {
        id: "version-node",
        selected_version_id: "version-a",
        current_asset_id: "asset-version",
      },
      initialVersions: [makeVersion({ id: "version-a", node_id: "version-node" })],
    });
    const unwind: string[] = [];
    const nodes = new Set(["existing", "created"]);
    const positions = new Map([["created", { x: 10, y: 20 }]]);
    const edges = new Set(["created->existing"]);
    const contents = new Map([["created", "asset-new"]]);

    har.undoHistory.push(
      async () => (unwind.push("remove created node"), void nodes.delete("created")),
    );
    har.undoHistory.push(
      async () => (unwind.push("restore position"), void positions.set("created", { x: 0, y: 0 })),
    );
    har.undoHistory.push(
      async () => (unwind.push("remove connection"), void edges.delete("created->existing")),
    );
    har.undoHistory.push(
      async () => (unwind.push("restore content"), void contents.set("created", "asset-old")),
    );
    nodes.delete("created");
    har.undoHistory.push(async () => {
      unwind.push("restore selection");
      nodes.add("created");
      const skipped = restoreSkipNotice(
        restoreRes({ skipped_node_count: 1, skipped_asset_count: 2 }),
      );
      if (skipped) har.calls.undoNotices.push(skipped);
    });
    await har.coordinator.switchVersion(
      "version-node",
      makeVersion({ id: "version-b", node_id: "version-node" }),
    );
    for (let idx = 0; idx < 6; idx += 1) await har.undoHistory.undo();

    expect(unwind).toEqual([
      "restore selection",
      "restore content",
      "remove connection",
      "restore position",
      "remove created node",
    ]);
    expect(har.calls.selects).toEqual([
      { nodeID: "version-node", versionID: "version-b" },
      { nodeID: "version-node", versionID: "version-a" },
    ]);
    expect(har.calls.undoNotices).toEqual(["已恢复，跳过 1 个节点、2 个素材"]);
    expect(har.state.node.selected_version_id).toBe("version-a");
    expect([...nodes]).toEqual(["existing"]);
    expect(positions.get("created")).toEqual({ x: 0, y: 0 });
    expect(edges.size).toBe(0);
    expect(contents.get("created")).toBe("asset-old");
    expect(har.undoHistory.size).toBe(0);
    expect(har.calls.errors).toEqual([]);
    expect(har.calls.queueErrors).toEqual([]);
  });
});

describe("CanvasUndoHistory failures and skip notices", () => {
  test("retains plain failure and consumes removed-material failure without popping newer entry", async () => {
    const plain = createUndo();
    const failure = new Error("plain failure");
    let calls = 0;
    plain.history.push(async () => ((calls += 1), Promise.reject(failure)));
    await expect(plain.history.undo()).rejects.toBe(failure);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(plain.history.size).toBe(1);
    expect(plain.queueErrors).toEqual([failure]);
    expect(plain.notices).toEqual([]);

    const removed = createUndo();
    removed.history.push(async () =>
      Promise.reject(new Error("素材已删除，无法撤销：任务输出已清理")),
    );
    await removed.history.undo();
    await Promise.resolve();
    expect(removed.history.size).toBe(0);
    expect(removed.queueErrors).toEqual([]);
    expect(removed.notices).toEqual(["素材已删除，无法撤销"]);

    const stacked = createUndo();
    stacked.history.push(
      async () => (
        stacked.history.push(async () => {}),
        Promise.reject(new Error("素材已删除，无法撤销"))
      ),
    );
    await stacked.history.undo();
    expect(stacked.history.size).toBe(2);
    expect(stacked.notices).toEqual(["素材已删除，无法撤销"]);
  });

  test.each<[Partial<RestoreNodesResult>, string]>([
    [{}, ""],
    [{ skipped_node_count: 2, skipped_asset_count: 1 }, "已恢复，跳过 2 个节点、1 个素材"],
    [
      {
        skipped_node_count: 1,
        skipped_asset_count: 2,
        skipped_version_count: 3,
        skipped_reference_count: 4,
      },
      "已恢复，跳过 1 个节点、2 个素材、3 个版本、4 条失效连线",
    ],
  ])("restoreSkipNotice(%o)", (ov, expected) =>
    expect(restoreSkipNotice(restoreRes(ov))).toBe(expected),
  );
});
