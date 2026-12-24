import { describe, expect, test } from "bun:test";
import {
  computeCanvasSearchSnapshot,
  findNameMatchRanges,
  reconcileCanvasSearchSelection,
  stepCanvasSearchMatch,
  type CanvasSearchCandidate,
  type CanvasSearchMatch,
} from "@/features/canvas/canvasSearch";
import { resolveCanvasNodeBounds } from "@/features/canvas/nodeGeometry";
import type { FlowInstance } from "@/features/canvas/projectAssetPlacement";

const nodeCandidate = (
  id: string,
  name: string,
  posX = 0,
  posY = 0,
  width = 224,
  height = 126,
): CanvasSearchCandidate => ({ kind: "node", id, name, x: posX, y: posY, width, height });

const groupCandidate = (
  id: string,
  name: string,
  posX = 0,
  posY = 0,
  width = 264,
  height = 178,
): CanvasSearchCandidate => ({ kind: "group", id, name, x: posX, y: posY, width, height });

function fakeFlow(options: {
  internal?: Record<string, unknown>;
  nodes?: Record<string, unknown>;
}): FlowInstance {
  return {
    getInternalNode: (id: string) => options.internal?.[id],
    getNode: (id: string) => options.nodes?.[id],
  } as unknown as FlowInstance;
}

