import { describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import {
  CanvasSaveCoordinator,
  type FlushableDraftController,
} from "@/features/canvas/canvasSaveCoordinator";
import { CanvasPositionCoordinator } from "@/features/canvas/canvasPositionCoordinator";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import type { CanvasNode, Node, Position } from "@/mygo";
import { makeCanvasNode, makeNode } from "./helpers/factories";

const textNode = (id: string, body: string): Node =>
  makeNode({ id, type: "text", name: "文本 1", text_body: body });
const fmtErr = (cause: unknown) => (cause instanceof Error ? cause.message : "未知错误");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const defer = () => Promise.withResolvers<void>();
const defer2 = () => [defer(), defer()] as const;
const pt = (posX: number, posY: number, zIndex: number): Position => ({
  id: "node",
  x: posX,
  y: posY,
  z_index: zIndex,
});
const [orig, pos1, pos2, pos3] = [pt(0, 0, 0), pt(10, 20, 1), pt(30, 40, 2), pt(60, 70, 3)];
const noop = () => {};

async function waitUntil(pred: () => boolean, timeoutMs = 1500) {
  for (const end = Date.now() + timeoutMs; !pred();) {
    if (Date.now() >= end) throw new Error("等待条件超时");
    await sleep(5);
  }
}

function makeCtrl(
  hasFailure = false,
  failureError?: string,
  onFlush?: () => Promise<void>,
  onRetry?: () => Promise<void>,
) {
  const snapshot: { hasFailure: boolean; failureError?: string } = { hasFailure, failureError };
  const ctrl = {
    snapshot,
    flushCalls: 0,
    discardCalls: 0,
    flush: async () => {
      ctrl.flushCalls += 1;
      await onFlush?.();
    },
    retry: async () => {
      await onRetry?.();
    },
    discard: async () => {
      ctrl.discardCalls += 1;
    },
  };
  return ctrl;
}

function makeHar(
  opts: {
    saveTextBody?: (id: string, body: string) => Promise<Node>;
    savePositions?: (batch: Position[]) => Promise<void>;
    controllers?: FlushableDraftController[];
  } = {},
) {
  const queue = new CanvasSerialQueue();
  const [errors, posErrors, textRevs]: [string[], string[], string[]] = [[], [], []];
  const [textSaves, positionSaves]: [Array<{ nodeID: string; body: string }>, Position[][]] = [
    [],
    [],
  ];
  const lockedNodes = new Set<string>();
  const undoHistory = new CanvasUndoHistory({ queue, formatError: fmtErr, onNotice: noop });
  const records = new Map<string, CanvasNode>([
    ["node", makeCanvasNode({ node: textNode("node", ""), x: 0, y: 0, z_index: 0 })],
  ]);
  const positions = new CanvasPositionCoordinator({
    queue,
    undoHistory,
    getRecords: () => [...records.values()],
    savePositions: async (batch) => {
      positionSaves.push(batch);
      await opts.savePositions?.(batch);
    },
    applySavedPositions: (batch) =>
      batch.forEach((it) => {
        const prev = records.get(it.id);
        if (prev) records.set(it.id, { ...prev, ...it });
      }),
    projectPendingPositions: noop,
    formatError: fmtErr,
    onError: (err) => posErrors.push(err),
  });
  const coordinator = new CanvasSaveCoordinator({
    queue,
    saveTextBody: async (id, body) => (
      textSaves.push({ nodeID: id, body }),
      opts.saveTextBody ? opts.saveTextBody(id, body) : textNode(id, body)
    ),
    flushPositions: () => positions.flushPositions(),
    getDraftControllers: () => opts.controllers ?? [],
    isTaskLocked: (id) => lockedNodes.has(id),
    formatError: fmtErr,
    onError: (msg) => errors.push(msg),
    clearErrorIfCurrent: (msg) => {
      if (errors.at(-1) === msg) errors.push("");
    },
    onTextSaved: noop,
    onTextRevisionChange: (id) => textRevs.push(id),
  });
  return {
    queue,
    coordinator,
    positions,
    records,
    undoHistory,
    posErrors,
    errors,
    textSaves,
    positionSaves,
    textRevs,
    lockedNodes,
  };
}

type Har = ReturnType<typeof makeHar>;
const move = (har: Har, pos: Position) => har.positions.enqueueMove([pos]);
const failMove = (har: Har, pos: Position, msg = "position write failed") =>
  expect(move(har, pos)).rejects.toThrow(msg);
function failAt(calls: Set<number>, err = "position write failed"): Har {
  const har = makeHar({
    savePositions: async () => {
      if (calls.has(har.positionSaves.length)) throw new Error(err);
    },
  });
  return har;
}
function checkClean(har: Har, saves: Position[][], target: Position) {
  expect(har.positionSaves).toEqual(saves);
  expect(har.positions.getPendingPosition("node")).toBeUndefined();
  expect(har.records.get("node")).toMatchObject({
    x: target.x,
    y: target.y,
    z_index: target.z_index,
  });
}

describe("CanvasSerialQueue", () => {
  test("preserves FIFO ordering, failure isolation, and waitTail snapshot semantics", async () => {
    const queue = new CanvasSerialQueue();
    const [qOrder, mOrder]: [string[], string[]] = [[], []];
    let mTail = Promise.resolve();
    const step = async (list: string[], tag: string) => {
      list.push(`${tag}:start`);
      await Promise.resolve();
      list.push(`${tag}:end`);
    };
    const qRes = ["a", "b"].map((tag) => queue.enqueue(() => step(qOrder, tag)));
    const mRes = ["a", "b"].map((tag) => (mTail = mTail.then(() => step(mOrder, tag))));
    qOrder.push("sync");
    mOrder.push("sync");
    await Promise.all([...qRes, ...mRes]);
    expect(qOrder).toEqual(mOrder);

    const [reported, order]: [unknown[], string[]] = [[], []];
    const errQ = new CanvasSerialQueue((err) => reported.push(err));
    const [err1, err2] = [new Error("reported"), new Error("silent")];
    await expect(
      errQ.enqueue(async () => {
        order.push("1");
        throw err1;
      }),
    ).rejects.toBe(err1);
    await expect(
      errQ.enqueue(async () => {
        order.push("2");
        throw err2;
      }, false),
    ).rejects.toBe(err2);
    await expect(errQ.enqueue(async () => (order.push("3"), "done"))).resolves.toBe("done");
    await Promise.resolve();
    expect(order).toEqual(["1", "2", "3"]);
    expect(reported).toEqual([err1]);

    const tailQ = new CanvasSerialQueue();
    const markers: string[] = [];
    void tailQ.waitTail().then(() => markers.push("tail"));
    await Promise.resolve();
    expect(markers).toEqual(["tail"]);
    const [gA, gB] = defer2();
    let secondDone = false;
    const [tA, waited, tB] = [
      tailQ.enqueue(() => gA.promise),
      tailQ.waitTail(),
      tailQ.enqueue(async () => {
        await gB.promise;
        secondDone = true;
      }),
    ];
    gA.resolve();
    await tA;
    await waited;
    await Promise.resolve();
    expect(secondDone).toBe(false);
    gB.resolve();
    await tB;
  });
});

describe("CanvasSaveCoordinator microtask boundaries and text saves", () => {
  test("ignores late enqueues after second tail wait and retries positions before draft controllers", async () => {
    const events: string[] = [];
    const posH = makeHar({
      controllers: [makeCtrl(false, undefined, async () => void events.push("draft"))],
      savePositions: async () => void events.push("position"),
    });
    const flushing = posH.coordinator.flushPending();
    let latePos: Promise<void> | undefined;
    queueMicrotask(() =>
      queueMicrotask(() => {
        latePos = move(posH, pos1);
      }),
    );
    await flushing;
    await latePos;
    expect(events).toEqual(["draft", "position"]);

    const ctrls: FlushableDraftController[] = [];
    const draftH = makeHar({ controllers: ctrls });
    const lateCtrl = makeCtrl(false, undefined, async () => Promise.reject(new Error("late")));
    const draftFlush = draftH.coordinator.flushPending();
    queueMicrotask(() => queueMicrotask(() => ctrls.push(lateCtrl)));
    await expect(draftFlush).resolves.toBeUndefined();
    expect(lateCtrl.flushCalls).toBe(0);

    const retryEvents: string[] = [];
    const retryH = makeHar({
      controllers: [makeCtrl(false, undefined, async () => void retryEvents.push("draft"))],
      savePositions: async () => {
        if (!retryEvents.length) {
          retryEvents.push("failed");
          throw new Error("position write failed");
        }
        retryEvents.push("retried");
      },
    });
    await failMove(retryH, pos1);
    await retryH.coordinator.flushPending();
    expect(retryEvents).toEqual(["failed", "retried", "draft"]);
  });

  test("debounces edits for 260ms, ignores locked nodes, keeps newer dirty text, and retries failures", async () => {
    const debH = makeHar();
    debH.lockedNodes.add("locked");
    debH.coordinator.stageText("locked", "blocked");
    debH.coordinator.stageText("node", "first");
    await sleep(120);
    const secondEditAt = performance.now();
    debH.coordinator.stageText("node", "second");
    await waitUntil(() => debH.textSaves.length === 1);
    const elapsed = performance.now() - secondEditAt;
    expect(debH.textSaves).toEqual([{ nodeID: "node", body: "second" }]);
    expect(debH.textRevs).toEqual(["node", "node"]);
    expect(elapsed).toBeGreaterThan(200);
    expect(elapsed).toBeLessThan(1200);
    await debH.coordinator.flushPending();
    expect(debH.textSaves).toHaveLength(1);
    debH.coordinator.clearTimers();

    const [started, release] = defer2();
    const ovH = makeHar({
      saveTextBody: async (id, body) => {
        if (body === "old") {
          started.resolve();
          await release.promise;
        }
        return textNode(id, body);
      },
    });
    ovH.coordinator.stageText("node", "old");
    const flushingOld = ovH.coordinator.flushTextAndWait("node");
    await started.promise;
    ovH.coordinator.stageText("node", "new");
    release.resolve();
    await flushingOld;
    await ovH.coordinator.flushTextAndWait("node");
    expect(ovH.textSaves.map((item) => item.body)).toEqual(["old", "new"]);

    let failFirst = true;
    const retryH = makeHar({
      saveTextBody: async (id, body) =>
        id === "first" && failFirst
          ? Promise.reject(new Error("first failed"))
          : textNode(id, body),
    });
    retryH.coordinator.stageText("first", "one");
    retryH.coordinator.stageText("second", "two");
    await expect(retryH.coordinator.flushPending()).rejects.toThrow("first failed");
    expect(retryH.textSaves.map((item) => item.nodeID)).toEqual(["first", "second"]);
    expect(retryH.errors).toContain("first failed");
    failFirst = false;
    await retryH.coordinator.flushPending();
    expect(retryH.textSaves.map((item) => item.nodeID)).toEqual(["first", "second", "first"]);
    expect(retryH.errors).toEqual(["first failed", ""]);

    const fbH = makeHar({ saveTextBody: async () => Promise.reject(undefined) });
    fbH.coordinator.stageText("node", "body");
    await expect(fbH.coordinator.flushPending()).rejects.toThrow("文本内容仍有未保存的变更");
    expect(fbH.errors).toEqual(["文本内容仍有未保存的变更"]);
  });
});

describe("CanvasSaveCoordinator positions and recovery", () => {
  test("waits queue tail, retains newer revisions for batch retry, and reports direct position error", async () => {
    const [[g1, g2], [s1, s2], [mStart, mRel]] = [defer2(), defer2(), defer2()];
    const har = makeHar({
      savePositions: async () => {
        const count = har.positionSaves.length;
        if (count === 1 || count === 2) {
          (count === 1 ? s1 : s2).resolve();
          await (count === 1 ? g1 : g2).promise;
          if (count === 2) throw new Error("second position save failed");
        }
      },
    });
    const m1 = move(har, pos1);
    await s1.promise;
    const m2 = move(har, pos2);
    g1.resolve();
    await m1;
    await s2.promise;
    g2.resolve();
    await expect(m2).rejects.toThrow("second position save failed");

    const marker = har.queue.enqueue(async () => (mStart.resolve(), mRel.promise));
    const flushing = har.coordinator.flushPending();
    await mStart.promise;
    await sleep(0);
    expect(har.positionSaves).toHaveLength(2);
    mRel.resolve();
    await marker;
    await flushing;
    expect(har.positionSaves).toEqual([[pos1], [pos2], [pos2]]);
    expect(har.undoHistory.size).toBe(2);
    await har.coordinator.flushPending();
    expect(har.positionSaves).toHaveLength(3);

    const directH = failAt(new Set([1, 2]));
    await failMove(directH, pos1);
    await expect(directH.coordinator.flushPending()).rejects.toThrow("position write failed");
    expect(directH.posErrors.at(-1)).toBe("position write failed");
    expect(directH.positionSaves).toHaveLength(2);
  });

  test("handles committed undo over failed position, in-place retry, and failed undo priority", async () => {
    const undoH = failAt(new Set([2]));
    await move(undoH, pos1);
    await failMove(undoH, pos2);
    expect(undoH.positions.getPendingPosition("node")).toEqual(pos2);
    await undoH.undoHistory.undo();
    expect(undoH.posErrors.at(-1)).toBe("");
    await undoH.coordinator.flushPending();
    checkClean(undoH, [[pos1], [pos2], [orig]], orig);

    const retrySet = new Set([1, 2]);
    const retryH = failAt(retrySet);
    await failMove(retryH, pos1);
    await failMove(retryH, pos2);
    retrySet.clear();
    await retryH.positions.retryFailedPositions();
    checkClean(retryH, [[pos1], [pos2], [pos2]], pos2);
    await retryH.undoHistory.undo();
    expect(retryH.positionSaves.at(-1)).toEqual([orig]);

    const undoErrSet = new Set([2]);
    const undoErrH = failAt(undoErrSet, "undo position failed");
    await move(undoErrH, pos1);
    await undoErrH.undoHistory.undo();
    expect(undoErrH.posErrors.at(-1)).toBe("undo position failed");
    expect(undoErrH.positions.getPendingPosition("node")).toEqual(orig);
    undoErrSet.clear();
    await undoErrH.coordinator.flushPending();
    checkClean(undoErrH, [[pos1], [orig], [orig]], orig);

    const bothFailH = failAt(new Set([2, 3]));
    await move(bothFailH, pos1);
    await failMove(bothFailH, pos2);
    await bothFailH.undoHistory.undo();
    expect(bothFailH.positions.getPendingPosition("node")).toEqual(orig);
    await bothFailH.positions.retryFailedPositions();
    checkClean(bothFailH, [[pos1], [pos2], [orig], [orig]], orig);
  });

  test("preserves ordering and newer in-flight or failed drag across concurrent undo", async () => {
    const orderH = makeHar();
    await move(orderH, pos1);
    await Promise.all([orderH.undoHistory.undo(), move(orderH, pos3)]);
    checkClean(orderH, [[pos1], [orig], [pos3]], pos3);
    await orderH.undoHistory.undo();
    expect(orderH.positionSaves.at(-1)).toEqual([orig]);

    const runRace = async (
      hasFailedSecond: boolean,
      blockCall: number,
      undoErr: string | null,
      moveErr: string,
    ) => {
      const [start, rel] = defer2();
      const har = makeHar({
        savePositions: async () => {
          const count = har.positionSaves.length;
          if (hasFailedSecond && [2, 4].includes(count)) throw new Error("position write failed");
          if (count === blockCall) {
            start.resolve();
            await rel.promise;
            if (undoErr) throw new Error(undoErr);
          }
          if (!hasFailedSecond && count === 3) throw new Error(moveErr);
        },
      });
      await move(har, pos1);
      if (hasFailedSecond) await failMove(har, pos2);
      const pendingUndo = har.undoHistory.undo();
      await start.promise;
      const pendingMove = move(har, pos3);
      rel.resolve();
      await pendingUndo;
      await expect(pendingMove).rejects.toThrow(moveErr);
      return har;
    };

    const raceH = await runRace(true, 3, null, "position write failed");
    expect(raceH.positions.getPendingPosition("node")).toEqual(pos3);
    await raceH.coordinator.flushPending();
    checkClean(raceH, [[pos1], [pos2], [orig], [pos3], [pos3]], pos3);

    const failRaceH = await runRace(false, 2, "undo position failed", "later position failed");
    expect(failRaceH.posErrors).not.toContain("undo position failed");
    expect(failRaceH.posErrors.at(-1)).toBe("later position failed");
    await failRaceH.positions.retryFailedPositions();
    checkClean(failRaceH, [[pos1], [orig], [pos3], [pos3]], pos3);
  });
});

describe("CanvasSaveCoordinator draft controllers", () => {
  test("flushes concurrently, checks post-flush failures, retries with dedup, and discards", async () => {
    const [[g1, g2], [s1, s2]] = [defer2(), defer2()];
    const failCtrl = (
      sGate: ReturnType<typeof defer>,
      gGate: ReturnType<typeof defer>,
      msg: string,
    ) =>
      makeCtrl(false, undefined, async () => {
        sGate.resolve();
        await gGate.promise;
        throw new Error(msg);
      });
    const concurrent = makeHar({
      controllers: [failCtrl(s1, g1, "first rejection"), failCtrl(s2, g2, "second rejection")],
    });
    const flushing = concurrent.coordinator.flushPending();
    await Promise.all([s1.promise, s2.promise]);
    g1.resolve();
    g2.resolve();
    await expect(flushing).rejects.toThrow("first rejection");
    expect(concurrent.errors.at(-1)).toBe("first rejection");

    for (const [ctrl, msg] of [
      [makeCtrl(true, "saved draft remains failed"), "saved draft remains failed"],
      [
        makeCtrl(true, "tracked draft failure", async () =>
          Promise.reject(new Error("tracked draft failure")),
        ),
        "tracked draft failure",
      ],
    ] as const) {
      const har = makeHar({ controllers: [ctrl] });
      await expect(har.coordinator.flushPending()).rejects.toThrow(msg);
      expect(har.errors.at(-1)).toBe("");
    }

    let attempts = 0;
    const trkRetry = makeCtrl(true, "retry still blocked", undefined, async () => {
      if (++attempts === 1) throw new Error("retry still blocked");
      trkRetry.snapshot = { hasFailure: false };
    });
    const okRetry = makeCtrl(true, undefined, undefined, async () => {
      okRetry.snapshot = { hasFailure: false };
    });
    const retryH = makeHar({ controllers: [trkRetry, okRetry] });
    await retryH.coordinator.retryFailedDrafts();
    expect(retryH.errors.at(-1)).toBe("");
    await retryH.coordinator.retryFailedDrafts();
    expect(attempts).toBe(2);
    expect(retryH.errors.at(-1)).toBe("");

    const untracked = makeCtrl(true, "older error", undefined, async () =>
      Promise.reject(new Error("new untracked error")),
    );
    const discardH = makeHar({ controllers: [untracked] });
    await discardH.coordinator.retryFailedDrafts();
    expect(discardH.errors.at(-1)).toBe("new untracked error");
    await discardH.coordinator.discardFailedDrafts();
    expect(untracked.discardCalls).toBe(1);
    expect(discardH.errors.at(-1)).toBe("");
  });
});
