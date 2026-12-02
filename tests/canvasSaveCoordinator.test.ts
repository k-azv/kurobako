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

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("等待条件超时");
    await sleep(5);
  }
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : "未知错误";
}

class TestDraftController implements FlushableDraftController {
  snapshot: { hasFailure: boolean; failureError?: string };
  flushCalls = 0;
  retryCalls = 0;
  discardCalls = 0;
  private readonly onFlush: () => Promise<void>;
  private readonly onRetry: () => Promise<void>;
  private readonly onDiscard: () => Promise<void>;

  constructor({
    hasFailure = false,
    failureError,
    onFlush = async () => {},
    onRetry = async () => {},
    onDiscard = async () => {},
  }: {
    hasFailure?: boolean;
    failureError?: string;
    onFlush?: () => Promise<void>;
    onRetry?: () => Promise<void>;
    onDiscard?: () => Promise<void>;
  } = {}) {
    this.snapshot = { hasFailure, failureError };
    this.onFlush = onFlush;
    this.onRetry = onRetry;
    this.onDiscard = onDiscard;
  }

  async flush(): Promise<void> {
    this.flushCalls += 1;
    await this.onFlush();
  }

  async retry(): Promise<void> {
    this.retryCalls += 1;
    await this.onRetry();
  }

  async discard(): Promise<void> {
    this.discardCalls += 1;
    await this.onDiscard();
  }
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

describe("CanvasSerialQueue", () => {
  test("matches a handwritten tail chain for single-hop microtask ordering", async () => {
    const queue = new CanvasSerialQueue();
    const queueOrder: string[] = [];
    const manualOrder: string[] = [];
    let manualTail = Promise.resolve();
    const runQueue = async (label: string) => {
      queueOrder.push(`${label}:start`);
      await Promise.resolve();
      queueOrder.push(`${label}:end`);
    };
    const runManual = async (label: string) => {
      manualOrder.push(`${label}:start`);
      await Promise.resolve();
      manualOrder.push(`${label}:end`);
    };
    const enqueueManual = (work: () => Promise<void>) => {
      const next = manualTail.then(work);
      manualTail = next.catch(() => {});
      return next;
    };

    const queueResults = [
      queue.enqueue(() => runQueue("first")),
      queue.enqueue(() => runQueue("second")),
    ];
    const manualResults = [
      enqueueManual(() => runManual("first")),
      enqueueManual(() => runManual("second")),
    ];
    queueOrder.push("sync");
    manualOrder.push("sync");

    await Promise.all([...queueResults, ...manualResults]);

    expect(queueOrder).toEqual(manualOrder);
  });

  test("continues after a failure and only reports failures when requested", async () => {
    const reported: unknown[] = [];
    const queue = new CanvasSerialQueue((error) => reported.push(error));
    const order: string[] = [];
    const reportedFailure = new Error("reported");
    const silentFailure = new Error("silent");

    const first = queue.enqueue(async () => {
      order.push("first");
      throw reportedFailure;
    });
    const second = queue.enqueue(async () => {
      order.push("second");
      throw silentFailure;
    }, false);
    const third = queue.enqueue(async () => {
      order.push("third");
      return "done";
    });

    await expect(first).rejects.toBe(reportedFailure);
    await expect(second).rejects.toBe(silentFailure);
    await expect(third).resolves.toBe("done");
    await Promise.resolve();

    expect(order).toEqual(["first", "second", "third"]);
    expect(reported).toEqual([reportedFailure]);
  });

  test("waitTail waits only the tail present at call time and adds no empty task", async () => {
    const queue = new CanvasSerialQueue();
    const emptyTailMarkers: string[] = [];
    const emptyTail = queue.waitTail();
    emptyTail.then(() => emptyTailMarkers.push("tail"));
    await Promise.resolve();
    expect(emptyTailMarkers).toEqual(["tail"]);

    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    let secondDone = false;
    const first = queue.enqueue(async () => {
      await firstGate.promise;
    });
    const waited = queue.waitTail();
    const second = queue.enqueue(async () => {
      await secondGate.promise;
      secondDone = true;
    });

    firstGate.resolve();
    await first;
    await waited;
    await Promise.resolve();
    expect(secondDone).toBe(false);

    secondGate.resolve();
    await second;
  });
});

describe("CanvasSaveCoordinator microtask boundaries", () => {
  test("does not flush a position save enqueued after the second tail wait", async () => {
    const events: string[] = [];
    const controller = new TestDraftController({
      onFlush: async () => {
        events.push("draft");
      },
    });
    const harness = createCanvasHarness({
      controllers: [controller],
      saveNodePositions: async () => {
        events.push("position");
      },
    });

    const flushing = harness.coordinator.flushPending();
    let positionSave: Promise<void> | undefined;
    // 原 Canvas.tsx 在第二次尾部等待的续体中完成位置检查与草稿枚举
    queueMicrotask(() => {
      queueMicrotask(() => {
        positionSave = harness.positions.enqueueMove([{ id: "node", x: 1, y: 2, z_index: 3 }]);
      });
    });

    await flushing;
    await positionSave;
    expect(events).toEqual(["draft", "position"]);
  });

  test("does not flush a rejecting draft controller registered after the second tail wait", async () => {
    const controllers: FlushableDraftController[] = [];
    const harness = createCanvasHarness({ controllers });
    const lateController = new TestDraftController({
      onFlush: async () => {
        throw new Error("late rejection");
      },
    });

    const flushing = harness.coordinator.flushPending();
    queueMicrotask(() => {
      queueMicrotask(() => {
        controllers.push(lateController);
      });
    });

    await expect(flushing).resolves.toBeUndefined();
    expect(lateController.flushCalls).toBe(0);
  });
});

test("retries failed positions before enumerating draft controllers", async () => {
  const events: string[] = [];
  const controller = new TestDraftController({
    onFlush: async () => {
      events.push("draft");
    },
  });
  const harness = createCanvasHarness({
    controllers: [controller],
    saveNodePositions: async () => {
      if (!events.length) {
        events.push("failed");
        throw new Error("position write failed");
      }
      events.push("retried");
    },
  });

  await expect(
    harness.positions.enqueueMove([{ id: "node", x: 1, y: 2, z_index: 3 }]),
  ).rejects.toThrow("position write failed");
  await harness.coordinator.flushPending();
  expect(events).toEqual(["failed", "retried", "draft"]);
});

describe("CanvasSaveCoordinator text saves", () => {
  test("debounces edits for 260ms and ignores task-locked nodes", async () => {
    const harness = createCanvasHarness();
    harness.lockedNodes.add("locked");
    harness.coordinator.stageText("locked", "blocked");
    harness.coordinator.stageText("node", "first");
    await sleep(120);
    const secondEditAt = performance.now();
    harness.coordinator.stageText("node", "second");
    await waitUntil(() => harness.textSaves.length === 1);
    const elapsedSinceSecondEdit = performance.now() - secondEditAt;
    expect(harness.textSaves).toEqual([{ nodeID: "node", body: "second" }]);
    expect(elapsedSinceSecondEdit).toBeGreaterThan(200);
    expect(elapsedSinceSecondEdit).toBeLessThan(1200);
    expect(harness.textRevisions).toEqual(["node", "node"]);
    await harness.coordinator.flushPending();
    expect(harness.textSaves).toHaveLength(1);
    harness.coordinator.clearTimers();
  });

  test("keeps a newer dirty body when an older save resolves", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = createCanvasHarness({
      saveTextBody: async (nodeID, body) => {
        if (body === "old") {
          started.resolve();
          await release.promise;
        }
        return textNode(nodeID, body);
      },
    });

    harness.coordinator.stageText("node", "old");
    const flushingOld = harness.coordinator.flushTextAndWait("node");
    await started.promise;
    harness.coordinator.stageText("node", "new");
    release.resolve();
    await flushingOld;
    await harness.coordinator.flushTextAndWait("node");

    expect(harness.textSaves).toEqual([
      { nodeID: "node", body: "old" },
      { nodeID: "node", body: "new" },
    ]);
    harness.coordinator.clearTimers();
  });

  test("continues other text nodes, throws the first failure, and retries only dirty text", async () => {
    let failFirst = true;
    const harness = createCanvasHarness({
      saveTextBody: async (nodeID, body) => {
        if (nodeID === "first" && failFirst) throw new Error("first failed");
        return textNode(nodeID, body);
      },
    });
    harness.coordinator.stageText("first", "one");
    harness.coordinator.stageText("second", "two");

    await expect(harness.coordinator.flushPending()).rejects.toThrow("first failed");
    expect(harness.textSaves.map((save) => save.nodeID)).toEqual(["first", "second"]);
    expect(harness.errors).toContain("first failed");

    failFirst = false;
    await harness.coordinator.flushPending();
    expect(harness.textSaves.map((save) => save.nodeID)).toEqual(["first", "second", "first"]);
  });

  test("uses the unsaved-text fallback for a non-Error failure", async () => {
    const harness = createCanvasHarness({
      saveTextBody: async () => {
        throw undefined;
      },
    });
    harness.coordinator.stageText("node", "body");

    await expect(harness.coordinator.flushPending()).rejects.toThrow("文本内容仍有未保存的变更");
    expect(harness.errors).toEqual(["文本内容仍有未保存的变更"]);
  });
});

