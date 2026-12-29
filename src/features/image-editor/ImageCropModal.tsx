import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { Crop, LoaderCircle, RotateCcw } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatApiError } from "@/lib/errorMessages";
import { formatNumber } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import {
  IMAGE_CROP_ASPECT_RATIOS,
  type ImageCropAspectRatio,
  type ImageCropCommitPayload,
  type ImageCropParams,
} from "@/lib/imageCrop";
import {
  applyAspectPreset,
  applyCropDrag,
  createInitialCropState,
  exportCroppedImage,
  type CropHandle,
  type ExportCroppedImageErrorCode,
  type ImageCropRect,
  type ImageCropState,
} from "./imageCropEngine";
import {
  ImageEditorShell,
  type ImageEditorStageContext,
  type ImageEditorToolbarContext,
} from "./ImageEditorShell";
import { ImageZoomControls } from "@/components/shared/ImageZoomControls";
import { MediaEditorUnsavedDialog } from "@/components/shared/MediaEditorShell";
import {
  tryCapturePointer,
  tryReleasePointer,
  type ImagePoint,
} from "@/components/shared/imageViewport";

export interface ImageCropModalProps {
  open: boolean;
  sourceURL: string;
  sourceMimeType: string;
  sourceName?: string;
  title?: string;
  onClose: () => void;
  onCommit: (payload: ImageCropCommitPayload) => Promise<void>;
}

type ResizeHandle = Exclude<CropHandle, "move">;

interface ActiveCropDrag {
  readonly pointerId: number;
  readonly handle: CropHandle;
  readonly startRect: ImageCropRect;
  readonly startImagePoint: ImagePoint;
}

const RESIZE_HANDLES: ReadonlyArray<{
  readonly id: ResizeHandle;
  readonly shapeClass: string;
}> = [
  { id: "nw", shapeClass: "image-crop-handle--corner" },
  { id: "n", shapeClass: "image-crop-handle--edge-h" },
  { id: "ne", shapeClass: "image-crop-handle--corner" },
  { id: "e", shapeClass: "image-crop-handle--edge-v" },
  { id: "se", shapeClass: "image-crop-handle--corner" },
  { id: "s", shapeClass: "image-crop-handle--edge-h" },
  { id: "sw", shapeClass: "image-crop-handle--corner" },
  { id: "w", shapeClass: "image-crop-handle--edge-v" },
];

function handleLabel(
  handle: ResizeHandle,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (handle) {
    case "nw":
      return messages.imageEditorCropHandleNW();
    case "n":
      return messages.imageEditorCropHandleN();
    case "ne":
      return messages.imageEditorCropHandleNE();
    case "e":
      return messages.imageEditorCropHandleE();
    case "se":
      return messages.imageEditorCropHandleSE();
    case "s":
      return messages.imageEditorCropHandleS();
    case "sw":
      return messages.imageEditorCropHandleSW();
    case "w":
      return messages.imageEditorCropHandleW();
  }
}

function presetLabel(
  preset: ImageCropAspectRatio,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (preset) {
    case "free":
      return messages.imageEditorAspectFree();
    case "original":
      return messages.imageEditorAspectOriginal();
    default:
      return preset;
  }
}

function cropExportErrorMessage(
  code: ExportCroppedImageErrorCode,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (code) {
    case "invalid_dimensions":
      return messages.imageEditorCropErrorInvalidDimensions();
    case "exceeds_side_limit":
      return messages.imageEditorCropErrorExceedsSide();
    case "exceeds_pixel_limit":
      return messages.imageEditorCropErrorExceedsPixels();
    case "canvas_unavailable":
    case "encode_failed":
      return messages.imageEditorCropErrorEncodeFailed();
  }
}

function isCropStateDirty(
  cropState: ImageCropState | null,
  imageSize: { width: number; height: number } | null,
): boolean {
  if (!cropState || !imageSize) return false;
  return (
    cropState.aspectPreset !== "free" ||
    cropState.rect.x !== 0 ||
    cropState.rect.y !== 0 ||
    cropState.rect.width !== imageSize.width ||
    cropState.rect.height !== imageSize.height
  );
}