describe("canvas node and group search matching", () => {
  test("trims and lowercases the query and matches node and group names separately without id collisions", () => {
    const snapshot = computeCanvasSearchSnapshot(
      [
        nodeCandidate("shared", "Rain Shot", 0, 0),
        groupCandidate("shared", "rain group", 0, 0, 224, 126),
        nodeCandidate("b", "rainy day", 300, 0),
        nodeCandidate("c", "Sunny", 600, 0),
      ],
      "  RAIN  ",
    );
    expect(snapshot.normalizedQuery).toBe("rain");
    expect(snapshot.matches.map((match) => `${match.kind}:${match.id}`)).toEqual([
      "group:shared",
      "node:shared",
      "node:b",
    ]);
    expect(snapshot.rangesByGroupID.get("shared")).toEqual([{ start: 0, end: 4 }]);
    expect(snapshot.rangesByNodeID.get("shared")).toEqual([{ start: 0, end: 4 }]);
    expect(snapshot.rangesByNodeID.has("c")).toBe(false);
    expect(snapshot.rangesByGroupID.has("b")).toBe(false);
  });

  test("empty or whitespace-only queries clear matches and ranges", () => {
    for (const rawQuery of ["", "   ", "\t\n"]) {
      const snapshot = computeCanvasSearchSnapshot(
        [nodeCandidate("a", "Rain"), groupCandidate("g", "Rain Group")],
        rawQuery,
      );
      expect(snapshot.normalizedQuery).toBe("");
      expect(snapshot.matches).toEqual([]);
      expect(snapshot.rangesByNodeID.size).toBe(0);
      expect(snapshot.rangesByGroupID.size).toBe(0);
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

  test("orders mixed node and group matches by 24px row-clustered reading order and puts groups before nodes at identical coordinates", () => {
    const snapshot = computeCanvasSearchSnapshot(
      [
        nodeCandidate("bottom-right", "Shot", 600, 400),
        nodeCandidate("row2-left", "Shot", 0, 290),
        nodeCandidate("row1-right", "Shot", 400, 10),
        nodeCandidate("row1-left-b", "Shot", 0, 20),
        nodeCandidate("row1-left-a", "Shot", 0, 20),
        // Same exact center as row1-left-a (centerX=112, centerY=83) with lexicographically larger id
        groupCandidate("z-group", "Shot", 0, 20, 224, 126),
        nodeCandidate("other", "Unrelated", 100, 0),
        // Member-wrapped group at row2-left (20/32/20 padding puts centerY 6px above member, same row)
        groupCandidate("row2-group", "Shot", -20, 258, 264, 178),
      ],
      "shot",
    );
    expect(snapshot.matches.map((match) => `${match.kind}:${match.id}`)).toEqual([
      "group:z-group",
      "node:row1-left-a",
      "node:row1-left-b",
      "node:row1-right",
      "group:row2-group",
      "node:row2-left",
      "node:bottom-right",
    ]);
  });
});

describe("canvas search selection reconciliation", () => {
  const nodeMatch = (id: string): CanvasSearchMatch => ({ kind: "node", id, ranges: [] });
  const groupMatch = (id: string): CanvasSearchMatch => ({ kind: "group", id, ranges: [] });

  test("keeps the same active target by (kind, id) and preserves located state only for the active target", () => {
    const previous = [groupMatch("a"), nodeMatch("a"), nodeMatch("b")];
    expect(
      reconcileCanvasSearchSelection(
        [groupMatch("a"), nodeMatch("a"), nodeMatch("b"), nodeMatch("c")],
        previous,
        { kind: "group", id: "a" },
        { kind: "group", id: "a" },
      ),
    ).toEqual({
      activeTarget: { kind: "group", id: "a" },
      locatedTarget: { kind: "group", id: "a" },
    });
    expect(
      reconcileCanvasSearchSelection(
        [nodeMatch("a"), nodeMatch("b")],
        previous,
        { kind: "node", id: "a" },
        { kind: "group", id: "a" },
      ),
    ).toEqual({
      activeTarget: { kind: "node", id: "a" },
      locatedTarget: null,
    });
  });

  test("falls back to the same clamped index when the active target disappears and clears located state", () => {
    const previous = [nodeMatch("a"), groupMatch("b"), nodeMatch("c")];
    expect(
      reconcileCanvasSearchSelection(
        [nodeMatch("a"), nodeMatch("c")],
        previous,
        { kind: "group", id: "b" },
        { kind: "group", id: "b" },
      ),
    ).toEqual({
      activeTarget: { kind: "node", id: "c" },
      locatedTarget: null,
    });
    expect(
      reconcileCanvasSearchSelection(
        [nodeMatch("a")],
        previous,
        { kind: "node", id: "c" },
        { kind: "node", id: "c" },
      ),
    ).toEqual({
      activeTarget: { kind: "node", id: "a" },
      locatedTarget: null,
    });
    expect(
      reconcileCanvasSearchSelection([], previous, { kind: "node", id: "a" }, { kind: "node", id: "a" }),
    ).toEqual({
      activeTarget: null,
      locatedTarget: null,
    });
  });

  test("selects the first candidate when matches passively appear from zero", () => {
    expect(reconcileCanvasSearchSelection([groupMatch("g1"), nodeMatch("a")], [], null, null)).toEqual({
      activeTarget: { kind: "group", id: "g1" },
      locatedTarget: null,
    });
  });

  test("keeps the same active target when spatial reordering moves its index", () => {
    const before = computeCanvasSearchSnapshot(
      [
        nodeCandidate("a", "Shot", 0, 0),
        nodeCandidate("b", "Shot", 400, 0),
        nodeCandidate("c", "Shot", 800, 400),
      ],
      "shot",
    );
    expect(before.matches.map((match) => `${match.kind}:${match.id}`)).toEqual([
      "node:a",
      "node:b",
      "node:c",
    ]);
    const reordered = computeCanvasSearchSnapshot(
      [
        nodeCandidate("a", "Shot", 0, 0),
        nodeCandidate("b", "Shot", 400, 800),
        nodeCandidate("c", "Shot", 800, 400),
      ],
      "shot",
    );
    expect(reordered.matches.map((match) => `${match.kind}:${match.id}`)).toEqual([
      "node:a",
      "node:c",
      "node:b",
    ]);
    expect(
      reconcileCanvasSearchSelection(
        reordered.matches,
        before.matches,
        { kind: "node", id: "b" },
        { kind: "node", id: "b" },
      ),
    ).toEqual({
      activeTarget: { kind: "node", id: "b" },
      locatedTarget: { kind: "node", id: "b" },
    });
    const removed = computeCanvasSearchSnapshot(
      [nodeCandidate("a", "Shot", 0, 0), nodeCandidate("c", "Shot", 800, 400)],
      "shot",
    );
    expect(
      reconcileCanvasSearchSelection(
        removed.matches,
        reordered.matches,
        { kind: "node", id: "b" },
        { kind: "node", id: "b" },
      ),
    ).toEqual({ activeTarget: { kind: "node", id: "c" }, locatedTarget: null });
  });
});

describe("stepCanvasSearchMatch", () => {
  const nodeMatch = (id: string): CanvasSearchMatch => ({ kind: "node", id, ranges: [] });
  const groupMatch = (id: string): CanvasSearchMatch => ({ kind: "group", id, ranges: [] });

  test("returns null for an empty match list", () => {
    expect(stepCanvasSearchMatch([], null, "next")).toBeNull();
    expect(stepCanvasSearchMatch([], { kind: "node", id: "a" }, "prev")).toBeNull();
  });

  test("returns the same target for a single result so it can recenter after panning", () => {
    const only = [groupMatch("only")];
    expect(stepCanvasSearchMatch(only, { kind: "group", id: "only" }, "next")).toEqual({
      kind: "group",
      id: "only",
    });
    expect(stepCanvasSearchMatch(only, { kind: "group", id: "only" }, "prev")).toEqual({
      kind: "group",
      id: "only",
    });
    expect(stepCanvasSearchMatch(only, null, "next")).toEqual({ kind: "group", id: "only" });
  });

  test("cycles forward and backward with wrap-around across mixed node and group matches", () => {
    const list = [groupMatch("a"), nodeMatch("a"), nodeMatch("b")];
    expect(stepCanvasSearchMatch(list, { kind: "group", id: "a" }, "next")).toEqual({
      kind: "node",
      id: "a",
    });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "a" }, "next")).toEqual({
      kind: "node",
      id: "b",
    });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "b" }, "next")).toEqual({
      kind: "group",
      id: "a",
    });
    expect(stepCanvasSearchMatch(list, { kind: "group", id: "a" }, "prev")).toEqual({
      kind: "node",
      id: "b",
    });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "b" }, "prev")).toEqual({
      kind: "node",
      id: "a",
    });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "a" }, "prev")).toEqual({
      kind: "group",
      id: "a",
    });
  });

  test("enters from the start on next and from the end on prev when active target is missing", () => {
    const list = [groupMatch("a"), nodeMatch("b"), nodeMatch("c")];
    expect(stepCanvasSearchMatch(list, null, "next")).toEqual({ kind: "group", id: "a" });
    expect(stepCanvasSearchMatch(list, null, "prev")).toEqual({ kind: "node", id: "c" });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "a" }, "next")).toEqual({
      kind: "group",
      id: "a",
    });
    expect(stepCanvasSearchMatch(list, { kind: "node", id: "gone" }, "prev")).toEqual({
      kind: "node",
      id: "c",
    });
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
