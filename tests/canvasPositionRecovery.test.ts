import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import {
  CanvasSaveCoordinator,
  type FlushableDraftController,
} from "@/features/canvas/canvasSaveCoordinator";
import { CanvasPositionCoordinator } from "@/features/canvas/canvasPositionCoordinator";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import type { CanvasNode, Node, Position } from "@/mygo";

function textNode(id: string, body: string): Node {
  return {
    node_references: [],
    draft_assets: [],
    id,
    project_id: "project",
    type: "text",
    type_locked: false,
    current_asset_id: "",
    selected_version_id: "",
    next_version_number: 1,
    version_count: 0,
    text_body: body,
  };
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : "未知错误";
}

function createCanvasHarness({
  debounceMs,
  saveTextBody,
  saveNodePositions,
  controllers = [],
}: {
  debounceMs?: number;
  saveTextBody?: (nodeID: string, body: string) => Promise<Node>;
  saveNodePositions?: (positions: Position[]) => Promise<void>;
  controllers?: FlushableDraftController[];
} = {}) {
  const queue = new CanvasSerialQueue();
  const errors: string[] = [];
  const textSaves: Array<{ nodeID: string; body: string }> = [];
  const positionSaves: Position[][] = [];
  const textRevisions: string[] = [];
  const savedNodes: Node[] = [];
  const lockedNodes = new Set<string>();
  const positionErrors: string[] = [];
  const undoHistory = new CanvasUndoHistory({ queue, formatError, onNotice: () => {} });
  const records = new Map<string, CanvasNode>([
    ["node", { node: textNode("node", ""), x: 0, y: 0, width: 224, height: 126, z_index: 0 }],
  ]);
  const positions = new CanvasPositionCoordinator({
    queue,
    undoHistory,
    getRecords: () => [...records.values()],
    savePositions: async (batch) => {
      positionSaves.push(batch);
      if (saveNodePositions) await saveNodePositions(batch);
    },
    applySavedPositions: (batch) => {
      for (const { id, ...layout } of batch) {
        const before = records.get(id);
        if (before) records.set(id, { ...before, ...layout });
      }
    },
    projectPendingPositions: () => {},
    formatError,
    onError: (error) => positionErrors.push(error),
  });
  const coordinator = new CanvasSaveCoordinator({
    queue,
    saveTextBody: async (nodeID, body) => {
      textSaves.push({ nodeID, body });
      if (saveTextBody) return saveTextBody(nodeID, body);
      return textNode(nodeID, body);
    },
    flushPositions: () => positions.flushPositions(),
    getDraftControllers: () => controllers,
    isTaskLocked: (nodeID) => lockedNodes.has(nodeID),
    formatError,
    onError: (message) => errors.push(message),
    clearErrorIfCurrent: () => {},
    onTextSaved: (node) => savedNodes.push(node),
    onTextRevisionChange: (nodeID) => textRevisions.push(nodeID),
    debounceMs,
  });
  return {
    queue,
    coordinator,
    positions,
    records,
    undoHistory,
    positionErrors,
    errors,
    textSaves,
    positionSaves,
    textRevisions,
    savedNodes,
    lockedNodes,
  };
}

const original = { id: "node", x: 0, y: 0, z_index: 0 };
const first = { id: "node", x: 10, y: 20, z_index: 1 };
const second = { id: "node", x: 30, y: 40, z_index: 2 };

