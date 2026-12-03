import { describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import {
  CanvasSyncCoordinator,
  type ActiveDragNodeState,
} from "@/features/canvas/canvasSyncCoordinator";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { CanvasNode, Node, NodeReference, Position, TaskSummary } from "@/mygo";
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
    name: `${type} 1`,
    name_is_auto: true,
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
  { x: positionX = 0, y: positionY = 0, zIndex = 0, ...nodeOptions }: {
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
    x: positionX,
    y: positionY,
    width: 224,
    height: 126,
    z_index: zIndex,
  };
}

function flowNode(
  nodeID: string,
  {
    type = "text",
    x: positionX = 0,
    y: positionY = 0,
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
    position: { x: positionX, y: positionY },
    zIndex,
    selected,
    data: {
      name: `${type} 1`,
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