describe("CanvasSaveCoordinator positions", () => {
  test("waits the queue tail and retains newer revisions until a successful batch retry", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const markerStarted = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        if (harness.positionSaves.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
          return;
        }
        if (harness.positionSaves.length === 2) {
          secondStarted.resolve();
          await releaseSecond.promise;
          throw new Error("second position save failed");
        }
      },
    });
    const firstPosition = { id: "node", x: 10, y: 20, z_index: 1 };
    const secondPosition = { id: "node", x: 30, y: 40, z_index: 2 };

    const first = harness.positions.enqueueMove([firstPosition]);
    await firstStarted.promise;
    const second = harness.positions.enqueueMove([secondPosition]);
    releaseFirst.resolve();
    await first;
    await secondStarted.promise;
    releaseSecond.resolve();
    await expect(second).rejects.toThrow("second position save failed");

    const marker = harness.queue.enqueue(async () => {
      markerStarted.resolve();
      await releaseMarker.promise;
    });
    const flushing = harness.coordinator.flushPending();
    await markerStarted.promise;
    expect(harness.positionSaves).toHaveLength(2);
    await sleep(0);
    expect(harness.positionSaves).toHaveLength(2);

    releaseMarker.resolve();
    await marker;
    await flushing;
    expect(harness.positionSaves).toHaveLength(3);
    expect(harness.positionSaves[2]).toEqual([secondPosition]);
    expect(harness.undoHistory.size).toBe(2);

    await harness.coordinator.flushPending();
    expect(harness.positionSaves).toHaveLength(3);
  });

  test("reports and throws a direct pending-position failure", async () => {
    const harness = createCanvasHarness({
      saveNodePositions: async () => {
        throw new Error("position write failed");
      },
    });
    const queued = harness.positions.enqueueMove([{ id: "node", x: 1, y: 2, z_index: 3 }]);
    await expect(queued).rejects.toThrow("position write failed");

    await expect(harness.coordinator.flushPending()).rejects.toThrow("position write failed");
    expect(harness.positionErrors.at(-1)).toBe("position write failed");
    expect(harness.positionSaves).toHaveLength(2);
  });
});

