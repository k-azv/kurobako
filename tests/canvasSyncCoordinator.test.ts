import { describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasSaveCoordinator } from "@/features/canvas/canvasSaveCoordinator";
import {
  CanvasSyncCoordinator,
  type ActiveDragNodeState,
} from "@/features/canvas/canvasSyncCoordinator";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { CanvasNode, Change, Node, NodeReference, Position, TaskSummary } from "@/mygo";
import { deriveProjectTaskView, type ProjectTaskView } from "@/lib/taskState";

const emptyTaskView: Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode"> = {
  lockedNodeIDs: new Set(),
  nodeDisplayTaskByNode: new Map(),
};

function nodeValue(
  nodeID: string,
  {
    type = "text",
    currentAssetID = "",
    references = [],
  }: {
    type?: string;
    currentAssetID?: string;
    references?: NodeReference[];
  } = {},
): Node {
  return {
    node_references: references,
    draft_assets: [],
    id: nodeID,
    project_id: "project",
    type,
    type_locked: false,
    current_asset_id: currentAssetID,
    selected_version_id: "",
    next_version_number: 1,
    version_count: 0,
    text_body: "",
  };
}

function canvasRecord(
  nodeID: string,
  { x = 0, y = 0, zIndex = 0, ...nodeOptions }: {
    x?: number;
    y?: number;
    zIndex?: number;
    type?: string;
    currentAssetID?: string;
    references?: NodeReference[];
  } = {},
): CanvasNode {
  return {
    node: nodeValue(nodeID, nodeOptions),
    x,
    y,
    width: 224,
    height: 126,
    z_index: zIndex,
  };
}

function flowNode(
  nodeID: string,
  {
    type = "text",
    x = 0,
    y = 0,
    zIndex = 0,
    selected = false,
    revision = 0,
  }: {
    type?: "text" | "image" | "video" | "audio";
    x?: number;
    y?: number;
    zIndex?: number;
    selected?: boolean;
    revision?: number;
  } = {},
): CanvasFlowNode {
  return {
    id: nodeID,
    type,
    position: { x, y },
    zIndex,
    selected,
    data: {
      currentAssetID: "old-asset",
      media: null,
      revision,
      versionCount: 0,
      selectedVersionID: "",
    },
  };
}

function taskSummary(
  taskID: string,
  nodeID: string,
  status: TaskSummary["status"],
  createdAt: number,
): TaskSummary {
  return {
    id: taskID,
    project_id: "project",
    node_id: nodeID,
    node_kind: "image",
    provider_id: "provider",
    model_id: "model",
    status,
    remote_task_id: "remote",
    supports_cancel: true,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: createdAt,
    updated_at: createdAt,
    finished_at: 0,
  };
}

function defer<Value>(): PromiseWithResolvers<Value> {
  return Promise.withResolvers<Value>();
}

