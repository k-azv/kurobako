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
import { createCanvasConnectionFeedbackController } from "./canvasConnectionFeedback";
import { canvasStore } from "./canvasStore";
import type { CanvasConnectionVisibilityContextValue } from "./contexts";

export interface UseCanvasConnectionVisibilityOptions {
  projectID: string;
  onClearSelectedEdges: () => void;
  getReducedMotion: () => boolean;
}

export interface CanvasConnectionVisibilityController {
  readonly context: CanvasConnectionVisibilityContextValue;
  readonly isEdgeInteractive: (
    edge: Pick<Edge, "source" | "target"> & { readonly selected?: boolean },
  ) => boolean;
  readonly revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
  readonly pruneRecentlyCreatedEdges: (liveEdges: readonly Edge[]) => void;
}

export function useCanvasConnectionVisibility(
  options: UseCanvasConnectionVisibilityOptions,
): CanvasConnectionVisibilityController {
  const { projectID, onClearSelectedEdges, getReducedMotion } = options;
  const store = useMemo(
    () => createStore<ConnectionVisibilityStoreState>(() => createIdleConnectionVisibilityState()),
    [],
  );
  const clearSelectedEdgesRef = useRef(onClearSelectedEdges);
  clearSelectedEdgesRef.current = onClearSelectedEdges;
  const getReducedMotionRef = useRef(getReducedMotion);
  getReducedMotionRef.current = getReducedMotion;
  const activeProjectIDRef = useRef(projectID);
  activeProjectIDRef.current = projectID;
  const disposedRef = useRef(false);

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
  const isEdgeInteractiveRef = useRef(isEdgeInteractive);
  isEdgeInteractiveRef.current = isEdgeInteractive;

  const feedbackController = useMemo(
    () =>
      createCanvasConnectionFeedbackController({
        store,
        getEdges: () => canvasStore.getState().edges,
        isEdgeInteractive: (edge) => isEdgeInteractiveRef.current(edge),
        getReducedMotion: () => getReducedMotionRef.current(),
      }),
    [store],
  );

  const resetSession = useCallback(() => {
    feedbackController.clearRecentlyCreatedEdges();
    store.setState(createIdleConnectionVisibilityState());
  }, [feedbackController, store]);

  const previousProjectIDRef = useRef(projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === projectID) return;
    previousProjectIDRef.current = projectID;
    resetSession();
  }, [projectID, resetSession]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      resetSession();
    };
  }, [resetSession]);

  const pruneRecentlyCreatedEdges = useCallback(
    (liveEdges: readonly Edge[]) => {
      if (disposedRef.current) return;
      feedbackController.pruneRecentlyCreatedEdges(liveEdges);
    },
    [feedbackController],
  );

  const revealCreatedEdges = useCallback(
    (sourceIDs: Iterable<string>, targetID: string) => {
      if (disposedRef.current || activeProjectIDRef.current !== projectID) return;
      feedbackController.revealCreatedEdges(sourceIDs, targetID);
    },
    [feedbackController, projectID],
  );

  useEffect(() => {
    const prune = () => pruneRecentlyCreatedEdges(canvasStore.getState().edges);
    const unsubscribeCanvas = canvasStore.subscribe(prune);
    const unsubscribeVisibility = store.subscribe(prune);
    return () => {
      unsubscribeCanvas();
      unsubscribeVisibility();
    };
  }, [pruneRecentlyCreatedEdges, store]);

  useEffect(() => {
    pruneRecentlyCreatedEdges(canvasStore.getState().edges);
  });

  const setMode = useCallback(
    (mode: ConnectionVisibilityMode) => {
      if (store.getState().mode === mode) return;
      if (mode === "all") {
        feedbackController.clearRecentlyCreatedEdges();
        store.setState({ mode });
        return;
      }
      store.setState({ mode });
      if (mode === "hidden") clearSelectedEdgesRef.current();
      else pruneRecentlyCreatedEdges(canvasStore.getState().edges);
    },
    [feedbackController, pruneRecentlyCreatedEdges, store],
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

  return { context, isEdgeInteractive, revealCreatedEdges, pruneRecentlyCreatedEdges };
}