describe("CanvasPositionCoordinator recovery", () => {
  const original = { id: "node", x: 0, y: 0, z_index: 0 };
  const first = { id: "node", x: 10, y: 20, z_index: 1 };
  const second = { id: "node", x: 30, y: 40, z_index: 2 };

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

describe("CanvasSaveCoordinator draft controllers", () => {
  test("flushes controllers concurrently and throws the first rejection by enumeration order", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const first = new TestDraftController({
      onFlush: async () => {
        firstStarted.resolve();
        await firstGate.promise;
        throw new Error("first rejection");
      },
    });
    const second = new TestDraftController({
      onFlush: async () => {
        secondStarted.resolve();
        await secondGate.promise;
        throw new Error("second rejection");
      },
    });
    const harness = createCanvasHarness({ controllers: [first, second] });

    const flushing = harness.coordinator.flushPending();
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    firstGate.resolve();
    secondGate.resolve();

    await expect(flushing).rejects.toThrow("first rejection");
    expect(harness.errors.at(-1)).toBe("first rejection");
  });

  test("checks hasFailure after settled flushes and rejects with that failure", async () => {
    const controller = new TestDraftController({
      hasFailure: true,
      failureError: "saved draft remains failed",
    });
    const harness = createCanvasHarness({ controllers: [controller] });

    await expect(harness.coordinator.flushPending()).rejects.toThrow("saved draft remains failed");
    expect(controller.flushCalls).toBe(1);
    expect(harness.errors.at(-1)).toBe("");
  });

  test("clears the canvas error for a tracked rejection but still rejects", async () => {
    const controller = new TestDraftController({
      hasFailure: true,
      failureError: "tracked draft failure",
      onFlush: async () => {
        throw new Error("tracked draft failure");
      },
    });
    const harness = createCanvasHarness({ controllers: [controller] });

    await expect(harness.coordinator.flushPending()).rejects.toThrow("tracked draft failure");
    expect(harness.errors.at(-1)).toBe("");
  });

  test("deduplicates tracked retry errors and clears the error on success", async () => {
    let trackedAttempts = 0;
    const tracked = new TestDraftController({
      hasFailure: true,
      failureError: "retry still blocked",
      onRetry: async () => {
        trackedAttempts += 1;
        if (trackedAttempts === 1) throw new Error("retry still blocked");
        tracked.snapshot = { hasFailure: false };
      },
    });
    const succeeded = new TestDraftController({
      hasFailure: true,
      onRetry: async () => {
        succeeded.snapshot = { hasFailure: false };
      },
    });
    const harness = createCanvasHarness({ controllers: [tracked, succeeded] });

    await harness.coordinator.retryFailedDrafts();
    expect(tracked.retryCalls).toBe(1);
    expect(succeeded.retryCalls).toBe(1);
    expect(harness.errors.at(-1)).toBe("");

    await harness.coordinator.retryFailedDrafts();
    expect(trackedAttempts).toBe(2);
    expect(harness.errors.at(-1)).toBe("");
  });

  test("reports an untracked retry error and discards failed controllers", async () => {
    const untracked = new TestDraftController({
      hasFailure: true,
      failureError: "older error",
      onRetry: async () => {
        throw new Error("new untracked error");
      },
    });
    const harness = createCanvasHarness({ controllers: [untracked] });

    await harness.coordinator.retryFailedDrafts();
    expect(harness.errors.at(-1)).toBe("new untracked error");

    await harness.coordinator.discardFailedDrafts();
    expect(untracked.discardCalls).toBe(1);
    expect(harness.errors.at(-1)).toBe("");
  });
});
