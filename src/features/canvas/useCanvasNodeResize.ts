import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MediaPreview, NodeLayoutUpdate } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasLayoutSaver } from "./canvasLayoutSaver";
import { canvasStore, type ActiveLayoutOverlay } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import type { BeginNodeResizeInput, NodeResizeGestureContextValue } from "./contexts";
import {
  computeResetNodeLayout,
  computeResizedLayout,
  resolveNodeDisplaySize,
  type ResizeHandle,
  type ResizeStartLayout,
} from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";

interface ActiveResizeState {
  readonly nodeID: string;
  readonly kind: NodeKind;
  readonly handle: ResizeHandle;
  readonly pointerID: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly zoom: number;
  readonly media: MediaPreview | null;
  readonly startLayout: ResizeStartLayout;
  readonly baselineLayout: NodeLayoutUpdate;
  currentLayout: NodeLayoutUpdate;
  cancelled: boolean;
}

function sameLayout(left: NodeLayoutUpdate, right: NodeLayoutUpdate): boolean {
  return (
    left.id === right.id &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export interface UseCanvasNodeResizeOptions {
  flow: RefObject<FlowInstance | null>;
  layoutSaver: CanvasLayoutSaver;
  toolMode: CanvasToolMode;
  anchorFrame: RefObject<number | null>;
  scheduleAnchor: () => void;
}

export interface CanvasNodeResizeController {
  context: NodeResizeGestureContextValue;
  resizing: boolean;
  isResizing: () => boolean;
  cancelActiveResize: () => boolean;
  cancelResizeForNode: (nodeID: string) => void;
  getActiveResizeOverlay: (nodeID: string) => ActiveLayoutOverlay | undefined;
}

export function useCanvasNodeResize(
  options: UseCanvasNodeResizeOptions,
): CanvasNodeResizeController {
  const { flow, layoutSaver, toolMode, anchorFrame, scheduleAnchor } = options;
  const activeRef = useRef<ActiveResizeState | null>(null);
  const [resizing, setResizing] = useState(false);

  const layoutSaverRef = useRef(layoutSaver);
  const scheduleAnchorRef = useRef(scheduleAnchor);
  layoutSaverRef.current = layoutSaver;
  scheduleAnchorRef.current = scheduleAnchor;

  const cancelResize = useCallback((pointerID?: number): void => {
    const active = activeRef.current;
    if (!active) return;
    if (pointerID !== undefined && active.pointerID !== pointerID) return;
    active.cancelled = true;
    activeRef.current = null;
    setResizing(false);
    layoutSaverRef.current.syncOverlays([active.nodeID]);
    scheduleAnchorRef.current();
  }, []);

  const isResizing = useCallback((): boolean => activeRef.current !== null, []);

  const cancelActiveResize = useCallback((): boolean => {
    if (!activeRef.current) return false;
    cancelResize();
    return true;
  }, [cancelResize]);

  const cancelResizeForNode = useCallback(
    (nodeID: string): void => {
      if (activeRef.current?.nodeID === nodeID) {
        cancelResize();
      }
    },
    [cancelResize],
  );

  const getActiveResizeOverlay = useCallback((nodeID: string): ActiveLayoutOverlay | undefined => {
    const active = activeRef.current;
    if (!active || active.cancelled || active.nodeID !== nodeID) return undefined;
    return {
      x: active.currentLayout.x,
      y: active.currentLayout.y,
      width: active.currentLayout.width,
      height: active.currentLayout.height,
    };
  }, []);

  const beginResize = useCallback(
    (input: BeginNodeResizeInput): boolean => {
      if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") return false;
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === input.nodeID);
      if (!record) return false;
      const baseline = layoutSaverRef.current.getEffectiveLayout(input.nodeID);
      if (!baseline) return false;
      const media = record.node.media ?? null;
      const display = resolveNodeDisplaySize({
        kind: input.kind,
        width: baseline.width,
        height: baseline.height,
        media,
        measuredHeight: input.measuredHeight,
      });
      if (anchorFrame.current !== null) {
        cancelAnimationFrame(anchorFrame.current);
        anchorFrame.current = null;
      }
      const zoom = Math.max(flow.current?.getZoom() ?? 1, 0.01);
      activeRef.current = {
        nodeID: input.nodeID,
        kind: input.kind,
        handle: input.handle,
        pointerID: input.pointerID,
        startClientX: input.clientX,
        startClientY: input.clientY,
        zoom,
        media,
        startLayout: {
          x: baseline.x,
          y: baseline.y,
          width: display.width,
          height: display.height,
          explicitHeight: display.explicitHeight,
        },
        baselineLayout: baseline,
        currentLayout: { ...baseline },
        cancelled: false,
      };
      setResizing(true);
      return true;
    },
    [anchorFrame, flow],
  );

  const updateResize = useCallback((pointerID: number, clientX: number, clientY: number): void => {
    const active = activeRef.current;
    if (!active || active.cancelled || active.pointerID !== pointerID) return;
    const deltaFlowX = (clientX - active.startClientX) / active.zoom;
    const deltaFlowY = (clientY - active.startClientY) / active.zoom;
    const next = computeResizedLayout({
      start: active.startLayout,
      handle: active.handle,
      deltaFlowX,
      deltaFlowY,
      kind: active.kind,
      media: active.media,
    });
    active.currentLayout = {
      id: active.nodeID,
      x: next.x,
      y: next.y,
      width: next.width,
      height: next.height,
    };
    canvasStore.getState().setActiveLayoutOverlays({
      [active.nodeID]: {
        x: next.x,
        y: next.y,
        width: next.width,
        height: next.height,
      },
    });
  }, []);

  const commitResize = useCallback((pointerID: number): void => {
    const active = activeRef.current;
    if (!active || active.pointerID !== pointerID) return;
    activeRef.current = null;
    setResizing(false);
    scheduleAnchorRef.current();
    if (active.cancelled || sameLayout(active.currentLayout, active.baselineLayout)) {
      layoutSaverRef.current.syncOverlays([active.nodeID]);
      return;
    }
    void layoutSaverRef.current.commitResizedLayout(active.currentLayout).catch(() => {});
  }, []);

  const resetNodeSize = useCallback((nodeID: string): void => {
    if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") return;
    const record = canvasStore.getState().records.find((candidate) => candidate.node.id === nodeID);
    if (!record) return;
    const current = layoutSaverRef.current.getEffectiveLayout(nodeID);
    if (!current) return;
    const target = computeResetNodeLayout(
      record.node.type as NodeKind,
      current,
      record.node.media ?? null,
    );
    if (!target) return;
    void layoutSaverRef.current.commitResizedLayout(target).catch(() => {});
  }, []);

  useEffect(() => {
    if (toolMode === "hand") {
      cancelResize();
    }
  }, [cancelResize, toolMode]);

  useEffect(() => {
    const handleBlur = () => cancelResize();
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("blur", handleBlur);
      cancelResize();
    };
  }, [cancelResize]);

  const context = useMemo<NodeResizeGestureContextValue>(
    () => ({
      beginResize,
      updateResize,
      commitResize,
      cancelResize,
      cancelResizeForNode,
      resetNodeSize,
    }),
    [beginResize, cancelResize, cancelResizeForNode, commitResize, resetNodeSize, updateResize],
  );

  return {
    context,
    resizing,
    isResizing,
    cancelActiveResize,
    cancelResizeForNode,
    getActiveResizeOverlay,
  };
}
