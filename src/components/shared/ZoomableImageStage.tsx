import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";
import {
  IMAGE_VIEWPORT_STAGE_PADDING,
  computeViewportGeometry,
  createActualSizeViewportState,
  createFitViewportState,
  panViewportBy,
  stepZoom,
  tryCapturePointer,
  tryReleasePointer,
  zoomViewportAtPoint,
  type ImageSize,
  type ImageViewportState,
  type ImageZoomControlsState,
} from "./imageViewport";

interface ActivePan {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startViewport: ImageViewportState;
}

export interface ZoomableImageStageProps {
  readonly src: string;
  readonly alt: string;
  readonly resetKey?: string;
  readonly padding?: number;
  readonly stageTestID?: string;
  readonly className?: string;
  readonly onError?: () => void;
  readonly renderOverlay?: (controls: ImageZoomControlsState) => ReactNode;
  readonly renderFooter?: (controls: ImageZoomControlsState) => ReactNode;
}

const STAGE_INTERACTIVE_CONTROL_SELECTOR = '[data-viewer-control="true"],button';

export function ZoomableImageStage({
  src,
  alt,
  resetKey,
  padding = IMAGE_VIEWPORT_STAGE_PADDING,
  stageTestID,
  className,
  onError,
  renderOverlay,
  renderFooter,
}: ZoomableImageStageProps): React.JSX.Element {
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [stageSize, setStageSize] = useState<ImageSize>({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState<ImageSize>({ width: 0, height: 0 });
  const [viewportState, setViewportState] = useState<ImageViewportState>({
    zoom: 1,
    panX: 0,
    panY: 0,
  });
  const [isFitted, setIsFitted] = useState(true);
  const [activePan, setActivePan] = useState<ActivePan | null>(null);

  const ready =
    naturalSize.width > 0 && naturalSize.height > 0 && stageSize.width > 0 && stageSize.height > 0;

  const viewport = useMemo(
    () => computeViewportGeometry(stageSize, naturalSize, viewportState, padding),
    [stageSize, naturalSize, viewportState, padding],
  );

  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  const naturalSizeRef = useRef(naturalSize);
  naturalSizeRef.current = naturalSize;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  useEffect(() => {
    setActivePan(null);
    setIsFitted(true);
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    } else {
      setNaturalSize({ width: 0, height: 0 });
    }
  }, [src]);

  useEffect(() => {
    if (resetKey === undefined) return;
    setActivePan(null);
    setIsFitted(true);
    if (
      stageSizeRef.current.width > 0 &&
      stageSizeRef.current.height > 0 &&
      naturalSizeRef.current.width > 0 &&
      naturalSizeRef.current.height > 0
    ) {
      setViewportState(
        createFitViewportState(stageSizeRef.current, naturalSizeRef.current, padding),
      );
    }
  }, [resetKey, padding]);

  useEffect(() => {
    if (!stageNode) return undefined;

    const measure = () => {
      const rect = stageNode.getBoundingClientRect();
      setStageSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };

    measure();
    // 触发条件：无 ResizeObserver 的精简 DOM 测试环境；
    // 移除后故障：挂载阶段抛出 ReferenceError 导致查看器/来源预览图片无法完成初始测量；
    // 守卫测试：tests/sourcePreviewDialog.test.tsx
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    observer?.observe(stageNode);

    const handleWheel = (event: WheelEvent) => {
      if (naturalSizeRef.current.width < 1 || naturalSizeRef.current.height < 1) return;
      if (stageSizeRef.current.width < 1 || stageSizeRef.current.height < 1) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = stageNode.getBoundingClientRect();
      const anchor = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setIsFitted(false);
      setViewportState((current) =>
        zoomViewportAtPoint({
          stage: stageSizeRef.current,
          image: naturalSizeRef.current,
          state: current,
          nextZoom: viewportRef.current.scale * factor,
          anchor,
          padding,
        }),
      );
    };

    stageNode.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      observer?.disconnect();
      stageNode.removeEventListener("wheel", handleWheel);
    };
  }, [stageNode, padding]);

  useEffect(() => {
    if (!ready || !isFitted) return;
    setViewportState(createFitViewportState(stageSize, naturalSize, padding));
  }, [ready, isFitted, stageSize, naturalSize, padding]);

  const zoomAtCenter = useCallback(
    (nextZoom: number) => {
      if (naturalSizeRef.current.width < 1 || naturalSizeRef.current.height < 1) return;
      if (stageSizeRef.current.width < 1 || stageSizeRef.current.height < 1) return;
      setIsFitted(false);
      setViewportState((current) =>
        zoomViewportAtPoint({
          stage: stageSizeRef.current,
          image: naturalSizeRef.current,
          state: current,
          nextZoom,
          anchor: {
            x: stageSizeRef.current.width / 2,
            y: stageSizeRef.current.height / 2,
          },
          padding,
        }),
      );
    },
    [padding],
  );

  const zoomIn = useCallback(() => {
    zoomAtCenter(stepZoom(viewportRef.current.scale, viewportRef.current.fitScale, "in"));
  }, [zoomAtCenter]);

  const zoomOut = useCallback(() => {
    zoomAtCenter(stepZoom(viewportRef.current.scale, viewportRef.current.fitScale, "out"));
  }, [zoomAtCenter]);

  const fitToView = useCallback(() => {
    if (naturalSizeRef.current.width < 1 || naturalSizeRef.current.height < 1) return;
    setIsFitted(true);
    setViewportState(createFitViewportState(stageSizeRef.current, naturalSizeRef.current, padding));
  }, [padding]);

  const setActualSize = useCallback(() => {
    if (naturalSizeRef.current.width < 1 || naturalSizeRef.current.height < 1) return;
    setIsFitted(false);
    setViewportState(createActualSizeViewportState());
  }, []);

  const canPan =
    ready &&
    (viewport.scale > viewport.fitScale + 0.001 ||
      viewport.renderedWidth > viewport.stageWidth + 0.5 ||
      viewport.renderedHeight > viewport.stageHeight + 0.5);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!canPan || event.button !== 0) return;
      if (
        event.target instanceof Element &&
        Boolean(event.target.closest(STAGE_INTERACTIVE_CONTROL_SELECTOR))
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setIsFitted(false);
      setActivePan({
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startViewport: {
          zoom: viewportRef.current.scale,
          panX: viewportRef.current.panX,
          panY: viewportRef.current.panY,
        },
      });
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [canPan],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!activePan || activePan.pointerId !== event.pointerId) return;
      event.preventDefault();
      setViewportState(
        panViewportBy(
          activePan.startViewport,
          event.clientX - activePan.startClientX,
          event.clientY - activePan.startClientY,
        ),
      );
    },
    [activePan],
  );

  const finishPan = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!activePan || activePan.pointerId !== event.pointerId) return;
      setActivePan(null);
      tryReleasePointer(event.currentTarget, event.pointerId);
    },
    [activePan],
  );

  const controls: ImageZoomControlsState = {
    ready,
    zoom: viewport.scale,
    canZoomIn: ready && viewport.scale < viewport.maxZoom - 0.0001,
    canZoomOut: ready && viewport.scale > viewport.minZoom + 0.0001,
    zoomIn,
    zoomOut,
    fitToView,
    setActualSize,
  };

  let panMode: "idle" | "ready" | "panning" = "idle";
  if (activePan !== null) panMode = "panning";
  else if (canPan) panMode = "ready";

  const stageElement = (
    <div
      ref={setStageNode}
      data-testid={stageTestID}
      data-pan-mode={panMode}
      className={cn(
        "zoomable-image-stage relative flex h-full w-full items-center justify-center overflow-hidden bg-canvas select-none touch-none",
        className,
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPan}
      onPointerCancel={finishPan}
      onLostPointerCapture={finishPan}
    >
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) {
            setNaturalSize({ width: naturalWidth, height: naturalHeight });
          }
        }}
        onError={onError}
        className={
          ready
            ? "pointer-events-none block max-w-none select-none"
            : "h-full w-full max-w-none object-contain select-none"
        }
        style={
          ready
            ? {
                position: "absolute",
                left: `${viewport.offsetX}px`,
                top: `${viewport.offsetY}px`,
                width: `${viewport.renderedWidth}px`,
                height: `${viewport.renderedHeight}px`,
              }
            : undefined
        }
      />
      {renderOverlay?.(controls)}
    </div>
  );

  if (!renderFooter) return stageElement;

  return (
    <>
      {stageElement}
      {renderFooter(controls)}
    </>
  );
}
