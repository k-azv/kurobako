import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { useReactFlow, useStore, useStoreApi, type Edge, type ReactFlowState } from "@xyflow/react";
import { useStore as useZustandStore } from "zustand";
import type { CanvasNode } from "@/api/client";
import { Minus } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { hasDraggedFiles } from "@/lib/mediaAssets";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import {
  buildMinimapMaskPath,
  computeMinimapDragViewport,
  computeMinimapDynamicFrame,
  interpolateMinimapFrame,
  isPointInMinimapRect,
  MINIMAP_CLICK_DRAG_THRESHOLD_PX,
  MINIMAP_DEFAULT_HEIGHT,
  MINIMAP_DEFAULT_WIDTH,
  minimapFramesClose,
  minimapPointToWorld,
  minimapViewportCenterWorld,
  projectCanvasMinimap,
  viewportCenteredOnWorld,
  type MinimapFrame,
  type MinimapPoint,
} from "./canvasMinimapProjection";
import { canvasStore, useCanvasStore } from "./canvasStore";
import { CanvasMinimapContext, CanvasSearchContext } from "./contexts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

const MINIMAP_CLICK_DURATION_MS = 180;
const MINIMAP_SETTLE_DURATION_MS = 180;

interface MinimapGesture {
  readonly pointerID: number;
  readonly origin: "viewport" | "outside";
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startLocalPoint: MinimapPoint;
  readonly frame: MinimapFrame;
  readonly zoom: number;
  readonly grabOffsetWorld: MinimapPoint;
  readonly element: HTMLDivElement;
}

function localMinimapPoint(svg: SVGSVGElement, clientX: number, clientY: number): MinimapPoint {
  const rect = svg.getBoundingClientRect();
  return { x: clientX - rect.left, y: clientY - rect.top };
}

interface InternalNodeSnapshot {
  readonly id: string;
  readonly parentId: string | undefined;
  readonly absX: number | undefined;
  readonly absY: number | undefined;
  readonly measuredWidth: number | undefined;
  readonly measuredHeight: number | undefined;
  readonly z: number | undefined;
}

interface MinimapSize {
  readonly width: number;
  readonly height: number;
}

function selectTransform(state: ReactFlowState): readonly [number, number, number] {
  return state.transform;
}

function sameTransform(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): boolean {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

// React Flow 在 adoptUserNodes / updateNodeInternals 时会原地变更 nodeLookup 并调用 set({})，
// 直接订阅 Map 引用会漏更；改为按字段值比对快照确保测量高度、绝对坐标与有效堆叠层变化实时刷新
function selectInternalNodesSnapshot(state: ReactFlowState): InternalNodeSnapshot[] {
  const snapshots: InternalNodeSnapshot[] = [];
  for (const internal of state.nodeLookup.values()) {
    snapshots.push({
      id: internal.id,
      parentId: internal.parentId,
      absX: internal.internals?.positionAbsolute?.x,
      absY: internal.internals?.positionAbsolute?.y,
      measuredWidth: internal.measured?.width,
      measuredHeight: internal.measured?.height,
      z: internal.internals?.z,
    });
  }
  return snapshots;
}

function sameInternalNodesSnapshot(
  left: readonly InternalNodeSnapshot[],
  right: readonly InternalNodeSnapshot[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const prev = left[index]!;
    const next = right[index]!;
    if (
      prev.id !== next.id ||
      prev.parentId !== next.parentId ||
      prev.absX !== next.absX ||
      prev.absY !== next.absY ||
      prev.measuredWidth !== next.measuredWidth ||
      prev.measuredHeight !== next.measuredHeight ||
      prev.z !== next.z
    ) {
      return false;
    }
  }
  return true;
}

function stopBubble(event: { stopPropagation: () => void }): void {
  event.stopPropagation();
}

function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

function handleDragOver(event: ReactDragEvent<HTMLDivElement>): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
  }
  event.stopPropagation();
}

function handleDrop(event: ReactDragEvent<HTMLDivElement>): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
  }
  event.stopPropagation();
}