export function ImageCropModal({
  open,
  sourceURL,
  sourceMimeType,
  sourceName,
  title,
  onClose,
  onCommit,
}: ImageCropModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const [cropState, setCropState] = useState<ImageCropState | null>(null);
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [resetViewportToken, setResetViewportToken] = useState(0);

  const dragRef = useRef<ActiveCropDrag | null>(null);
  const stageContextRef = useRef<ImageEditorStageContext | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 每次开启或切换源图时隔离上一会话的裁剪选区、错误和提交状态
  useEffect(() => {
    sessionRef.current += 1;
    dragRef.current = null;
    stageContextRef.current = null;
    setCropState(null);
    setImageSize(null);
    setSubmitting(false);
    setDiscardConfirmOpen(false);
    setSubmitError(null);
  }, [open, sourceURL]);

  const handleImageLoaded = useCallback(
    ({ naturalWidth, naturalHeight }: { naturalWidth: number; naturalHeight: number }) => {
      setImageSize({ width: naturalWidth, height: naturalHeight });
      setCropState(createInitialCropState(naturalWidth, naturalHeight));
      setSubmitError(null);
    },
    [],
  );

  const handlePresetSelect = useCallback(
    (preset: ImageCropAspectRatio) => {
      if (!imageSize || submitting) return;
      setCropState((current) => {
        const base = current ?? createInitialCropState(imageSize.width, imageSize.height);
        return applyAspectPreset(base, preset, imageSize.width, imageSize.height);
      });
      setSubmitError(null);
    },
    [imageSize, submitting],
  );

  const handleReset = useCallback(() => {
    if (!imageSize || submitting) return;
    dragRef.current = null;
    setCropState(createInitialCropState(imageSize.width, imageSize.height));
    setSubmitError(null);
    setResetViewportToken((current) => current + 1);
  }, [imageSize, submitting]);

  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, handle: CropHandle) => {
      const ctx = stageContextRef.current;
      if (!ctx || !cropState || submitting || ctx.isSpacePanning) return;
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const stagePoint = ctx.stagePointFromClient(event.clientX, event.clientY);
      dragRef.current = {
        pointerId: event.pointerId,
        handle,
        startRect: cropState.rect,
        startImagePoint: ctx.stageToImage(stagePoint),
      };
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [cropState, submitting],
  );

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current;
      const ctx = stageContextRef.current;
      if (!active || active.pointerId !== event.pointerId || !ctx || !cropState) return;
      event.preventDefault();
      event.stopPropagation();
      const currentImagePoint = ctx.stageToImage(
        ctx.stagePointFromClient(event.clientX, event.clientY),
      );
      const nextRect = applyCropDrag({
        startRect: active.startRect,
        handle: active.handle,
        deltaX: currentImagePoint.x - active.startImagePoint.x,
        deltaY: currentImagePoint.y - active.startImagePoint.y,
        aspectPreset: cropState.aspectPreset,
        sourceWidth: ctx.naturalWidth,
        sourceHeight: ctx.naturalHeight,
      });
      setCropState((current) => (current ? { ...current, rect: nextRect } : current));
    },
    [cropState],
  );

  const endDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handleConfirm = useCallback(async () => {
    const ctx = stageContextRef.current;
    if (!ctx || !cropState || submitting) return;

    const sessionId = sessionRef.current;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const exported = await exportCroppedImage({
        source: ctx.image,
        rect: cropState.rect,
        sourceMimeType,
        sourceName,
      });
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      if (!exported.ok) {
        setSubmitError(cropExportErrorMessage(exported.code, messages));
        return;
      }

      const params: ImageCropParams = {
        x: cropState.rect.x,
        y: cropState.rect.y,
        width: cropState.rect.width,
        height: cropState.rect.height,
        source_width: ctx.naturalWidth,
        source_height: ctx.naturalHeight,
        aspect_ratio: cropState.aspectPreset,
      };
      await onCommit({
        blob: exported.blob,
        fileName: exported.fileName,
        mimeType: exported.mimeType,
        params,
      });
    } catch (error) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatApiError(error, "general", messages.imageEditorCropCommitFailed()));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        setSubmitting(false);
      }
    }
  }, [cropState, messages, onCommit, sourceMimeType, sourceName, submitting]);

  const renderStageOverlay = (context: ImageEditorStageContext) => {
    stageContextRef.current = context;
    if (!cropState) return null;

    const { rect } = cropState;
    const imgTopLeft = context.imageToStage({ x: 0, y: 0 });
    const imgBottomRight = context.imageToStage({
      x: context.naturalWidth,
      y: context.naturalHeight,
    });
    const cropTopLeft = context.imageToStage({ x: rect.x, y: rect.y });
    const cropBottomRight = context.imageToStage({
      x: rect.x + rect.width,
      y: rect.y + rect.height,
    });

    const cropWidth = Math.max(0, cropBottomRight.x - cropTopLeft.x);
    const cropHeight = Math.max(0, cropBottomRight.y - cropTopLeft.y);
    const imgWidth = Math.max(0, imgBottomRight.x - imgTopLeft.x);
    const interactive = !context.isSpacePanning && !submitting;

    return (
      <div className="absolute inset-0" style={{ pointerEvents: interactive ? "auto" : "none" }}>
        {/* 四块绝对定位压暗遮罩覆盖选区外区域，避免大扩散阴影引发重绘与样式门禁冲突 */}
        <div
          className="image-crop-scrim"
          style={{
            left: imgTopLeft.x,
            top: imgTopLeft.y,
            width: imgWidth,
            height: Math.max(0, cropTopLeft.y - imgTopLeft.y),
          }}
        />
        <div
          className="image-crop-scrim"
          style={{
            left: imgTopLeft.x,
            top: cropBottomRight.y,
            width: imgWidth,
            height: Math.max(0, imgBottomRight.y - cropBottomRight.y),
          }}
        />
        <div
          className="image-crop-scrim"
          style={{
            left: imgTopLeft.x,
            top: cropTopLeft.y,
            width: Math.max(0, cropTopLeft.x - imgTopLeft.x),
            height: cropHeight,
          }}
        />
        <div
          className="image-crop-scrim"
          style={{
            left: cropBottomRight.x,
            top: cropTopLeft.y,
            width: Math.max(0, imgBottomRight.x - cropBottomRight.x),
            height: cropHeight,
          }}
        />

        <div
          data-testid="image-crop-selection"
          aria-label={messages.imageEditorCropSelectionAria()}
          className="image-crop-selection"
          style={{
            left: cropTopLeft.x,
            top: cropTopLeft.y,
            width: cropWidth,
            height: cropHeight,
          }}
          onPointerDown={(event) => startDrag(event, "move")}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        >
          <span
            className="image-crop-grid-line image-crop-grid-line--v left-1/3"
            aria-hidden="true"
          />
          <span
            className="image-crop-grid-line image-crop-grid-line--v left-2/3"
            aria-hidden="true"
          />
          <span
            className="image-crop-grid-line image-crop-grid-line--h top-1/3"
            aria-hidden="true"
          />
          <span
            className="image-crop-grid-line image-crop-grid-line--h top-2/3"
            aria-hidden="true"
          />

          {RESIZE_HANDLES.map((handle) => (
            <button
              key={handle.id}
              type="button"
              tabIndex={-1}
              aria-label={handleLabel(handle.id, messages)}
              disabled={submitting}
              className={`image-crop-handle ${handle.shapeClass} image-crop-handle--${handle.id}`}
              onPointerDown={(event) => startDrag(event, handle.id)}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
            />
          ))}
        </div>
      </div>
    );
  };

  const aspectItems = useMemo(
    () =>
      IMAGE_CROP_ASPECT_RATIOS.map((preset) => ({
        value: preset,
        label: presetLabel(preset, messages),
      })),
    [messages],
  );

  const renderToolbarControls = (toolbar: ImageEditorToolbarContext) => (
    <div className="image-crop-footer-controls">
      <ImageZoomControls controls={toolbar} />

      <span className="image-annotate-divider" aria-hidden="true" />

      <Select<ImageCropAspectRatio>
        items={aspectItems}
        value={cropState?.aspectPreset ?? "free"}
        disabled={!toolbar.ready || submitting}
        onValueChange={(value) => {
          if (value !== null) handlePresetSelect(value);
        }}
      >
        <SelectTrigger
          shape="pill"
          className="image-crop-aspect-trigger"
          data-testid="image-crop-aspect-select"
          aria-label={messages.imageEditorAspectRatioGroupAria()}
        >
          <Crop size={13} className="flex-none text-ink-secondary" aria-hidden="true" />
          <SelectValue>
            {(current: ImageCropAspectRatio | null) => presetLabel(current ?? "free", messages)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {IMAGE_CROP_ASPECT_RATIOS.map((preset) => (
            <SelectItem
              key={preset}
              value={preset}
              data-testid={`image-crop-aspect-option-${preset}`}
            >
              {presetLabel(preset, messages)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {cropState ? (
        <span
          data-testid="image-crop-dimensions"
          aria-label={messages.imageEditorCropDimensionsAria()}
          className="image-editor-readout"
        >
          {`${formatNumber(cropState.rect.width, { useGrouping: false })} × ${formatNumber(cropState.rect.height, { useGrouping: false })}`}
        </span>
      ) : null}

      <TooltipHint label={messages.imageEditorReset()} delay={300} side="top" sideOffset={6}>
        <button
          type="button"
          className="image-annotate-tool-btn"
          data-testid="image-crop-reset"
          aria-label={messages.imageEditorReset()}
          disabled={!toolbar.ready || submitting}
          onClick={handleReset}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>
      </TooltipHint>
    </div>
  );

  const dirty = isCropStateDirty(cropState, imageSize);

  const requestClose = useCallback(() => {
    if (submitting) return;
    dragRef.current = null;
    if (dirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }, [dirty, onClose, submitting]);

  const handleDiscardConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    onClose();
  }, [onClose]);

  const handleKeepEditing = useCallback(() => {
    setDiscardConfirmOpen(false);
  }, []);

  const handleCommitFromConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    void handleConfirm();
  }, [handleConfirm]);

  const footerActions = (
    <>
      <Button variant="secondary" size="sm" disabled={submitting} onClick={requestClose}>
        {messages.imageEditorCancel()}
      </Button>
      <Button
        variant="primary"
        size="sm"
        disabled={!cropState || submitting}
        aria-busy={submitting}
        onClick={() => void handleConfirm()}
      >
        {submitting ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
        <span>{messages.imageEditorCropConfirm()}</span>
      </Button>
    </>
  );

  return (
    <>
      <ImageEditorShell
        open={open}
        title={title ?? messages.imageEditorCropTitle()}
        sourceName={sourceName}
        sourceURL={sourceURL}
        sourceAlt={sourceName}
        resetViewportToken={resetViewportToken}
        submitting={submitting}
        hasUnsavedChanges={dirty}
        errorBanner={submitError}
        onClose={requestClose}
        onEscapeDismiss={requestClose}
        onImageLoaded={handleImageLoaded}
        renderStageOverlay={renderStageOverlay}
        renderToolbarControls={renderToolbarControls}
        footerActions={footerActions}
      />
      <MediaEditorUnsavedDialog
        open={discardConfirmOpen}
        description={messages.imageEditorCropUnsavedDescription()}
        commitLabel={messages.imageEditorCropConfirm()}
        commitDisabled={!cropState}
        busy={submitting}
        testIDPrefix="image-crop-unsaved"
        onDiscard={handleDiscardConfirm}
        onKeepEditing={handleKeepEditing}
        onCommit={handleCommitFromConfirm}
      />
    </>
  );
}
