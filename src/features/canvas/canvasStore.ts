import {
  applyEdgeChanges,
  applyNodeChanges,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  api,
  type Canvas,
  type CanvasNode,
  type MediaPreview,
  type Node,
  type Position,
  type Project,
  type TaskSummary,
} from "@/api/client";
import { subscribeResourceChanges, type ResourceChangeListener } from "@/api/events";
import type { NodeKind } from "@/components/nodeKinds";
import {
  sameCanvasNodeProjections,
  type CanvasNodeProjection,
  type CanvasNodeProjectionMap,
  type CanvasReadState,
} from "@/components/shared/workspaceContracts";
import type { RefObject } from "react";
import type { SerialQueue } from "@/lib/asyncQueue";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import type { CanvasToolMode } from "./canvasToolMode";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

interface ActiveDragPosition {
  readonly x: number;
  readonly y: number;
  readonly zIndex?: number;
}

interface CanvasTaskView {
  readonly lockedNodeIDs: ReadonlySet<string>;
  readonly nodeDisplayTaskByNode: ReadonlyMap<string, TaskSummary>;
  readonly latestTaskByNode?: ReadonlyMap<string, TaskSummary>;
}

type PreUndoFlushCallback = () => Promise<void> | void;

interface CanvasProjectSyncOptions {
  projectID: string;
  queue: SerialQueue;
  getNextZIndex: () => number;
  setNextZIndex: (next: number) => void;
  invalidateCleanTextBody: (nodeID: string) => void;
  discardTextState: (nodeID: string) => void;
  discardPosition: (nodeID: string) => void;
  onNodeDeleted: (nodeID: string) => void;
  pruneNodeUI: (liveNodeIDs: ReadonlySet<string>) => void;
  fetchCanvas?: (projectID: string) => Promise<Canvas>;
  fetchPositions?: (projectID: string, nodeIDs: string[]) => Promise<Position[]>;
  subscribe?: (listener: ResourceChangeListener) => () => void;
}

export interface CanvasProjectSyncHandle {
  reload: (changedNodeID?: string, revision?: number) => Promise<void>;
  applySavedPositions: (positions: readonly Position[], revision?: number) => void;
  enqueueInitialLoad: () => void;
  dispose: () => void;
}

