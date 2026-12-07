import { describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasSaveCoordinator } from "@/features/canvas/canvasSaveCoordinator";
import {
  CanvasSyncCoordinator,
  type ActiveDragNodeState,
  type CanvasReadState,
} from "@/features/canvas/canvasSyncCoordinator";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { CanvasNode, Change, NodeReference, Position } from "@/mygo";
import { deriveProjectTaskView, type ProjectTaskView } from "@/lib/taskState";
import { makeCanvasNode, makeNode, makeTaskSummary } from "./helpers/factories";

type TaskSlice = Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">;
const emptyTask: TaskSlice = { lockedNodeIDs: new Set(), nodeDisplayTaskByNode: new Map() };
const cRec = (
  id: string,
  posX = 0,
  posY = 0,
  zIndex = 0,
  type = "text",
  assetID = "",
  refs: NodeReference[] = [],
): CanvasNode =>
  makeCanvasNode({
    node: makeNode({
      id,
      type,
      name: `${type} 1`,
      current_asset_id: assetID,
      node_references: refs,
    }),
    x: posX,
    y: posY,
    z_index: zIndex,
  });
const fRec = (
  id: string,
  type: "text" | "image" | "video" | "audio" = "text",
  posX = 0,
  posY = 0,
  zIndex = 0,
  selected = false,
  rev = 0,
): CanvasFlowNode => ({
  id,
  type,
  position: { x: posX, y: posY },
  zIndex,
  selected,
  data: {
    name: `${type} 1`,
    currentAssetID: "old-asset",
    media: null,
    revision: rev,
    versionCount: 0,
    selectedVersionID: "",
  },
});
const noop = () => {};

function makeSync(
  opts: {
    queue?: CanvasSerialQueue;
    records?: CanvasNode[];
    nodes?: CanvasFlowNode[];
    edges?: Edge[];
    dragNodes?: ReadonlyMap<string, ActiveDragNodeState>;
    taskView?: TaskSlice;
    fetchCanvas?: (pid: string) => Promise<{ nodes: CanvasNode[] }>;
    fetchPositions?: (pid: string, ids: string[]) => Promise<Position[]>;
    getPendingPosition?: (id: string) => Position | undefined;
    invalidateClean?: (id: string) => void;
    discardText?: (id: string) => void;
  } = {},
) {
  const queue = opts.queue ?? new CanvasSerialQueue();
  const events: string[] = [];
  const pruneCalls: Array<ReadonlySet<string>> = [];
  const state = {
    records: [...(opts.records ?? [])],
    nodes: [...(opts.nodes ?? [])],
    edges: [...(opts.edges ?? [])],
    nextZ: 1,
  };
  const coordinator = new CanvasSyncCoordinator({
    projectID: "project",
    queue,
    fetchCanvas: async (pid) => (
      events.push(`fetch:${pid}`),
      (opts.fetchCanvas ?? (async () => ({ nodes: state.records })))(pid)
    ),
    fetchPositions: opts.fetchPositions ?? (async () => []),
    getPendingPosition: opts.getPendingPosition ?? (() => undefined),
    discardPosition: noop,
    invalidateCleanTextBody: (id) => {
      events.push(`invalidate:${id}`);
      opts.invalidateClean?.(id);
    },
    discardTextState: (id) => {
      events.push(`discard:${id}`);
      opts.discardText?.(id);
    },
    disposeDraftController: (id) => events.push(`disposeDraft:${id}`),
    onNodeDeleted: (id) => events.push(`onNodeDeleted:${id}`),
    pruneNodeUI: (ids) => pruneCalls.push(ids),
    getRecords: () => state.records,
    setRecords: (next) => {
      state.records = next;
    },
    getNextZIndex: () => state.nextZ,
    setNextZIndex: (next) => {
      state.nextZ = next;
    },
    getActiveDragNodes: () => opts.dragNodes ?? new Map(),
    getTaskView: () => opts.taskView ?? emptyTask,
    updateNodes: (fn) => {
      state.nodes = fn(state.nodes);
    },
    updateEdges: (fn) => {
      state.edges = fn(state.edges);
    },
  });
  const emitAndWait = async (
    sub: ReturnType<CanvasSyncCoordinator["beginSubscription"]>,
    chg: Change,
  ) => {
    sub.handleResourceChange(chg);
    await queue.waitTail();
  };
  const byPre = (pre: string) =>
    events.filter((ev) => ev.startsWith(pre)).map((ev) => ev.slice(pre.length));
  return { queue, coordinator, events, byPre, pruneCalls, state, emitAndWait };
}
const layoutChg = (id = "project") => ({
  resource: "canvas-layout",
  id,
  kind: "updated",
  layout: { node_ids: ["node-a"] },
});
const checkNodePos = (
  har: ReturnType<typeof makeSync>,
  posX: number,
  posY: number,
  zIndex: number,
) => expect(har.state.nodes[0]).toMatchObject({ position: { x: posX, y: posY }, zIndex });

