import type { Edge } from "@xyflow/react";
import type { CanvasSerialQueue } from "@/lib/asyncQueue";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasNode, Change, Position } from "@/mygo";
import type { ProjectTaskView } from "@/lib/taskState";

export interface ActiveDragNodeState {
  readonly position: { readonly x: number; readonly y: number };
  readonly zIndex?: number;
}

export type CanvasReadState = "loading" | "ready" | "error";

export interface CanvasSyncSubscription {
  enqueueInitialLoad(): void;
  handleResourceChange(change: Change): void;
  dispose(): void;
}

export interface CanvasSyncCoordinatorDependencies {
  projectID: string;
  queue: CanvasSerialQueue;
  fetchCanvas: (projectID: string) => Promise<{ nodes: CanvasNode[] }>;
  fetchPositions: (projectID: string, nodeIDs: string[]) => Promise<Position[]>;
  invalidateCleanTextBody: (nodeID: string) => void;
  discardTextState: (nodeID: string) => void;
  discardPosition: (nodeID: string) => void;
  disposeDraftController: (nodeID: string) => void;
  onNodeDeleted: (nodeID: string) => void;
  pruneNodeUI: (liveNodeIDs: ReadonlySet<string>) => void;
  getRecords: () => readonly CanvasNode[];
  setRecords: (next: CanvasNode[]) => void;
  getNextZIndex: () => number;
  setNextZIndex: (next: number) => void;
  getActiveDragNodes: () => ReadonlyMap<string, ActiveDragNodeState>;
  getPendingPosition: (nodeID: string) => Position | undefined;
  getTaskView: () => Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">;
  updateNodes: (updater: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  updateEdges: (updater: (current: Edge[]) => Edge[]) => void;
}

export function reconcileCanvasEdges(
  records: readonly CanvasNode[],
  currentEdges: readonly Edge[],
): Edge[] {
  const selectedByConnection = new Map<string, boolean>();
  for (const edge of currentEdges) {
    const connection = `${edge.source}->${edge.target}`;
    if (!selectedByConnection.has(connection)) {
      selectedByConnection.set(connection, edge.selected ?? false);
    }
  }
  const nextEdges: Edge[] = [];
  for (const value of records) {
    for (const reference of value.node.node_references ?? []) {
      const connection = `${reference.source_node_id}->${value.node.id}`;
      nextEdges.push({
        id: connection,
        source: reference.source_node_id,
        target: value.node.id,
        selected: selectedByConnection.get(connection) ?? false,
      });
    }
  }
  return nextEdges;
}

export function reconcileCanvasNodes(
  records: readonly CanvasNode[],
  currentNodes: readonly CanvasFlowNode[],
  getLocalPosition: (nodeID: string) => ActiveDragNodeState | undefined,
  taskView: Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">,
  changedNodeID?: string,
): CanvasFlowNode[] {
  const nextNodes: CanvasFlowNode[] = [];
  for (const value of records) {
    const existing = currentNodes.find((candidate) => candidate.id === value.node.id);
    const local = getLocalPosition(value.node.id);
    nextNodes.push({
      ...existing,
      id: value.node.id,
      type: value.node.type as NodeKind,
      position: local ? local.position : { x: value.x, y: value.y },
      zIndex: local ? local.zIndex : value.z_index,
      data: {
        currentAssetID: value.node.current_asset_id,
        media: value.node.media ?? null,
        versionCount: value.node.version_count,
        selectedVersionID: value.node.selected_version_id,
        revision: (existing?.data.revision ?? 0) + (changedNodeID === value.node.id ? 1 : 0),
        taskLocked: taskView.lockedNodeIDs.has(value.node.id),
        displayTask: taskView.nodeDisplayTaskByNode.get(value.node.id) ?? null,
      },
      selected: existing?.selected ?? false,
    });
  }
  return nextNodes;
}

/**
 * 画布同步协调器
 * loadGeneration 决定读取响应的有效性，只有最新一轮 reload 可以写入状态
 * subscriptionEpoch 区分 StrictMode 前后两轮订阅，旧轮次任务不得在新轮次激活后读取
 */
export class CanvasSyncCoordinator {
  private readonly dependencies: CanvasSyncCoordinatorDependencies;
  private readState: CanvasReadState = "loading";
  private readonly readStateListeners = new Set<(state: CanvasReadState) => void>();
  private loadGeneration = 0;
  // 每次 beginSubscription 递增，旧轮次任务只认领创建时的 epoch
  private subscriptionEpoch = 0;
  // 当前活跃订阅轮次，0 表示已无订阅可执行读取
  private activeEpoch = 0;

