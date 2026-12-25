import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { api } from "@/api/client";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import { MediaScrubber } from "@/components/shared/MediaScrubber";
import { useCorsStageImage } from "@/components/shared/useCorsStageImage";
import {
  MIN_VIDEO_WATERMARK_DURATION_MS,
  WATERMARK_DEFAULT_POS_X_PERMILLE,
  WATERMARK_DEFAULT_POS_Y_PERMILLE,
  WATERMARK_OPACITY_DEFAULT,
  WATERMARK_OPACITY_MAX,
  WATERMARK_OPACITY_MIN,
  WATERMARK_PRESETS,
  WATERMARK_SCALE_DEFAULT,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  findMatchingWatermarkPreset,
  formatPermilleAsPercent,
  formatVideoWatermarkError,
  watermarkPresetLabel,
  type VideoWatermarkCommitInput,
  type WatermarkPreset,
} from "@/components/shared/videoWatermark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  CircleAlert,
  ImageIcon,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  XIcon,
} from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { formatDimensions } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { normalizeDurationMs } from "./videoTrimModel";
import {
  VideoWatermarkImagePickerView,
  type SelectedWatermarkImage,
} from "./VideoWatermarkImagePickerView";
import {
  applyDragDeltaToPermille,
  clampWatermarkOpacityPct,
  clampWatermarkScalePct,
  computeVideoContentRect,
  computeWatermarkRect,
  createDefaultWatermarkParams,
  nudgeWatermarkPermille,
  parsePositionPercentInput,
  validateVideoWatermarkForm,
} from "./videoWatermarkModel";

export interface VideoOverlayWatermarkModalProps {
  readonly open: boolean;
  readonly projectID: string;
  readonly sourceAssetID: string;
  readonly sourceURL: string;
  readonly sourceName?: string;
  readonly videoDurationMs: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly onClose: () => void;
  readonly onSubmit: (
    input: Omit<VideoWatermarkCommitInput, "sourceNodeID" | "sourceAssetID">,
  ) => Promise<void>;
}

type ModalView = "main" | "picker";

interface ActiveOverlayDrag {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startPosXPermille: number;
  readonly startPosYPermille: number;
  moved: boolean;
}

interface StaticGifState {
  readonly sourceURL: string;
  readonly url: string | null;
  readonly failed: boolean;
}

const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[role='slider'],[contenteditable='true']";

function presetDotAlignment(preset: WatermarkPreset): CSSProperties {
  let alignItems: CSSProperties["alignItems"] = "center";
  if (preset.yPermille <= 40) alignItems = "start";
  else if (preset.yPermille >= 960) alignItems = "end";

  let justifyItems: CSSProperties["justifyItems"] = "center";
  if (preset.xPermille <= 40) justifyItems = "start";
  else if (preset.xPermille >= 960) justifyItems = "end";

  return { alignItems, justifyItems };
}

interface WatermarkSliderRowProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly testID: string;
  readonly disabled: boolean;
  readonly onChange: (nextValue: number) => void;
}

function WatermarkSliderRow({
  label,
  value,
  min,
  max,
  testID,
  disabled,
  onChange,
}: WatermarkSliderRowProps): React.JSX.Element {
  return (
    <div className="video-mux-slider-row">
      <span className="video-mux-slider-label">{label}</span>
      <Slider
        min={min}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        className="video-mux-slider-root"
        onValueChange={(nextValue) => {
          const val = Array.isArray(nextValue) ? nextValue[0] : nextValue;
          if (typeof val === "number") {
            onChange(val);
          }
        }}
      >
        <SliderControl className="video-mux-slider-control">
          <SliderTrack className="video-mux-slider-track">
            <SliderIndicator />
            <SliderThumb data-testid={testID} aria-label={label} />
          </SliderTrack>
        </SliderControl>
      </Slider>
      <span data-testid={`${testID}-value`} className="video-mux-slider-value">
        {`${value}%`}
      </span>
    </div>
  );
}

