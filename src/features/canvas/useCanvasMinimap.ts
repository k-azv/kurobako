import { useCallback, useEffect, useMemo, useRef } from "react";
import { createStore } from "zustand/vanilla";
import {
  createIdleCanvasMinimapState,
  type CanvasMinimapContextValue,
  type CanvasMinimapStoreState,
} from "./contexts";

export interface UseCanvasMinimapOptions {
  projectID: string;
}

export function useCanvasMinimap(options: UseCanvasMinimapOptions): CanvasMinimapContextValue {
  const { projectID } = options;
  const store = useMemo(
    () => createStore<CanvasMinimapStoreState>(() => createIdleCanvasMinimapState()),
    [],
  );

  const reset = useCallback(() => {
    if (store.getState().open) return;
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
    store.setState((state) => ({ open: !state.open }));
  }, [store]);

  return useMemo<CanvasMinimapContextValue>(() => ({ store, toggle }), [store, toggle]);
}