describe("CanvasSyncCoordinator layout and pending positions", () => {
  test("reads only affected positions and preserves unrelated node and edge data", async () => {
    const posCalls: Array<[string, string[]]> = [];
    const curNodes = [fRec("node-a", "text", 0, 0, 0, true), fRec("node-b")];
    const curEdges = [{ id: "link", source: "node-a", target: "node-b", selected: true }];
    const har = makeSync({
      records: [cRec("node-a"), cRec("node-b")],
      nodes: curNodes,
      edges: curEdges,
      fetchPositions: async (pid, ids) => (
        posCalls.push([pid, ids]),
        [{ id: "node-a", x: 10, y: 20, z_index: 9 }]
      ),
    });
    const sub = har.coordinator.beginSubscription();
    sub.handleResourceChange(layoutChg("other-project"));
    await har.emitAndWait(sub, layoutChg());
    expect(posCalls).toEqual([["project", ["node-a"]]]);
    expect(har.byPre("fetch:")).toEqual([]);
    expect(har.state.nodes[0]).toMatchObject({
      position: { x: 10, y: 20 },
      zIndex: 9,
      selected: true,
    });
    expect(har.state.nodes[0]?.data).toBe(curNodes[0]?.data);
    expect(har.state.nodes[1]).toBe(curNodes[1]);
    expect(har.state.edges).toEqual(curEdges);
    expect(har.state.nextZ).toBe(10);
  });

  test("preserves pending failed and undo positions across full and layout reads", async () => {
    const pending = { id: "node-a", x: 20, y: 30, z_index: 5 };
    const har = makeSync({
      records: [cRec("node-a", 10, 15, 1)],
      nodes: [fRec("node-a", "text", 20, 30, 5)],
      fetchPositions: async () => [{ id: "node-a", x: 80, y: 90, z_index: 7 }],
      getPendingPosition: (id) => (id === pending.id ? pending : undefined),
    });
    const sub = har.coordinator.beginSubscription();
    await har.emitAndWait(sub, { resource: "node", id: "node-a", kind: "updated" });
    checkNodePos(har, 20, 30, 5);
    await har.emitAndWait(sub, layoutChg());
    checkNodePos(har, 20, 30, 5);
    expect(har.state.records[0]).toMatchObject({ x: 80, y: 90, z_index: 7 });

    const undoPending = { id: "node-a", x: 10, y: 20, z_index: 1 };
    const undoH = makeSync({
      records: [cRec("node-a", 30, 40, 2)],
      nodes: [fRec("node-a", "text", 30, 40, 2)],
      fetchCanvas: async () => ({ nodes: [cRec("node-a", 80, 90, 7)] }),
      getPendingPosition: (id) => (id === undoPending.id ? undoPending : undefined),
    });
    undoH.coordinator.projectPendingPositions([undoPending]);
    checkNodePos(undoH, 10, 20, 1);
    expect(undoH.state.records[0]).toMatchObject({ x: 30, y: 40, z_index: 2 });
    await undoH.coordinator.reload();
    checkNodePos(undoH, 10, 20, 1);
    expect(undoH.state.records[0]).toMatchObject({ x: 80, y: 90, z_index: 7 });
  });
});