function createHarness({
  queue = new CanvasSerialQueue(),
  records = [],
  currentNodes = [],
  currentEdges = [],
  nextZIndex = 1,
  activeDragNodes = new Map<string, ActiveDragNodeState>(),
  taskView = emptyTaskView,
  fetchCanvas = async () => ({ nodes: records }),
  fetchPositions = async () => [],
  getPendingPosition = () => undefined,
  invalidateCleanTextBody,
  discardTextState,
}: {
  queue?: CanvasSerialQueue;
  records?: CanvasNode[];
  currentNodes?: CanvasFlowNode[];
  currentEdges?: Edge[];
  nextZIndex?: number;
  activeDragNodes?: ReadonlyMap<string, ActiveDragNodeState>;
  taskView?: Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">;
  fetchCanvas?: (projectID: string) => Promise<{ nodes: CanvasNode[] }>;
  fetchPositions?: (projectID: string, nodeIDs: string[]) => Promise<Position[]>;
  getPendingPosition?: (nodeID: string) => Position | undefined;
  invalidateCleanTextBody?: (nodeID: string) => void;
  discardTextState?: (nodeID: string) => void;
} = {}) {
  const calls = {
    events: [] as string[],
    fetch: [] as string[],
    invalidate: [] as string[],
    discard: [] as string[],
    disposeDraft: [] as string[],
    nodeDeleted: [] as string[],
  };
  const pruneCalls: Array<ReadonlySet<string>> = [];
  let currentRecords = [...records];
  let nodes = [...currentNodes];
  let edges = [...currentEdges];
  let currentZIndex = nextZIndex;
  let currentDragNodes = activeDragNodes;
  let currentTaskView = taskView;
  const coordinator = new CanvasSyncCoordinator({
    projectID: "project",
    queue,
    fetchCanvas: async (projectID) => {
      calls.fetch.push(projectID);
      calls.events.push(`fetch:${projectID}`);
      return fetchCanvas(projectID);
    },
    fetchPositions,
    getPendingPosition,
    discardPosition: () => {},
    invalidateCleanTextBody: (nodeID) => {
      calls.invalidate.push(nodeID);
      calls.events.push(`invalidate:${nodeID}`);
      invalidateCleanTextBody?.(nodeID);
    },
    discardTextState: (nodeID) => {
      calls.discard.push(nodeID);
      calls.events.push(`discard:${nodeID}`);
      discardTextState?.(nodeID);
    },
    disposeDraftController: (nodeID) => {
      calls.disposeDraft.push(nodeID);
    },
    onNodeDeleted: (nodeID) => {
      calls.nodeDeleted.push(nodeID);
      calls.events.push(`onNodeDeleted:${nodeID}`);
    },
    pruneNodeUI: (liveNodeIDs) => {
      pruneCalls.push(liveNodeIDs);
    },
    getRecords: () => currentRecords,
    setRecords: (next) => {
      currentRecords = next;
    },
    getNextZIndex: () => currentZIndex,
    setNextZIndex: (next) => {
      currentZIndex = next;
    },
    getActiveDragNodes: () => currentDragNodes,
    getTaskView: () => currentTaskView,
    updateNodes: (updater) => {
      nodes = updater(nodes);
    },
    updateEdges: (updater) => {
      edges = updater(edges);
    },
  });
  return {
    queue,
    coordinator,
    calls,
    pruneCalls,
    get records() {
      return currentRecords;
    },
    set records(next: CanvasNode[]) {
      currentRecords = next;
    },
    get nodes() {
      return nodes;
    },
    get edges() {
      return edges;
    },
    get nextZIndex() {
      return currentZIndex;
    },
    set activeDragNodes(next: ReadonlyMap<string, ActiveDragNodeState>) {
      currentDragNodes = next;
    },
    set taskView(next: Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">) {
      currentTaskView = next;
    },
  };
}