export function VideoOverlayWatermarkModal({
  open,
  projectID,
  sourceAssetID,
  sourceURL,
  sourceName,
  videoDurationMs: initialVideoDurationMs,
  sourceWidth,
  sourceHeight,
  onClose,
  onSubmit,
}: VideoOverlayWatermarkModalProps): React.JSX.Element {
  const { messages } = useLocale();

  const [sessionID, setSessionID] = useState(0);
  const [view, setView] = useState<ModalView>("main");
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [videoDurationMs, setVideoDurationMs] = useState(() =>
    normalizeDurationMs(initialVideoDurationMs),
  );
  const [decodedVideoSize, setDecodedVideoSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [probedVideoSize, setProbedVideoSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  });
  const [playheadSec, setPlayheadSec] = useState(0);
  const [paused, setPaused] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);

  const [selectedImage, setSelectedImage] = useState<SelectedWatermarkImage | null>(null);
  const [scalePct, setScalePct] = useState(WATERMARK_SCALE_DEFAULT);
  const [opacityPct, setOpacityPct] = useState(WATERMARK_OPACITY_DEFAULT);
  const [posXPermille, setPosXPermille] = useState(WATERMARK_DEFAULT_POS_X_PERMILLE);
  const [posYPermille, setPosYPermille] = useState(WATERMARK_DEFAULT_POS_Y_PERMILLE);
  const [posXInput, setPosXInput] = useState(() =>
    formatPermilleAsPercent(WATERMARK_DEFAULT_POS_X_PERMILLE),
  );
  const [posYInput, setPosYInput] = useState(() =>
    formatPermilleAsPercent(WATERMARK_DEFAULT_POS_Y_PERMILLE),
  );
  const [staticGif, setStaticGif] = useState<StaticGifState | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveOverlayDrag | null>(null);
  const posXRef = useRef(WATERMARK_DEFAULT_POS_X_PERMILLE);
  const posYRef = useRef(WATERMARK_DEFAULT_POS_Y_PERMILLE);
  const suppressStageClickRef = useRef(false);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  posXRef.current = posXPermille;
  posYRef.current = posYPermille;

  useManagedMediaElement(sourceURL, open, videoEl);
  useEffect(
    () => (open && sourceURL ? registerMediaConsumer(sourceURL) : undefined),
    [open, sourceURL],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    setSessionID(sessionRef.current);
    dragRef.current = null;
    suppressStageClickRef.current = false;
    submittingRef.current = false;
    const defaults = createDefaultWatermarkParams();
    setView("main");
    setVideoDurationMs(normalizeDurationMs(initialVideoDurationMs));
    setDecodedVideoSize({ width: 0, height: 0 });
    setProbedVideoSize({ width: 0, height: 0 });
    setPlayheadSec(0);
    setPaused(true);
    setVideoError(null);
    setSelectedImage(null);
    setScalePct(defaults.scalePct);
    setOpacityPct(defaults.opacityPct);
    posXRef.current = defaults.positionXPermille;
    posYRef.current = defaults.positionYPermille;
    setPosXPermille(defaults.positionXPermille);
    setPosYPermille(defaults.positionYPermille);
    setPosXInput(formatPermilleAsPercent(defaults.positionXPermille));
    setPosYInput(formatPermilleAsPercent(defaults.positionYPermille));
    setStaticGif(null);
    setIsDragging(false);
    setSubmitError(null);
    setSubmitting(false);
  }, [initialVideoDurationMs, open, projectID, sourceAssetID, sourceURL]);

  // WebKitGTK/GStreamer reports coded videoWidth/videoHeight instead of SAR-adjusted display dimensions;
  // without probing FFprobe square-pixel size, non-square SAR previews stretch the video frame and misalign
  // the watermark overlay relative to FFmpeg burn-in.
  // Guarded by tests/videoOverlayWatermarkModal.test.tsx and scripts/e2e/video_watermark_flow.py.
  useEffect(() => {
    if (!open || !projectID || !sourceAssetID) return undefined;
    const requestSession = sessionRef.current;
    let cancelled = false;
    void api.mediaJobs
      .probeVideoAudio(projectID, sourceAssetID)
      .then((result) => {
        if (cancelled || !mountedRef.current || sessionRef.current !== requestSession) return;
        const width = result.display_width ?? 0;
        const height = result.display_height ?? 0;
        if (width > 0 && height > 0) {
          setProbedVideoSize({ width, height });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, projectID, sourceAssetID]);

  useEffect(() => {
    if (!open || view !== "main") return undefined;
    const stage = stageRef.current;
    if (!stage) return undefined;
    const updateSize = () => {
      const rect = stage.getBoundingClientRect();
      setStageSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateSize);
      return () => window.removeEventListener("resize", updateSize);
    }
    const observer = new ResizeObserver(updateSize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [open, view]);

  const selectedMediaURL = selectedImage?.mediaURL ?? "";
  const isGif = (selectedImage?.mimeType ?? "").trim().toLowerCase() === "image/gif";
  const { state: corsState, retry: retryWatermarkImage } = useCorsStageImage({
    open: open && Boolean(selectedMediaURL),
    sourceURL: selectedMediaURL,
  });

  // Extract frame 0 onto an offscreen canvas for GIFs so preview matches FFmpeg trim=end_frame=1
  useEffect(() => {
    if (!open || !isGif || !selectedMediaURL || corsState.status !== "ready") {
      setStaticGif(null);
      return undefined;
    }
    let cancelled = false;
    let extractedURL: string | null = null;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = corsState.naturalWidth;
      canvas.height = corsState.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) {
        setStaticGif({ sourceURL: selectedMediaURL, url: null, failed: true });
        return undefined;
      }
      context.drawImage(corsState.image, 0, 0, corsState.naturalWidth, corsState.naturalHeight);
      canvas.toBlob((blob) => {
        if (cancelled) return;
        if (!blob || blob.size === 0) {
          setStaticGif({ sourceURL: selectedMediaURL, url: null, failed: true });
          return;
        }
        extractedURL = URL.createObjectURL(blob);
        setStaticGif({ sourceURL: selectedMediaURL, url: extractedURL, failed: false });
      }, "image/png");
    } catch {
      if (!cancelled) {
        setStaticGif({ sourceURL: selectedMediaURL, url: null, failed: true });
      }
    }
    return () => {
      cancelled = true;
      if (extractedURL) {
        URL.revokeObjectURL(extractedURL);
        extractedURL = null;
      }
    };
  }, [corsState, isGif, open, selectedMediaURL]);

  const previewImageURL = useMemo(() => {
    if (!selectedImage || corsState.status !== "ready") return null;
    if (isGif) {
      return staticGif?.sourceURL === selectedMediaURL && !staticGif.failed ? staticGif.url : null;
    }
    return corsState.objectURL;
  }, [corsState, isGif, selectedImage, selectedMediaURL, staticGif]);

  const previewImageError =
    Boolean(selectedImage) &&
    (corsState.status === "error" ||
      (isGif && staticGif?.sourceURL === selectedMediaURL && staticGif.failed));
  const previewImageLoading =
    Boolean(selectedImage) && !previewImageError && previewImageURL === null;

  let displayVideoWidth = sourceWidth;
  if (probedVideoSize.width > 0) displayVideoWidth = probedVideoSize.width;
  else if (decodedVideoSize.width > 0) displayVideoWidth = decodedVideoSize.width;

  let displayVideoHeight = sourceHeight;
  if (probedVideoSize.height > 0) displayVideoHeight = probedVideoSize.height;
  else if (decodedVideoSize.height > 0) displayVideoHeight = decodedVideoSize.height;
  const watermarkWidth =
    corsState.status === "ready" ? corsState.naturalWidth : (selectedImage?.width ?? 0);
  const watermarkHeight =
    corsState.status === "ready" ? corsState.naturalHeight : (selectedImage?.height ?? 0);

  const videoRect = useMemo(
    () =>
      computeVideoContentRect(
        stageSize.width,
        stageSize.height,
        displayVideoWidth,
        displayVideoHeight,
      ),
    [displayVideoHeight, displayVideoWidth, stageSize.height, stageSize.width],
  );

  const watermarkRect = useMemo(() => {
    if (!selectedImage) return null;
    return computeWatermarkRect({
      videoW: displayVideoWidth,
      videoH: displayVideoHeight,
      watermarkW: watermarkWidth,
      watermarkH: watermarkHeight,
      scalePct,
      posXPermille,
      posYPermille,
    });
  }, [
    displayVideoHeight,
    displayVideoWidth,
    posXPermille,
    posYPermille,
    scalePct,
    selectedImage,
    watermarkHeight,
    watermarkWidth,
  ]);

  const activePreset = findMatchingWatermarkPreset(posXPermille, posYPermille);
  const validation = useMemo(
    () =>
      validateVideoWatermarkForm({
        videoDurationMs,
        hasSelectedImage: selectedImage !== null,
        watermarkMime: selectedImage?.mimeType ?? "",
        watermarkWidth,
        watermarkHeight,
        scalePct,
        opacityPct,
        posXInput,
        posYInput,
      }),
    [
      opacityPct,
      posXInput,
      posYInput,
      scalePct,
      selectedImage,
      videoDurationMs,
      watermarkHeight,
      watermarkWidth,
    ],
  );

  const syncPosition = useCallback((nextXPermille: number, nextYPermille: number) => {
    posXRef.current = nextXPermille;
    posYRef.current = nextYPermille;
    setPosXPermille(nextXPermille);
    setPosYPermille(nextYPermille);
    setPosXInput(formatPermilleAsPercent(nextXPermille));
    setPosYInput(formatPermilleAsPercent(nextYPermille));
    setSubmitError(null);
  }, []);

  const pausePlayback = useCallback(() => {
    if (videoEl && !videoEl.paused) {
      videoEl.pause();
    }
    setPaused(true);
  }, [videoEl]);

  const togglePlayback = useCallback(() => {
    if (!videoEl || videoDurationMs <= 0) return;
    if (!videoEl.paused) {
      videoEl.pause();
      setPaused(true);
      return;
    }
    setPaused(false);
    const playResult = videoEl.play();
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        setPaused(true);
      });
    }
  }, [videoDurationMs, videoEl]);

  const handleVideoMetadata = useCallback(() => {
    if (!videoEl) return;
    if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      setDecodedVideoSize({ width: videoEl.videoWidth, height: videoEl.videoHeight });
    }
    if (normalizeDurationMs(initialVideoDurationMs) <= 0 && Number.isFinite(videoEl.duration)) {
      const probed = normalizeDurationMs(videoEl.duration * 1000);
      if (probed > 0) {
        setVideoDurationMs(probed);
      }
    }
  }, [initialVideoDurationMs, videoEl]);

  const handleSeek = useCallback(
    (seconds: number) => {
      const maxSec = videoDurationMs / 1000;
      const clamped = Math.min(Math.max(0, maxSec), Math.max(0, seconds));
      setPlayheadSec(clamped);
      if (videoEl) {
        videoEl.currentTime = clamped;
      }
    },
    [videoDurationMs, videoEl],
  );

  const handleStagePointerDown = useCallback(() => {
    // A new blank-stage press always starts a fresh click cycle even if a prior drag ended without emitting click
    suppressStageClickRef.current = false;
  }, []);

  const handleStageClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressStageClickRef.current) {
        suppressStageClickRef.current = false;
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest("[data-testid='video-watermark-overlay']")
      ) {
        return;
      }
      togglePlayback();
    },
    [togglePlayback],
  );

  const handleOverlayPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || submitting || !videoRect || !watermarkRect) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      dragRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPosXPermille: posXRef.current,
        startPosYPermille: posYRef.current,
        moved: false,
      };
      setIsDragging(true);
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [submitting, videoRect, watermarkRect],
  );

  const handleOverlayPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const stageRect = stageRef.current?.getBoundingClientRect();
      const effectiveContent =
        stageRect && stageRect.width > 0 && stageRect.height > 0
          ? computeVideoContentRect(
              stageRect.width,
              stageRect.height,
              displayVideoWidth,
              displayVideoHeight,
            )
          : videoRect;
      if (!effectiveContent || !watermarkRect) return;
      active.moved = true;
      const next = applyDragDeltaToPermille({
        startPosXPermille: active.startPosXPermille,
        startPosYPermille: active.startPosYPermille,
        deltaX: event.clientX - active.startClientX,
        deltaY: event.clientY - active.startClientY,
        contentWidth: effectiveContent.width,
        contentHeight: effectiveContent.height,
        widthPct: watermarkRect.widthPct,
        heightPct: watermarkRect.heightPct,
      });
      syncPosition(next.positionXPermille, next.positionYPermille);
    },
    [displayVideoHeight, displayVideoWidth, syncPosition, videoRect, watermarkRect],
  );

  const endOverlayDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setIsDragging(false);
    tryReleasePointer(event.currentTarget, event.pointerId);
    if (active.moved) {
      suppressStageClickRef.current = true;
    }
  }, []);

  const handleOverlayKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (submitting) return;
      const next = nudgeWatermarkPermille(
        posXRef.current,
        posYRef.current,
        event.key,
        event.shiftKey,
      );
      if (!next) return;
      event.preventDefault();
      event.stopPropagation();
      syncPosition(next.positionXPermille, next.positionYPermille);
    },
    [submitting, syncPosition],
  );

  const handleOpenPicker = () => {
    pausePlayback();
    setSubmitError(null);
    setView("picker");
  };

  const handleReturnFromPicker = useCallback(() => {
    setView("main");
    requestAnimationFrame(() => stageRef.current?.focus({ preventScroll: true }));
  }, []);

  const handleSelectImage = useCallback(
    (image: SelectedWatermarkImage) => {
      setSelectedImage(image);
      setSubmitError(null);
      handleReturnFromPicker();
    },
    [handleReturnFromPicker],
  );

  const handleReset = () => {
    const defaults = createDefaultWatermarkParams();
    setScalePct(defaults.scalePct);
    setOpacityPct(defaults.opacityPct);
    syncPosition(defaults.positionXPermille, defaults.positionYPermille);
  };

  const handlePosInputChange = (axis: "x" | "y", value: string) => {
    setSubmitError(null);
    if (axis === "x") {
      setPosXInput(value);
      const parsed = parsePositionPercentInput(value);
      if (parsed !== null) {
        posXRef.current = parsed;
        setPosXPermille(parsed);
      }
    } else {
      setPosYInput(value);
      const parsed = parsePositionPercentInput(value);
      if (parsed !== null) {
        posYRef.current = parsed;
        setPosYPermille(parsed);
      }
    }
  };

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (view !== "main") return;
      if (event.code !== "Space" && event.key !== " ") return;
      const target = event.target;
      if (target instanceof Element && target.closest(SPACE_TOGGLE_BLOCKED_SELECTOR)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [togglePlayback, view],
  );

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || !selectedImage || previewImageLoading || previewImageError) return;
    if (submittingRef.current) return;
    const requestSession = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    pausePlayback();
    try {
      await onSubmit({
        imageSource: selectedImage.source,
        scalePct,
        opacityPct,
        positionXPermille: validation.positionXPermille,
        positionYPermille: validation.positionYPermille,
      });
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== requestSession) return;
      setSubmitError(formatVideoWatermarkError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === requestSession) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    onSubmit,
    opacityPct,
    pausePlayback,
    previewImageError,
    previewImageLoading,
    scalePct,
    selectedImage,
    validation,
  ]);

  const sourceTooShort = videoDurationMs > 0 && videoDurationMs < MIN_VIDEO_WATERMARK_DURATION_MS;
  const selectedDims =
    watermarkWidth > 0 && watermarkHeight > 0
      ? formatDimensions(watermarkWidth, watermarkHeight)
      : "";

  let stageStatusBanner: React.JSX.Element | null = null;
  if (videoError) {
    stageStatusBanner = (
      <div role="alert" className="video-trim-stage-error">
        <CircleAlert size={16} aria-hidden="true" />
        <span>{videoError}</span>
      </div>
    );
  } else if (previewImageError) {
    stageStatusBanner = (
      <div role="alert" className="video-trim-stage-error">
        <CircleAlert size={16} aria-hidden="true" />
        <span>{messages.videoWatermarkImageLoadFailed()}</span>
        <button
          type="button"
          className="video-mux-inline-retry"
          onClick={(event) => {
            event.stopPropagation();
            retryWatermarkImage();
          }}
        >
          <RotateCcw size={11} aria-hidden="true" />
          <span>{messages.sharedActionRetry()}</span>
        </button>
      </div>
    );
  } else if (previewImageLoading) {
    stageStatusBanner = (
      <div className="video-trim-stage-error">
        <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
      </div>
    );
  }

  let selectedThumbContent: React.JSX.Element = <ImageIcon size={15} aria-hidden="true" />;
  const thumbSrc = previewImageURL ?? selectedImage?.thumbnailURL ?? selectedImage?.mediaURL;
  if (thumbSrc) {
    selectedThumbContent = (
      <img src={thumbSrc} alt="" className="size-full object-contain" draggable={false} />
    );
  }

  let inlineValidationMessage: string | null = null;
  if (!sourceTooShort && !validation.valid) {
    switch (validation.reason) {
      case "no_image":
        inlineValidationMessage = null;
        break;
      case "unsupported_mime":
        inlineValidationMessage = messages.videoWatermarkUnsupportedMime();
        break;
      case "invalid_position":
        inlineValidationMessage = messages.videoWatermarkInvalidPosition();
        break;
      case "invalid_image_dimensions":
      case "invalid_scale":
      case "invalid_opacity":
        inlineValidationMessage = messages.errVideoWatermarkInvalidParams();
        break;
      case "source_too_short":
        inlineValidationMessage = messages.videoWatermarkSourceTooShort();
        break;
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <DialogContent
        size="stage"
        className="image-editor-dialog"
        data-testid="video-watermark-modal"
        disableEscapeDismiss={submitting}
        onEscapeDismiss={() => {
          if (view === "picker") {
            handleReturnFromPicker();
          } else if (!submitting) {
            onClose();
          }
        }}
        initialFocus={stageRef}
        onKeyDownCapture={(event) => {
          if (!shouldIsolateOverlayUndo(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="image-editor-header">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
              {messages.videoWatermarkTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.sharedActionClose()}
            disabled={submitting}
            onClick={() => {
              if (!submitting) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="video-mux-view-host">
          <div
            data-testid="video-watermark-main"
            hidden={view === "picker"}
            className="video-mux-view video-mux-view--main"
          >
            <div
              ref={stageRef}
              tabIndex={-1}
              data-testid="video-watermark-stage"
              data-media-focus="inner"
              className="video-watermark-stage"
              onPointerDown={handleStagePointerDown}
              onClick={handleStageClick}
            >
              <video
                ref={setVideoEl}
                data-testid="video-watermark-video"
                className="video-trim-video"
                style={
                  videoRect
                    ? {
                        position: "absolute",
                        left: `${videoRect.left}px`,
                        top: `${videoRect.top}px`,
                        width: `${videoRect.width}px`,
                        height: `${videoRect.height}px`,
                        maxWidth: "none",
                        maxHeight: "none",
                        objectFit: "fill",
                      }
                    : undefined
                }
                aria-label={messages.videoWatermarkVideoAriaLabel()}
                playsInline
                preload="metadata"
                onLoadedMetadata={handleVideoMetadata}
                onDurationChange={handleVideoMetadata}
                onPlay={() => setPaused(false)}
                onPause={() => setPaused(true)}
                onTimeUpdate={(event) => setPlayheadSec(event.currentTarget.currentTime)}
                onEnded={() => setPaused(true)}
                onError={() => setVideoError(messages.videoWatermarkVideoLoadFailed())}
              />

              {videoRect && watermarkRect && previewImageURL ? (
                <div
                  data-testid="video-watermark-content-box"
                  className="video-watermark-content-box"
                  style={{
                    left: `${videoRect.left}px`,
                    top: `${videoRect.top}px`,
                    width: `${videoRect.width}px`,
                    height: `${videoRect.height}px`,
                  }}
                >
                  <div
                    role="application"
                    tabIndex={submitting ? -1 : 0}
                    data-testid="video-watermark-overlay"
                    data-media-focus="outer"
                    aria-label={messages.videoWatermarkOverlayAriaLabel()}
                    className={cn("video-watermark-overlay", isDragging && "is-dragging")}
                    style={{
                      left: `${watermarkRect.leftPct}%`,
                      top: `${watermarkRect.topPct}%`,
                      width: `${watermarkRect.widthPct}%`,
                      height: `${watermarkRect.heightPct}%`,
                      opacity: opacityPct / 100,
                    }}
                    onPointerDown={handleOverlayPointerDown}
                    onPointerMove={handleOverlayPointerMove}
                    onPointerUp={endOverlayDrag}
                    onPointerCancel={endOverlayDrag}
                    onLostPointerCapture={endOverlayDrag}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      suppressStageClickRef.current = false;
                    }}
                    onKeyDown={handleOverlayKeyDown}
                  >
                    <img
                      src={previewImageURL}
                      alt=""
                      draggable={false}
                      className="pointer-events-none size-full object-fill select-none"
                    />
                  </div>
                </div>
              ) : null}

              {stageStatusBanner}
            </div>

            <div className="video-watermark-deck">
              <div className="video-trim-transport">
                <button
                  type="button"
                  data-testid="video-watermark-play-toggle"
                  className="video-trim-play-btn"
                  aria-label={
                    paused ? messages.videoWatermarkPlay() : messages.videoWatermarkPause()
                  }
                  disabled={videoDurationMs <= 0}
                  onClick={togglePlayback}
                >
                  {paused ? (
                    <Play size={15} variant="fill" aria-hidden="true" />
                  ) : (
                    <Pause size={15} variant="fill" aria-hidden="true" />
                  )}
                </button>
                <MediaScrubber
                  testID="video-watermark-scrubber"
                  label={messages.videoWatermarkScrubberLabel()}
                  value={playheadSec}
                  max={videoDurationMs / 1000}
                  showTime
                  onSeek={handleSeek}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="video-watermark-reset"
                  disabled={submitting}
                  onClick={handleReset}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>{messages.videoWatermarkReset()}</span>
                </Button>
              </div>

              <div className="video-watermark-controls-grid">
                <div className="video-mux-control-block">
                  <span className="video-trim-field-label">
                    {messages.videoWatermarkSectionLabel()}
                  </span>
                  <div className="video-watermark-image-selector">
                    <span className="video-watermark-thumb image-editor-checkerboard">
                      {selectedThumbContent}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        data-testid="video-watermark-selected-name"
                        className={cn(
                          "truncate text-[13px] font-medium",
                          selectedImage ? "text-ink-primary" : "text-ink-muted",
                        )}
                      >
                        {selectedImage ? selectedImage.name : messages.videoWatermarkUnselected()}
                      </div>
                      {selectedDims ? (
                        <div className="font-mono text-[11px] text-ink-secondary tabular-nums">
                          {selectedDims}
                        </div>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid="video-watermark-choose-image"
                      disabled={submitting}
                      onClick={handleOpenPicker}
                    >
                      {selectedImage
                        ? messages.videoWatermarkChangeImage()
                        : messages.videoWatermarkChooseImage()}
                    </Button>
                  </div>
                </div>

                <div className="video-watermark-sliders-col">
                  <div className="video-mux-sliders">
                    <WatermarkSliderRow
                      label={messages.videoWatermarkScaleLabel()}
                      value={scalePct}
                      min={WATERMARK_SCALE_MIN}
                      max={WATERMARK_SCALE_MAX}
                      testID="video-watermark-scale"
                      disabled={submitting}
                      onChange={(val) => {
                        setScalePct(clampWatermarkScalePct(val));
                        setSubmitError(null);
                      }}
                    />
                    <WatermarkSliderRow
                      label={messages.videoWatermarkOpacityLabel()}
                      value={opacityPct}
                      min={WATERMARK_OPACITY_MIN}
                      max={WATERMARK_OPACITY_MAX}
                      testID="video-watermark-opacity"
                      disabled={submitting}
                      onChange={(val) => {
                        setOpacityPct(clampWatermarkOpacityPct(val));
                        setSubmitError(null);
                      }}
                    />
                  </div>
                </div>

                <div className="video-mux-control-block video-mux-control-block--wide">
                  <span className="video-trim-field-label">
                    {messages.videoWatermarkPositionLabel()}
                  </span>
                  <div className="video-watermark-position-row">
                    <div
                      className="video-watermark-grid"
                      role="group"
                      aria-label={messages.videoWatermarkGridAriaLabel()}
                    >
                      {WATERMARK_PRESETS.map((preset) => {
                        const isActive = activePreset === preset.key;
                        const label = watermarkPresetLabel(preset.key);
                        return (
                          <button
                            key={preset.key}
                            type="button"
                            data-testid={`video-watermark-preset-${preset.key}`}
                            className={cn("video-watermark-grid-btn", isActive && "is-active")}
                            style={presetDotAlignment(preset)}
                            aria-label={label}
                            title={label}
                            aria-pressed={isActive}
                            disabled={submitting}
                            onClick={() => syncPosition(preset.xPermille, preset.yPermille)}
                          >
                            <span className="video-watermark-grid-dot" aria-hidden="true" />
                          </button>
                        );
                      })}
                    </div>

                    <div className="video-watermark-xy-group">
                      <label className="video-watermark-xy-field">
                        <span className="video-trim-field-label">
                          {messages.videoWatermarkPosXLabel()}
                        </span>
                        <InputWell
                          radius="sm"
                          size="sm"
                          data-testid="video-watermark-pos-x"
                          aria-label={messages.videoWatermarkPosXLabel()}
                          className="video-watermark-xy-input"
                          disabled={submitting || sourceTooShort}
                          value={posXInput}
                          onChange={(event) => handlePosInputChange("x", event.target.value)}
                        />
                      </label>
                      <label className="video-watermark-xy-field">
                        <span className="video-trim-field-label">
                          {messages.videoWatermarkPosYLabel()}
                        </span>
                        <InputWell
                          radius="sm"
                          size="sm"
                          data-testid="video-watermark-pos-y"
                          aria-label={messages.videoWatermarkPosYLabel()}
                          className="video-watermark-xy-input"
                          disabled={submitting || sourceTooShort}
                          value={posYInput}
                          onChange={(event) => handlePosInputChange("y", event.target.value)}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <VideoWatermarkImagePickerView
            active={view === "picker"}
            modalOpen={open}
            projectID={projectID}
            sessionID={sessionID}
            onBack={handleReturnFromPicker}
            onSelect={handleSelectImage}
          />
        </div>

        {view === "main" && sourceTooShort ? (
          <div
            role="alert"
            data-testid="video-watermark-short-notice"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.videoWatermarkSourceTooShort()}</span>
          </div>
        ) : null}

        {view === "main" && inlineValidationMessage ? (
          <div
            role="alert"
            data-testid="video-watermark-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineValidationMessage}</span>
          </div>
        ) : null}

        {view === "main" && submitError ? (
          <div
            role="alert"
            data-testid="video-watermark-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        {view === "main" ? (
          <footer className="image-editor-footer">
            {!sourceTooShort && selectedImage === null ? (
              <span className="video-trim-hint">
                {messages.videoWatermarkSelectImageRequired()}
              </span>
            ) : (
              <span />
            )}
            <div className="image-editor-actions">
              <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
                {messages.sharedActionCancel()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="video-watermark-confirm"
                disabled={
                  !validation.valid || submitting || previewImageLoading || previewImageError
                }
                aria-busy={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting ? (
                  <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                ) : null}
                <span>{messages.videoWatermarkConfirm()}</span>
              </Button>
            </div>
          </footer>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