function CanvasMinimapContent(): ReactElement {
  const { messages } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const collapsePointerRef = useRef(false);
  const gestureRef = useRef<MinimapGesture | null>(null);
  const settleFrameRef = useRef<number | null>(null);
  const [size, setSize] = useState<MinimapSize>({
    width: MINIMAP_DEFAULT_WIDTH,
    height: MINIMAP_DEFAULT_HEIGHT,
  });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [overrideFrame, setOverrideFrame] = useState<MinimapFrame | null>(null);

  const minimap = useContext(CanvasMinimapContext);
  const isDragging = useZustandStore(minimap.store, (state) => state.dragging);
  const { getNode, getInternalNode, setViewport } = useReactFlow<CanvasFlowNode, Edge>();
  const rfStore = useStoreApi<CanvasFlowNode, Edge>();
  const transform = useStore(selectTransform, sameTransform);
  const containerWidth = useStore((state) => state.width);
  const containerHeight = useStore((state) => state.height);
  const internalNodes = useStore(selectInternalNodesSnapshot, sameInternalNodesSnapshot);

  const nodes = useCanvasStore((state) => state.nodes);
  const records = useCanvasStore((state) => state.records);
  const groups = useCanvasStore((state) => state.groups);
  const activeLayoutOverlays = useCanvasStore((state) => state.activeLayoutOverlays);
  const activeGroupZOverrides = useCanvasStore((state) => state.activeGroupZOverrides);
  const selectedGroupID = useCanvasStore((state) => state.selectedGroupID);

  const searchContext = useContext(CanvasSearchContext);
  const searchActive = useZustandStore(
    searchContext.store,
    (state) => state.open && state.normalizedQuery.length > 0,
  );
  const rangesByNodeID = useZustandStore(searchContext.store, (state) => state.rangesByNodeID);
  const rangesByGroupID = useZustandStore(searchContext.store, (state) => state.rangesByGroupID);
  const activeTarget = useZustandStore(searchContext.store, (state) => state.activeTarget);

  const cancelSettle = useCallback(() => {
    if (settleFrameRef.current === null) return;
    cancelAnimationFrame(settleFrameRef.current);
    settleFrameRef.current = null;
  }, []);

  const readDynamicFrame = useCallback((): MinimapFrame | null => {
    const rfState = rfStore.getState();
    const canvasState = canvasStore.getState();
    return computeMinimapDynamicFrame({
      nodes: canvasState.nodes,
      records: canvasState.records as readonly CanvasNode[],
      groups: canvasState.groups,
      overlays: canvasState.activeLayoutOverlays,
      groupZOverrides: canvasState.activeGroupZOverrides,
      selectedGroupID: canvasState.selectedGroupID,
      flow: { getNode, getInternalNode },
      transform: rfState.transform,
      containerWidth: rfState.width,
      containerHeight: rfState.height,
      minimapWidth: sizeRef.current.width,
      minimapHeight: sizeRef.current.height,
    });
  }, [getInternalNode, getNode, rfStore]);

  const clearOverrideFrame = useCallback(() => {
    setOverrideFrame(null);
  }, []);

  const startSettleFrom = useCallback(
    (fromFrame: MinimapFrame) => {
      cancelSettle();
      const target = readDynamicFrame();
      if (
        reducedMotionRef.current ||
        !target ||
        minimapFramesClose(fromFrame, target) ||
        typeof requestAnimationFrame !== "function"
      ) {
        clearOverrideFrame();
        return;
      }
      const startTime = performance.now();
      setOverrideFrame(fromFrame);
      const step = (now: number) => {
        settleFrameRef.current = null;
        const liveTarget = readDynamicFrame();
        const progress = Math.min(Math.max(0, now - startTime) / MINIMAP_SETTLE_DURATION_MS, 1);
        if (
          reducedMotionRef.current ||
          !liveTarget ||
          progress >= 1 ||
          minimapFramesClose(fromFrame, liveTarget)
        ) {
          clearOverrideFrame();
          return;
        }
        const eased = 1 - (1 - progress) ** 3;
        const nextFrame = interpolateMinimapFrame(fromFrame, liveTarget, eased);
        setOverrideFrame(nextFrame);
        settleFrameRef.current = requestAnimationFrame(step);
      };
      settleFrameRef.current = requestAnimationFrame(step);
    },
    [cancelSettle, clearOverrideFrame, readDynamicFrame],
  );

  const releaseGesture = useCallback(
    (gesture: MinimapGesture, settle: boolean): void => {
      gestureRef.current = null;
      if (gesture.element.hasPointerCapture?.(gesture.pointerID)) {
        gesture.element.releasePointerCapture?.(gesture.pointerID);
      }
      if (minimap.store.getState().dragging) {
        minimap.setDragging(false);
      }
      if (settle) {
        startSettleFrom(gesture.frame);
      } else {
        cancelSettle();
      }
    },
    [cancelSettle, minimap.setDragging, minimap.store, startSettleFrom],
  );

  const cancelGesture = useCallback(
    (pointerID?: number, settle = true): boolean => {
      const gesture = gestureRef.current;
      if (!gesture) return false;
      if (pointerID !== undefined && gesture.pointerID !== pointerID) return false;
      releaseGesture(gesture, settle);
      return true;
    },
    [releaseGesture],
  );

  useEffect(() => {
    const unregister = minimap.registerCancelDrag(() => cancelGesture());
    return () => {
      unregister();
      if (!cancelGesture(undefined, false)) {
        cancelSettle();
      }
    };
  }, [cancelGesture, cancelSettle, minimap.registerCancelDrag]);

  useEffect(() => {
    const handleWindowBlur = () => {
      cancelGesture();
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => window.removeEventListener("blur", handleWindowBlur);
  }, [cancelGesture]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    // React 合成 onWheel 默认 passive 且委托在根节点之外，改用原生非 passive 监听阻断滚轮与触控板缩放穿透
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, []);

  useEffect(() => {
    const element = svgRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const projection = useMemo(() => {
    return projectCanvasMinimap({
      nodes,
      records: records as readonly CanvasNode[],
      groups,
      overlays: activeLayoutOverlays,
      groupZOverrides: activeGroupZOverrides,
      selectedGroupID,
      flow: { getNode, getInternalNode },
      transform,
      containerWidth,
      containerHeight,
      minimapWidth: size.width,
      minimapHeight: size.height,
      frozenFrame: overrideFrame,
    });
  }, [
    activeGroupZOverrides,
    activeLayoutOverlays,
    containerHeight,
    containerWidth,
    getInternalNode,
    getNode,
    groups,
    internalNodes,
    nodes,
    overrideFrame,
    records,
    selectedGroupID,
    size.height,
    size.width,
    transform,
  ]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.button !== 0 || gestureRef.current !== null || !projection || !svgRef.current) return;
    const rfState = rfStore.getState();
    if (rfState.width <= 0 || rfState.height <= 0) return;
    event.preventDefault();
    cancelSettle();
    const startLocalPoint = localMinimapPoint(svgRef.current, event.clientX, event.clientY);
    const origin = isPointInMinimapRect(startLocalPoint, projection.viewportRect)
      ? "viewport"
      : "outside";
    const frame: MinimapFrame = {
      scale: projection.scale,
      worldOriginX: projection.worldOriginX,
      worldOriginY: projection.worldOriginY,
    };
    const currentTransform = rfState.transform;
    const grabOffsetWorld: MinimapPoint =
      origin === "viewport"
        ? (() => {
            const pointerWorld = minimapPointToWorld(startLocalPoint, frame);
            const centerWorld = minimapViewportCenterWorld(
              currentTransform,
              rfState.width,
              rfState.height,
            );
            return { x: pointerWorld.x - centerWorld.x, y: pointerWorld.y - centerWorld.y };
          })()
        : { x: 0, y: 0 };
    gestureRef.current = {
      pointerID: event.pointerId,
      origin,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startLocalPoint,
      frame,
      zoom: currentTransform[2],
      grabOffsetWorld,
      element: event.currentTarget,
    };
    setOverrideFrame(frame);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerID !== event.pointerId || !svgRef.current) return;
    if (!minimap.store.getState().dragging) {
      const distance = Math.hypot(
        event.clientX - gesture.startClientX,
        event.clientY - gesture.startClientY,
      );
      if (distance <= MINIMAP_CLICK_DRAG_THRESHOLD_PX) return;
      minimap.setDragging(true);
    }
    const rfState = rfStore.getState();
    const localPoint = localMinimapPoint(svgRef.current, event.clientX, event.clientY);
    const target = computeMinimapDragViewport({
      pointer: localPoint,
      grabOffsetWorld: gesture.grabOffsetWorld,
      frame: gesture.frame,
      zoom: gesture.zoom,
      containerWidth: rfState.width,
      containerHeight: rfState.height,
    });
    void setViewport(target, { duration: 0 });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerID !== event.pointerId) return;
    const wasDragging = minimap.store.getState().dragging;
    releaseGesture(gesture, true);
    if (wasDragging || gesture.origin === "viewport") return;
    const rfState = rfStore.getState();
    const targetCenter = minimapPointToWorld(gesture.startLocalPoint, gesture.frame);
    const target = viewportCenteredOnWorld(
      targetCenter,
      gesture.zoom,
      rfState.width,
      rfState.height,
    );
    void setViewport(target, {
      duration: reducedMotionRef.current ? 0 : MINIMAP_CLICK_DURATION_MS,
      interpolate: "linear",
    });
  };

  const handleCollapsePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    collapsePointerRef.current = true;
  };

  const handleCollapseClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const pointerTriggered = collapsePointerRef.current;
    collapsePointerRef.current = false;
    const keyboardTriggered = event.detail === 0;
    const focusWasInside = Boolean(containerRef.current?.contains(document.activeElement));
    minimap.collapse();
    if (keyboardTriggered || (focusWasInside && !pointerTriggered)) {
      document
        .querySelector<HTMLElement>('[data-testid="canvas-minimap-toggle"]')
        ?.focus({ preventScroll: true });
    }
  };

  const maskPath = projection
    ? buildMinimapMaskPath(size.width, size.height, projection.viewportRect)
    : null;

  return (
    <div
      ref={containerRef}
      className={cn(
        "canvas-minimap ui-surface-hud nodrag nowheel canvas-pan-ignore",
        isDragging && "is-dragging",
      )}
      role="region"
      aria-label={messages.canvasMinimapAriaLabel()}
      data-testid="canvas-minimap"
      data-dragging={isDragging ? "true" : undefined}
      data-search-active={searchActive ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={(event) => {
        event.stopPropagation();
        cancelGesture(event.pointerId);
      }}
      onLostPointerCapture={(event) => {
        cancelGesture(event.pointerId);
      }}
      onMouseDown={stopBubble}
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onContextMenu={handleContextMenu}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <svg
        ref={svgRef}
        className="canvas-minimap-svg"
        viewBox={`0 0 ${size.width} ${size.height}`}
        width={size.width}
        height={size.height}
        data-testid="canvas-minimap-svg"
        aria-hidden="true"
      >
        {projection?.groups.map((item) => {
          let searchMatch: "current" | "match" | undefined;
          if (searchActive && rangesByGroupID.has(item.id)) {
            searchMatch =
              activeTarget?.kind === "group" && activeTarget.id === item.id ? "current" : "match";
          }
          return (
            <rect
              key={`group-${item.id}`}
              className={
                item.selected ? "canvas-minimap-group is-selected" : "canvas-minimap-group"
              }
              x={item.x}
              y={item.y}
              width={item.width}
              height={item.height}
              rx={2}
              data-minimap-group-id={item.id}
              data-group-color={item.color}
              data-selected={item.selected ? "true" : undefined}
              data-search-match={searchMatch}
            />
          );
        })}
        {projection?.nodes.map((item) => {
          let searchMatch: "current" | "match" | undefined;
          if (searchActive && rangesByNodeID.has(item.id)) {
            searchMatch =
              activeTarget?.kind === "node" && activeTarget.id === item.id ? "current" : "match";
          }
          return (
            <rect
              key={item.id}
              className={item.selected ? "canvas-minimap-node is-selected" : "canvas-minimap-node"}
              x={item.x}
              y={item.y}
              width={item.width}
              height={item.height}
              rx={1}
              data-minimap-node-id={item.id}
              data-selected={item.selected ? "true" : undefined}
              data-search-match={searchMatch}
            />
          );
        })}
        {maskPath ? (
          <path
            className="canvas-minimap-mask"
            d={maskPath}
            fillRule="evenodd"
            data-testid="canvas-minimap-mask"
          />
        ) : null}
        {projection ? (
          <rect
            className="canvas-minimap-viewport"
            x={projection.viewportRect.x}
            y={projection.viewportRect.y}
            width={projection.viewportRect.width}
            height={projection.viewportRect.height}
            data-testid="canvas-minimap-viewport"
          />
        ) : null}
      </svg>
      <span className="canvas-minimap-collapse-vignette" aria-hidden="true" />
      <button
        className="canvas-minimap-collapse"
        type="button"
        data-media-focus="inset"
        data-testid="canvas-minimap-collapse"
        aria-label={messages.canvasMinimapCollapseAriaLabel()}
        title={messages.canvasMinimapCollapseAriaLabel()}
        onPointerDown={handleCollapsePointerDown}
        onPointerUp={(event) => event.stopPropagation()}
        onClick={handleCollapseClick}
      >
        <Minus size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export const CanvasMinimap = memo(function CanvasMinimap(): ReactElement | null {
  const minimap = useContext(CanvasMinimapContext);
  const open = useZustandStore(minimap.store, (state) => state.open);
  if (!open) return null;
  return <CanvasMinimapContent />;
});
