import type { Edge } from "@xyflow/react";
import type { CanvasSerialQueue } from "@/lib/asyncQueue";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import type { NodeKind } from "@/components/nodeKinds";
import type { Canvas, CanvasNode, Change, Position } from "@/api/client";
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
  fetchCanvas: (
    projectID: string,
  ) => Promise<Pick<Canvas, "nodes"> & Partial<Pick<Canvas, "project">>>;
  fetchPositions: (projectID: string, nodeIDs: string[]) => Promise<Position[]>;
  invalidateCleanTextBody: (nodeID: string) => void;
  discardTextState: (nodeID: string) => void;
  discardPosition: (nodeID: string) => void;
  onNodeDeleted: (nodeID: string) => void;
  pruneNodeUI: (liveNodeIDs: ReadonlySet<string>) => void;
  getRecords: () => readonly CanvasNode[];
  setRecords?: (next: CanvasNode[]) => void;
  applySnapshot?: (snapshot: Canvas, changedNodeID?: string) => void;
  applySavedPositions?: (positions: readonly Position[]) => void;
  getNextZIndex: () => number;
  setNextZIndex: (next: number) => void;
  getActiveDragNodes: () => ReadonlyMap<string, ActiveDragNodeState>;
  getPendingPosition: (nodeID: string) => Position | undefined;
  getTaskView: () => Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">;
  updateNodes?: (updater: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  updateEdges?: (updater: (current: Edge[]) => Edge[]) => void;
}

export function reconcileCanvasEdges(
  records: readonly CanvasNode[],
  currentEdges: readonly Edge[],
): Edge[] {
  const existingByConnection = new Map<string, Edge>();
  for (const edge of currentEdges) {
    const connection = `${edge.source}->${edge.target}`;
    if (!existingByConnection.has(connection)) {
      existingByConnection.set(connection, edge);
    }
  }
  const nextEdges: Edge[] = [];
  let changed = false;
  for (const value of records) {
    for (const reference of value.node.node_references ?? []) {
      const connection = `${reference.source_node_id}->${value.node.id}`;
      const existing = existingByConnection.get(connection);
      if (existing && existing.id === connection) {
        nextEdges.push(existing);
      } else {
        changed = true;
        nextEdges.push({
          id: connection,
          source: reference.source_node_id,
          target: value.node.id,
          selected: existing?.selected ?? false,
        });
      }
    }
  }
  if (!changed && nextEdges.length === currentEdges.length) {
    let sameOrder = true;
    for (let index = 0; index < nextEdges.length; index += 1) {
      if (nextEdges[index] !== currentEdges[index]) {
        sameOrder = false;
        break;
      }
    }
    if (sameOrder) return currentEdges as Edge[];
  }
  return nextEdges;
}

function sameMediaPreview(
  left: CanvasFlowNode["data"]["media"],
  right: CanvasFlowNode["data"]["media"],
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.media_url === right.media_url &&
    left.thumbnail_url === right.thumbnail_url &&
    left.name === right.name &&
    left.mime_type === right.mime_type &&
    left.width === right.width &&
    left.height === right.height &&
    left.duration_ms === right.duration_ms &&
    left.fps === right.fps &&
    left.size_bytes === right.size_bytes &&
    left.has_metadata === right.has_metadata
  );
}

export function reconcileCanvasNodes(
  records: readonly CanvasNode[],
  currentNodes: readonly CanvasFlowNode[],
  getLocalPosition: (nodeID: string) => ActiveDragNodeState | undefined,
  taskView: Pick<ProjectTaskView, "lockedNodeIDs" | "nodeDisplayTaskByNode">,
  changedNodeID?: string,
): CanvasFlowNode[] {
  const existingByID = new Map(currentNodes.map((candidate) => [candidate.id, candidate]));
  const nextNodes: CanvasFlowNode[] = [];
  let changed = false;
  for (const value of records) {
    const existing = existingByID.get(value.node.id);
    const local = getLocalPosition(value.node.id);
    const nextX = local ? local.position.x : value.x;
    const nextY = local ? local.position.y : value.y;
    const nextZIndex = local ? local.zIndex : value.z_index;
    const nextType = value.node.type as NodeKind;
    const nextMedia = value.node.media ?? null;
    const nextRevision = (existing?.data.revision ?? 0) + (changedNodeID === value.node.id ? 1 : 0);
    const nextTaskLocked = taskView.lockedNodeIDs.has(value.node.id);
    const nextDisplayTask = taskView.nodeDisplayTaskByNode.get(value.node.id) ?? null;

    const dataUnchanged =
      existing !== undefined &&
      existing.data.name === value.node.name &&
      existing.data.currentAssetID === value.node.current_asset_id &&
      sameMediaPreview(existing.data.media, nextMedia) &&
      existing.data.versionCount === value.node.version_count &&
      existing.data.selectedVersionID === value.node.selected_version_id &&
      existing.data.revision === nextRevision &&
      Boolean(existing.data.taskLocked) === nextTaskLocked &&
      (existing.data.displayTask ?? null) === nextDisplayTask;

    const positionUnchanged =
      existing !== undefined &&
      existing.type === nextType &&
      existing.position.x === nextX &&
      existing.position.y === nextY &&
      existing.zIndex === nextZIndex;

    if (existing && dataUnchanged && positionUnchanged) {
      nextNodes.push(existing);
      continue;
    }

    changed = true;
    nextNodes.push({
      ...existing,
      id: value.node.id,
      type: nextType,
      position:
        existing && existing.position.x === nextX && existing.position.y === nextY
          ? existing.position
          : { x: nextX, y: nextY },
      zIndex: nextZIndex,
      data: dataUnchanged
        ? existing.data
        : {
            name: value.node.name,
            currentAssetID: value.node.current_asset_id,
            media: nextMedia,
            versionCount: value.node.version_count,
            selectedVersionID: value.node.selected_version_id,
            revision: nextRevision,
            taskLocked: nextTaskLocked,
            displayTask: nextDisplayTask,
          },
      selected: existing?.selected ?? false,
    });
  }
  if (!changed && nextNodes.length === currentNodes.length) {
    let sameOrder = true;
    for (let index = 0; index < nextNodes.length; index += 1) {
      if (nextNodes[index] !== currentNodes[index]) {
        sameOrder = false;
        break;
      }
    }
    if (sameOrder) return currentNodes as CanvasFlowNode[];
  }
  return nextNodes;
}

