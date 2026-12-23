import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import type { Edge } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import {
  createIdleConnectionVisibilityState,
  isEdgeNormallyVisible,
  resolveFocusedNodeIDs,
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
} from "./canvasConnectionVisibility";
import { canvasStore } from "./canvasStore";
import type { CanvasConnectionVisibilityContextValue } from "./contexts";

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
  getExpandedVersionNodeID: () => string | null;
}

export interface CanvasConnectionVisibilityController {
  readonly context: CanvasConnectionVisibilityContextValue;
  readonly getFocusedNodeIDs: () => ReadonlySet<string>;
  readonly isEdgeInteractive: (
    edge: Pick<Edge, "source" | "target"> & { readonly selected?: boolean },
  ) => boolean;
}

export function useCanvasConnectionVisibility(
  options: UseCanvasConnectionVisibilityOptions,
): CanvasConnectionVisibilityController {
  const { projectID, canvas, onClearSelectedEdges, focusContextRef, getExpandedVersionNodeID } =
    options;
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

  const getFocusedNodeIDs = useCallback((): ReadonlySet<string> => {
    const visibility = store.getState();
    const focusContext = focusContextRef.current;
    return resolveFocusedNodeIDs({
      selectedNodeIDs: canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
      configurationNodeID: focusContext?.configurationNodeID,
      expandedVersionNodeID: getExpandedVersionNodeID(),
      focusedNodeID: visibility.focusedNodeID,
      hoveredNodeID: visibility.hoveredNodeID,
      dragging: Boolean(focusContext?.dragging),
      panning: Boolean(focusContext?.panning),
      wheelPanning: Boolean(focusContext?.wheelPanning),
      activeDrag: visibility.activeDrag,
    });
  }, [focusContextRef, getExpandedVersionNodeID, store]);

  const isEdgeInteractive = useCallback<CanvasConnectionVisibilityController["isEdgeInteractive"]>(
    (edge) => {
      const mode = store.getState().mode;
      if (mode === "all") return true;
      return isEdgeNormallyVisible(edge, mode, getFocusedNodeIDs());
    },
    [getFocusedNodeIDs, store],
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

  return { context, getFocusedNodeIDs, isEdgeInteractive };
}