  constructor(dependencies: CanvasSyncCoordinatorDependencies) {
    this.dependencies = dependencies;
  }

  getReadState = (): CanvasReadState => this.readState;

  subscribeReadState = (listener: (state: CanvasReadState) => void): (() => void) => {
    this.readStateListeners.add(listener);
    return () => {
      this.readStateListeners.delete(listener);
    };
  };

  beginSubscription(): CanvasSyncSubscription {
    this.subscriptionEpoch += 1;
    const epoch = this.subscriptionEpoch;
    this.activeEpoch = epoch;
    // 旧轮次已入队任务不能在新轮次重新激活后继续读取
    const isCurrent = () => this.activeEpoch === epoch;
    return {
      enqueueInitialLoad: () => {
        if (this.readState !== "ready") this.setReadState("loading");
        const load = this.dependencies.queue.enqueue(async () => {
          if (isCurrent()) await this.reload();
        });
        void load.then(
          () => {
            if (isCurrent()) this.setReadState("ready");
          },
          () => {
            if (isCurrent()) this.setReadState("error");
          },
        );
      },
      handleResourceChange: (change) => this.handleResourceChange(change, isCurrent),
      dispose: () => {
        // 推进 loadGeneration 使在途读取失效；若本订阅仍是当前轮次则归零 activeEpoch，
        // 阻止 StrictMode cleanup 后旧轮次排队任务在重挂载后重新发起读取
        if (this.activeEpoch === epoch) {
          this.activeEpoch = 0;
        }
        this.loadGeneration += 1;
      },
    };
  }

  private setReadState(next: CanvasReadState): void {
    if (this.readState === next) return;
    this.readState = next;
    for (const listener of this.readStateListeners) listener(next);
  }

  /**
   * 递增 loadGeneration 后重读画布，迟到 fetchCanvas 响应因代次过期被丢弃
   * 本方法既可由 CanvasSerialQueue 内任务触发，也可由版本操作或撤销回调在队列任务内直接调用，
   * 直接调用用于保持调用方已建立的串行顺序
   */
  async reload(changedNodeID?: string): Promise<void> {
    const generation = ++this.loadGeneration;
    const canvasValue = await this.dependencies.fetchCanvas(this.dependencies.projectID);
    if (generation !== this.loadGeneration) return;
    const liveNodeIDs = new Set(canvasValue.nodes.map((value) => value.node.id));
    for (const record of this.dependencies.getRecords()) {
      if (liveNodeIDs.has(record.node.id)) continue;
      this.dependencies.discardTextState(record.node.id);
      this.dependencies.discardPosition(record.node.id);
      this.dependencies.disposeDraftController(record.node.id);
    }
    this.dependencies.setRecords(canvasValue.nodes);
    this.dependencies.setNextZIndex(
      Math.max(
        this.dependencies.getNextZIndex(),
        ...canvasValue.nodes.map((value) => value.z_index + 1),
      ),
    );
    this.dependencies.updateEdges((current) => reconcileCanvasEdges(canvasValue.nodes, current));
    const getLocalPosition = this.localPositions();
    const taskView = this.dependencies.getTaskView();
    this.dependencies.updateNodes((currentNodes) =>
      reconcileCanvasNodes(
        canvasValue.nodes,
        currentNodes,
        getLocalPosition,
        taskView,
        changedNodeID,
      ),
    );
    this.dependencies.pruneNodeUI(liveNodeIDs);
  }

