import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { api, formatApiError, generateImageInpaint, type ModelSummary } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { Button } from "@/components/ui/button";
import {
  CircleAlert,
  Eraser,
  LoaderCircle,
  Maximize,
  Paintbrush,
  Redo2,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { formatNumber, formatPercent } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import {
  IMAGE_INPAINT_MAX_PROMPT_RUNES,
  countUnicodeCodePoints,
  formatInpaintModelLabel,
  type ImageInpaintCommitPayload,
  type ImageInpaintParams,
} from "@/lib/imageInpaint";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { isRedoShortcut, isTextEntryTarget, isUndoShortcut } from "@/lib/uiTargets";
import {
  MAX_BRUSH_DIAMETER,
  MIN_BRUSH_DIAMETER,
  clampInpaintBrushDiameter,
  compositeInpaintImage,
  createInpaintMaskEngine,
  exportInpaintInputs,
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
import { tryCapturePointer, tryReleasePointer, type ImageEditorPoint } from "./imageEditorViewport";

export interface ImageInpaintModalProps {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  sourceURL: string;
  sourceName?: string;
  title?: string;
  onClose: () => void;
  onCommit: (payload: ImageInpaintCommitPayload) => Promise<void>;
}

type InpaintPhase = "idle" | "generating" | "committing";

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

function resolveModelKey(model: ModelSummary): string {
  return `${model.provider_id}\u0000${model.model_id}`;
}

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

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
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
  projectID,
  sourceNodeID,
  sourceAssetID,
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
  const [selectedModelKey, setSelectedModelKey] = useState("");
  const [phase, setPhase] = useState<InpaintPhase>("idle");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [cursorStagePoint, setCursorStagePoint] = useState<ImageEditorPoint | null>(null);

  const engineRef = useRef<InpaintMaskEngine | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageContextRef = useRef<ImageEditorStageContext | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const phaseRef = useRef<InpaintPhase>("idle");
  phaseRef.current = phase;

  const inpaintModelsQuery = useQuery({
    queryKey: queryKeys.providers.inpaintModels(),
    queryFn: () => api.generation.listImageInpaintModels(),
    enabled: open,
  });

  const models = inpaintModelsQuery.data?.models ?? [];
  const protectedMode = Boolean(inpaintModelsQuery.data?.protected_mode);
  const selectedModel = useMemo(
    () =>
      models.find((candidate) => resolveModelKey(candidate) === selectedModelKey) ??
      models[0] ??
      null,
    [models, selectedModelKey],
  );

  useEffect(() => {
    if (!models.length) {
      setSelectedModelKey("");
      return;
    }
    setSelectedModelKey((current) =>
      models.some((candidate) => resolveModelKey(candidate) === current)
        ? current
        : resolveModelKey(models[0]!),
    );
  }, [models]);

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

  const finalizeActiveStroke = useCallback(() => {
    if (activePointerIdRef.current === null) return;
    activePointerIdRef.current = null;
    const engine = engineRef.current;
    if (!engine) return;
    syncMaskUi(engine.endStroke());
    syncMaskPreview();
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
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      disposeEngine();
    };
  }, [disposeEngine]);

  // 每次开启或切换源图时隔离上一会话的蒙版、提示词、错误与在途生成请求
  useEffect(() => {
    sessionRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    disposeEngine();
    stageContextRef.current = null;
    setImageSize(null);
    setTool("brush");
    setMaskUi(EMPTY_MASK_UI);
    setPrompt("");
    setPhase("idle");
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
      if (phase !== "idle") return;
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
    [handleRedo, handleUndo, phase, stepBrush],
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
  const promptOverLimit = promptRunes > IMAGE_INPAINT_MAX_PROMPT_RUNES;
  const busy = phase !== "idle";
  const canSubmit =
    !busy &&
    Boolean(imageSize) &&
    maskUi.hasMask &&
    trimmedPrompt.length > 0 &&
    !promptOverLimit &&
    Boolean(selectedModel) &&
    !protectedMode &&
    !inpaintModelsQuery.isError;

  const handleStartInpaint = useCallback(async () => {
    const ctx = stageContextRef.current;
    const engine = engineRef.current;
    if (!canSubmit || !ctx || !engine || !selectedModel) return;
    finalizeActiveStroke();
    const stats = engine.getState().stats;
    if (!stats.hasMask || !stats.maskBounds) return;

    const sessionId = sessionRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setPhase("generating");
    setSubmitError(null);
    setCursorStagePoint(null);

    let editedObjectURL: string | null = null;
    let editedImage: HTMLImageElement | null = null;
    try {
      const exported = await exportInpaintInputs({
        source: ctx.image,
        mask: engine.getMaskCanvas(),
        naturalWidth: ctx.naturalWidth,
        naturalHeight: ctx.naturalHeight,
      });
      if (!mountedRef.current || sessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }
      if (!exported.ok) {
        setSubmitError(inpaintExportErrorMessage(exported.code, messages));
        return;
      }

      const generatedBlob = await generateImageInpaint({
        projectID,
        sourceNodeID,
        sourceAssetID,
        providerID: selectedModel.provider_id,
        modelID: selectedModel.model_id,
        prompt: trimmedPrompt,
        resolution: exported.resolution,
        original: exported.originalBlob,
        guide: exported.guideBlob,
        signal: controller.signal,
      });
      // 响应返回边界同步复核中止信号与会话代次，取消后绝不进入合成与单事务落盘
      if (!mountedRef.current || sessionRef.current !== sessionId || controller.signal.aborted) {
        return;
      }

      abortControllerRef.current = null;
      setPhase("committing");

      editedObjectURL = URL.createObjectURL(generatedBlob);
      const decoded = new Image();
      editedImage = decoded;
      await new Promise<void>((resolve, reject) => {
        decoded.onload = () => resolve();
        decoded.onerror = () => reject(new Error(messages.imageEditorInpaintErrorDecodeFailed()));
        decoded.src = editedObjectURL as string;
      });
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (decoded.naturalWidth < 1 || decoded.naturalHeight < 1) {
        throw new Error(messages.imageEditorInpaintErrorDecodeFailed());
      }

      const composited = await compositeInpaintImage({
        source: ctx.image,
        edited: decoded,
        mask: engine.getMaskCanvas(),
        naturalWidth: ctx.naturalWidth,
        naturalHeight: ctx.naturalHeight,
        sourceName,
      });
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (!composited.ok) {
        setSubmitError(inpaintExportErrorMessage(composited.code, messages));
        return;
      }

      const params: ImageInpaintParams = {
        prompt: trimmedPrompt,
        provider_id: selectedModel.provider_id,
        provider_name: selectedModel.provider_name,
        model_id: selectedModel.model_id,
        model_display_name: selectedModel.display_name || selectedModel.model_id,
        resolution: exported.resolution,
        source_width: ctx.naturalWidth,
        source_height: ctx.naturalHeight,
        mask_bounds: stats.maskBounds,
        mask_coverage: stats.maskCoverage,
      };
      await onCommit({
        blob: composited.blob,
        fileName: composited.fileName,
        mimeType: composited.mimeType,
        params,
      });
    } catch (error) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (controller.signal.aborted || isAbortError(error)) return;
      const fallback =
        phaseRef.current === "committing"
          ? messages.imageEditorInpaintCommitFailed()
          : messages.imageEditorInpaintGenerateFailed();
      setSubmitError(formatApiError(error, "general", fallback));
    } finally {
      if (editedImage) {
        editedImage.onload = null;
        editedImage.onerror = null;
        editedImage.src = "";
      }
      if (editedObjectURL) {
        URL.revokeObjectURL(editedObjectURL);
      }
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (mountedRef.current && sessionRef.current === sessionId) {
        setPhase("idle");
      }
    }
  }, [
    canSubmit,
    finalizeActiveStroke,
    messages,
    onCommit,
    projectID,
    selectedModel,
    sourceAssetID,
    sourceName,
    sourceNodeID,
    trimmedPrompt,
  ]);

  const handleCancelClick = useCallback(() => {
    if (phase === "generating") {
      abortControllerRef.current?.abort();
      return;
    }
    if (phase === "idle") {
      onClose();
    }
  }, [onClose, phase]);

  let noticeBanner: React.JSX.Element | null = null;
  if (inpaintModelsQuery.isError) {
    noticeBanner = (
      <div
        role="alert"
        data-testid="image-inpaint-model-error"
        className="image-editor-error-banner"
      >
        <CircleAlert size={14} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words">
          {formatApiError(
            inpaintModelsQuery.error,
            "provider",
            messages.imageEditorInpaintModelsLoadFailed(),
          )}
        </span>
        <Button variant="secondary" size="xs" onClick={() => void inpaintModelsQuery.refetch()}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>{messages.imageEditorRetry()}</span>
        </Button>
      </div>
    );
  } else if (inpaintModelsQuery.isSuccess && (protectedMode || models.length === 0)) {
    noticeBanner = (
      <div
        role="status"
        data-testid="image-inpaint-model-notice"
        className="image-editor-notice-banner"
      >
        <TriangleAlert size={14} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words">
          {protectedMode
            ? messages.imageEditorInpaintProtectedMode()
            : messages.imageEditorInpaintNoModels()}
        </span>
        <Button
          variant="secondary"
          size="xs"
          data-testid="image-inpaint-manage-providers"
          onClick={() => openSettings({ section: "providers" })}
        >
          {messages.imageEditorInpaintManageProviders()}
        </Button>
      </div>
    );
  }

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
    <>
      <div className="image-inpaint-tools-group">
        <div
          role="group"
          aria-label={messages.imageEditorInpaintToolGroupAria()}
          className="flex flex-none items-center gap-1"
        >
          <button
            type="button"
            disabled={!toolbar.ready || busy}
            aria-pressed={tool === "brush"}
            aria-label={messages.imageEditorInpaintToolBrush()}
            aria-keyshortcuts="B"
            title={`${messages.imageEditorInpaintToolBrush()} (B)`}
            className="image-crop-preset-btn gap-1"
            onClick={() => setTool("brush")}
          >
            <Paintbrush size={13} aria-hidden="true" />
            <span>{messages.imageEditorInpaintToolBrush()}</span>
          </button>
          <button
            type="button"
            disabled={!toolbar.ready || busy}
            aria-pressed={tool === "eraser"}
            aria-label={messages.imageEditorInpaintToolEraser()}
            aria-keyshortcuts="E"
            title={`${messages.imageEditorInpaintToolEraser()} (E)`}
            className="image-crop-preset-btn gap-1"
            onClick={() => setTool("eraser")}
          >
            <Eraser size={13} aria-hidden="true" />
            <span>{messages.imageEditorInpaintToolEraser()}</span>
          </button>
        </div>

        <div className="image-inpaint-slider-wrap">
          <Slider
            min={brushRange.min}
            max={brushRange.max}
            step={1}
            value={brushDiameter}
            disabled={!toolbar.ready || busy}
            onValueChange={(nextValue) => {
              if (!imageSize) return;
              const numeric = Array.isArray(nextValue)
                ? (nextValue[0] ?? brushDiameter)
                : nextValue;
              setBrushDiameter(
                clampInpaintBrushDiameter(numeric, imageSize.width, imageSize.height),
              );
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

        <div className="flex flex-none items-center gap-1">
          <Button
            variant="icon"
            size="xs"
            aria-label={messages.imageEditorInpaintUndo()}
            title={`${messages.imageEditorInpaintUndo()} (Ctrl/Cmd+Z)`}
            disabled={!toolbar.ready || busy || !maskUi.canUndo}
            onClick={handleUndo}
          >
            <Undo2 size={13} aria-hidden="true" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label={messages.imageEditorInpaintRedo()}
            title={`${messages.imageEditorInpaintRedo()} (Ctrl/Cmd+Shift+Z)`}
            disabled={!toolbar.ready || busy || !maskUi.canRedo}
            onClick={handleRedo}
          >
            <Redo2 size={13} aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={!toolbar.ready || busy || !maskUi.hasMask}
            onClick={handleClear}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{messages.imageEditorInpaintClear()}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-none items-center gap-1">
        <Button
          variant="icon"
          size="xs"
          aria-label={messages.imageEditorZoomOut()}
          disabled={!toolbar.canZoomOut}
          onClick={toolbar.zoomOut}
        >
          <ZoomOut size={14} aria-hidden="true" />
        </Button>
        <span
          data-testid="image-editor-zoom"
          className="image-editor-readout min-w-[40px] text-center"
        >
          {formatPercent(toolbar.zoom, { maximumFractionDigits: 0 })}
        </span>
        <Button
          variant="icon"
          size="xs"
          aria-label={messages.imageEditorZoomIn()}
          disabled={!toolbar.canZoomIn}
          onClick={toolbar.zoomIn}
        >
          <ZoomIn size={14} aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          aria-label={messages.imageEditorFitToView()}
          disabled={!toolbar.ready}
          onClick={toolbar.fitToView}
        >
          <Maximize size={13} aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="xs" disabled={!toolbar.ready} onClick={toolbar.setActualSize}>
          {messages.imageEditorActualSize()}
        </Button>
      </div>
    </>
  );

  const showPromptCounter = promptOverLimit || promptRunes >= PROMPT_WARNING_THRESHOLD;
  const renderToolbarControls = (toolbar: ImageEditorToolbarContext) => (
    <div className="image-inpaint-prompt-controls">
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

      {models.length === 1 && selectedModel ? (
        <span
          data-testid="image-inpaint-model-readout"
          aria-label={messages.imageEditorInpaintModelAria()}
          title={formatInpaintModelLabel(
            selectedModel.display_name,
            selectedModel.model_id,
            selectedModel.provider_name,
          )}
          className="image-inpaint-model-readout"
        >
          <span className="truncate">
            {formatInpaintModelLabel(
              selectedModel.display_name,
              selectedModel.model_id,
              selectedModel.provider_name,
            )}
          </span>
        </span>
      ) : null}

      {models.length >= 2 && selectedModel ? (
        <Select
          value={resolveModelKey(selectedModel)}
          disabled={busy}
          onValueChange={(nextKey) => {
            if (typeof nextKey === "string") setSelectedModelKey(nextKey);
          }}
        >
          <SelectTrigger
            data-testid="image-inpaint-model-select"
            aria-label={messages.imageEditorInpaintModelAria()}
            className="image-inpaint-model-trigger"
          >
            <SelectValue className="min-w-0 flex-1 truncate text-left">
              {formatInpaintModelLabel(
                selectedModel.display_name,
                selectedModel.model_id,
                selectedModel.provider_name,
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {models.map((candidate) => {
              const key = resolveModelKey(candidate);
              return (
                <SelectItem key={key} value={key}>
                  {formatInpaintModelLabel(
                    candidate.display_name,
                    candidate.model_id,
                    candidate.provider_name,
                  )}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );

  let submitLabel = messages.imageEditorInpaintConfirm();
  if (phase === "generating") submitLabel = messages.imageEditorInpaintGenerating();
  else if (phase === "committing") submitLabel = messages.imageEditorInpaintCommitting();

  const cancelLabel =
    phase === "generating"
      ? messages.imageEditorInpaintCancelActive()
      : messages.imageEditorCancel();

  const footerActions = (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={phase === "committing"}
        onClick={handleCancelClick}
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
    <ImageEditorShell
      open={open}
      title={title ?? messages.imageEditorInpaintTitle()}
      sourceURL={sourceURL}
      sourceAlt={sourceName}
      submitting={busy}
      noticeBanner={noticeBanner}
      errorBanner={displayedError}
      onClose={onClose}
      onKeyDown={handleDialogKeyDown}
      onImageLoaded={handleImageLoaded}
      renderStageOverlay={renderStageOverlay}
      renderTopToolbar={renderTopToolbar}
      renderToolbarControls={renderToolbarControls}
      footerActions={footerActions}
    />
  );
}
