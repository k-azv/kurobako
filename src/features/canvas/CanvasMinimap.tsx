import {
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import { useStore, useStoreApi, type Edge, type ReactFlowState } from "@xyflow/react";
import { useStore as useZustandStore } from "zustand";
import type { CanvasNode } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { hasDraggedFiles } from "@/lib/mediaAssets";
import {
  buildMinimapMaskPath,
  MINIMAP_DEFAULT_HEIGHT,
  MINIMAP_DEFAULT_WIDTH,
  projectCanvasMinimap,
  type MinimapBoundsFlow,
} from "./canvasMinimapProjection";
import { useCanvasStore } from "./canvasStore";
import { CanvasMinimapContext, CanvasSearchContext } from "./contexts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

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
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<MinimapSize>({
    width: MINIMAP_DEFAULT_WIDTH,
    height: MINIMAP_DEFAULT_HEIGHT,
  });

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
    const element = containerRef.current;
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
    });
  }, [
    containerHeight,
    containerWidth,
    internalNodes,
    nodes,
    records,
    rfStore,
    size.height,
    size.width,
    transform,
  ]);

  const maskPath = projection
    ? buildMinimapMaskPath(size.width, size.height, projection.viewportRect)
    : null;

  return (
    <div
      ref={containerRef}
      className="canvas-minimap ui-surface-hud nodrag nowheel canvas-pan-ignore"
      role="region"
      aria-label={messages.canvasMinimapAriaLabel()}
      data-testid="canvas-minimap"
      data-search-active={searchActive ? "true" : undefined}
      onPointerDown={stopBubble}
      onMouseDown={stopBubble}
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onContextMenu={handleContextMenu}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <svg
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
