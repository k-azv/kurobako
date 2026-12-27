import { useCallback, useEffect, useMemo, useRef } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  createIdleCanvasMinimapState,
  type CanvasMinimapContextValue,
  type CanvasMinimapStoreState,
} from "./contexts";

export interface UseCanvasMinimapOptions {
  projectID: string;
}

export interface CanvasMinimapController {
  readonly context: CanvasMinimapContextValue;
  readonly store: StoreApi<CanvasMinimapStoreState>;
  readonly cancelActiveDrag: () => boolean;
}

export function useCanvasMinimap(options: UseCanvasMinimapOptions): CanvasMinimapController {
  const { projectID } = options;
  const store = useMemo(
    () => createStore<CanvasMinimapStoreState>(() => createIdleCanvasMinimapState()),
    [],
  );
  const cancelDragRef = useRef<(() => boolean) | null>(null);

  const registerCancelDrag = useCallback((cancel: () => boolean) => {
    cancelDragRef.current = cancel;
    return () => {
      if (cancelDragRef.current === cancel) {
        cancelDragRef.current = null;
      }
    };
  }, []);

  const cancelActiveDrag = useCallback(() => cancelDragRef.current?.() ?? false, []);

  const setDragging = useCallback(
    (dragging: boolean) => {
      if (store.getState().dragging === dragging) return;
      store.setState({ dragging });
    },
    [store],
  );

  const collapse = useCallback(() => {
    const state = store.getState();
    if (!state.open && !state.dragging) return;
    cancelDragRef.current?.();
    store.setState({ open: false, dragging: false });
  }, [store]);

  const reset = useCallback(() => {
    cancelDragRef.current?.();
    const state = store.getState();
    if (state.open && !state.dragging) return;
    store.setState(createIdleCanvasMinimapState());
  }, [store]);

  const previousProjectIDRef = useRef(projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === projectID) return;
    previousProjectIDRef.current = projectID;
    reset();
  }, [projectID, reset]);

  useEffect(() => reset, [reset]);

  const toggle = useCallback(() => {
    if (store.getState().open) {
      collapse();
      return;
    }
    store.setState({ open: true });
  }, [collapse, store]);

  const context = useMemo<CanvasMinimapContextValue>(
    () => ({ store, toggle, collapse, setDragging, registerCancelDrag }),
    [collapse, registerCancelDrag, setDragging, store, toggle],
  );

  return useMemo<CanvasMinimapController>(
    () => ({ context, store, cancelActiveDrag }),
    [cancelActiveDrag, context, store],
  );
}