describe("CanvasPositionCoordinator recovery", () => {
  test("committed undo supersedes the failed position and flush stays at the reverted layout", async () => {
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (harness.positionSaves.length === 2) throw new Error("position write failed");
      },
    });
    await harness.positions.enqueueMove([first]);
    await expect(harness.positions.enqueueMove([second])).rejects.toThrow("position write failed");
    expect(harness.positions.getPendingPosition("node")).toEqual(second);

    await harness.undoHistory.undo();
    expect(harness.positionErrors.at(-1)).toBe("");
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();
    expect(harness.records.get("node")).toMatchObject({ x: 0, y: 0, z_index: 0 });
    await harness.coordinator.flushPending();
    expect(harness.positionSaves).toEqual([[first], [second], [original]]);
  });

  test("in-place retry commits the latest failed revision and registers an undo", async () => {
    let blocked = true;
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (blocked) throw new Error("position write failed");
      },
    });
    await expect(harness.positions.enqueueMove([first])).rejects.toThrow("position write failed");
    await expect(harness.positions.enqueueMove([second])).rejects.toThrow("position write failed");
    expect(harness.positionErrors.at(-1)).toBe("position write failed");
    expect(harness.undoHistory.size).toBe(0);

    blocked = false;
    await harness.positions.retryFailedPositions();
    expect(harness.positionSaves).toEqual([[first], [second], [second]]);
    expect(harness.records.get("node")).toMatchObject({ x: 30, y: 40, z_index: 2 });
    expect(harness.positionErrors.at(-1)).toBe("");
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();

    await harness.undoHistory.undo();
    expect(harness.positionSaves.at(-1)).toEqual([original]);
  });

  test("failed undo keeps its reverse target for retry without another undo entry", async () => {
    let failUndo = true;
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (failUndo && harness.positionSaves.length === 2) {
          throw new Error("undo position failed");
        }
      },
    });
    await harness.positions.enqueueMove([first]);

    await harness.undoHistory.undo();
    expect(harness.positionErrors.at(-1)).toBe("undo position failed");
    expect(harness.positions.getPendingPosition("node")).toEqual(original);
    expect(harness.records.get("node")).toMatchObject({ x: 10, y: 20, z_index: 1 });
    expect(harness.undoHistory.size).toBe(0);

    failUndo = false;
    await harness.coordinator.flushPending();
    expect(harness.positionSaves).toEqual([[first], [original], [original]]);
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();
    expect(harness.records.get("node")).toMatchObject({ x: 0, y: 0, z_index: 0 });
    expect(harness.undoHistory.size).toBe(0);
  });

  test("failed move followed by failed undo retries the undo target instead of the move", async () => {
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (harness.positionSaves.length === 2 || harness.positionSaves.length === 3) {
          throw new Error("position write failed");
        }
      },
    });
    await harness.positions.enqueueMove([first]);
    await expect(harness.positions.enqueueMove([second])).rejects.toThrow("position write failed");

    await harness.undoHistory.undo();
    expect(harness.positions.getPendingPosition("node")).toEqual(original);
    expect(harness.records.get("node")).toMatchObject({ x: 10, y: 20, z_index: 1 });
    expect(harness.undoHistory.size).toBe(0);

    await harness.positions.retryFailedPositions();
    expect(harness.positionSaves).toEqual([[first], [second], [original], [original]]);
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();
    expect(harness.records.get("node")).toMatchObject({ x: 0, y: 0, z_index: 0 });
    expect(harness.undoHistory.size).toBe(0);
  });

  test("queued undo writes its target before a later registered move", async () => {
    const third = { id: "node", x: 60, y: 70, z_index: 3 };
    const harness = createCanvasHarness();
    await harness.positions.enqueueMove([first]);

    const undo = harness.undoHistory.undo();
    const laterMove = harness.positions.enqueueMove([third]);
    await undo;
    await laterMove;

    expect(harness.positionSaves).toEqual([[first], [original], [third]]);
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();
    expect(harness.records.get("node")).toMatchObject({ x: 60, y: 70, z_index: 3 });
    expect(harness.undoHistory.size).toBe(1);

    await harness.undoHistory.undo();
    expect(harness.positionSaves.at(-1)).toEqual([original]);
    expect(harness.records.get("node")).toMatchObject({ x: 0, y: 0, z_index: 0 });
  });
});

describe("CanvasPositionCoordinator recovery", () => {

  test("undo preserves a newer drag staged while its write is in flight", async () => {
    const undoStarted = Promise.withResolvers<void>();
    const releaseUndo = Promise.withResolvers<void>();
    const third = { id: "node", x: 60, y: 70, z_index: 3 };
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        switch (harness.positionSaves.length) {
          case 2:
          case 4:
            throw new Error("position write failed");
          case 3:
            undoStarted.resolve();
            await releaseUndo.promise;
        }
      },
    });
    await harness.positions.enqueueMove([first]);
    await expect(harness.positions.enqueueMove([second])).rejects.toThrow("position write failed");

    const undo = harness.undoHistory.undo();
    await undoStarted.promise;
    const laterMove = harness.positions.enqueueMove([third]);
    releaseUndo.resolve();
    await undo;
    await expect(laterMove).rejects.toThrow("position write failed");
    expect(harness.positions.getPendingPosition("node")).toEqual(third);
    await harness.coordinator.flushPending();
    expect(harness.positionSaves).toEqual([[first], [second], [original], [third], [third]]);
  });

  test("failed undo in flight preserves a newer pending revision", async () => {
    const undoStarted = Promise.withResolvers<void>();
    const releaseUndo = Promise.withResolvers<void>();
    const third = { id: "node", x: 60, y: 70, z_index: 3 };
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (harness.positionSaves.length === 2) {
          undoStarted.resolve();
          await releaseUndo.promise;
          throw new Error("undo position failed");
        }
        if (harness.positionSaves.length === 3) {
          throw new Error("later position failed");
        }
      },
    });
    await harness.positions.enqueueMove([first]);

    const undo = harness.undoHistory.undo();
    await undoStarted.promise;
    const laterMove = harness.positions.enqueueMove([third]);
    releaseUndo.resolve();
    await undo;
    await expect(laterMove).rejects.toThrow("later position failed");

    expect(harness.positionErrors).not.toContain("undo position failed");
    expect(harness.positionErrors.at(-1)).toBe("later position failed");
    expect(harness.positions.getPendingPosition("node")).toEqual(third);
    expect(harness.undoHistory.size).toBe(0);

    await harness.positions.retryFailedPositions();
    expect(harness.positionSaves).toEqual([[first], [original], [third], [third]]);
    expect(harness.positions.getPendingPosition("node")).toBeUndefined();
    expect(harness.records.get("node")).toMatchObject({ x: 60, y: 70, z_index: 3 });
  });
});
