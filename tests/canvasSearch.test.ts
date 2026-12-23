import { describe, expect, test } from "bun:test";
import {
  computeCanvasSearchSnapshot,
  findNameMatchRanges,
  reconcileCanvasSearchSelection,
  stepCanvasSearchMatch,
  type CanvasSearchCandidate,
} from "@/features/canvas/canvasSearch";
import { resolveCanvasNodeBounds } from "@/features/canvas/nodeGeometry";
import type { FlowInstance } from "@/features/canvas/projectAssetPlacement";

const candidate = (
  id: string,
  name: string,
  posX = 0,
  posY = 0,
  width = 224,
  height = 126,
): CanvasSearchCandidate => ({ id, name, x: posX, y: posY, width, height });

function fakeFlow(options: {
  internal?: Record<string, unknown>;
  nodes?: Record<string, unknown>;
}): FlowInstance {
  return {
    getInternalNode: (id: string) => options.internal?.[id],
    getNode: (id: string) => options.nodes?.[id],
  } as unknown as FlowInstance;
}

describe("canvas node search matching", () => {
  test("trims and lowercases the query and matches node names only", () => {
    const snapshot = computeCanvasSearchSnapshot(
      [
        candidate("a", "Rain Shot"),
        candidate("b", "rainy day"),
        candidate("c", "Sunny"),
      ],
      "  RAIN  ",
    );
    expect(snapshot.normalizedQuery).toBe("rain");
    expect(snapshot.matches.map((match) => match.nodeID)).toEqual(["a", "b"]);
    expect(snapshot.matches[0]?.ranges).toEqual([{ start: 0, end: 4 }]);
    expect(snapshot.rangesByNodeID.get("a")).toEqual([{ start: 0, end: 4 }]);
    expect(snapshot.rangesByNodeID.has("c")).toBe(false);
  });

  test("empty or whitespace-only queries clear matches and ranges", () => {
    for (const rawQuery of ["", "   ", "\t\n"]) {
      const snapshot = computeCanvasSearchSnapshot([candidate("a", "Rain")], rawQuery);
      expect(snapshot.normalizedQuery).toBe("");
      expect(snapshot.matches).toEqual([]);
      expect(snapshot.rangesByNodeID.size).toBe(0);
    }
  });

  test("finds multiple non-overlapping case-insensitive ranges", () => {
    expect(findNameMatchRanges("Rain rain RAIN", "rain")).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 10, end: 14 },
    ]);
    expect(findNameMatchRanges("aaa", "aa")).toEqual([{ start: 0, end: 2 }]);
    expect(findNameMatchRanges("雨夜-雨夜", "雨夜")).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
    ]);
  });

  test("maps ranges back to original UTF-16 offsets when lowercasing changes length", () => {
    const name = "İstanbul";
    expect(name.toLowerCase().length).not.toBe(name.length);
    const ranges = findNameMatchRanges(name, "stan");
    expect(ranges).toEqual([{ start: 1, end: 5 }]);
    expect(name.slice(ranges[0]!.start, ranges[0]!.end)).toBe("stan");
  });

  test("orders matches by spatial reading order with row clustering and id tie-breaks", () => {
    const snapshot = computeCanvasSearchSnapshot(
      [
        candidate("bottom-right", "Shot", 600, 400),
        candidate("row2-left", "Shot", 0, 290),
        candidate("row1-right", "Shot", 400, 10),
        candidate("row1-left-b", "Shot", 0, 20),
        candidate("row1-left-a", "Shot", 0, 20),
        candidate("other", "Unrelated", 100, 0),
      ],
      "shot",
    );
    expect(snapshot.matches.map((match) => match.nodeID)).toEqual([
      "row1-left-a",
      "row1-left-b",
      "row1-right",
      "row2-left",
      "bottom-right",
    ]);
  });
});

describe("canvas search selection reconciliation", () => {
  const matches = (...ids: string[]) => ids.map((nodeID) => ({ nodeID, ranges: [] }));

  test("keeps the same active node and preserves located state only for the active node", () => {
    const previous = matches("a", "b");
    expect(reconcileCanvasSearchSelection(matches("a", "b", "c"), previous, "b", "b")).toEqual({
      activeNodeID: "b",
      locatedNodeID: "b",
    });
    expect(reconcileCanvasSearchSelection(matches("a", "b"), previous, "a", "b")).toEqual({
      activeNodeID: "a",
      locatedNodeID: null,
    });
  });

  test("falls back to the same index when the active node disappears and clears located state", () => {
    const previous = matches("a", "b", "c");
    expect(reconcileCanvasSearchSelection(matches("a", "c"), previous, "b", "b")).toEqual({
      activeNodeID: "c",
      locatedNodeID: null,
    });
    expect(reconcileCanvasSearchSelection(matches("a"), previous, "c", "c")).toEqual({
      activeNodeID: "a",
      locatedNodeID: null,
    });
    expect(reconcileCanvasSearchSelection([], previous, "a", "a")).toEqual({
      activeNodeID: null,
      locatedNodeID: null,
    });
  });

  test("selects the first candidate when matches passively appear from zero", () => {
    expect(reconcileCanvasSearchSelection(matches("a", "b"), [], null, null)).toEqual({
      activeNodeID: "a",
      locatedNodeID: null,
    });
  });

  test("keeps the same active node when spatial reordering moves its index", () => {
    const before = computeCanvasSearchSnapshot(
      [
        candidate("a", "Shot", 0, 0),
        candidate("b", "Shot", 400, 0),
        candidate("c", "Shot", 800, 400),
      ],
      "shot",
    );
    expect(before.matches.map((match) => match.nodeID)).toEqual(["a", "b", "c"]);
    const reordered = computeCanvasSearchSnapshot(
      [
        candidate("a", "Shot", 0, 0),
        candidate("b", "Shot", 400, 800),
        candidate("c", "Shot", 800, 400),
      ],
      "shot",
    );
    expect(reordered.matches.map((match) => match.nodeID)).toEqual(["a", "c", "b"]);
    expect(
      reconcileCanvasSearchSelection(reordered.matches, before.matches, "b", "b"),
    ).toEqual({ activeNodeID: "b", locatedNodeID: "b" });
    const removed = computeCanvasSearchSnapshot(
      [candidate("a", "Shot", 0, 0), candidate("c", "Shot", 800, 400)],
      "shot",
    );
    expect(
      reconcileCanvasSearchSelection(removed.matches, reordered.matches, "b", "b"),
    ).toEqual({ activeNodeID: "c", locatedNodeID: null });
  });
});

