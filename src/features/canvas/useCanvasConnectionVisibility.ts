import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import type { Edge } from "@xyflow/react";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  createIdleConnectionVisibilityState,
  isEdgeNormallyVisible,
  resolveFocusedNodeIDs,
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
  type VisibilityEdge,
} from "./canvasConnectionVisibility";
import {
  createCanvasConnectionFeedbackController,
  type ConnectionEdgeRef,
} from "./canvasConnectionFeedback";
import { memberIDsForGroup } from "./canvasGroupGeometry";
import { canvasStore } from "./canvasStore";
import type {
  CanvasConnectionVisibilityContextValue,
  CanvasMinimapStoreState,
  ExpandedVersionStoreState,
} from "./contexts";

export interface CanvasConnectionVisibilityFocusContext {
  configurationNodeID: string | null;
  dragging: boolean;
  panning: boolean;
  wheelPanning: boolean;
}

export interface UseCanvasConnectionVisibilityOptions {
  projectID: string;
  canvas: RefObject<HTMLDivElement | null>;
  onClearSelectedEdges: () => void;
  focusContextRef: RefObject<CanvasConnectionVisibilityFocusContext>;
  expandedStore: StoreApi<ExpandedVersionStoreState>;
  minimapStore: StoreApi<CanvasMinimapStoreState>;
  getReducedMotion: () => boolean;
}

export interface CanvasConnectionVisibilityController {
  readonly context: CanvasConnectionVisibilityContextValue;
  readonly getFocusedNodeIDs: () => ReadonlySet<string>;
  readonly isEdgeInteractive: (edge: VisibilityEdge) => boolean;
  readonly revealEdges: (edges: Iterable<ConnectionEdgeRef>) => void;
  readonly revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
  readonly beginDrag: (nodeIDs: Iterable<string>) => number;
  readonly endDrag: (token?: number) => void;
}

export function useCanvasConnectionVisibility(
  options: UseCanvasConnectionVisibilityOptions,
): CanvasConnectionVisibilityController {
  const {
    projectID,
    canvas,
    onClearSelectedEdges,
    focusContextRef,
    expandedStore,
    minimapStore,
    getReducedMotion,
  } = options;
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
  const dragTokenRef = useRef(0);

  const getFocusedNodeIDs = useCallback((): ReadonlySet<string> => {
    const visibility = store.getState();
    const focusContext = focusContextRef.current;
    const state = canvasStore.getState();
    const selectedNodeIDs = state.nodes.filter((node) => node.selected).map((node) => node.id);
    if (state.selectedGroupID) {
      selectedNodeIDs.push(
        ...memberIDsForGroup(state.selectedGroupID, state.records, state.activeLayoutOverlays),
      );
    }
    return resolveFocusedNodeIDs({
      selectedNodeIDs,
      configurationNodeID: focusContext?.configurationNodeID,
      expandedVersionNodeID: expandedStore.getState().expandedNodeID,
      focusedNodeID: visibility.focusedNodeID,
      hoveredNodeID: visibility.hoveredNodeID,
      dragging: Boolean(focusContext?.dragging),
      panning: Boolean(focusContext?.panning),
      wheelPanning: Boolean(focusContext?.wheelPanning),
      minimapPanning: minimapStore.getState().dragging,
      activeDrag: visibility.activeDrag,
    });
  }, [expandedStore, focusContextRef, minimapStore, store]);

  const isEdgeInteractive = useCallback<CanvasConnectionVisibilityController["isEdgeInteractive"]>(
    (edge) => {
      const mode = store.getState().mode;
      if (mode === "all") return true;
      return isEdgeNormallyVisible(edge, mode, getFocusedNodeIDs());
    },
    [getFocusedNodeIDs, store],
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

  const revealEdges = useCallback(
    (edges: Iterable<ConnectionEdgeRef>) => {
      if (disposedRef.current || activeProjectIDRef.current !== projectID) return;
      feedbackController.revealEdges(edges);
    },
    [feedbackController, projectID],
  );

  const revealCreatedEdges = useCallback(
    (sourceIDs: Iterable<string>, targetID: string) => {
      revealEdges(Array.from(sourceIDs, (sourceID) => ({ sourceID, targetID })));
    },
    [revealEdges],
  );

  useEffect(() => {
    const prune = () => pruneRecentlyCreatedEdges(canvasStore.getState().edges);
    const unsubscribeCanvas = canvasStore.subscribe(prune);
    const unsubscribeVisibility = store.subscribe(prune);
    const unsubscribeExpanded = expandedStore.subscribe(prune);
    const unsubscribeMinimap = minimapStore.subscribe(prune);
    return () => {
      unsubscribeCanvas();
      unsubscribeVisibility();
      unsubscribeExpanded();
      unsubscribeMinimap();
    };
  }, [expandedStore, minimapStore, pruneRecentlyCreatedEdges, store]);

  const configurationNodeID = focusContextRef.current.configurationNodeID;
  useEffect(() => {
    pruneRecentlyCreatedEdges(canvasStore.getState().edges);
  }, [configurationNodeID, pruneRecentlyCreatedEdges]);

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

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const nodeIDFor = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element) || !element.contains(target)) return null;
      return target.closest<HTMLElement>(".react-flow__node[data-id]")?.dataset.id ?? null;
    };
    const handleFocusIn = (event: FocusEvent) => {
      setFocusedNodeID(nodeIDFor(event.target));
    };
    const handleFocusOut = (event: FocusEvent) => {
      const fromNodeID = nodeIDFor(event.target);
      if (!fromNodeID) return;
      const relatedNodeID = nodeIDFor(event.relatedTarget);
      if (relatedNodeID === fromNodeID) return;
      if (relatedNodeID) {
        setFocusedNodeID(relatedNodeID);
        return;
      }
      queueMicrotask(() => {
        if (!element.isConnected) return;
        if (!document.hasFocus()) {
          setFocusedNodeID(null);
          return;
        }
        setFocusedNodeID(nodeIDFor(document.activeElement));
      });
    };
    const handleWindowBlur = () => {
      setFocusedNodeID(null);
      setHoveredNodeID(null);
    };
    element.addEventListener("focusin", handleFocusIn);
    element.addEventListener("focusout", handleFocusOut);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      element.removeEventListener("focusin", handleFocusIn);
      element.removeEventListener("focusout", handleFocusOut);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [canvas, setFocusedNodeID, setHoveredNodeID]);

  const beginDrag = useCallback(
    (nodeIDs: Iterable<string>): number => {
      const token = ++dragTokenRef.current;
      const next = new Set(nodeIDs);
      store.setState({ activeDrag: next.size > 0 ? next : null });
      return token;
    },
    [store],
  );

  const endDrag = useCallback(
    (token?: number) => {
      if (token !== undefined && token !== dragTokenRef.current) return;
      if (store.getState().activeDrag === null) return;
      store.setState({ activeDrag: null });
    },
    [store],
  );

  const context = useMemo<CanvasConnectionVisibilityContextValue>(
    () => ({
      store,
      setMode,
      setHoveredNodeID,
      clearHoveredNodeID,
      beginDrag,
      endDrag,
    }),
    [beginDrag, clearHoveredNodeID, endDrag, setHoveredNodeID, setMode, store],
  );

  return {
    context,
    getFocusedNodeIDs,
    isEdgeInteractive,
    revealEdges,
    revealCreatedEdges,
    beginDrag,
    endDrag,
  };
}