describe("CanvasSyncCoordinator notification filtering", () => {
  test("invalidates clean text bodies while preserving dirty local text", async () => {
    const queue = new CanvasSerialQueue();
    const revisions: string[] = [];
    const saveCoord = new CanvasSaveCoordinator({
      queue,
      saveTextBody: async (id, body) => makeNode({ id, type: "text", text_body: body }),
      flushPositions: async () => {},
      getDraftControllers: () => [],
      isTaskLocked: () => false,
      formatError: String,
      onError: noop,
      clearErrorIfCurrent: noop,
      onTextSaved: noop,
      onTextRevisionChange: (id) => revisions.push(id),
      debounceMs: 100_000,
    });
    const har = makeSync({
      queue,
      records: [cRec("node-clean"), cRec("node-dirty")],
      invalidateClean: (id) => saveCoord.invalidateCleanTextBody(id),
      discardText: (id) => saveCoord.discardTextState(id),
    });
    const sub = har.coordinator.beginSubscription();
    saveCoord.setTextBodySnapshot("node-clean", "服务端正文");
    saveCoord.setTextBodySnapshot("node-dirty", "服务端旧正文");
    saveCoord.stageText("node-dirty", "本地未保存正文");
    await har.emitAndWait(sub, { resource: "node", id: "node-clean", kind: "updated" });
    expect(saveCoord.getTextBody("node-clean")).toBeUndefined();
    expect(revisions).toEqual(["node-dirty", "node-clean"]);
    await har.emitAndWait(sub, { resource: "node", id: "node-dirty", kind: "updated" });
    expect(saveCoord.getTextBody("node-dirty")).toBe("本地未保存正文");
    sub.dispose();
    saveCoord.clearTimers();
  });

  test("handles deletions, matching resource filtering, and StrictMode cleanup", async () => {
    const delH = makeSync({ records: [cRec("node-deleted")] });
    delH.coordinator
      .beginSubscription()
      .handleResourceChange({ resource: "node", id: "node-deleted", kind: "deleted" });
    expect(delH.events).toEqual([
      "invalidate:node-deleted",
      "onNodeDeleted:node-deleted",
      "discard:node-deleted",
    ]);
    await delH.queue.waitTail();
    expect(delH.events.at(-1)).toBe("fetch:project");

    const unknownH = makeSync({ records: [cRec("node-known")] });
    await unknownH.emitAndWait(unknownH.coordinator.beginSubscription(), {
      resource: "node",
      id: "node-unknown",
      kind: "deleted",
    });
    expect(unknownH.byPre("fetch:")).toEqual([]);

    const filterH = makeSync({
      records: [cRec("node-known", 0, 0, 0, "image", "asset-current")],
      nodes: [fRec("node-known")],
    });
    const sub = filterH.coordinator.beginSubscription();
    for (const [resource, id, kind] of [
      ["project", "other-project", "updated"],
      ["project", "project", "viewport-updated"],
      ["node", "node-unknown", "updated"],
      ["asset", "asset-unknown", "updated"],
    ] as const)
      await filterH.emitAndWait(sub, { resource, id, kind });
    expect(filterH.byPre("fetch:")).toEqual([]);

    await filterH.emitAndWait(sub, { resource: "project", id: "project", kind: "updated" });
    expect(filterH.state.nodes[0]?.data.revision).toBe(0);
    await filterH.emitAndWait(sub, { resource: "node", id: "node-known", kind: "updated" });
    expect(filterH.state.nodes[0]?.data.revision).toBe(1);
    await filterH.emitAndWait(sub, { resource: "asset", id: "asset-current", kind: "updated" });
    expect(filterH.byPre("fetch:")).toHaveLength(3);

    const gate = Promise.withResolvers<void>();
    const strictH = makeSync({ records: [cRec("node-known")] });
    const blocker = strictH.queue.enqueue(async () => gate.promise);
    const first = strictH.coordinator.beginSubscription();
    first.enqueueInitialLoad();
    first.handleResourceChange({ resource: "node", id: "node-known", kind: "updated" });
    first.dispose();
    const second = strictH.coordinator.beginSubscription();
    second.enqueueInitialLoad();
    gate.resolve();
    await blocker;
    await strictH.queue.waitTail();
    expect(strictH.byPre("fetch:")).toEqual(["project"]);
    second.dispose();
  });
});