export interface CanvasStoreState {
  readonly project: Project | null;
  readonly records: readonly CanvasNode[];
  readonly nodes: CanvasFlowNode[];
  readonly edges: Edge[];
  readonly nodeProjection: CanvasNodeProjectionMap;
  readonly lastRevision: number;
  readonly readState: CanvasReadState;
  readonly activeDragPositions: Readonly<Record<string, ActiveDragPosition>>;
  readonly taskView: CanvasTaskView;
  readonly toolMode: CanvasToolMode;
  readonly spacePanActive: boolean;
  setToolMode: (mode: CanvasToolMode) => void;
  setSpacePanActive: (active: boolean) => void;
  applySnapshot: (snapshot: Canvas, revision?: number, changedNodeID?: string) => boolean;
  applyPositions: (positions: readonly Position[], revision?: number) => boolean;
  applyTaskView: (taskView: CanvasTaskView) => void;
  applyFlowNodeChanges: (
    changes: NodeChange<CanvasFlowNode>[],
    promotedZIndex?: ReadonlyMap<string, number>,
  ) => void;
  applyFlowEdgeChanges: (changes: EdgeChange[]) => void;
  selectOnlyNode: (nodeID: string) => void;
  clearSelection: () => void;
  clearSelectedEdges: () => void;
  updateNodes: (updater: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  updateNodeRecord: (node: Node) => void;
  setReadState: (next: CanvasReadState) => void;
  setActiveDragPositions: (updates: Readonly<Record<string, ActiveDragPosition>>) => void;
  clearActiveDragPositions: (nodeIDs?: readonly string[]) => void;
  registerPreUndoFlush: (flush: PreUndoFlushCallback) => () => void;
  flushBeforeUndo: () => Promise<void>;
  startProjectSync: (options: CanvasProjectSyncOptions) => CanvasProjectSyncHandle;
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
    const nextLatestTask = taskView.latestTaskByNode?.get(record.node.id) ?? null;

    const dataUnchanged =
      existing !== undefined &&
      existing.data.name === record.node.name &&
      existing.data.currentAssetID === record.node.current_asset_id &&
      sameMediaPreview(existing.data.media, nextMedia) &&
      existing.data.versionCount === record.node.version_count &&
      existing.data.selectedVersionID === record.node.selected_version_id &&
      existing.data.revision === nextRevision &&
      Boolean(existing.data.taskLocked) === nextTaskLocked &&
      (existing.data.displayTask ?? null) === nextDisplayTask &&
      (existing.data.latestTask ?? null) === nextLatestTask;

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
            latestTask: nextLatestTask,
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

function reconcileNodeProjection(
  records: readonly CanvasNode[],
  current: CanvasNodeProjectionMap,
): CanvasNodeProjectionMap {
  const next = new Map<string, CanvasNodeProjection>();
  for (const record of records) {
    next.set(record.node.id, {
      name: record.node.name,
      kind: (record.node.type as NodeKind) || "image",
      media: record.node.media ?? null,
    });
  }
  return sameCanvasNodeProjections(current, next) ? current : next;
}

const emptyNodeProjection: CanvasNodeProjectionMap = new Map();

export function createCanvasStore(): StoreApi<CanvasStoreState> {
  const preUndoFlushers = new Set<PreUndoFlushCallback>();
  // 局部坐标变更按节点独立追踪修订号，防止单节点 layout 通知推进全局 lastRevision 并吞掉其他节点或整图事件
  const nodeLayoutRevisions = new Map<string, number>();
  let loadGeneration = 0;
  let subscriptionEpoch = 0;
  let activeEpoch = 0;

  return createStore<CanvasStoreState>((set, get) => ({
    project: null,
    records: [],
    nodes: [],
    edges: [],
    nodeProjection: emptyNodeProjection,
    lastRevision: 0,
    readState: "loading",
    activeDragPositions: {},
    taskView: emptyTaskView,
    toolMode: "select",
    spacePanActive: false,

    setToolMode(mode): void {
      const state = get();
      if (state.toolMode === mode && !state.spacePanActive) return;
      set({ toolMode: mode, spacePanActive: false });
    },

    setSpacePanActive(active): void {
      if (get().spacePanActive === active) return;
      set({ spacePanActive: active });
    },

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
      if (switchedProject) {
        nodeLayoutRevisions.clear();
      } else {
        for (const nodeID of Array.from(nodeLayoutRevisions.keys())) {
          if (!liveNodeIDs.has(nodeID)) nodeLayoutRevisions.delete(nodeID);
        }
      }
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
      const nextProjection = reconcileNodeProjection(
        snapshot.nodes,
        switchedProject ? emptyNodeProjection : state.nodeProjection,
      );
      const nextRevision =
        revision !== undefined ? Math.max(baseRevision, Math.max(0, revision)) : baseRevision;

      set({
        project: nextProject,
        records: snapshot.nodes,
        nodes: nextNodes,
        edges: nextEdges,
        nodeProjection: nextProjection,
        lastRevision: nextRevision,
        activeDragPositions: nextDragPositions,
      });
      return true;
    },

    applyPositions(positions, revision): boolean {
      const state = get();
      if (positions.length === 0) {
        return !isStaleRevision(revision, state.lastRevision);
      }

      const positionsByID = new Map<string, Position>();
      for (const position of positions) {
        const floorRevision = Math.max(
          state.lastRevision,
          nodeLayoutRevisions.get(position.id) ?? 0,
        );
        if (isStaleRevision(revision, floorRevision)) continue;
        positionsByID.set(position.id, position);
        if (revision !== undefined && revision > (nodeLayoutRevisions.get(position.id) ?? 0)) {
          nodeLayoutRevisions.set(position.id, revision);
        }
      }
      if (positionsByID.size === 0) {
        return false;
      }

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

      if (recordsChanged || nodesChanged) {
        set({
          records: recordsChanged ? nextRecords : state.records,
          nodes: nodesChanged ? nextNodes : state.nodes,
        });
      }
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

    selectOnlyNode(nodeID): void {
      const state = get();
      let nodesChanged = false;
      const nextNodes = state.nodes.map((node) => {
        const selected = node.id === nodeID;
        if (node.selected === selected) return node;
        nodesChanged = true;
        return { ...node, selected };
      });
      let edgesChanged = false;
      const nextEdges = state.edges.map((edge) => {
        if (!edge.selected) return edge;
        edgesChanged = true;
        return { ...edge, selected: false };
      });
      if (!nodesChanged && !edgesChanged) return;
      set({
        nodes: nodesChanged ? nextNodes : state.nodes,
        edges: edgesChanged ? nextEdges : state.edges,
      });
    },

    clearSelection(): void {
      const state = get();
      let nodesChanged = false;
      const nextNodes = state.nodes.map((node) => {
        if (!node.selected) return node;
        nodesChanged = true;
        return { ...node, selected: false };
      });
      let edgesChanged = false;
      const nextEdges = state.edges.map((edge) => {
        if (!edge.selected) return edge;
        edgesChanged = true;
        return { ...edge, selected: false };
      });
      if (!nodesChanged && !edgesChanged) return;
      set({
        nodes: nodesChanged ? nextNodes : state.nodes,
        edges: edgesChanged ? nextEdges : state.edges,
      });
    },

    clearSelectedEdges(): void {
      const state = get();
      let edgesChanged = false;
      const nextEdges = state.edges.map((edge) => {
        if (!edge.selected) return edge;
        edgesChanged = true;
        return { ...edge, selected: false };
      });
      if (!edgesChanged) return;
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
      const nextProjection = reconcileNodeProjection(nextRecords, state.nodeProjection);
      set({
        records: nextRecords,
        nodeProjection: nextProjection,
      });
    },

    setReadState(next): void {
      if (get().readState === next) return;
      set({ readState: next });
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

    startProjectSync(options): CanvasProjectSyncHandle {
      subscriptionEpoch += 1;
      const epoch = subscriptionEpoch;
      activeEpoch = epoch;
      const isCurrent = () => activeEpoch === epoch;
      const fetchCanvas = options.fetchCanvas ?? api.projects.getCanvas;
      const fetchPositions = options.fetchPositions ?? api.projects.getCanvasPositions;
      const subscribe = options.subscribe ?? subscribeResourceChanges;

      const applySavedPositions = (positions: readonly Position[], revision?: number) => {
        if (!positions.length) return;
        const accepted = get().applyPositions(positions, revision);
        if (!accepted) return;
        options.setNextZIndex(
          Math.max(options.getNextZIndex(), ...positions.map(({ z_index }) => z_index + 1)),
        );
      };

      const reload = async (changedNodeID?: string, revision?: number): Promise<void> => {
        const generation = ++loadGeneration;
        const snapshot = await fetchCanvas(options.projectID);
        if (!isCurrent() || generation !== loadGeneration) return;
        // 先校验同步轮次与快照版本，确认接纳后再基于接纳前记录执行清理副作用
        const previousRecords = get().records;
        const accepted = get().applySnapshot(snapshot, revision, changedNodeID);
        if (!accepted) return;
        const liveNodeIDs = new Set(snapshot.nodes.map((record) => record.node.id));
        for (const record of previousRecords) {
          if (liveNodeIDs.has(record.node.id)) continue;
          options.discardTextState(record.node.id);
          options.discardPosition(record.node.id);
        }
        options.setNextZIndex(
          Math.max(options.getNextZIndex(), ...snapshot.nodes.map((record) => record.z_index + 1)),
        );
        options.pruneNodeUI(liveNodeIDs);
        get().setReadState("ready");
      };

      const unsubscribe = subscribe((change) => {
        if (!isCurrent()) return;

        if (change.resource === "canvas-layout") {
          const nodeIDs = change.layout?.node_ids;
          if (change.id !== options.projectID || !nodeIDs?.length) return;
          const snapshotRevision = get().lastRevision;
          const freshNodeIDs =
            change.revision > 0
              ? nodeIDs.filter(
                  (nodeID) =>
                    change.revision >=
                    Math.max(snapshotRevision, nodeLayoutRevisions.get(nodeID) ?? 0),
                )
              : nodeIDs;
          if (freshNodeIDs.length === 0) return;
          void options.queue.enqueue(async () => {
            if (!isCurrent()) return;
            const positions = await fetchPositions(options.projectID, freshNodeIDs);
            if (isCurrent()) applySavedPositions(positions, change.revision || undefined);
          });
          return;
        }

        if (change.revision > 0 && change.revision < get().lastRevision) return;

        if (change.resource === "node" && change.id) {
          options.invalidateCleanTextBody(change.id);
        }
        if (change.resource === "node" && change.kind === "deleted" && change.id) {
          options.onNodeDeleted(change.id);
          options.discardTextState(change.id);
        }

        const records = get().records;
        const currentProjectChanged =
          change.resource === "project" &&
          change.id === options.projectID &&
          change.kind !== "viewport-updated";
        const knownNodeChanged =
          change.resource === "node" && records.some((record) => record.node.id === change.id);
        const knownAssetChanged =
          change.resource === "asset" &&
          records.some((record) => record.node.current_asset_id === change.id);
        if (!currentProjectChanged && !knownNodeChanged && !knownAssetChanged) return;

        void options.queue.enqueue(async () => {
          if (isCurrent()) {
            await reload(
              change.resource === "node" ? change.id : undefined,
              change.revision || undefined,
            );
          }
        });
      });

      const enqueueInitialLoad = () => {
        if (get().readState !== "ready") get().setReadState("loading");
        const load = options.queue.enqueue(async () => {
          if (isCurrent()) await reload();
        });
        void load.catch(() => {
          if (isCurrent() && get().readState !== "ready") get().setReadState("error");
        });
      };

      const dispose = () => {
        // 归零 activeEpoch 阻止 StrictMode cleanup 后旧轮次排队任务在重挂载后重新发起读取
        if (activeEpoch === epoch) {
          activeEpoch = 0;
        }
        loadGeneration += 1;
        unsubscribe();
      };

      return { reload, applySavedPositions, enqueueInitialLoad, dispose };
    },

    reset(): void {
      loadGeneration += 1;
      activeEpoch = 0;
      nodeLayoutRevisions.clear();
      set({
        project: null,
        records: [],
        nodes: [],
        edges: [],
        nodeProjection: emptyNodeProjection,
        lastRevision: 0,
        readState: "loading",
        activeDragPositions: {},
        taskView: emptyTaskView,
        toolMode: "select",
        spacePanActive: false,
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

export type DragSession = {
  promoted: Map<string, number>;
};

export interface CanvasTextSaver {
  getTextBody: (nodeID: string) => string | undefined;
  getReadableTextBody: (nodeID: string) => string | undefined;
  setLoadedTextBody: (nodeID: string, body: string | undefined) => void;
  setTextBodySnapshot: (nodeID: string, body: string) => string;
  stageText: (nodeID: string, body: string) => void;
  flushText: (nodeID: string) => void;
  flushTextAndWait: (nodeID: string) => Promise<void>;
  invalidateCleanTextBody: (nodeID: string) => void;
  discardTextState: (nodeID: string) => void;
  flushAllText: () => Promise<void>;
  clearTimers: () => void;
}

const TEXT_SAVE_DEBOUNCE_MS = 400;

export function createTextSaver(options: {
  queue: SerialQueue;
  isTaskLocked: (nodeID: string) => boolean;
  onError: (message: string) => void;
  clearErrorIfCurrent: (message: string) => void;
  onRevisionChange: (nodeID: string) => void;
}): CanvasTextSaver {
  const { queue, isTaskLocked, onError, clearErrorIfCurrent, onRevisionChange } = options;
  const bodies = new Map<string, string>();
  const savedBodies = new Map<string, string>();
  // 只读卡片懒加载缓存：独立于 bodies，避免覆盖流式正文或触发 onRevisionChange 误关长度提示
  const loadedBodies = new Map<string, string>();
  const timers = new Map<string, number>();
  const inFlight = new Map<string, { targetBody: string; promise: Promise<void> }>();
  let lastErrorMessage = "";

  const clearTimer = (nodeID: string) => {
    const timer = timers.get(nodeID);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.delete(nodeID);
    }
  };

  const hasUnsavedLocalText = (nodeID: string): boolean => {
    if (!bodies.has(nodeID)) return false;
    return (
      bodies.get(nodeID) !== savedBodies.get(nodeID) || timers.has(nodeID) || inFlight.has(nodeID)
    );
  };

  const flushOne = async (nodeID: string): Promise<void> => {
    while (true) {
      clearTimer(nodeID);
      const existing = inFlight.get(nodeID);
      if (existing) {
        // 若在途写入正是当前目标正文则传播其结果；若正文已改回或再次修改（如 A -> B -> A），等待在途结束后重新核对落盘
        if (existing.targetBody === bodies.get(nodeID)) {
          await existing.promise;
        } else {
          await existing.promise.catch(() => {});
        }
        continue;
      }

      const body = bodies.get(nodeID);
      if (body === undefined || body === savedBodies.get(nodeID)) {
        return;
      }
      if (isTaskLocked(nodeID)) {
        lastErrorMessage = activeMessages().canvasTextTaskLockedSave();
        onError(lastErrorMessage);
        throw new Error(lastErrorMessage);
      }

      const targetBody = body;
      const task = queue
        .enqueue(async () => {
          if (!bodies.has(nodeID) || bodies.get(nodeID) !== targetBody) return;
          const saved = await api.nodes.updateTextNodeBody(nodeID, targetBody);
          savedBodies.set(nodeID, targetBody);
          canvasStore.getState().updateNodeRecord(saved);
          if (lastErrorMessage) {
            clearErrorIfCurrent(lastErrorMessage);
            lastErrorMessage = "";
          }
          onRevisionChange(nodeID);
        }, false)
        .catch((cause) => {
          lastErrorMessage = translateLibraryError(
            cause,
            activeMessages().canvasMediaOperationFailed(),
          );
          onError(lastErrorMessage);
          throw cause;
        });
      const entry = {
        targetBody,
        promise: task.finally(() => {
          if (inFlight.get(nodeID) === entry) inFlight.delete(nodeID);
        }),
      };
      inFlight.set(nodeID, entry);
      await entry.promise;
    }
  };

  return {
    getTextBody: (nodeID) => bodies.get(nodeID),
    getReadableTextBody: (nodeID) => bodies.get(nodeID) ?? loadedBodies.get(nodeID),
    setLoadedTextBody: (nodeID, body) => {
      if (body === undefined) {
        loadedBodies.delete(nodeID);
        return;
      }
      loadedBodies.set(nodeID, body);
    },
    setTextBodySnapshot: (nodeID, body) => {
      // 保留本地尚未落盘（如上次保存失败或在途）的正文，仅在干净状态下用服务端快照初始化
      if (hasUnsavedLocalText(nodeID)) {
        return bodies.get(nodeID)!;
      }
      clearTimer(nodeID);
      bodies.set(nodeID, body);
      savedBodies.set(nodeID, body);
      return body;
    },
    stageText: (nodeID, body) => {
      bodies.set(nodeID, body);
      clearTimer(nodeID);
      timers.set(
        nodeID,
        window.setTimeout(() => {
          timers.delete(nodeID);
          void flushOne(nodeID).catch(() => {});
        }, TEXT_SAVE_DEBOUNCE_MS),
      );
    },
    flushText: (nodeID) => {
      void flushOne(nodeID).catch(() => {});
    },
    flushTextAndWait: async (nodeID) => {
      await flushOne(nodeID);
    },
    invalidateCleanTextBody: (nodeID) => {
      loadedBodies.delete(nodeID);
      if (!bodies.has(nodeID)) return;
      if (hasUnsavedLocalText(nodeID)) return;
      bodies.delete(nodeID);
      savedBodies.delete(nodeID);
      onRevisionChange(nodeID);
    },
    discardTextState: (nodeID) => {
      clearTimer(nodeID);
      loadedBodies.delete(nodeID);
      bodies.delete(nodeID);
      savedBodies.delete(nodeID);
    },
    flushAllText: async () => {
      const candidateIDs = new Set<string>([...bodies.keys(), ...inFlight.keys()]);
      const pending: Promise<void>[] = [];
      for (const nodeID of candidateIDs) {
        if (hasUnsavedLocalText(nodeID)) {
          pending.push(flushOne(nodeID));
        }
      }
      if (pending.length) await Promise.all(pending);
    },
    clearTimers: () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    },
  };
}

export interface CanvasPositionSaver {
  commitMovedPositions: (positions: Position[]) => Promise<void>;
  retryFailedPositions: () => Promise<void>;
  discardPosition: (nodeID: string) => void;
  flushPendingPositions: () => Promise<void>;
}

export function createPositionSaver(options: {
  projectID: string;
  queue: SerialQueue;
  dragSessions: RefObject<Map<string, DragSession>>;
  onApplySavedPositions: (positions: readonly Position[]) => void;
  onError: (message: string) => void;
}): CanvasPositionSaver {
  const { projectID, queue, dragSessions, onApplySavedPositions, onError } = options;
  const pendingPositions = new Map<string, Position>();
  const failedPositions = new Map<string, Position>();

  const isActivelyDragged = (nodeID: string): boolean => {
    for (const session of dragSessions.current.values()) {
      if (session.promoted.has(nodeID)) return true;
    }
    return false;
  };

  const syncStoreDragOverlay = (positions: readonly Position[]) => {
    const updates: Record<string, ActiveDragPosition> = {};
    for (const position of positions) {
      updates[position.id] = { x: position.x, y: position.y, zIndex: position.z_index };
    }
    canvasStore.getState().setActiveDragPositions(updates);
  };

  const flushBatch = async (includeFailed: boolean): Promise<void> => {
    if (!includeFailed && pendingPositions.size === 0) return;
    await queue.enqueue(async () => {
      // 显式 flush/重试须在队列内等待在途批次结算后复查 failedPositions，避免存在未落盘坐标时误放行退出或撤销
      if (includeFailed && failedPositions.size > 0) {
        const retryBatch: Position[] = [];
        for (const [nodeID, position] of failedPositions) {
          if (!pendingPositions.has(nodeID)) {
            pendingPositions.set(nodeID, position);
            retryBatch.push(position);
          }
        }
        if (retryBatch.length > 0) syncStoreDragOverlay(retryBatch);
      }
      while (pendingPositions.size > 0) {
        const batch = Array.from(pendingPositions.values());
        const committedSnapshot = new Map(batch.map((position) => [position.id, position]));
        try {
          await api.projects.updateNodePositions(projectID, batch);
        } catch (cause) {
          for (const position of batch) {
            failedPositions.set(position.id, position);
            if (pendingPositions.get(position.id) === position)
              pendingPositions.delete(position.id);
          }
          onError(translateLibraryError(cause, activeMessages().canvasMediaOperationFailed()));
          throw cause;
        }
        const clearedIDs: string[] = [];
        for (const [nodeID, saved] of committedSnapshot) {
          if (pendingPositions.get(nodeID) === saved) pendingPositions.delete(nodeID);
          failedPositions.delete(nodeID);
          if (!pendingPositions.has(nodeID) && !isActivelyDragged(nodeID)) clearedIDs.push(nodeID);
        }
        onApplySavedPositions(batch);
        if (clearedIDs.length) canvasStore.getState().clearActiveDragPositions(clearedIDs);
        if (failedPositions.size === 0) onError("");
      }
    }, false);
  };

  return {
    commitMovedPositions: async (positions) => {
      if (!positions.length) return;
      for (const position of positions) {
        pendingPositions.set(position.id, position);
        failedPositions.delete(position.id);
      }
      syncStoreDragOverlay(positions);
      await flushBatch(false);
    },
    retryFailedPositions: async () => {
      if (failedPositions.size === 0) return;
      await flushBatch(true);
    },
    discardPosition: (nodeID) => {
      pendingPositions.delete(nodeID);
      failedPositions.delete(nodeID);
      canvasStore.getState().clearActiveDragPositions([nodeID]);
      if (failedPositions.size === 0) onError("");
    },
    flushPendingPositions: () => flushBatch(true),
  };
}