export class CanvasSyncCoordinator {
  private readonly dependencies: CanvasSyncCoordinatorDependencies;
  private readState: CanvasReadState = "loading";
  private readonly readStateListeners = new Set<(state: CanvasReadState) => void>();
  private loadGeneration = 0;
  private subscriptionEpoch = 0;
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
    const isCurrent = () => this.activeEpoch === epoch;
    return {
      enqueueInitialLoad: () => {
        if (this.readState !== "ready") this.setReadState("loading");
        const load = this.dependencies.queue.enqueue(async () => {
          if (isCurrent()) await this.reload();
        });
        void load.catch(() => {
          if (isCurrent() && this.readState !== "ready") this.setReadState("error");
        });
      },
      handleResourceChange: (change) => this.handleResourceChange(change, isCurrent),
      dispose: () => {
        // 归零 activeEpoch 阻止 StrictMode cleanup 后旧轮次排队任务在重挂载后重新发起读取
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

  // 允许在外部队列任务内直接调用，以保持调用方已建立的串行顺序
  async reload(changedNodeID?: string): Promise<void> {
    const generation = ++this.loadGeneration;
    const canvasValue = await this.dependencies.fetchCanvas(this.dependencies.projectID);
    if (generation !== this.loadGeneration) return;
    const liveNodeIDs = new Set(canvasValue.nodes.map((value) => value.node.id));
    for (const record of this.dependencies.getRecords()) {
      if (liveNodeIDs.has(record.node.id)) continue;
      this.dependencies.discardTextState(record.node.id);
      this.dependencies.discardPosition(record.node.id);
    }
    this.dependencies.setNextZIndex(
      Math.max(
        this.dependencies.getNextZIndex(),
        ...canvasValue.nodes.map((value) => value.z_index + 1),
      ),
    );
    if (this.dependencies.applySnapshot && canvasValue.project) {
      this.dependencies.applySnapshot(
        { project: canvasValue.project, nodes: canvasValue.nodes },
        changedNodeID,
      );
    } else {
      this.dependencies.setRecords?.(canvasValue.nodes);
      this.dependencies.updateEdges?.((current) =>
        reconcileCanvasEdges(canvasValue.nodes, current),
      );
      const getLocalPosition = this.localPositions();
      const taskView = this.dependencies.getTaskView();
      this.dependencies.updateNodes?.((currentNodes) =>
        reconcileCanvasNodes(
          canvasValue.nodes,
          currentNodes,
          getLocalPosition,
          taskView,
          changedNodeID,
        ),
      );
    }
    this.dependencies.pruneNodeUI(liveNodeIDs);
    this.setReadState("ready");
  }

  applyPositions(positions: readonly Position[]): void {
    if (!positions.length) return;
    this.dependencies.setNextZIndex(
      Math.max(this.dependencies.getNextZIndex(), ...positions.map(({ z_index }) => z_index + 1)),
    );
    if (this.dependencies.applySavedPositions) {
      this.dependencies.applySavedPositions(positions);
      return;
    }
    const positionsByID = new Map(positions.map((position) => [position.id, position]));
    const records = this.dependencies.getRecords();
    this.dependencies.setRecords?.(
      records.map((record) => {
        const position = positionsByID.get(record.node.id);
        if (!position || samePosition(record.x, record.y, record.z_index, position)) return record;
        return { ...record, x: position.x, y: position.y, z_index: position.z_index };
      }),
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
    this.dependencies.updateNodes?.((current) => {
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
