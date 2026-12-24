import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import { api, type CanvasGroup, type Position } from "@/api/client";
import { focusConnectedElement } from "@/lib/focus";
import type { CanvasGroupColorKey } from "./canvasGroupColors";
import {
  areAllFreeNodes,
  computeAdoptedNodePlacements,
  findDropTargetGroup,
  nextGroupZIndex,
  projectCanvasGroups,
  selectionMatchesFullGroup,
} from "./canvasGroupGeometry";
import type { CanvasLayoutSaver } from "./canvasLayoutSaver";
import { canvasStore } from "./canvasStore";
import { effectiveCanvasToolMode } from "./canvasToolMode";
import { resolveCanvasNodeBounds, type NodeLayoutBounds } from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";

interface GroupNameEditorState {
  readonly groupID: string;
  readonly returnFocus: HTMLElement | null;
}

export interface GroupNameEditorStoreState {
  readonly editor: GroupNameEditorState | null;
}

export interface UseCanvasGroupsOptions {
  readonly projectID: string;
  readonly canvas: RefObject<HTMLDivElement | null>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly groups: readonly CanvasGroup[];
  readonly nextZIndex: RefObject<number>;
  readonly layoutSaver: CanvasLayoutSaver;
  readonly isGestureActive: () => boolean;
  readonly flushPendingLayouts: () => Promise<void>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
}

interface DragAdoptionPlan {
  readonly groupID: string;
  readonly positions: Position[];
}

export interface CanvasGroupsController {
  readonly editorStore: StoreApi<GroupNameEditorStoreState>;
  readonly beginRenameGroup: (groupID: string, returnFocus: HTMLElement | null) => void;
  readonly closeRenameGroup: (restoreFocus: boolean) => void;
  readonly saveRenameGroup: (
    groupID: string,
    name: string,
    restoreFocus: boolean,
  ) => Promise<boolean>;
  readonly renameGroupFromMenu: (groupID: string) => void;
  readonly createGroup: (nodeIDs?: readonly string[]) => Promise<string | null>;
  readonly ungroup: (groupID?: string) => Promise<boolean>;
  readonly ungroupSelection: () => Promise<boolean>;
  readonly removeNodesFromGroup: (nodeIDs: readonly string[]) => Promise<boolean>;
  readonly updateGroupColor: (groupID: string, color: CanvasGroupColorKey) => Promise<boolean>;
  readonly updateDropTargetPreview: (draggedIDs: readonly string[]) => void;
  readonly commitDraggedNodes: (positions: Position[]) => Promise<void>;
  readonly promoteGroupForDrag: (
    groupID: string,
    memberIDs: readonly string[],
  ) => { groupZIndex: number; promotedNodes: Map<string, number> };
  readonly finishGroupDrag: (
    groupID: string,
    groupZIndex: number,
    positions: Position[],
  ) => Promise<void>;
  readonly abortGroupDrag: (groupID: string, memberIDs: readonly string[]) => void;
  readonly getActiveGroupZOverride: (groupID: string) => number | undefined;
}

