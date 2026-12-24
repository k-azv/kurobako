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
import { nextGroupZIndex, selectionMatchesFullGroup } from "./canvasGroupGeometry";
import type { CanvasLayoutSaver } from "./canvasLayoutSaver";
import { canvasStore } from "./canvasStore";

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
  readonly groups: readonly CanvasGroup[];
  readonly nextZIndex: RefObject<number>;
  readonly layoutSaver: CanvasLayoutSaver;
  readonly flushPendingLayouts: () => Promise<void>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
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
  readonly updateGroupColor: (groupID: string, color: CanvasGroupColorKey) => Promise<boolean>;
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
    groups,
    nextZIndex,
    layoutSaver,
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
    flushPendingLayouts,
    reloadCanvas,
    run,
    setConfigurationNode,
    setExpandedVersionNodeID,
    layoutSaver,
  });
  latestRef.current = {
    projectID,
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
    updateGroupColor,
    promoteGroupForDrag,
    finishGroupDrag,
    abortGroupDrag,
    getActiveGroupZOverride,
  };
}