describe("CanvasSyncCoordinator generations, projection, and initial state", () => {
  test("discards stale or disposed responses and releases removed node state", async () => {
    const res = [
      Promise.withResolvers<{ nodes: CanvasNode[] }>(),
      Promise.withResolvers<{ nodes: CanvasNode[] }>(),
      Promise.withResolvers<{ nodes: CanvasNode[] }>(),
    ] as const;
    let idx = 0;
    const har = makeSync({ fetchCanvas: async () => res[idx++]!.promise });
    const [first, second] = [har.coordinator.reload(), har.coordinator.reload()];
    res[1].resolve({ nodes: [cRec("node-second")] });
    await second;
    res[0].resolve({ nodes: [cRec("node-first")] });
    await first;
    expect(har.state.records.map((rec) => rec.node.id)).toEqual(["node-second"]);

    const sub = har.coordinator.beginSubscription();
    const disposed = har.coordinator.reload();
    sub.dispose();
    res[2].resolve({ nodes: [cRec("node-disposed")] });
    await disposed;
    expect(har.state.records.map((rec) => rec.node.id)).toEqual(["node-second"]);

    const pruneH = makeSync({
      records: [cRec("node-live"), cRec("node-removed")],
      nodes: [fRec("node-live"), fRec("node-removed")],
      fetchCanvas: async () => ({ nodes: [cRec("node-live")] }),
    });
    await pruneH.coordinator.reload();
    expect(pruneH.byPre("discard:")).toEqual(["node-removed"]);
    expect(pruneH.byPre("disposeDraft:")).toEqual(["node-removed"]);
    expect(pruneH.state.records.map((rec) => rec.node.id)).toEqual(["node-live"]);
  });

  test("preserves drag, selection, task state, and changed-node revision while pruning UI", async () => {
    const recA = cRec("node-a", 10, 20, 4, "image", "asset-a", [
      { source_node_id: "node-source", source_type: "image", current_asset_id: "asset-source" },
    ]);
    const recB = cRec("node-b", 30, 40, 7, "text");
    const taskView = deriveProjectTaskView(
      [
        makeTaskSummary({ id: "task-a", node_id: "node-a", status: "running", created_at: 200 }),
        makeTaskSummary({ id: "task-b", node_id: "node-b", status: "failed", created_at: 100 }),
      ],
      new Set(),
    );
    const har = makeSync({
      records: [recA, recB],
      nodes: [
        fRec("node-a", "image", 0, 0, 0, true, 5),
        fRec("node-b", "text", 0, 0, 0, true, 2),
        fRec("node-stale", "text", 0, 0, 0, true),
      ],
      edges: [
        { id: "custom-edge", source: "node-source", target: "node-a", selected: true },
        { id: "stale-edge", source: "node-b", target: "node-stale", selected: true },
      ],
      dragNodes: new Map([["node-a", { position: { x: 111, y: 222 }, zIndex: 9 }]]),
      taskView,
      fetchCanvas: async () => ({ nodes: [recA, recB] }),
    });
    await har.coordinator.reload("node-b");
    expect(har.state.nodes.map((val) => val.id)).toEqual(["node-a", "node-b"]);
    expect(har.state.nodes[0]).toMatchObject({
      position: { x: 111, y: 222 },
      zIndex: 9,
      selected: true,
      data: {
        currentAssetID: "asset-a",
        revision: 5,
        taskLocked: true,
        displayTask: taskView.nodeDisplayTaskByNode.get("node-a"),
      },
    });
    expect(har.state.nodes[1]).toMatchObject({
      position: { x: 30, y: 40 },
      zIndex: 7,
      selected: true,
      data: {
        revision: 3,
        taskLocked: false,
        displayTask: taskView.nodeDisplayTaskByNode.get("node-b"),
      },
    });
    expect(har.state.edges).toEqual([
      { id: "node-source->node-a", source: "node-source", target: "node-a", selected: true },
    ]);
    expect(har.state.nextZ).toBe(8);
    expect([...har.pruneCalls[0]!]).toEqual(["node-a", "node-b"]);
  });

  test("tracks loading, error, and ready initial read states", async () => {
    const watch = (har: ReturnType<typeof makeSync>) => {
      const states: CanvasReadState[] = [];
      const unsub = har.coordinator.subscribeReadState((st) => states.push(st));
      const sub = har.coordinator.beginSubscription();
      return {
        states,
        sub,
        done: () => {
          unsub();
          sub.dispose();
        },
      };
    };
    const gate = Promise.withResolvers<{ nodes: CanvasNode[] }>();
    const har = makeSync({ fetchCanvas: async () => gate.promise });
    const okW = watch(har);
    expect(har.coordinator.getReadState()).toBe("loading");
    okW.sub.enqueueInitialLoad();
    gate.resolve({ nodes: [] });
    await har.queue.waitTail();
    expect(har.coordinator.getReadState()).toBe("ready");
    expect(okW.states).toEqual(["ready"]);
    okW.done();

    let fail = true;
    const errH = makeSync({
      fetchCanvas: async () =>
        fail ? Promise.reject(new Error("canvas unavailable")) : { nodes: [] },
    });
    const errW = watch(errH);
    errW.sub.enqueueInitialLoad();
    await errH.queue.waitTail();
    expect(errH.coordinator.getReadState()).toBe("error");
    fail = false;
    await errH.emitAndWait(errW.sub, { resource: "project", id: "project", kind: "updated" });
    expect(errH.coordinator.getReadState()).toBe("ready");
    expect(errW.states).toEqual(["error", "ready"]);
    errW.done();
  });
});