describe("CanvasSyncCoordinator notification filtering", () => {
  test("reads only affected positions and preserves unrelated node and edge data", async () => {
    const calls: Array<[string, string[]]> = [];
    const records = [canvasRecord("node-a"), canvasRecord("node-b")];
    const currentNodes = [flowNode("node-a", { selected: true }), flowNode("node-b")];
    const currentEdges = [{ id: "link", source: "node-a", target: "node-b", selected: true }];
    const harness = createHarness({
      records,
      currentNodes,
      currentEdges,
      fetchPositions: async (projectID, nodeIDs) => {
        calls.push([projectID, nodeIDs]);
        return [{ id: "node-a", x: 10, y: 20, z_index: 9 }];
      },
    });
    const subscription = harness.coordinator.beginSubscription();
    const change = {
      resource: "canvas-layout",
      id: "project",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
    };
    subscription.handleResourceChange({ ...change, id: "other-project" });
    subscription.handleResourceChange(change);
    await harness.queue.waitTail();

    expect(calls).toEqual([["project", ["node-a"]]]);
    expect(harness.calls.fetch).toEqual([]);
    expect(harness.nodes[0]).toMatchObject({
      position: { x: 10, y: 20 },
      zIndex: 9,
      selected: true,
    });
    expect(harness.nodes[0]?.data).toBe(currentNodes[0]?.data);
    expect(harness.nodes[1]).toBe(currentNodes[1]);
    expect(harness.edges).toEqual(currentEdges);
    expect(harness.nextZIndex).toBe(10);
  });

  test("full and layout reads preserve the latest failed local position until it is resolved", async () => {
    const pending = { id: "node-a", x: 20, y: 30, z_index: 5 };
    const database = { id: "node-a", x: 80, y: 90, z_index: 7 };
    const harness = createHarness({
      records: [canvasRecord("node-a", { x: 10, y: 15, zIndex: 1 })],
      currentNodes: [flowNode("node-a", { x: pending.x, y: pending.y, zIndex: pending.z_index })],
      fetchPositions: async () => [database],
      getPendingPosition: (id) => (id === pending.id ? pending : undefined),
    });
    const subscription = harness.coordinator.beginSubscription();
    subscription.handleResourceChange({ resource: "node", id: "node-a", kind: "updated" });
    await harness.queue.waitTail();
    expect(harness.nodes[0]).toMatchObject({ position: { x: 20, y: 30 }, zIndex: 5 });

    subscription.handleResourceChange({
      resource: "canvas-layout",
      id: "project",
      kind: "updated",
      layout: { node_ids: ["node-a"] },
    });
    await harness.queue.waitTail();
    expect(harness.nodes[0]).toMatchObject({ position: { x: 20, y: 30 }, zIndex: 5 });
    expect(harness.records[0]).toMatchObject({ x: 80, y: 90, z_index: 7 });
  });

  test("projects a pending undo target without promoting it and preserves it across a reread", async () => {
    const confirmed = canvasRecord("node-a", { x: 30, y: 40, zIndex: 2 });
    const pending = { id: "node-a", x: 10, y: 20, z_index: 1 };
    const database = canvasRecord("node-a", { x: 80, y: 90, zIndex: 7 });
    const harness = createHarness({
      records: [confirmed],
      currentNodes: [flowNode("node-a", { x: confirmed.x, y: confirmed.y, zIndex: 2 })],
      fetchCanvas: async () => ({ nodes: [database] }),
      getPendingPosition: (id) => (id === pending.id ? pending : undefined),
    });

    harness.coordinator.projectPendingPositions([pending]);
    expect(harness.nodes[0]).toMatchObject({
      position: { x: 10, y: 20 },
      zIndex: 1,
    });
    expect(harness.records[0]).toMatchObject({ x: 30, y: 40, z_index: 2 });

    await harness.coordinator.reload();
    expect(harness.nodes[0]).toMatchObject({
      position: { x: 10, y: 20 },
      zIndex: 1,
    });
    expect(harness.records[0]).toMatchObject({ x: 80, y: 90, z_index: 7 });
  });

  test("invalidates clean text bodies while preserving dirty local text", async () => {
    const queue = new CanvasSerialQueue();
    const revisions: string[] = [];
    const saveCoordinator = new CanvasSaveCoordinator({
      queue,
      saveTextBody: async (nodeID, body) => ({
        ...nodeValue(nodeID),
        text_body: body,
      }),
      flushPositions: async () => {},
      getDraftControllers: () => [],
      isTaskLocked: () => false,
      formatError: (cause) => (cause instanceof Error ? cause.message : "未知错误"),
      onError: () => {},
      onTextSaved: () => {},
      onTextRevisionChange: (nodeID) => revisions.push(nodeID),
      debounceMs: 100_000,
    });
    const harness = createHarness({
      queue,
      records: [canvasRecord("node-clean"), canvasRecord("node-dirty")],
      invalidateCleanTextBody: (nodeID) => saveCoordinator.invalidateCleanTextBody(nodeID),
      discardTextState: (nodeID) => saveCoordinator.discardTextState(nodeID),
    });
    const subscription = harness.coordinator.beginSubscription();

    saveCoordinator.setTextBodySnapshot("node-clean", "服务端正文");
    saveCoordinator.setTextBodySnapshot("node-dirty", "服务端旧正文");
    saveCoordinator.stageText("node-dirty", "本地未保存正文");
    expect(revisions).toEqual(["node-dirty"]);

    subscription.handleResourceChange({ resource: "node", id: "node-clean", kind: "updated" });
    await harness.queue.waitTail();
    expect(saveCoordinator.getTextBody("node-clean")).toBeUndefined();
    expect(revisions).toEqual(["node-dirty", "node-clean"]);

    subscription.handleResourceChange({ resource: "node", id: "node-dirty", kind: "updated" });
    await harness.queue.waitTail();
    expect(saveCoordinator.getTextBody("node-dirty")).toBe("本地未保存正文");
    expect(revisions).toEqual(["node-dirty", "node-clean"]);

    subscription.dispose();
    saveCoordinator.clearTimers();
  });

  test("collapses deleted node UI and discards text state before reload filtering", async () => {
    const harness = createHarness({ records: [canvasRecord("node-deleted")] });
    const subscription = harness.coordinator.beginSubscription();

    subscription.handleResourceChange({
      resource: "node",
      id: "node-deleted",
      kind: "deleted",
    });

    expect(harness.calls.events).toEqual([
      "invalidate:node-deleted",
      "onNodeDeleted:node-deleted",
      "discard:node-deleted",
    ]);
    expect(harness.calls.invalidate).toEqual(["node-deleted"]);
    expect(harness.calls.nodeDeleted).toEqual(["node-deleted"]);
    expect(harness.calls.discard).toEqual(["node-deleted"]);
    expect(harness.calls.fetch).toEqual([]);

    await harness.queue.waitTail();
    expect(harness.calls.events).toEqual([
      "invalidate:node-deleted",
      "onNodeDeleted:node-deleted",
      "discard:node-deleted",
      "fetch:project",
    ]);
    expect(harness.calls.fetch).toEqual(["project"]);

    const unknownHarness = createHarness({ records: [canvasRecord("node-known")] });
    const unknownSubscription = unknownHarness.coordinator.beginSubscription();
    unknownSubscription.handleResourceChange({
      resource: "node",
      id: "node-unknown",
      kind: "deleted",
    });

    expect(unknownHarness.calls.events).toEqual([
      "invalidate:node-unknown",
      "onNodeDeleted:node-unknown",
      "discard:node-unknown",
    ]);
    await unknownHarness.queue.waitTail();
    expect(unknownHarness.calls.events).toEqual([
      "invalidate:node-unknown",
      "onNodeDeleted:node-unknown",
      "discard:node-unknown",
    ]);
    expect(unknownHarness.calls.fetch).toEqual([]);
  });

  test("reloads only for the current project, known nodes, and known current assets", async () => {
    const records = [
      canvasRecord("node-known", { type: "image", currentAssetID: "asset-current" }),
    ];
    const harness = createHarness({
      records,
      currentNodes: [flowNode("node-known")],
    });
    const subscription = harness.coordinator.beginSubscription();

    const ignoredChanges: Change[] = [
      { resource: "project", id: "other-project", kind: "updated" },
      { resource: "project", id: "project", kind: "viewport-updated" },
      { resource: "node", id: "node-unknown", kind: "updated" },
      { resource: "asset", id: "asset-unknown", kind: "updated" },
    ];
    for (const change of ignoredChanges) {
      subscription.handleResourceChange(change);
      await harness.queue.waitTail();
    }
    expect(harness.calls.fetch).toEqual([]);

    subscription.handleResourceChange({
      resource: "project",
      id: "project",
      kind: "updated",
    });
    await harness.queue.waitTail();
    expect(harness.calls.fetch).toEqual(["project"]);
    expect(harness.nodes[0]?.data.revision).toBe(0);

    subscription.handleResourceChange({
      resource: "node",
      id: "node-known",
      kind: "updated",
    });
    await harness.queue.waitTail();
    expect(harness.calls.fetch).toEqual(["project", "project"]);
    expect(harness.nodes[0]?.data.revision).toBe(1);

    subscription.handleResourceChange({
      resource: "asset",
      id: "asset-current",
      kind: "updated",
    });
    await harness.queue.waitTail();
    expect(harness.calls.fetch).toEqual(["project", "project", "project"]);
    expect(harness.nodes[0]?.data.revision).toBe(1);
  });

  test("StrictMode cleanup prevents old queued reads from becoming active again", async () => {
    const gate = defer<void>();
    const harness = createHarness({ records: [canvasRecord("node-known")] });
    const blocker = harness.queue.enqueue(async () => {
      await gate.promise;
    });
    const first = harness.coordinator.beginSubscription();
    first.enqueueInitialLoad();
    first.handleResourceChange({ resource: "node", id: "node-known", kind: "updated" });
    first.dispose();

    const second = harness.coordinator.beginSubscription();
    second.enqueueInitialLoad();
    gate.resolve();
    await blocker;
    await harness.queue.waitTail();

    expect(harness.calls.fetch).toEqual(["project"]);
    second.dispose();
  });
});

