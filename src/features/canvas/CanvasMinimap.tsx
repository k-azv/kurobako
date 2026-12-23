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
import { useLocale } from "@/lib/i18n";
import { hasDraggedFiles } from "@/lib/mediaAssets";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import {
  buildMinimapMaskPath,
  computeMinimapDragViewport,
  isPointInMinimapRect,
  MINIMAP_CLICK_DRAG_THRESHOLD_PX,
  MINIMAP_DEFAULT_HEIGHT,
  MINIMAP_DEFAULT_WIDTH,
  minimapPointToWorld,
  minimapViewportCenterWorld,
  projectCanvasMinimap,
  viewportCenteredOnWorld,
  type MinimapBoundsFlow,
  type MinimapFrame,
  type MinimapPoint,
} from "./canvasMinimapProjection";
import { useCanvasStore } from "./canvasStore";
import { CanvasMinimapContext, CanvasSearchContext } from "./contexts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

const MINIMAP_CLICK_DURATION_MS = 180;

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
  dragging: boolean;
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
  const gestureRef = useRef<MinimapGesture | null>(null);
  const [size, setSize] = useState<MinimapSize>({
    width: MINIMAP_DEFAULT_WIDTH,
    height: MINIMAP_DEFAULT_HEIGHT,
  });
  const [frozenFrame, setFrozenFrame] = useState<MinimapFrame | null>(null);

  const minimap = useContext(CanvasMinimapContext);
  const isDragging = useZustandStore(minimap.store, (state) => state.dragging);
  const { setViewport } = useReactFlow<CanvasFlowNode, Edge>();
  const rfStore = useStoreApi<CanvasFlowNode, Edge>();
  const transform = useStore(selectTransform, sameTransform);
  const containerWidth = useStore((state) => state.width);
  const containerHeight = useStore((state) => state.height);
  const internalNodes = useStore(selectInternalNodesSnapshot, sameInternalNodesSnapshot);

  const nodes = useCanvasStore((state) => state.nodes);
  const records = useCanvasStore((state) => state.records);

  const searchContext = useContext(CanvasSearchContext);
  const searchActive = useZustandStore(
    searchContext.store,
    (state) => state.open && state.normalizedQuery.length > 0,
  );
  const rangesByNodeID = useZustandStore(searchContext.store, (state) => state.rangesByNodeID);
  const activeNodeID = useZustandStore(searchContext.store, (state) => state.activeNodeID);

  const cancelGesture = useCallback(
    (pointerID?: number): boolean => {
      const gesture = gestureRef.current;
      if (!gesture) return false;
      if (pointerID !== undefined && gesture.pointerID !== pointerID) return false;
      gestureRef.current = null;
      if (gesture.element.hasPointerCapture?.(gesture.pointerID)) {
        gesture.element.releasePointerCapture?.(gesture.pointerID);
      }
      setFrozenFrame(null);
      if (gesture.dragging) {
        minimap.setDragging(false);
      }
      return true;
    },
    [minimap.setDragging],
  );

  useEffect(() => {
    const unregister = minimap.registerCancelDrag(() => cancelGesture());
    return () => {
      unregister();
      cancelGesture();
    };
  }, [cancelGesture, minimap.registerCancelDrag]);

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
    const boundsFlow: MinimapBoundsFlow = {
      getNode: (id) => rfStore.getState().nodeLookup.get(id)?.internals.userNode,
      getInternalNode: (id) => rfStore.getState().nodeLookup.get(id),
    };
    return projectCanvasMinimap({
      nodes,
      records: records as readonly CanvasNode[],
      flow: boundsFlow,
      transform,
      containerWidth,
      containerHeight,
      minimapWidth: size.width,
      minimapHeight: size.height,
      frozenFrame,
    });
  }, [
    containerHeight,
    containerWidth,
    frozenFrame,
    internalNodes,
    nodes,
    records,
    rfStore,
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
      dragging: false,
    };
    setFrozenFrame(frame);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerID !== event.pointerId || !svgRef.current) return;
    if (!gesture.dragging) {
      const distance = Math.hypot(
        event.clientX - gesture.startClientX,
        event.clientY - gesture.startClientY,
      );
      if (distance <= MINIMAP_CLICK_DRAG_THRESHOLD_PX) return;
      gesture.dragging = true;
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
    gestureRef.current = null;
    if (gesture.element.hasPointerCapture?.(gesture.pointerID)) {
      gesture.element.releasePointerCapture?.(gesture.pointerID);
    }
    setFrozenFrame(null);
    if (gesture.dragging) {
      minimap.setDragging(false);
      return;
    }
    if (gesture.origin === "viewport") return;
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
        {projection?.nodes.map((item) => {
          let searchMatch: "current" | "match" | undefined;
          if (searchActive && rangesByNodeID.has(item.id)) {
            searchMatch = activeNodeID === item.id ? "current" : "match";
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
    </div>
  );
}

export const CanvasMinimap = memo(function CanvasMinimap(): ReactElement | null {
  const minimap = useContext(CanvasMinimapContext);
  const open = useZustandStore(minimap.store, (state) => state.open);
  if (!open) return null;
  return <CanvasMinimapContent />;
});
