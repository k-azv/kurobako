import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEventHandler as ReactKeyboardEventHandler,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, RotateCcw, XIcon } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { isTextEntryTarget } from "@/lib/uiTargets";
import { useCorsStageImage } from "@/components/shared/useCorsStageImage";
import {
  computeViewportGeometry,
  createActualSizeViewportState,
  createFitViewportState,
  imageToStage,
  panViewportBy,
  stageToImage,
  stepZoom,
  tryCapturePointer,
  tryReleasePointer,
  zoomViewportAtPoint,
  type ImageEditorPoint,
  type ImageEditorSize,
  type ImageEditorViewportGeometry,
  type ImageEditorViewportState,
} from "./imageEditorViewport";

export interface ImageEditorStageContext {
  readonly image: HTMLImageElement;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly viewport: ImageEditorViewportGeometry;
  readonly isSpacePanning: boolean;
  readonly stagePointFromClient: (clientX: number, clientY: number) => ImageEditorPoint;
  readonly imageToStage: (point: ImageEditorPoint) => ImageEditorPoint;
  readonly stageToImage: (point: ImageEditorPoint) => ImageEditorPoint;
}

export interface ImageEditorToolbarContext {
  readonly ready: boolean;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly zoom: number;
  readonly fitScale: number;
  readonly isFitted: boolean;
  readonly canZoomIn: boolean;
  readonly canZoomOut: boolean;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly fitToView: () => void;
  readonly setActualSize: () => void;
}

export interface ImageEditorShellProps {
  open: boolean;
  title: string;
  sourceURL: string;
  sourceAlt?: string;
  resetViewportToken?: number;
  submitting?: boolean;
  noticeBanner?: ReactNode;
  errorBanner?: string | null;
  onClose: () => void;
  onEscapeDismiss?: () => void;
  onKeyDown?: ReactKeyboardEventHandler<HTMLDivElement>;
  onImageLoaded?: (size: { naturalWidth: number; naturalHeight: number }) => void;
  renderTopToolbar?: (context: ImageEditorToolbarContext) => ReactNode;
  renderStageOverlay?: (context: ImageEditorStageContext) => ReactNode;
  renderToolbarControls?: (context: ImageEditorToolbarContext) => ReactNode;
  footerActions?: ReactNode;
}

interface ActivePan {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startViewport: ImageEditorViewportState;
  readonly startIsFitted: boolean;
}

// 触发条件：焦点位于工具栏下拉、滑块或输入控件上按下 Space；
// 移除后故障：window 捕获监听会拦截 Space 键并误切为画布平移模式，导致无法用空格操作按钮/下拉或输入空格；
// 守卫测试：tests/imageInpaintIntegration.test.tsx
const PAN_SPACE_BLOCKED_SELECTOR =
  "button,input,textarea,select,a[href],[contenteditable='true'],[role='button'],[role='textbox'],[role='combobox'],[role='slider'],[aria-haspopup]";

// 触发条件：点击工具栏中的模型选择器或笔刷滑块；
// 移除后故障：handleToolbarClick 立即将焦点夺回舞台，导致下拉列表关闭及滑块失去键盘控制；
// 守卫测试：tests/imageInpaintIntegration.test.tsx
const TOOLBAR_KEEP_FOCUS_SELECTOR =
  "[role='combobox'],[aria-haspopup],[role='slider'],input[type='range']";

function isSpacePanBlockedTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(PAN_SPACE_BLOCKED_SELECTOR));
}

// 触发条件：编辑器之上打开了嵌套确认弹窗（如放弃批注确认框）；
// 移除后故障：window 捕获阶段仍会由底层编辑器拦截 Escape/Space，误触发平移取消或抓手模式而干扰嵌套确认框交互；
// 守卫测试：tests/imageAnnotateModal.test.tsx
function hasNestedOpenDialog(stageElement: HTMLElement | null): boolean {
  const ownDialog = stageElement?.closest(".ui-dialog");
  if (!ownDialog) return false;
  for (const dialog of document.querySelectorAll(".ui-dialog")) {
    if (dialog !== ownDialog && !dialog.hasAttribute("hidden")) {
      return true;
    }
  }
  return false;
}