describe("CanvasSyncCoordinator reload generations", () => {
  test("discards late responses and invalidates an in-flight read on dispose", async () => {
    const firstResponse = defer<{ nodes: CanvasNode[] }>();
    const secondResponse = defer<{ nodes: CanvasNode[] }>();
    const disposedResponse = defer<{ nodes: CanvasNode[] }>();
    const responses = [firstResponse, secondResponse, disposedResponse];
    let responseIndex = 0;
    const harness = createHarness({
      fetchCanvas: async () => responses[responseIndex++]!.promise,
    });

    const firstReload = harness.coordinator.reload();
    const secondReload = harness.coordinator.reload();
    secondResponse.resolve({ nodes: [canvasRecord("node-second")] });
    await secondReload;
    expect(harness.records.map((record) => record.node.id)).toEqual(["node-second"]);

    firstResponse.resolve({ nodes: [canvasRecord("node-first")] });
    await firstReload;
    expect(harness.records.map((record) => record.node.id)).toEqual(["node-second"]);

    const subscription = harness.coordinator.beginSubscription();
    const disposedReload = harness.coordinator.reload();
    subscription.dispose();
    disposedResponse.resolve({ nodes: [canvasRecord("node-disposed")] });
    await disposedReload;
    expect(harness.records.map((record) => record.node.id)).toEqual(["node-second"]);
  });

  test("releases text and draft state for nodes removed from the read model", async () => {
    const harness = createHarness({
      records: [canvasRecord("node-live"), canvasRecord("node-removed")],
      currentNodes: [flowNode("node-live"), flowNode("node-removed")],
      fetchCanvas: async () => ({ nodes: [canvasRecord("node-live")] }),
    });

    await harness.coordinator.reload();

    expect(harness.calls.discard).toEqual(["node-removed"]);
    expect(harness.calls.disposeDraft).toEqual(["node-removed"]);
    expect(harness.records.map((record) => record.node.id)).toEqual(["node-live"]);
  });
});

