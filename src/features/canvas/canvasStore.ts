import {
  applyEdgeChanges,
  applyNodeChanges,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type {
  Canvas,
  CanvasNode,
  MediaPreview,
  Node,
  Position,
  Project,
  TaskSummary,
} from "@/api/client";
import {
  subscribeResourceChanges,
  type ResourceChange,
  type ResourceChangeListener,
} from "@/api/events";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasFlowNode } from "./nodes/CanvasFlowNode";

export interface ActiveDragPosition {
  readonly x: number;
  readonly y: number;
  readonly zIndex?: number;
}

export interface CanvasTaskView {
  readonly lockedNodeIDs: ReadonlySet<string>;
  readonly nodeDisplayTaskByNode: ReadonlyMap<string, TaskSummary>;
}

export type PreUndoFlushCallback = () => Promise<void> | void;

export interface CanvasResourceHandlers {
  onLayoutChanged?: (nodeIDs: string[], revision: number) => void;
  onCanvasChanged?: (change: ResourceChange) => void;
}

export interface CanvasStoreState {
  readonly project: Project | null;
  readonly records: readonly CanvasNode[];
  readonly nodes: CanvasFlowNode[];
  readonly edges: Edge[];
  readonly lastRevision: number;
  readonly activeDragPositions: Readonly<Record<string, ActiveDragPosition>>;
  readonly taskView: CanvasTaskView;
  applySnapshot: (snapshot: Canvas, revision?: number, changedNodeID?: string) => boolean;
  applyPositions: (positions: readonly Position[], revision?: number) => boolean;
  applyTaskView: (taskView: CanvasTaskView) => void;
  applyFlowNodeChanges: (
    changes: NodeChange<CanvasFlowNode>[],
    promotedZIndex?: ReadonlyMap<string, number>,
  ) => void;
  applyFlowEdgeChanges: (changes: EdgeChange[]) => void;
  updateNodes: (updater: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  updateNodeRecord: (node: Node) => void;
  setActiveDragPositions: (updates: Readonly<Record<string, ActiveDragPosition>>) => void;
  clearActiveDragPositions: (nodeIDs?: readonly string[]) => void;
  registerPreUndoFlush: (flush: PreUndoFlushCallback) => () => void;
  flushBeforeUndo: () => Promise<void>;
  subscribeCanvasChanges: (
    handlers: CanvasResourceHandlers,
    subscribe?: (listener: ResourceChangeListener) => () => void,
  ) => () => void;
  reset: () => void;
}

const emptyTaskView: CanvasTaskView = {
  lockedNodeIDs: new Set<string>(),
  nodeDisplayTaskByNode: new Map<string, TaskSummary>(),
};

function sameMediaPreview(left: MediaPreview | null, right: MediaPreview | null): boolean {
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

function sameProject(left: Project | null, right: Project): boolean {
  if (!left) return false;
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.node_count === right.node_count &&
    left.asset_count === right.asset_count &&
    left.cover_media_url === right.cover_media_url &&
    left.cover_media_kind === right.cover_media_kind &&
    left.viewport.x === right.viewport.x &&
    left.viewport.y === right.viewport.y &&
    left.viewport.zoom === right.viewport.zoom
  );
}

function sameArrayReferences<Item>(left: readonly Item[], right: readonly Item[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function reconcileEdges(records: readonly CanvasNode[], currentEdges: readonly Edge[]): Edge[] {
  const existingByConnection = new Map<string, Edge>();
  for (const edge of currentEdges) {
    const connection = `${edge.source}->${edge.target}`;
    if (!existingByConnection.has(connection)) {
      existingByConnection.set(connection, edge);
    }
  }
  const nextEdges: Edge[] = [];
  for (const record of records) {
    for (const reference of record.node.node_references ?? []) {
      const connection = `${reference.source_node_id}->${record.node.id}`;
      const existing = existingByConnection.get(connection);
      if (existing && existing.id === connection) {
        nextEdges.push(existing);
      } else {
        nextEdges.push({
          id: connection,
          source: reference.source_node_id,
          target: record.node.id,
          selected: existing?.selected ?? false,
        });
      }
    }
  }
  return sameArrayReferences(nextEdges, currentEdges) ? (currentEdges as Edge[]) : nextEdges;
}

function reconcileNodes(
  records: readonly CanvasNode[],
  currentNodes: readonly CanvasFlowNode[],
  activeDragPositions: Readonly<Record<string, ActiveDragPosition>>,
  taskView: CanvasTaskView,
  changedNodeID?: string,
): CanvasFlowNode[] {
  const existingByID = new Map(currentNodes.map((node) => [node.id, node]));
  const nextNodes: CanvasFlowNode[] = [];

  for (const record of records) {
    const existing = existingByID.get(record.node.id);
    const drag = activeDragPositions[record.node.id];
    const nextX = drag ? drag.x : record.x;
    const nextY = drag ? drag.y : record.y;
    const nextZIndex = drag?.zIndex ?? record.z_index;
    const nextType = record.node.type as NodeKind;
    const nextMedia = record.node.media ?? null;
    const nextRevision =
      (existing?.data.revision ?? 0) + (changedNodeID === record.node.id ? 1 : 0);
    const nextTaskLocked = taskView.lockedNodeIDs.has(record.node.id);
    const nextDisplayTask = taskView.nodeDisplayTaskByNode.get(record.node.id) ?? null;

    const dataUnchanged =
      existing !== undefined &&
      existing.data.name === record.node.name &&
      existing.data.currentAssetID === record.node.current_asset_id &&
      sameMediaPreview(existing.data.media, nextMedia) &&
      existing.data.versionCount === record.node.version_count &&
      existing.data.selectedVersionID === record.node.selected_version_id &&
      existing.data.revision === nextRevision &&
      Boolean(existing.data.taskLocked) === nextTaskLocked &&
      (existing.data.displayTask ?? null) === nextDisplayTask;

    const layoutUnchanged =
      existing !== undefined &&
      existing.type === nextType &&
      existing.position.x === nextX &&
      existing.position.y === nextY &&
      existing.zIndex === nextZIndex;

    if (existing && dataUnchanged && layoutUnchanged) {
      nextNodes.push(existing);
      continue;
    }

    nextNodes.push({
      ...existing,
      id: record.node.id,
      type: nextType,
      position:
        existing && existing.position.x === nextX && existing.position.y === nextY
          ? existing.position
          : { x: nextX, y: nextY },
      zIndex: nextZIndex,
      data: dataUnchanged
        ? existing.data
        : {
            name: record.node.name,
            currentAssetID: record.node.current_asset_id,
            media: nextMedia,
            versionCount: record.node.version_count,
            selectedVersionID: record.node.selected_version_id,
            revision: nextRevision,
            taskLocked: nextTaskLocked,
            displayTask: nextDisplayTask,
          },
      selected: existing?.selected ?? false,
    });
  }

  return sameArrayReferences(nextNodes, currentNodes)
    ? (currentNodes as CanvasFlowNode[])
    : nextNodes;
}

function pruneActiveDragPositions(
  current: Readonly<Record<string, ActiveDragPosition>>,
  liveNodeIDs: ReadonlySet<string>,
): Readonly<Record<string, ActiveDragPosition>> {
  let pruned = false;
  const next: Record<string, ActiveDragPosition> = {};
  for (const [nodeID, position] of Object.entries(current)) {
    if (liveNodeIDs.has(nodeID)) {
      next[nodeID] = position;
    } else {
      pruned = true;
    }
  }
  return pruned ? next : current;
}

function isStaleRevision(revision: number | undefined, lastRevision: number): boolean {
  return revision !== undefined && revision < lastRevision;
}

export function createCanvasStore(): StoreApi<CanvasStoreState> {
  const preUndoFlushers = new Set<PreUndoFlushCallback>();

  return createStore<CanvasStoreState>((set, get) => ({
    project: null,
    records: [],
    nodes: [],
    edges: [],
    lastRevision: 0,
    activeDragPositions: {},
    taskView: emptyTaskView,

    applySnapshot(snapshot, revision, changedNodeID): boolean {
      const state = get();
      const switchedProject = state.project !== null && state.project.id !== snapshot.project.id;
      const baseRevision = switchedProject ? 0 : state.lastRevision;
      if (isStaleRevision(revision, baseRevision)) {
        return false;
      }

      const baseNodes = switchedProject ? [] : state.nodes;
      const baseEdges = switchedProject ? [] : state.edges;
      const liveNodeIDs = new Set(snapshot.nodes.map((record) => record.node.id));
      const nextDragPositions = switchedProject
        ? {}
        : pruneActiveDragPositions(state.activeDragPositions, liveNodeIDs);
      const nextProject =
        !switchedProject && sameProject(state.project, snapshot.project)
          ? state.project
          : snapshot.project;
      const nextNodes = reconcileNodes(
        snapshot.nodes,
        baseNodes,
        nextDragPositions,
        state.taskView,
        changedNodeID,
      );
      const nextEdges = reconcileEdges(snapshot.nodes, baseEdges);
      const nextRevision =
        revision !== undefined ? Math.max(baseRevision, Math.max(0, revision)) : baseRevision;

      set({
        project: nextProject,
        records: snapshot.nodes,
        nodes: nextNodes,
        edges: nextEdges,
        lastRevision: nextRevision,
        activeDragPositions: nextDragPositions,
      });
      return true;
    },

    applyPositions(positions, revision): boolean {
      const state = get();
      if (isStaleRevision(revision, state.lastRevision)) {
        return false;
      }
      if (positions.length === 0) {
        if (revision !== undefined && revision > state.lastRevision) {
          set({ lastRevision: revision });
        }
        return true;
      }

      const positionsByID = new Map(positions.map((position) => [position.id, position]));
      let recordsChanged = false;
      const nextRecords = state.records.map((record) => {
        const position = positionsByID.get(record.node.id);
        if (
          !position ||
          (record.x === position.x &&
            record.y === position.y &&
            record.z_index === position.z_index)
        ) {
          return record;
        }
        recordsChanged = true;
        return { ...record, x: position.x, y: position.y, z_index: position.z_index };
      });

      let nodesChanged = false;
      const nextNodes = state.nodes.map((node) => {
        const position = positionsByID.get(node.id);
        if (!position || state.activeDragPositions[node.id]) {
          return node;
        }
        if (
          node.position.x === position.x &&
          node.position.y === position.y &&
          node.zIndex === position.z_index
        ) {
          return node;
        }
        nodesChanged = true;
        return {
          ...node,
          position: { x: position.x, y: position.y },
          zIndex: position.z_index,
        };
      });

      const nextRevision =
        revision !== undefined
          ? Math.max(state.lastRevision, Math.max(0, revision))
          : state.lastRevision;

      set({
        records: recordsChanged ? nextRecords : state.records,
        nodes: nodesChanged ? nextNodes : state.nodes,
        lastRevision: nextRevision,
      });
      return true;
    },

    applyTaskView(taskView): void {
      const state = get();
      const nextNodes = reconcileNodes(
        state.records,
        state.nodes,
        state.activeDragPositions,
        taskView,
      );
      set({ taskView, nodes: nextNodes });
    },

    applyFlowNodeChanges(changes, promotedZIndex): void {
      if (changes.length === 0) return;
      const state = get();
      const nextNodes = applyNodeChanges(changes, state.nodes);
      let nextDragPositions: Record<string, ActiveDragPosition> | null = null;
      for (const change of changes) {
        if (change.type !== "position" || !change.dragging || !change.position) continue;
        const zIndex =
          promotedZIndex?.get(change.id) ?? state.activeDragPositions[change.id]?.zIndex;
        const current = (nextDragPositions ?? state.activeDragPositions)[change.id];
        if (
          current &&
          current.x === change.position.x &&
          current.y === change.position.y &&
          current.zIndex === zIndex
        ) {
          continue;
        }
        if (!nextDragPositions) {
          nextDragPositions = { ...state.activeDragPositions };
        }
        nextDragPositions[change.id] = {
          x: change.position.x,
          y: change.position.y,
          ...(zIndex !== undefined ? { zIndex } : {}),
        };
      }
      if (nextNodes === state.nodes && !nextDragPositions) return;
      set({
        nodes: nextNodes,
        ...(nextDragPositions ? { activeDragPositions: nextDragPositions } : {}),
      });
    },

    applyFlowEdgeChanges(changes): void {
      if (changes.length === 0) return;
      const state = get();
      const nextEdges = applyEdgeChanges(changes, state.edges);
      if (nextEdges === state.edges) return;
      set({ edges: nextEdges });
    },

    updateNodes(updater): void {
      const state = get();
      const nextNodes = updater(state.nodes);
      if (nextNodes === state.nodes) return;
      set({ nodes: nextNodes });
    },

    updateNodeRecord(node): void {
      const state = get();
      let changed = false;
      const nextRecords = state.records.map((record) => {
        if (record.node.id !== node.id) return record;
        changed = true;
        return { ...record, node };
      });
      if (!changed) return;
      set({ records: nextRecords });
    },

    setActiveDragPositions(updates): void {
      const entries = Object.entries(updates);
      if (entries.length === 0) return;

      const state = get();
      const nextDragPositions: Record<string, ActiveDragPosition> = {
        ...state.activeDragPositions,
      };
      let dragChanged = false;
      for (const [nodeID, nextPosition] of entries) {
        const current = state.activeDragPositions[nodeID];
        if (
          current &&
          current.x === nextPosition.x &&
          current.y === nextPosition.y &&
          current.zIndex === nextPosition.zIndex
        ) {
          continue;
        }
        dragChanged = true;
        nextDragPositions[nodeID] = nextPosition;
      }
      if (!dragChanged) return;

      let nodesChanged = false;
      const nextNodes = state.nodes.map((node) => {
        const drag = updates[node.id];
        if (!drag) return node;
        const nextZIndex = drag.zIndex ?? node.zIndex;
        if (
          node.position.x === drag.x &&
          node.position.y === drag.y &&
          node.zIndex === nextZIndex
        ) {
          return node;
        }
        nodesChanged = true;
        return {
          ...node,
          position: { x: drag.x, y: drag.y },
          zIndex: nextZIndex,
        };
      });

      set({
        activeDragPositions: nextDragPositions,
        nodes: nodesChanged ? nextNodes : state.nodes,
      });
    },

    clearActiveDragPositions(nodeIDs): void {
      const state = get();
      const existingKeys = Object.keys(state.activeDragPositions);
      if (existingKeys.length === 0) return;

      let nextDragPositions: Record<string, ActiveDragPosition>;
      if (!nodeIDs) {
        nextDragPositions = {};
      } else {
        const removalSet = new Set(nodeIDs);
        let removed = false;
        nextDragPositions = {};
        for (const [nodeID, position] of Object.entries(state.activeDragPositions)) {
          if (removalSet.has(nodeID)) {
            removed = true;
          } else {
            nextDragPositions[nodeID] = position;
          }
        }
        if (!removed) return;
      }

      const nextNodes = reconcileNodes(
        state.records,
        state.nodes,
        nextDragPositions,
        state.taskView,
      );
      set({
        activeDragPositions: nextDragPositions,
        nodes: nextNodes,
      });
    },

    registerPreUndoFlush(flush): () => void {
      preUndoFlushers.add(flush);
      return () => {
        preUndoFlushers.delete(flush);
      };
    },

    async flushBeforeUndo(): Promise<void> {
      // 执行所有已注册回调后再抛出首个失败原因，避免某个表单失败阻断其余待提交输入落盘
      const results = await Promise.allSettled(
        Array.from(preUndoFlushers, (flush) => Promise.resolve(flush())),
      );
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) {
        throw failed.reason;
      }
    },

    subscribeCanvasChanges(handlers, subscribe = subscribeResourceChanges): () => void {
      return subscribe((change) => {
        const state = get();
        const projectID = state.project?.id;
        if (!projectID) return;
        if (change.revision > 0 && change.revision < state.lastRevision) return;

        if (change.resource === "canvas-layout") {
          const nodeIDs = change.layout?.node_ids;
          if (change.id === projectID && nodeIDs?.length) {
            handlers.onLayoutChanged?.(nodeIDs, change.revision);
          }
          return;
        }

        const matchesProject =
          change.resource === "project" &&
          change.id === projectID &&
          change.kind !== "viewport-updated";
        const matchesNode =
          change.resource === "node" &&
          state.records.some((record) => record.node.id === change.id);
        const matchesAsset =
          change.resource === "asset" &&
          state.records.some((record) => record.node.current_asset_id === change.id);

        if (matchesProject || matchesNode || matchesAsset) {
          handlers.onCanvasChanged?.(change);
        }
      });
    },

    reset(): void {
      set({
        project: null,
        records: [],
        nodes: [],
        edges: [],
        lastRevision: 0,
        activeDragPositions: {},
        taskView: emptyTaskView,
      });
    },
  }));
}

export const canvasStore = createCanvasStore();

export function useCanvasStore<Selected>(
  selector: (state: CanvasStoreState) => Selected,
): Selected {
  return useStore(canvasStore, selector);
}
