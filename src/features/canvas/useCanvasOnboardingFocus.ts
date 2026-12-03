import {
  useEffect,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { CanvasFlowNode } from "./nodes/CanvasFlowNode";
import type { CanvasReadState, CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { focusConnectedElement } from "@/lib/focus";

interface CanvasOnboardingFocus {
  readonly readState: CanvasReadState;
  readonly setFocusNodeID: Dispatch<SetStateAction<string | null>>;
}

export function useCanvasOnboardingFocus(
  syncCoordinator: CanvasSyncCoordinator,
  nodes: readonly CanvasFlowNode[],
  canvas: RefObject<HTMLDivElement | null>,
): CanvasOnboardingFocus {
  const readState = useSyncExternalStore(
    syncCoordinator.subscribeReadState,
    syncCoordinator.getReadState,
    syncCoordinator.getReadState,
  );
  const [focusNodeID, setFocusNodeID] = useState<string | null>(null);

  useEffect(() => {
    if (!focusNodeID) return;
    const target =
      [...(canvas.current?.querySelectorAll<HTMLElement>("[data-canvas-main-card]") ?? [])].find(
        (element) => element.dataset.canvasMainCard === focusNodeID,
      ) ?? (nodes.length ? canvas.current : null);
    if (!target) return;
    focusConnectedElement(target);
    setFocusNodeID(null);
  }, [canvas, focusNodeID, nodes.length]);

  return { readState, setFocusNodeID };
}