describe("CanvasSyncCoordinator projection", () => {
  test("preserves drag, selection, task state, and changed-node revision while pruning UI", async () => {
    const sourceReference: NodeReference = {
      source_node_id: "node-source",
      source_type: "image",
      current_asset_id: "asset-source",
    };
    const recordA = canvasRecord("node-a", {
      x: 10,
      y: 20,
      zIndex: 4,
      type: "image",
      currentAssetID: "asset-a",
      references: [sourceReference],
    });
    const recordB = canvasRecord("node-b", {
      x: 30,
      y: 40,
      zIndex: 7,
      type: "text",
    });
    const taskView = deriveProjectTaskView(
      [
        taskSummary("task-a", "node-a", "running", 200),
        taskSummary("task-b", "node-b", "failed", 100),
      ],
      new Set(),
    );
    const activeDragNodes = new Map<string, ActiveDragNodeState>([
      ["node-a", { position: { x: 111, y: 222 }, zIndex: 9 }],
    ]);
    const harness = createHarness({
      records: [recordA, recordB],
      currentNodes: [
        flowNode("node-a", { type: "image", selected: true, revision: 5 }),
        flowNode("node-b", { selected: true, revision: 2 }),
        flowNode("node-stale", { selected: true }),
      ],
      currentEdges: [
        {
          id: "custom-edge",
          source: "node-source",
          target: "node-a",
          selected: true,
        },
        {
          id: "stale-edge",
          source: "node-b",
          target: "node-stale",
          selected: true,
        },
      ],
      nextZIndex: 1,
      activeDragNodes,
      taskView,
      fetchCanvas: async () => ({ nodes: [recordA, recordB] }),
    });

    await harness.coordinator.reload("node-b");

    expect(harness.nodes.map((value) => value.id)).toEqual(["node-a", "node-b"]);
    const firstNode = harness.nodes[0]!;
    expect(firstNode.position).toEqual({ x: 111, y: 222 });
    expect(firstNode.zIndex).toBe(9);
    expect(firstNode.selected).toBe(true);
    expect(firstNode.data).toMatchObject({
      currentAssetID: "asset-a",
      revision: 5,
      taskLocked: true,
      displayTask: taskView.nodeDisplayTaskByNode.get("node-a"),
    });
    const secondNode = harness.nodes[1]!;
    expect(secondNode.position).toEqual({ x: 30, y: 40 });
    expect(secondNode.zIndex).toBe(7);
    expect(secondNode.selected).toBe(true);
    expect(secondNode.data).toMatchObject({
      revision: 3,
      taskLocked: false,
      displayTask: taskView.nodeDisplayTaskByNode.get("node-b"),
    });
    expect(harness.edges).toEqual([
      {
        id: "node-source->node-a",
        source: "node-source",
        target: "node-a",
        selected: true,
      },
    ]);
    expect(harness.nextZIndex).toBe(8);
    expect(harness.pruneCalls).toHaveLength(1);
    expect([...harness.pruneCalls[0]!]).toEqual(["node-a", "node-b"]);
  });
});
