import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { formatApiError } from "@/api/client";
import { EnsureQueryClientProvider } from "@/api/queries";
import { ImageZoomControls } from "@/components/shared/ImageZoomControls";
import { MediaEditorUnsavedDialog } from "@/components/shared/MediaEditorShell";
import { ModelPicker, resolveModelPickerDisplay } from "@/components/shared/ModelPicker";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { Button } from "@/components/ui/button";
import { Eraser, LoaderCircle, Paintbrush, Redo2, Trash2, Undo2 } from "@/components/ui/icons";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatNumber } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { IMAGE_INPAINT_MAX_PROMPT_RUNES, type ImageInpaintCommitPayload } from "@/lib/imageInpaint";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { isRedoShortcut, isTextEntryTarget, isUndoShortcut } from "@/lib/uiTargets";
import { countUnicodeCodePoints } from "@/lib/unicode";
import {
  MAX_BRUSH_DIAMETER,
  MIN_BRUSH_DIAMETER,
  clampInpaintBrushDiameter,
  createInpaintMaskEngine,
  exportInpaintGuide,
  resolveInpaintBrushRange,
  type InpaintBrushRange,
  type InpaintExportErrorCode,
  type InpaintMaskEngine,
  type InpaintMaskStats,
  type InpaintMaskTool,
} from "./imageInpaintEngine";
import {
  ImageEditorShell,
  type ImageEditorStageContext,
  type ImageEditorToolbarContext,
} from "./ImageEditorShell";
import { ImageEditModelStatusBanner } from "./ImageEditModelStatusBanner";
import {
  tryCapturePointer,
  tryReleasePointer,
  type ImagePoint,
} from "@/components/shared/imageViewport";
import { useImageEditModelSelection } from "./useImageEditModelSelection";

export interface ImageInpaintModalProps {
  open: boolean;
  sourceNodeID: string;
  sourceAssetID: string;
  sourceHasMetadata?: boolean;
  sourceURL: string;
  sourceName?: string;
  title?: string;
  onClose: () => void;
  onCommit: (payload: ImageInpaintCommitPayload) => Promise<void>;
}

type InpaintPhase = "idle" | "committing";

interface MaskUiSnapshot {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly hasMask: boolean;
}

const EMPTY_MASK_UI: MaskUiSnapshot = {
  canUndo: false,
  canRedo: false,
  hasMask: false,
};

const MAX_PREVIEW_CANVAS_SIDE = 2048;
const PROMPT_WARNING_THRESHOLD = 3600;

function resolvePreviewSize(width: number, height: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= MAX_PREVIEW_CANVAS_SIDE) {
    return { width, height };
  }
  const scale = MAX_PREVIEW_CANVAS_SIDE / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function inpaintExportErrorMessage(
  code: InpaintExportErrorCode,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (code) {
    case "invalid_dimensions":
      return messages.imageEditorInpaintErrorInvalidDimensions();
    case "exceeds_side_limit":
      return messages.imageEditorInpaintErrorExceedsSide();
    case "exceeds_pixel_limit":
      return messages.imageEditorInpaintErrorExceedsPixels();
    case "canvas_unavailable":
    case "encode_failed":
      return messages.imageEditorInpaintErrorEncodeFailed();
  }
}

function releasePreviewCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export function ImageInpaintModal(props: ImageInpaintModalProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <ImageInpaintModalContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function ImageInpaintModalContent({
  open,
  sourceNodeID,
  sourceAssetID,
  sourceHasMetadata,
  sourceURL,
  sourceName,
  title,
  onClose,
  onCommit,
}: ImageInpaintModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const { openSettings } = useSettingsModalActions();
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [tool, setTool] = useState<InpaintMaskTool>("brush");
  const [brushDiameter, setBrushDiameter] = useState(24);
  const [maskUi, setMaskUi] = useState<MaskUiSnapshot>(EMPTY_MASK_UI);
  const [prompt, setPrompt] = useState("");
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [phase, setPhase] = useState<InpaintPhase>("idle");
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [cursorStagePoint, setCursorStagePoint] = useState<ImagePoint | null>(null);

  const engineRef = useRef<InpaintMaskEngine | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageContextRef = useRef<ImageEditorStageContext | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  const modelSelection = useImageEditModelSelection({
    open,
    sourceNodeID,
    sourceAssetID,
    sourceHasMetadata,
    minReferenceImages: 2,
  });
  const { models, selectedModel, protectedMode } = modelSelection;

  const brushRange: InpaintBrushRange = useMemo(
    () =>
      imageSize
        ? resolveInpaintBrushRange(imageSize.width, imageSize.height)
        : { min: MIN_BRUSH_DIAMETER, max: MAX_BRUSH_DIAMETER, defaultDiameter: 24 },
    [imageSize],
  );

  const syncMaskPreview = useCallback(() => {
    const preview = previewCanvasRef.current;
    const engine = engineRef.current;
    if (!preview || !engine) return;
    const ctx = preview.getContext("2d");
    if (!ctx) return;
    const { width, height } = preview;
    if (width < 1 || height < 1) return;
    const overlayColor = getComputedStyle(document.documentElement)
      .getPropertyValue("--editor-mask-overlay")
      .trim();
    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(engine.getMaskCanvas(), 0, 0, width, height);
    if (overlayColor) {
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = overlayColor;
      ctx.fillRect(0, 0, width, height);
    }
    ctx.globalCompositeOperation = "source-over";
  }, []);

  const syncMaskUi = useCallback((stats?: InpaintMaskStats) => {
    const engine = engineRef.current;
    if (!engine) {
      setMaskUi(EMPTY_MASK_UI);
      return;
    }
    const state = engine.getState();
    setMaskUi({
      canUndo: state.canUndo,
      canRedo: state.canRedo,
      hasMask: stats ? stats.hasMask : state.stats.hasMask,
    });
  }, []);

  const finalizeActiveStroke = useCallback((): boolean | null => {
    if (activePointerIdRef.current === null) return null;
    activePointerIdRef.current = null;
    const engine = engineRef.current;
    if (!engine) return null;
    const stats = engine.endStroke();
    syncMaskUi(stats);
    syncMaskPreview();
    return stats.hasMask;
  }, [syncMaskPreview, syncMaskUi]);

  const disposeEngine = useCallback(() => {
    activePointerIdRef.current = null;
    engineRef.current?.dispose();
    engineRef.current = null;
    releasePreviewCanvas(previewCanvasRef.current);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      disposeEngine();
    };
  }, [disposeEngine]);

  // 每次开启或切换源图时隔离上一会话的蒙版、提示词与错误
  useEffect(() => {
    sessionRef.current += 1;
    disposeEngine();
    stageContextRef.current = null;
    setImageSize(null);
    setTool("brush");
    setMaskUi(EMPTY_MASK_UI);
    setPrompt("");
    setModelPopoverOpen(false);
    setPhase("idle");
    setDiscardConfirmOpen(false);
    setSubmitError(null);
    setCursorStagePoint(null);
  }, [disposeEngine, open, sourceURL]);

  const handleImageLoaded = useCallback(
    ({ naturalWidth, naturalHeight }: { naturalWidth: number; naturalHeight: number }) => {
      disposeEngine();
      const created = createInpaintMaskEngine({ width: naturalWidth, height: naturalHeight });
      if (!created.ok) {
        setImageSize(null);
        setMaskUi(EMPTY_MASK_UI);
        setSubmitError(inpaintExportErrorMessage(created.code, messages));
        return;
      }
      engineRef.current = created.engine;
      const range = resolveInpaintBrushRange(naturalWidth, naturalHeight);
      setImageSize({ width: naturalWidth, height: naturalHeight });
      setBrushDiameter(range.defaultDiameter);
      setMaskUi(EMPTY_MASK_UI);
      setSubmitError(null);
    },
    [disposeEngine, messages],
  );

  const setPreviewCanvasRef = useCallback(
    (node: HTMLCanvasElement | null) => {
      previewCanvasRef.current = node;
      if (!node || !imageSize) return;
      const size = resolvePreviewSize(imageSize.width, imageSize.height);
      if (node.width !== size.width || node.height !== size.height) {
        node.width = size.width;
        node.height = size.height;
      }
      syncMaskPreview();
    },
    [imageSize, syncMaskPreview],
  );

  useEffect(() => {
    if (!imageSize || !previewCanvasRef.current) return;
    const size = resolvePreviewSize(imageSize.width, imageSize.height);
    if (
      previewCanvasRef.current.width !== size.width ||
      previewCanvasRef.current.height !== size.height
    ) {
      previewCanvasRef.current.width = size.width;
      previewCanvasRef.current.height = size.height;
    }
    syncMaskPreview();
  }, [imageSize, syncMaskPreview]);

  const handleUndo = useCallback(() => {
    if (phase !== "idle" || !engineRef.current) return;
    finalizeActiveStroke();
    syncMaskUi(engineRef.current.undo());
    syncMaskPreview();
  }, [finalizeActiveStroke, phase, syncMaskPreview, syncMaskUi]);

  const handleRedo = useCallback(() => {
    if (phase !== "idle" || !engineRef.current) return;
    finalizeActiveStroke();
    syncMaskUi(engineRef.current.redo());
    syncMaskPreview();
  }, [finalizeActiveStroke, phase, syncMaskPreview, syncMaskUi]);

  const handleClear = useCallback(() => {
    if (phase !== "idle" || !engineRef.current) return;
    finalizeActiveStroke();
    syncMaskUi(engineRef.current.clear());
    syncMaskPreview();
  }, [finalizeActiveStroke, phase, syncMaskPreview, syncMaskUi]);

  const stepBrush = useCallback(
    (direction: -1 | 1) => {
      if (!imageSize || phase !== "idle") return;
      const step = Math.max(1, Math.round((brushRange.max - brushRange.min) * 0.05));
      setBrushDiameter((current) =>
        clampInpaintBrushDiameter(current + direction * step, imageSize.width, imageSize.height),
      );
    },
    [brushRange.max, brushRange.min, imageSize, phase],
  );

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (phase !== "idle" || discardConfirmOpen) return;
      if (isImeComposingKeyEvent(event.nativeEvent, null)) return;
      if (isTextEntryTarget(event.target)) return;

      if (isUndoShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        handleUndo();
        return;
      }
      if (isRedoShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        handleRedo();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "b") {
        event.preventDefault();
        event.stopPropagation();
        setTool("brush");
      } else if (key === "e") {
        event.preventDefault();
        event.stopPropagation();
        setTool("eraser");
      } else if (event.key === "[") {
        event.preventDefault();
        event.stopPropagation();
        stepBrush(-1);
      } else if (event.key === "]") {
        event.preventDefault();
        event.stopPropagation();
        stepBrush(1);
      }
    },
    [discardConfirmOpen, handleRedo, handleUndo, phase, stepBrush],
  );

  const handleOverlayPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const ctx = stageContextRef.current;
      const engine = engineRef.current;
      if (!ctx || !engine || phase !== "idle" || ctx.isSpacePanning || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const stagePoint = ctx.stagePointFromClient(event.clientX, event.clientY);
      const imagePoint = ctx.stageToImage(stagePoint);
      activePointerIdRef.current = event.pointerId;
      setCursorStagePoint(stagePoint);
      tryCapturePointer(event.currentTarget, event.pointerId);
      engine.beginStroke(tool, imagePoint, brushDiameter);
      syncMaskPreview();
      setSubmitError(null);
    },
    [brushDiameter, phase, syncMaskPreview, tool],
  );

  const handleOverlayPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const ctx = stageContextRef.current;
      if (!ctx || phase !== "idle" || ctx.isSpacePanning) {
        setCursorStagePoint(null);
        return;
      }
      const stagePoint = ctx.stagePointFromClient(event.clientX, event.clientY);
      setCursorStagePoint(stagePoint);
      if (activePointerIdRef.current !== event.pointerId || !engineRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      engineRef.current.appendStrokePoint(ctx.stageToImage(stagePoint));
      syncMaskPreview();
    },
    [phase, syncMaskPreview],
  );

  const handleOverlayPointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (activePointerIdRef.current !== event.pointerId) return;
      activePointerIdRef.current = null;
      const engine = engineRef.current;
      if (engine) {
        syncMaskUi(engine.endStroke());
        syncMaskPreview();
      }
      tryReleasePointer(event.currentTarget, event.pointerId);
    },
    [syncMaskPreview, syncMaskUi],
  );

  const handleOverlayPointerLeave = useCallback(() => {
    if (activePointerIdRef.current === null) {
      setCursorStagePoint(null);
    }
  }, []);

  const trimmedPrompt = prompt.trim();
  const promptRunes = countUnicodeCodePoints(trimmedPrompt);
  const hasUnsavedChanges = maskUi.hasMask || trimmedPrompt.length > 0;
  const promptOverLimit = promptRunes > IMAGE_INPAINT_MAX_PROMPT_RUNES;
  const busy = phase !== "idle";
  const canSubmit =
    !busy &&
    !modelSelection.isPending &&
    Boolean(imageSize) &&
    maskUi.hasMask &&
    trimmedPrompt.length > 0 &&
    !promptOverLimit &&
    Boolean(selectedModel) &&
    !protectedMode &&
    !modelSelection.isError;

  const handleStartInpaint = useCallback(async () => {
    const ctx = stageContextRef.current;
    const engine = engineRef.current;
    if (!canSubmit || !ctx || !engine || !selectedModel) return;
    finalizeActiveStroke();
    const stats = engine.getState().stats;
    if (!stats.hasMask) return;

    const sessionId = sessionRef.current;
    setPhase("committing");
    setSubmitError(null);
    setCursorStagePoint(null);

    try {
      const exported = await exportInpaintGuide({
        source: ctx.image,
        mask: engine.getMaskCanvas(),
        naturalWidth: ctx.naturalWidth,
        naturalHeight: ctx.naturalHeight,
      });
      if (!mountedRef.current || sessionRef.current !== sessionId) {
        return;
      }
      if (!exported.ok) {
        setSubmitError(inpaintExportErrorMessage(exported.code, messages));
        return;
      }

      await onCommit({
        providerID: selectedModel.provider_id,
        modelID: selectedModel.model_id,
        prompt: trimmedPrompt,
        guideBlob: exported.guideBlob,
      });
    } catch (error) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatApiError(error, "general", messages.imageEditorInpaintCommitFailed()));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        setPhase("idle");
      }
    }
  }, [canSubmit, finalizeActiveStroke, messages, onCommit, selectedModel, trimmedPrompt]);

  const requestClose = useCallback(() => {
    if (phase !== "idle") return;
    const finalizedHasMask = finalizeActiveStroke();
    const hasUnsavedAfterFlush =
      finalizedHasMask === null ? hasUnsavedChanges : finalizedHasMask || trimmedPrompt.length > 0;
    if (hasUnsavedAfterFlush) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }, [finalizeActiveStroke, hasUnsavedChanges, onClose, phase, trimmedPrompt.length]);

  const handleDiscardConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    onClose();
  }, [onClose]);

  const handleKeepEditing = useCallback(() => {
    setDiscardConfirmOpen(false);
  }, []);

  const handleCommitFromConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    void handleStartInpaint();
  }, [handleStartInpaint]);

  const noticeBanner = (
    <ImageEditModelStatusBanner
      isError={modelSelection.isError}
      isPending={modelSelection.isPending}
      error={modelSelection.error}
      protectedMode={protectedMode}
      hasModels={models.length > 0}
      loadFailedFallback={messages.imageEditorInpaintModelsLoadFailed()}
      protectedMessage={messages.imageEditorInpaintProtectedMode()}
      emptyMessage={messages.imageEditorInpaintNoModels()}
      manageProvidersLabel={messages.imageEditorInpaintManageProviders()}
      errorTestID="image-inpaint-model-error"
      noticeTestID="image-inpaint-model-notice"
      manageProvidersTestID="image-inpaint-manage-providers"
      onRetry={() => void modelSelection.refetch()}
      onManageProviders={() => openSettings({ section: "providers" })}
    />
  );

  const renderStageOverlay = (context: ImageEditorStageContext) => {
    stageContextRef.current = context;
    const interactive = !context.isSpacePanning && !busy;
    const showBrushCursor = interactive && cursorStagePoint !== null;
    const brushSizePx = Math.max(4, brushDiameter * context.viewport.scale);

    return (
      <div
        data-testid="image-inpaint-overlay"
        role="presentation"
        aria-label={messages.imageEditorInpaintOverlayAria()}
        data-cursor-hidden={showBrushCursor ? "true" : "false"}
        className="image-inpaint-overlay"
        style={{ pointerEvents: interactive ? "auto" : "none" }}
        onPointerDown={handleOverlayPointerDown}
        onPointerMove={handleOverlayPointerMove}
        onPointerUp={handleOverlayPointerEnd}
        onPointerCancel={handleOverlayPointerEnd}
        onLostPointerCapture={handleOverlayPointerEnd}
        onPointerLeave={handleOverlayPointerLeave}
      >
        <canvas
          ref={setPreviewCanvasRef}
          aria-hidden="true"
          className="image-inpaint-mask-canvas"
          style={{
            left: context.viewport.offsetX,
            top: context.viewport.offsetY,
            width: context.viewport.renderedWidth,
            height: context.viewport.renderedHeight,
          }}
        />
        {showBrushCursor && cursorStagePoint ? (
          <div
            data-testid="image-inpaint-brush-cursor"
            aria-hidden="true"
            className="image-inpaint-brush-cursor"
            style={{
              left: cursorStagePoint.x,
              top: cursorStagePoint.y,
              width: brushSizePx,
              height: brushSizePx,
            }}
          />
        ) : null}
      </div>
    );
  };

  const renderTopToolbar = (toolbar: ImageEditorToolbarContext) => (
    <div className="image-inpaint-tools-group">
      <Tabs
        value={tool}
        onValueChange={(nextValue) => {
          if (nextValue === "brush" || nextValue === "eraser") {
            setTool(nextValue);
          }
        }}
      >
        <TabsList variant="segmented" aria-label={messages.imageEditorInpaintToolGroupAria()}>
          <TooltipHint
            label={messages.imageEditorInpaintToolBrush()}
            delay={300}
            side="bottom"
            sideOffset={6}
          >
            <TabsTab
              value="brush"
              data-testid="image-inpaint-tool-brush"
              className="image-inpaint-tool-tab"
              disabled={!toolbar.ready || busy}
              aria-label={messages.imageEditorInpaintToolBrush()}
              aria-keyshortcuts="B"
            >
              <Paintbrush size={14} aria-hidden="true" />
            </TabsTab>
          </TooltipHint>
          <TooltipHint
            label={messages.imageEditorInpaintToolEraser()}
            delay={300}
            side="bottom"
            sideOffset={6}
          >
            <TabsTab
              value="eraser"
              data-testid="image-inpaint-tool-eraser"
              className="image-inpaint-tool-tab"
              disabled={!toolbar.ready || busy}
              aria-label={messages.imageEditorInpaintToolEraser()}
              aria-keyshortcuts="E"
            >
              <Eraser size={14} aria-hidden="true" />
            </TabsTab>
          </TooltipHint>
        </TabsList>
      </Tabs>

      <span className="image-annotate-divider" aria-hidden="true" />

      <div className="image-inpaint-slider-wrap">
        <Slider
          min={brushRange.min}
          max={brushRange.max}
          step={1}
          value={brushDiameter}
          disabled={!toolbar.ready || busy}
          onValueChange={(nextValue) => {
            if (!imageSize) return;
            const numeric = Array.isArray(nextValue) ? (nextValue[0] ?? brushDiameter) : nextValue;
            setBrushDiameter(clampInpaintBrushDiameter(numeric, imageSize.width, imageSize.height));
          }}
        >
          <SliderControl className="image-inpaint-slider-control">
            <SliderTrack className="image-inpaint-slider-track">
              <SliderIndicator />
              <SliderThumb aria-label={messages.imageEditorInpaintBrushSizeAria()} />
            </SliderTrack>
          </SliderControl>
        </Slider>
        <span
          data-testid="image-inpaint-brush-size"
          className="image-editor-readout min-w-[44px] text-right"
        >
          {`${formatNumber(brushDiameter, { useGrouping: false })} px`}
        </span>
      </div>

      <span className="image-annotate-divider" aria-hidden="true" />

      <div className="image-annotate-group">
        <TooltipHint
          label={messages.imageEditorInpaintUndo()}
          delay={300}
          side="bottom"
          sideOffset={6}
        >
          <button
            type="button"
            className="image-annotate-tool-btn"
            aria-label={messages.imageEditorInpaintUndo()}
            disabled={!toolbar.ready || busy || !maskUi.canUndo}
            onClick={handleUndo}
          >
            <Undo2 size={14} aria-hidden="true" />
          </button>
        </TooltipHint>
        <TooltipHint
          label={messages.imageEditorInpaintRedo()}
          delay={300}
          side="bottom"
          sideOffset={6}
        >
          <button
            type="button"
            className="image-annotate-tool-btn"
            aria-label={messages.imageEditorInpaintRedo()}
            disabled={!toolbar.ready || busy || !maskUi.canRedo}
            onClick={handleRedo}
          >
            <Redo2 size={14} aria-hidden="true" />
          </button>
        </TooltipHint>
        <TooltipHint
          label={messages.imageEditorInpaintClear()}
          delay={300}
          side="bottom"
          sideOffset={6}
        >
          <button
            type="button"
            data-testid="image-inpaint-clear"
            className="image-annotate-tool-btn"
            aria-label={messages.imageEditorInpaintClear()}
            disabled={!toolbar.ready || busy || !maskUi.hasMask}
            onClick={handleClear}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </TooltipHint>
      </div>
    </div>
  );

  const showPromptCounter = promptOverLimit || promptRunes >= PROMPT_WARNING_THRESHOLD;
  const renderToolbarControls = (toolbar: ImageEditorToolbarContext) => (
    <div className="image-inpaint-prompt-controls">
      <ImageZoomControls controls={toolbar} />

      <div className="image-inpaint-prompt-wrap">
        <textarea
          rows={1}
          aria-label={messages.imageEditorInpaintPromptAria()}
          aria-invalid={promptOverLimit || undefined}
          placeholder={messages.imageEditorInpaintPromptPlaceholder()}
          value={prompt}
          disabled={!toolbar.ready || busy}
          className="image-inpaint-prompt"
          onChange={(event) => {
            setPrompt(event.target.value);
            if (submitError) setSubmitError(null);
          }}
        />
      </div>

      {showPromptCounter ? (
        <span
          data-testid="image-inpaint-prompt-count"
          className={
            promptOverLimit
              ? "image-editor-readout text-status-failed"
              : "image-editor-readout text-ink-secondary"
          }
        >
          {`${formatNumber(promptRunes, { useGrouping: false })} / ${formatNumber(IMAGE_INPAINT_MAX_PROMPT_RUNES, { useGrouping: false })}`}
        </span>
      ) : null}

      <ModelPicker
        open={modelPopoverOpen}
        onOpenChange={setModelPopoverOpen}
        disabled={busy || modelSelection.isPending}
        modelDisplay={resolveModelPickerDisplay(selectedModel, { protectedMode })}
        modelStatus={protectedMode || modelSelection.isError ? "unavailable" : undefined}
        modelUnavailable={protectedMode || modelSelection.isError}
        modelReason={protectedMode ? messages.imageEditorInpaintProtectedMode() : ""}
        models={models}
        providerID={selectedModel?.provider_id}
        modelID={selectedModel?.model_id}
        onChangeModel={(nextProviderID, nextModelID) => {
          modelSelection.selectModel(nextProviderID, nextModelID);
          if (submitError) setSubmitError(null);
        }}
        onOpenProviders={() => openSettings({ section: "providers" })}
        triggerClassName="image-inpaint-model-trigger"
        triggerTestID="image-inpaint-model-select"
      />
    </div>
  );

  const submitLabel = messages.imageEditorInpaintConfirm();
  const cancelLabel = messages.imageEditorCancel();

  const footerActions = (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={phase === "committing"}
        onClick={requestClose}
      >
        {cancelLabel}
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={!canSubmit}
        aria-busy={busy}
        onClick={() => void handleStartInpaint()}
      >
        {busy ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
        <span>{submitLabel}</span>
      </Button>
    </>
  );

  const displayedError =
    submitError ??
    (promptOverLimit
      ? messages.errInpaintPromptTooLong(String(IMAGE_INPAINT_MAX_PROMPT_RUNES))
      : null);

  return (
    <>
      <ImageEditorShell
        open={open}
        title={title ?? messages.imageEditorInpaintTitle()}
        sourceName={sourceName}
        sourceURL={sourceURL}
        sourceAlt={sourceName}
        submitting={busy}
        hasUnsavedChanges={hasUnsavedChanges}
        noticeBanner={noticeBanner}
        errorBanner={displayedError}
        onClose={requestClose}
        onEscapeDismiss={requestClose}
        onKeyDown={handleDialogKeyDown}
        onImageLoaded={handleImageLoaded}
        renderStageOverlay={renderStageOverlay}
        renderTopToolbar={renderTopToolbar}
        renderToolbarControls={renderToolbarControls}
        footerActions={footerActions}
      />
      <MediaEditorUnsavedDialog
        open={discardConfirmOpen}
        description={messages.imageEditorInpaintUnsavedDescription()}
        commitLabel={submitLabel}
        commitDisabled={!canSubmit}
        busy={busy}
        testIDPrefix="image-inpaint-unsaved"
        onDiscard={handleDiscardConfirm}
        onKeepEditing={handleKeepEditing}
        onCommit={handleCommitFromConfirm}
      />
    </>
  );
}
