import { useCallback, useEffect, useMemo, useRef } from "react";
import type { Edge } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import {
  collectFocusedNodeIDs,
  createIdleConnectionVisibilityState,
  isEdgeNormallyVisible,
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
} from "./canvasConnectionVisibility";
import { canvasStore } from "./canvasStore";
import type { CanvasConnectionVisibilityContextValue } from "./contexts";

export interface UseCanvasConnectionVisibilityOptions {
  projectID: string;
  onClearSelectedEdges: () => void;
}

export interface CanvasConnectionVisibilityController {
  readonly context: CanvasConnectionVisibilityContextValue;
  readonly isEdgeInteractive: (
    edge: Pick<Edge, "source" | "target"> & { readonly selected?: boolean },
  ) => boolean;
}

export function useCanvasConnectionVisibility(
  options: UseCanvasConnectionVisibilityOptions,
): CanvasConnectionVisibilityController {
  const { projectID, onClearSelectedEdges } = options;
  const store = useMemo(
    () => createStore<ConnectionVisibilityStoreState>(() => createIdleConnectionVisibilityState()),
    [],
  );
  const clearSelectedEdgesRef = useRef(onClearSelectedEdges);
  clearSelectedEdgesRef.current = onClearSelectedEdges;

  const resetSession = useCallback(() => {
    store.setState(createIdleConnectionVisibilityState());
  }, [store]);

  const previousProjectIDRef = useRef(projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === projectID) return;
    previousProjectIDRef.current = projectID;
    resetSession();
  }, [projectID, resetSession]);

  useEffect(() => resetSession, [resetSession]);

  const setMode = useCallback(
    (mode: ConnectionVisibilityMode) => {
      if (store.getState().mode === mode) return;
      store.setState({ mode });
      if (mode === "hidden") clearSelectedEdgesRef.current();
    },
    [store],
  );

  const setHoveredNodeID = useCallback(
    (nodeID: string | null) => {
      if (store.getState().hoveredNodeID === nodeID) return;
      store.setState({ hoveredNodeID: nodeID });
    },
    [store],
  );

  const clearHoveredNodeID = useCallback(
    (nodeID: string) => {
      if (store.getState().hoveredNodeID !== nodeID) return;
      store.setState({ hoveredNodeID: null });
    },
    [store],
  );

  const setFocusedNodeID = useCallback(
    (nodeID: string | null) => {
      if (store.getState().focusedNodeID === nodeID) return;
      store.setState({ focusedNodeID: nodeID });
    },
    [store],
  );

  const beginDrag = useCallback(
    (nodeIDs: Iterable<string>) => {
      const next = new Set(nodeIDs);
      store.setState({ activeDrag: next.size > 0 ? next : null });
    },
    [store],
  );

  const endDrag = useCallback(() => {
    if (store.getState().activeDrag === null) return;
    store.setState({ activeDrag: null });
  }, [store]);

  const isEdgeInteractive = useCallback<CanvasConnectionVisibilityController["isEdgeInteractive"]>(
    (edge) => {
      const mode = store.getState().mode;
      if (mode === "all") return true;
      const focusedNodeIDs = collectFocusedNodeIDs({
        selectedNodeIDs: canvasStore
          .getState()
          .nodes.filter((node) => node.selected)
          .map((node) => node.id),
      });
      return isEdgeNormallyVisible(edge, mode, focusedNodeIDs);
    },
    [store],
  );

  const context = useMemo<CanvasConnectionVisibilityContextValue>(
    () => ({
      store,
      setMode,
      setHoveredNodeID,
      clearHoveredNodeID,
      setFocusedNodeID,
      beginDrag,
      endDrag,
    }),
    [beginDrag, clearHoveredNodeID, endDrag, setFocusedNodeID, setHoveredNodeID, setMode, store],
  );

  return { context, isEdgeInteractive };
}