  applyPositions(positions: readonly Position[]): void {
    if (!positions.length) return;
    const positionsByID = new Map(positions.map((position) => [position.id, position]));
    const records = this.dependencies.getRecords();
    this.dependencies.setRecords(
      records.map((record) => {
        const position = positionsByID.get(record.node.id);
        if (!position || samePosition(record.x, record.y, record.z_index, position)) return record;
        return { ...record, x: position.x, y: position.y, z_index: position.z_index };
      }),
    );
    this.dependencies.setNextZIndex(
      Math.max(this.dependencies.getNextZIndex(), ...positions.map(({ z_index }) => z_index + 1)),
    );
    this.projectPositions(positions, this.localPositions());
  }

  projectPendingPositions(positions: readonly Position[]): void {
    if (!positions.length) return;
    const pending = positions.flatMap(({ id }) => {
      const position = this.dependencies.getPendingPosition(id);
      return position ? [position] : [];
    });
    if (!pending.length) return;
    const activeDragNodes = this.dependencies.getActiveDragNodes();
    this.projectPositions(pending, (nodeID) => activeDragNodes.get(nodeID));
  }

  private projectPositions(
    positions: readonly Position[],
    getLocalPosition: (nodeID: string) => ActiveDragNodeState | undefined,
  ): void {
    const positionsByID = new Map(positions.map((position) => [position.id, position]));
    this.dependencies.updateNodes((current) => {
      let changed = false;
      const next = current.map((node) => {
        const position = positionsByID.get(node.id);
        if (!position || getLocalPosition(node.id)) return node;
        if (samePosition(node.position.x, node.position.y, node.zIndex, position)) return node;
        changed = true;
        return { ...node, position: { x: position.x, y: position.y }, zIndex: position.z_index };
      });
      return changed ? next : current;
    });
  }

  private localPositions(): (nodeID: string) => ActiveDragNodeState | undefined {
    const activeDragNodes = this.dependencies.getActiveDragNodes();
    return (nodeID) => {
      const active = activeDragNodes.get(nodeID);
      if (active) return active;
      const pending = this.dependencies.getPendingPosition(nodeID);
      if (pending) return { position: { x: pending.x, y: pending.y }, zIndex: pending.z_index };
      return undefined;
    };
  }

  private handleResourceChange(change: Change, isCurrent: () => boolean): void {
    if (!isCurrent()) return;
    if (change.resource === "canvas-layout") {
      const nodeIDs = change.layout?.node_ids;
      if (change.id !== this.dependencies.projectID || !nodeIDs?.length) return;
      void this.dependencies.queue.enqueue(async () => {
        if (!isCurrent()) return;
        const positions = await this.dependencies.fetchPositions(
          this.dependencies.projectID,
          nodeIDs,
        );
        if (isCurrent()) this.applyPositions(positions);
      });
      return;
    }
    if (change.resource === "node" && change.id) {
      this.dependencies.invalidateCleanTextBody(change.id);
    }
    if (change.resource === "node" && change.kind === "deleted" && change.id) {
      this.dependencies.onNodeDeleted(change.id);
      this.dependencies.discardTextState(change.id);
    }
    const records = this.dependencies.getRecords();
    const currentProjectChanged =
      change.resource === "project" &&
      change.id === this.dependencies.projectID &&
      change.kind !== "viewport-updated";
    const knownNodeChanged =
      change.resource === "node" && records.some((record) => record.node.id === change.id);
    const knownAssetChanged =
      change.resource === "asset" &&
      records.some((record) => record.node.current_asset_id === change.id);
    if (!currentProjectChanged && !knownNodeChanged && !knownAssetChanged) return;
    void this.dependencies.queue.enqueue(async () => {
      if (isCurrent()) {
        await this.reload(change.resource === "node" ? change.id : undefined);
      }
    });
  }
}

function samePosition(
  currentX: number,
  currentY: number,
  zIndex: number | undefined,
  position: Position,
): boolean {
  return currentX === position.x && currentY === position.y && zIndex === position.z_index;
}