describe("stepCanvasSearchMatch", () => {
  const matches = (...ids: string[]) => ids.map((nodeID) => ({ nodeID, ranges: [] }));

  test("returns null for an empty match list", () => {
    expect(stepCanvasSearchMatch([], null, "next")).toBeNull();
    expect(stepCanvasSearchMatch([], "a", "prev")).toBeNull();
  });

  test("returns the same node for a single result so it can recenter after panning", () => {
    expect(stepCanvasSearchMatch(matches("only"), "only", "next")).toBe("only");
    expect(stepCanvasSearchMatch(matches("only"), "only", "prev")).toBe("only");
    expect(stepCanvasSearchMatch(matches("only"), null, "next")).toBe("only");
  });

  test("cycles forward and backward with wrap-around across multiple matches", () => {
    const list = matches("a", "b", "c");
    expect(stepCanvasSearchMatch(list, "a", "next")).toBe("b");
    expect(stepCanvasSearchMatch(list, "b", "next")).toBe("c");
    expect(stepCanvasSearchMatch(list, "c", "next")).toBe("a");
    expect(stepCanvasSearchMatch(list, "a", "prev")).toBe("c");
    expect(stepCanvasSearchMatch(list, "c", "prev")).toBe("b");
    expect(stepCanvasSearchMatch(list, "b", "prev")).toBe("a");
  });

  test("enters from the start on next and from the end on prev when active node is missing", () => {
    const list = matches("a", "b", "c");
    expect(stepCanvasSearchMatch(list, null, "next")).toBe("a");
    expect(stepCanvasSearchMatch(list, null, "prev")).toBe("c");
    expect(stepCanvasSearchMatch(list, "gone", "next")).toBe("a");
    expect(stepCanvasSearchMatch(list, "gone", "prev")).toBe("c");
  });
});

describe("resolveCanvasNodeBounds", () => {
  test("prefers authoritative layoutWidth/media and controlled position over stale measured or record values", () => {
    const flow = fakeFlow({
      internal: {
        "node-1": {
          position: { x: 10, y: 20 },
          measured: { width: 224, height: 126 },
          internals: { positionAbsolute: { x: 10, y: 20 } },
        },
      },
      nodes: { "node-1": { position: { x: 12, y: 22 } } },
    });
    const bounds = resolveCanvasNodeBounds(
      "node-1",
      flow,
      {
        id: "node-1",
        type: "image",
        position: { x: 90, y: 80 },
        measured: { width: 224, height: 126 },
        data: {
          layoutWidth: 400,
          layoutHeight: 126,
          media: { width: 800, height: 400 },
        },
      } as never,
      { node: { type: "image" }, x: 1, y: 2, width: 200, height: 100, z_index: 1 } as never,
    );
    expect(bounds).toEqual({ x: 90, y: 80, width: 400, height: 200 });
  });

  test("prefers React Flow absolute position for nodes with a parent", () => {
    const flow = fakeFlow({
      internal: {
        "child-1": {
          position: { x: 10, y: 20 },
          measured: { width: 224, height: 126 },
          internals: { positionAbsolute: { x: 310, y: 420 } },
        },
      },
      nodes: { "child-1": { position: { x: 10, y: 20 }, parentId: "group-1" } },
    });
    const bounds = resolveCanvasNodeBounds(
      "child-1",
      flow,
      {
        id: "child-1",
        type: "image",
        position: { x: 10, y: 20 },
        parentId: "group-1",
      } as never,
      undefined,
    );
    expect(bounds).toEqual({ x: 310, y: 420, width: 224, height: 126 });
  });

  test("resolves size priority and audio default height from layout, media, flow, and record fallbacks", () => {
    const flow = fakeFlow({
      nodes: {
        "node-1": { position: { x: 5, y: 6 }, width: 260, height: 140 },
      },
    });
    expect(
      resolveCanvasNodeBounds(
        "node-1",
        flow,
        {
          id: "node-1",
          type: "image",
          position: { x: 5, y: 6 },
          data: { layoutWidth: 320, layoutHeight: 126, media: { width: 1600, height: 800 } },
        } as never,
        { node: { type: "image" }, x: 5, y: 6, width: 200, height: 100, z_index: 1 } as never,
      ),
    ).toEqual({ x: 5, y: 6, width: 320, height: 160 });

    expect(
      resolveCanvasNodeBounds(
        "node-2",
        null,
        { id: "node-2", type: "audio", position: { x: 1, y: 2 } } as never,
        undefined,
      ),
    ).toEqual({ x: 1, y: 2, width: 224, height: 64 });

    expect(
      resolveCanvasNodeBounds(
        "node-3",
        null,
        undefined,
        { node: { type: "image" }, x: 7, y: 8, width: 180, height: 90, z_index: 1 } as never,
      ),
    ).toEqual({ x: 7, y: 8, width: 180, height: 180 / (16 / 9) });

    expect(resolveCanvasNodeBounds("missing", null, undefined, undefined)).toBeNull();
  });
});