export function ImageEditorShell({
  open,
  title,
  sourceURL,
  sourceAlt,
  resetViewportToken = 0,
  submitting = false,
  noticeBanner = null,
  errorBanner = null,
  onClose,
  onEscapeDismiss,
  onKeyDown,
  onImageLoaded,
  renderTopToolbar,
  renderStageOverlay,
  renderToolbarControls,
  footerActions,
}: ImageEditorShellProps): React.JSX.Element {
  const { messages } = useLocale();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const spacePanActiveRef = useRef(false);
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null);
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageNode(node);
  }, []);
  const [stageSize, setStageSize] = useState<ImageEditorSize>({ width: 0, height: 0 });
  const { state: loadState, retry } = useCorsStageImage({
    open,
    sourceURL,
    onLoaded: onImageLoaded,
  });
  const [viewportState, setViewportState] = useState<ImageEditorViewportState>({
    zoom: 1,
    panX: 0,
    panY: 0,
  });
  const [isFitted, setIsFitted] = useState(true);
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [activePan, setActivePan] = useState<ActivePan | null>(null);
  const activePanRef = useRef<ActivePan | null>(null);
  activePanRef.current = activePan;
  const isPanning = activePan !== null;

  const imageSize = useMemo<ImageEditorSize>(
    () =>
      loadState.status === "ready"
        ? { width: loadState.naturalWidth, height: loadState.naturalHeight }
        : { width: 0, height: 0 },
    [loadState],
  );

  const viewport = useMemo(
    () => computeViewportGeometry(stageSize, imageSize, viewportState),
    [stageSize, imageSize, viewportState],
  );

  const effectiveViewportRef = useRef(viewport);
  effectiveViewportRef.current = viewport;
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;
  const imageSizeRef = useRef(imageSize);
  imageSizeRef.current = imageSize;

  useEffect(() => {
    if (open && sourceURL) {
      setIsFitted(true);
    }
  }, [open, sourceURL]);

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
    // 移除后故障：挂载阶段直接抛出 ReferenceError 导致编辑器无法渲染及完成初始 measure()；
    // 守卫测试：tests/imageEditorModal.test.tsx
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    observer?.observe(stageNode);

    const handleWheel = (event: WheelEvent) => {
      if (imageSizeRef.current.width < 1 || imageSizeRef.current.height < 1) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = stageNode.getBoundingClientRect();
      const anchor = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setIsFitted(false);
      setViewportState((current) => {
        const nextZoom = effectiveViewportRef.current.scale * factor;
        return zoomViewportAtPoint({
          stage: stageSizeRef.current,
          image: imageSizeRef.current,
          state: current,
          nextZoom,
          anchor,
        });
      });
    };

    stageNode.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      observer?.disconnect();
      stageNode.removeEventListener("wheel", handleWheel);
    };
  }, [stageNode]);

  useEffect(() => {
    if (loadState.status !== "ready" || !isFitted) return;
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    setViewportState(
      createFitViewportState(stageSize, {
        width: loadState.naturalWidth,
        height: loadState.naturalHeight,
      }),
    );
  }, [loadState, stageSize, isFitted]);

  useEffect(() => {
    if (resetViewportToken === 0) return;
    if (loadState.status !== "ready") return;
    setIsFitted(true);
    setViewportState(
      createFitViewportState(stageSizeRef.current, {
        width: loadState.naturalWidth,
        height: loadState.naturalHeight,
      }),
    );
  }, [resetViewportToken, loadState]);

  useEffect(() => {
    if (!open) {
      spacePanActiveRef.current = false;
      setIsSpacePressed(false);
      setActivePan(null);
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (hasNestedOpenDialog(stageRef.current)) return;

      const pan = activePanRef.current;
      // 触发条件：中键拖拽或 Space 拖拽画幅平移期间按下 Escape；
      // 移除后故障：Escape 会穿透至 DialogContent.onEscapeDismiss 误弹放弃确认框或关闭整个编辑器，而非仅中止平移并恢复起拖视口；
      // 守卫测试：tests/imageAnnotateModal.test.tsx
      if (event.key === "Escape" && !isImeComposingKeyEvent(event, null) && pan !== null) {
        setActivePan(null);
        setIsFitted(pan.startIsFitted);
        setViewportState(pan.startViewport);
        if (stageRef.current) {
          tryReleasePointer(stageRef.current, pan.pointerId);
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      if (event.code !== "Space" && event.key !== " ") return;
      if (
        isSpacePanBlockedTarget(event.target) ||
        isSpacePanBlockedTarget(document.activeElement)
      ) {
        return;
      }
      event.preventDefault();
      spacePanActiveRef.current = true;
      if (!event.repeat) {
        setIsSpacePressed(true);
      }
    };

    const resetSpace = () => {
      spacePanActiveRef.current = false;
      setIsSpacePressed(false);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (spacePanActiveRef.current) {
        event.preventDefault();
      }
      resetSpace();
    };

    // 触发条件：焦点位于 DialogContent 内部舞台上按下 Space；
    // 移除后故障：DialogContent onKeyDown 的 stopPropagation() 会阻断冒泡至 window，导致 Space 平移失效；
    // 守卫测试：tests/imageEditorModal.test.tsx
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", resetSpace);
    return () => {
      spacePanActiveRef.current = false;
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", resetSpace);
    };
  }, [open]);

  const zoomAtCenter = useCallback((nextZoom: number) => {
    if (imageSizeRef.current.width < 1 || imageSizeRef.current.height < 1) return;
    const anchor = {
      x: stageSizeRef.current.width / 2,
      y: stageSizeRef.current.height / 2,
    };
    setIsFitted(false);
    setViewportState((current) =>
      zoomViewportAtPoint({
        stage: stageSizeRef.current,
        image: imageSizeRef.current,
        state: current,
        nextZoom,
        anchor,
      }),
    );
  }, []);

  const zoomIn = useCallback(() => {
    zoomAtCenter(
      stepZoom(effectiveViewportRef.current.scale, effectiveViewportRef.current.fitScale, "in"),
    );
  }, [zoomAtCenter]);

  const zoomOut = useCallback(() => {
    zoomAtCenter(
      stepZoom(effectiveViewportRef.current.scale, effectiveViewportRef.current.fitScale, "out"),
    );
  }, [zoomAtCenter]);

  const fitToView = useCallback(() => {
    if (imageSizeRef.current.width < 1 || imageSizeRef.current.height < 1) return;
    setIsFitted(true);
    setViewportState(createFitViewportState(stageSizeRef.current, imageSizeRef.current));
  }, []);

  const setActualSize = useCallback(() => {
    if (imageSizeRef.current.width < 1 || imageSizeRef.current.height < 1) return;
    setIsFitted(false);
    setViewportState(createActualSizeViewportState());
  }, []);

  const focusStage = useCallback(() => {
    const node = stageRef.current;
    if (node && document.activeElement !== node) {
      node.focus({ preventScroll: true });
    }
  }, []);

  const handleStagePointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (isTextEntryTarget(event.target)) return;
      focusStage();
    },
    [focusStage],
  );

  const handleToolbarClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.detail === 0 || isTextEntryTarget(event.target)) return;
      if (event.target instanceof Element && event.target.closest(TOOLBAR_KEEP_FOCUS_SELECTOR)) {
        return;
      }
      focusStage();
    },
    [focusStage],
  );

  const handleStagePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (loadState.status !== "ready") return;
      const isMiddleButton = event.button === 1;
      const isSpaceDrag = isSpacePressed && event.button === 0;
      if (!isMiddleButton && !isSpaceDrag) return;
      event.preventDefault();
      event.stopPropagation();
      setIsFitted(false);
      setActivePan({
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startViewport: {
          zoom: effectiveViewportRef.current.scale,
          panX: effectiveViewportRef.current.panX,
          panY: effectiveViewportRef.current.panY,
        },
        startIsFitted: isFitted,
      });
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [isFitted, isSpacePressed, loadState.status],
  );

  const handleStagePointerMove = useCallback(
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

  const stagePointFromClient = useCallback(
    (clientX: number, clientY: number): ImageEditorPoint => {
      const rect = stageNode?.getBoundingClientRect();
      if (!rect) return { x: clientX, y: clientY };
      return { x: clientX - rect.left, y: clientY - rect.top };
    },
    [stageNode],
  );

  const mapImageToStage = useCallback(
    (point: ImageEditorPoint) => imageToStage(viewport, point),
    [viewport],
  );

  const mapStageToImage = useCallback(
    (point: ImageEditorPoint) => stageToImage(viewport, point),
    [viewport],
  );

  const ready = loadState.status === "ready";
  const toolbarContext: ImageEditorToolbarContext = {
    ready,
    naturalWidth: ready ? loadState.naturalWidth : 0,
    naturalHeight: ready ? loadState.naturalHeight : 0,
    zoom: viewport.scale,
    fitScale: viewport.fitScale,
    isFitted,
    canZoomIn: ready && viewport.scale < viewport.maxZoom - 0.0001,
    canZoomOut: ready && viewport.scale > viewport.minZoom + 0.0001,
    zoomIn,
    zoomOut,
    fitToView,
    setActualSize,
  };

  let panMode: "idle" | "ready" | "panning" = "idle";
  if (isPanning) panMode = "panning";
  else if (isSpacePressed && ready) panMode = "ready";

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !submitting) {
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="stage"
        className="image-editor-dialog"
        disableEscapeDismiss={submitting}
        onEscapeDismiss={onEscapeDismiss}
        initialFocus={stageRef}
        onKeyDown={onKeyDown}
      >
        <header className="image-editor-header">
          <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
            {title}
          </DialogTitle>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.imageEditorClose()}
            disabled={submitting}
            onClick={() => {
              if (!submitting) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        {renderTopToolbar ? (
          <div className="image-editor-top-toolbar" onClick={handleToolbarClick}>
            {renderTopToolbar(toolbarContext)}
          </div>
        ) : null}

        <div
          ref={setStageRef}
          tabIndex={-1}
          data-testid="image-editor-stage"
          data-pan-mode={panMode}
          className="image-editor-stage"
          onPointerDownCapture={handleStagePointerDownCapture}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={finishPan}
          onPointerCancel={finishPan}
          onLostPointerCapture={finishPan}
        >
          {loadState.status === "loading" ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-ink-secondary">
              <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
              <span className="text-[12px]">{messages.imageEditorLoading()}</span>
            </div>
          ) : null}

          {loadState.status === "error" ? (
            <div
              role="alert"
              className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
            >
              <CircleAlert size={22} className="text-status-failed" aria-hidden="true" />
              <p className="m-0 text-[13px] text-ink-primary">{messages.imageEditorLoadFailed()}</p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setIsFitted(true);
                  retry();
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{messages.imageEditorRetry()}</span>
              </Button>
            </div>
          ) : null}

          {loadState.status === "ready" ? (
            <>
              <div
                className="image-editor-checkerboard pointer-events-none absolute"
                style={{
                  left: viewport.offsetX,
                  top: viewport.offsetY,
                  width: viewport.renderedWidth,
                  height: viewport.renderedHeight,
                }}
              >
                <img
                  src={loadState.objectURL}
                  alt={sourceAlt ?? title}
                  draggable={false}
                  className="block h-full w-full select-none"
                />
              </div>

              {renderStageOverlay?.({
                image: loadState.image,
                naturalWidth: loadState.naturalWidth,
                naturalHeight: loadState.naturalHeight,
                viewport,
                isSpacePanning: isSpacePressed || isPanning,
                stagePointFromClient,
                imageToStage: mapImageToStage,
                stageToImage: mapStageToImage,
              })}
            </>
          ) : null}
        </div>

        {noticeBanner}

        {errorBanner ? (
          <div role="alert" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{errorBanner}</span>
          </div>
        ) : null}

        <footer className="image-editor-footer">
          <div className="image-editor-toolbar" onClick={handleToolbarClick}>
            {renderToolbarControls?.(toolbarContext)}
          </div>
          {footerActions ? <div className="image-editor-actions">{footerActions}</div> : null}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