export function useCanvasGroups(options: UseCanvasGroupsOptions): CanvasGroupsController {
  const {
    projectID,
    canvas,
    flow,
    groups,
    nextZIndex,
    layoutSaver,
    isGestureActive,
    flushPendingLayouts,
    reloadCanvas,
    run,
    setConfigurationNode,
    setExpandedVersionNodeID,
  } = options;

  const editorStoreRef = useRef<StoreApi<GroupNameEditorStoreState> | null>(null);
  if (!editorStoreRef.current) {
    editorStoreRef.current = createStore<GroupNameEditorStoreState>(() => ({ editor: null }));
  }
  const editorStore = editorStoreRef.current;

  const activeGroupDragZRef = useRef(new Map<string, number>());
  const latestRef = useRef({
    projectID,
    flow,
    isGestureActive,
    flushPendingLayouts,
    reloadCanvas,
    run,
    setConfigurationNode,
    setExpandedVersionNodeID,
    layoutSaver,
  });
  latestRef.current = {
    projectID,
    flow,
    isGestureActive,
    flushPendingLayouts,
    reloadCanvas,
    run,
    setConfigurationNode,
    setExpandedVersionNodeID,
    layoutSaver,
  };

  const closeRenameGroup = useCallback(
    (restoreFocus: boolean) => {
      const current = editorStore.getState().editor;
      if (!current) return;
      editorStore.setState({ editor: null });
      if (!restoreFocus) return;
      requestAnimationFrame(() => focusConnectedElement(current.returnFocus));
    },
    [editorStore],
  );

  const beginRenameGroup = useCallback(
    (groupID: string, returnFocus: HTMLElement | null) => {
      editorStore.setState({ editor: { groupID, returnFocus } });
    },
    [editorStore],
  );

  useEffect(() => {
    const current = editorStore.getState().editor;
    if (!current) return;
    if (groups.some((group) => group.id === current.groupID)) return;
    closeRenameGroup(false);
  }, [closeRenameGroup, editorStore, groups]);

  const renameGroupFromMenu = useCallback(
    (groupID: string) => {
      const escaped = CSS.escape(groupID);
      const trigger =
        canvas.current?.querySelector<HTMLElement>(
          `[data-testid="canvas-group-title-${escaped}"]`,
        ) ??
        canvas.current?.querySelector<HTMLElement>(`[data-testid="canvas-group-${escaped}"]`) ??
        null;
      beginRenameGroup(groupID, trigger);
    },
    [beginRenameGroup, canvas],
  );

  const saveRenameGroup = useCallback(
    async (groupID: string, name: string, restoreFocus: boolean): Promise<boolean> => {
      const activeSession = editorStore.getState().editor;
      let saved = false;
      try {
        await latestRef.current.flushPendingLayouts();
        await latestRef.current.run(async () => {
          await api.projects.renameCanvasGroup(latestRef.current.projectID, groupID, name);
          saved = true;
          await latestRef.current.reloadCanvas();
        });
      } catch {
        if (!saved) return false;
      }
      if (editorStore.getState().editor === activeSession) {
        closeRenameGroup(restoreFocus);
      }
      return true;
    },
    [closeRenameGroup, editorStore],
  );

  const createGroup = useCallback(
    async (explicitNodeIDs?: readonly string[]): Promise<string | null> => {
      const state = canvasStore.getState();
      const targets =
        explicitNodeIDs !== undefined
          ? [...explicitNodeIDs]
          : state.nodes.filter((node) => node.selected).map((node) => node.id);
      if (targets.length === 0) return null;
      try {
        await latestRef.current.flushPendingLayouts();
        return await latestRef.current.run(async () => {
          const result = await api.projects.createCanvasGroup(latestRef.current.projectID, targets);
          if (!result.changed) {
            return result.group.id;
          }
          await latestRef.current.reloadCanvas();
          canvasStore.getState().selectOnlyGroup(result.group.id);
          latestRef.current.setConfigurationNode(null);
          latestRef.current.setExpandedVersionNodeID(null);
          return result.group.id;
        });
      } catch {
        return null;
      }
    },
    [],
  );

  const ungroup = useCallback(async (explicitGroupID?: string): Promise<boolean> => {
    const state = canvasStore.getState();
    const groupID = explicitGroupID ?? state.selectedGroupID ?? "";
    if (!groupID) return false;
    try {
      await latestRef.current.flushPendingLayouts();
      return await latestRef.current.run(async () => {
        await api.projects.ungroupCanvasGroup(latestRef.current.projectID, groupID);
        await latestRef.current.reloadCanvas();
        canvasStore.getState().clearSelectedGroup();
        return true;
      });
    } catch {
      return false;
    }
  }, []);

  const ungroupSelection = useCallback(async (): Promise<boolean> => {
    const state = canvasStore.getState();
    if (state.selectedGroupID) return ungroup(state.selectedGroupID);
    const selectedIDs = state.nodes.filter((node) => node.selected).map((node) => node.id);
    const fullGroupID = selectionMatchesFullGroup(
      selectedIDs,
      state.records,
      state.activeLayoutOverlays,
    );
    return fullGroupID ? ungroup(fullGroupID) : false;
  }, [ungroup]);

  const removeNodesFromGroup = useCallback(async (nodeIDs: readonly string[]): Promise<boolean> => {
    if (nodeIDs.length === 0) return false;
    try {
      await latestRef.current.flushPendingLayouts();
      return await latestRef.current.run(async () => {
        const result = await api.projects.removeNodesFromGroup(latestRef.current.projectID, [
          ...nodeIDs,
        ]);
        if (result.changed) {
          await latestRef.current.reloadCanvas();
        }
        return result.changed;
      });
    } catch {
      return false;
    }
  }, []);

  const resolveDropHit = useCallback(
    (
      draggedIDs: readonly string[],
      positionByID?: ReadonlyMap<string, { x: number; y: number }>,
    ) => {
      if (draggedIDs.length === 0) return null;
      if (latestRef.current.isGestureActive()) return null;
      const state = canvasStore.getState();
      if (effectiveCanvasToolMode(state) !== "select") return null;
      if (!areAllFreeNodes(draggedIDs, state.records, state.activeLayoutOverlays)) return null;
      const nodeByID = new Map(state.nodes.map((node) => [node.id, node]));
      const recordByID = new Map(state.records.map((record) => [record.node.id, record]));
      const flowInstance = latestRef.current.flow.current;
      const draggedRects: Array<NodeLayoutBounds & { id: string }> = [];
      for (const nodeID of draggedIDs) {
        const flowNode = nodeByID.get(nodeID);
        const record = recordByID.get(nodeID);
        const pos = positionByID?.get(nodeID);
        const overrideNode = pos && flowNode ? { ...flowNode, position: pos } : flowNode;
        const overrideRecord = pos && record ? { ...record, x: pos.x, y: pos.y } : record;
        const bounds = resolveCanvasNodeBounds(nodeID, flowInstance, overrideNode, overrideRecord);
        if (!bounds) return null;
        draggedRects.push({ id: nodeID, ...bounds });
      }
      const projections = projectCanvasGroups({
        groups: state.groups,
        records: state.records,
        nodes: state.nodes,
        overlays: state.activeLayoutOverlays,
        groupZOverrides: state.activeGroupZOverrides,
        flow: flowInstance,
      });
      const targetGroupID = findDropTargetGroup(draggedRects, projections);
      if (!targetGroupID) return null;
      return {
        groupID: targetGroupID,
        projection: projections.find((entry) => entry.group.id === targetGroupID)!,
        draggedRects,
        nodeByID,
        recordByID,
      };
    },
    [],
  );

  const updateDropTargetPreview = useCallback(
    (draggedIDs: readonly string[]) => {
      const hit = resolveDropHit(draggedIDs);
      canvasStore.getState().setDropTargetGroupID(hit?.groupID ?? null);
    },
    [resolveDropHit],
  );

  const resolveDragAdoption = useCallback(
    (positions: readonly Position[]): DragAdoptionPlan | null => {
      if (positions.length === 0) return null;
      const positionByID = new Map(positions.map((pos) => [pos.id, { x: pos.x, y: pos.y }]));
      const hit = resolveDropHit(
        positions.map((pos) => pos.id),
        positionByID,
      );
      if (!hit) return null;
      const flowInstance = latestRef.current.flow.current;
      const existingRects: NodeLayoutBounds[] = [];
      for (const memberID of hit.projection.memberIDs) {
        const bounds = resolveCanvasNodeBounds(
          memberID,
          flowInstance,
          hit.nodeByID.get(memberID),
          hit.recordByID.get(memberID),
        );
        if (bounds) existingRects.push(bounds);
      }
      const placements = computeAdoptedNodePlacements(existingRects, hit.draggedRects);
      const placementByID = new Map(placements.map((entry) => [entry.id, entry]));
      return {
        groupID: hit.groupID,
        positions: positions.map((pos) => {
          const placed = placementByID.get(pos.id);
          return placed ? { ...pos, x: placed.x, y: placed.y } : pos;
        }),
      };
    },
    [resolveDropHit],
  );

  const commitDraggedNodes = useCallback(
    (positions: Position[]): Promise<void> => {
      canvasStore.getState().setDropTargetGroupID(null);
      if (positions.length === 0) return Promise.resolve();
      const adoption = resolveDragAdoption(positions);
      if (adoption) {
        return latestRef.current.layoutSaver.commitAdoptedGroup(
          adoption.groupID,
          adoption.positions,
        );
      }
      return latestRef.current.layoutSaver.commitMovedPositions(positions);
    },
    [resolveDragAdoption],
  );

  const updateGroupColor = useCallback(
    async (groupID: string, color: CanvasGroupColorKey): Promise<boolean> => {
      if (!groupID) return false;
      try {
        await latestRef.current.flushPendingLayouts();
        return await latestRef.current.run(async () => {
          await api.projects.updateCanvasGroupColor(latestRef.current.projectID, groupID, color);
          await latestRef.current.reloadCanvas();
          return true;
        });
      } catch {
        return false;
      }
    },
    [],
  );

  const promoteGroupForDrag = useCallback(
    (groupID: string, memberIDs: readonly string[]) => {
      const state = canvasStore.getState();
      const groupZIndex = nextGroupZIndex(state.groups, state.activeGroupZOverrides);
      activeGroupDragZRef.current.set(groupID, groupZIndex);
      state.setActiveGroupZOverride(groupID, groupZIndex);

      const recordsByID = new Map(state.records.map((record) => [record.node.id, record]));
      const orderedMembers = [...memberIDs].sort((left, right) => {
        const leftZ =
          state.activeLayoutOverlays[left]?.zIndex ?? recordsByID.get(left)?.z_index ?? 0;
        const rightZ =
          state.activeLayoutOverlays[right]?.zIndex ?? recordsByID.get(right)?.z_index ?? 0;
        return leftZ - rightZ;
      });
      let cursor = nextZIndex.current;
      const promotedNodes = new Map<string, number>();
      for (const memberID of orderedMembers) {
        promotedNodes.set(memberID, cursor);
        cursor += 1;
      }
      nextZIndex.current = cursor;
      state.updateNodes((current) =>
        current.map((node) =>
          promotedNodes.has(node.id) ? { ...node, zIndex: promotedNodes.get(node.id)! } : node,
        ),
      );
      return { groupZIndex, promotedNodes };
    },
    [nextZIndex],
  );

  const finishGroupDrag = useCallback(
    async (groupID: string, groupZIndex: number, positions: Position[]) => {
      activeGroupDragZRef.current.delete(groupID);
      await latestRef.current.layoutSaver.commitMovedGroup(groupID, groupZIndex, positions);
    },
    [],
  );

  const abortGroupDrag = useCallback((groupID: string, memberIDs: readonly string[]) => {
    activeGroupDragZRef.current.delete(groupID);
    canvasStore.getState().clearActiveLayoutOverlays(memberIDs);
    latestRef.current.layoutSaver.syncOverlays(memberIDs);
  }, []);

  const getActiveGroupZOverride = useCallback(
    (groupID: string) => activeGroupDragZRef.current.get(groupID),
    [],
  );

  return {
    editorStore,
    beginRenameGroup,
    closeRenameGroup,
    saveRenameGroup,
    renameGroupFromMenu,
    createGroup,
    ungroup,
    ungroupSelection,
    removeNodesFromGroup,
    updateGroupColor,
    updateDropTargetPreview,
    commitDraggedNodes,
    promoteGroupForDrag,
    finishGroupDrag,
    abortGroupDrag,
    getActiveGroupZOverride,
  };
}
