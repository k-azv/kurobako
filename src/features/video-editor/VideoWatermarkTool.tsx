import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  InspectorSection,
  InspectorSliderRow,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import { MEDIA_EDITOR_RULER_STOPS } from "@/components/shared/MediaEditorShell";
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
  type WatermarkPreset,
} from "@/components/shared/videoWatermark";
import { Button } from "@/components/ui/button";
import { CircleAlert, ImageIcon, LoaderCircle, RotateCcw } from "@/components/ui/icons";
import { formatDimensions, formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { blocksMediaEditorSpaceShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { InPlaceMediaPicker, type SelectedInPlaceImage } from "./InPlaceMediaPicker";
import { computeContainedMediaRect } from "./videoContentRect";
import type { VideoEditorToolProps } from "./videoEditorTools";
import { buildContainedVideoStyle, resolveInitialVideoDurationMs } from "./videoWorkbenchHost";
import {
  clampPlayheadMs,
  formatTrimTimecode,
  normalizeDurationMs,
  pointerMsFromTrack,
} from "./videoTrimModel";
import {
  applyDragDeltaToPermille,
  clampWatermarkOpacityPct,
  clampWatermarkScalePct,
  computeWatermarkRect,
  createDefaultWatermarkParams,
  nudgeWatermarkPermille,
  parsePositionPercentInput,
  validateVideoWatermarkForm,
} from "./videoWatermarkModel";

interface ActiveOverlayDrag {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly startPosXPermille: number;
  readonly startPosYPermille: number;
  moved: boolean;
}

interface MediaSize {
  readonly width: number;
  readonly height: number;
}

const ZERO_SIZE: MediaSize = { width: 0, height: 0 };

interface StaticGifState {
  readonly sourceURL: string;
  readonly url: string | null;
  readonly failed: boolean;
}

function parseWholeNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

function presetDotAlignment(preset: WatermarkPreset): CSSProperties {
  let alignItems: CSSProperties["alignItems"] = "center";
  if (preset.yPermille <= 40) alignItems = "start";
  else if (preset.yPermille >= 960) alignItems = "end";

  let justifyItems: CSSProperties["justifyItems"] = "center";
  if (preset.xPermille <= 40) justifyItems = "start";
  else if (preset.xPermille >= 960) justifyItems = "end";

  return { alignItems, justifyItems };
}

export function VideoWatermarkTool({
  projectID,
  sourceNodeID,
  sourceAssetID,
  media,
  host,
  onRequestClose,
  onSubmit,
  onSubmittingChange,
  onToolHandleChange,
}: VideoEditorToolProps): React.JSX.Element {
  const { messages } = useLocale();
  const {
    videoEl,
    stageEl,
    stageSize,
    remeasureStageSize,
    slots,
    syncChrome,
    syncHandlers,
    videoLoadFailed,
    videoProbe,
    ensureVideoProbe,
  } = host;
  const sourceURL = media.media_url;
  const initialVideoDurationMs = normalizeDurationMs(media.duration_ms);
  const pickerSessionKey = `${projectID}:${sourceNodeID}:${sourceAssetID}:${sourceURL}:${media.duration_ms}`;
  const defaultPosXText = formatPermilleAsPercent(WATERMARK_DEFAULT_POS_X_PERMILLE);
  const defaultPosYText = formatPermilleAsPercent(WATERMARK_DEFAULT_POS_Y_PERMILLE);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [videoDurationMs, setVideoDurationMs] = useState(() =>
    resolveInitialVideoDurationMs(initialVideoDurationMs, videoEl, normalizeDurationMs),
  );
  const [decodedVideoSize, setDecodedVideoSize] = useState<MediaSize>(() =>
    videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0
      ? { width: videoEl.videoWidth, height: videoEl.videoHeight }
      : ZERO_SIZE,
  );
  const [playheadMs, setPlayheadMs] = useState(() =>
    clampPlayheadMs((videoEl?.currentTime ?? 0) * 1000, videoDurationMs),
  );
  const [paused, setPaused] = useState(true);
  const [loop, setLoop] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(() =>
    videoLoadFailed ? messages.videoWatermarkVideoLoadFailed() : null,
  );

  const [selectedImage, setSelectedImage] = useState<SelectedInPlaceImage | null>(null);
  const [scalePct, setScalePct] = useState(WATERMARK_SCALE_DEFAULT);
  const [scaleInput, setScaleInput] = useState(() => String(WATERMARK_SCALE_DEFAULT));
  const [opacityPct, setOpacityPct] = useState(WATERMARK_OPACITY_DEFAULT);
  const [opacityInput, setOpacityInput] = useState(() => String(WATERMARK_OPACITY_DEFAULT));
  const [posXPermille, setPosXPermille] = useState(WATERMARK_DEFAULT_POS_X_PERMILLE);
  const [posYPermille, setPosYPermille] = useState(WATERMARK_DEFAULT_POS_Y_PERMILLE);
  const [posXInput, setPosXInput] = useState(defaultPosXText);
  const [posYInput, setPosYInput] = useState(defaultPosYText);
  const [staticGif, setStaticGif] = useState<StaticGifState | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveOverlayDrag | null>(null);
  const playheadDragRef = useRef<number | null>(null);
  const posXRef = useRef(WATERMARK_DEFAULT_POS_X_PERMILLE);
  const posYRef = useRef(WATERMARK_DEFAULT_POS_Y_PERMILLE);
  const durationMsRef = useRef(videoDurationMs);
  const playheadMsRef = useRef(playheadMs);
  const pausedRef = useRef(paused);
  const loopRef = useRef(loop);
  const pickerOpenRef = useRef(pickerOpen);
  const prevPickerOpenRef = useRef(false);
  const suppressStageClickRef = useRef(false);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  posXRef.current = posXPermille;
  posYRef.current = posYPermille;
  durationMsRef.current = videoDurationMs;
  playheadMsRef.current = playheadMs;
  pausedRef.current = paused;
  loopRef.current = loop;
  pickerOpenRef.current = pickerOpen;

  // WebKitGTK/GStreamer reports coded videoWidth/videoHeight instead of SAR-adjusted display dimensions;
  // without probing FFprobe square-pixel size, non-square SAR previews stretch the video frame and misalign
  // the watermark overlay relative to FFmpeg burn-in.
  // Guarded by tests/videoEditorMediaPickerTools.test.tsx and scripts/e2e/video_watermark_flow.py.
  const probedVideoSize = useMemo<MediaSize>(() => {
    if (videoProbe.status !== "ready") return ZERO_SIZE;
    const width = videoProbe.data.display_width ?? 0;
    const height = videoProbe.data.display_height ?? 0;
    return width > 0 && height > 0 ? { width, height } : ZERO_SIZE;
  }, [videoProbe]);

  useEffect(() => {
    mountedRef.current = true;
    ensureVideoProbe();
    return () => {
      mountedRef.current = false;
      onSubmittingChange(false);
    };
  }, [ensureVideoProbe, onSubmittingChange]);

  useEffect(() => {
    if (prevPickerOpenRef.current && !pickerOpen) {
      remeasureStageSize();
    }
    prevPickerOpenRef.current = pickerOpen;
  }, [pickerOpen, remeasureStageSize]);

  const selectedMediaURL = selectedImage?.mediaURL ?? "";
  const isGif = (selectedImage?.mimeType ?? "").trim().toLowerCase() === "image/gif";
  const { state: corsState, retry: retryWatermarkImage } = useCorsStageImage({
    open: Boolean(selectedMediaURL),
    sourceURL: selectedMediaURL,
  });

  // Extract frame 0 onto an offscreen canvas for GIFs so preview matches FFmpeg trim=end_frame=1
  useEffect(() => {
    if (!isGif || !selectedMediaURL || corsState.status !== "ready") {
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
  }, [corsState, isGif, selectedMediaURL]);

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

  let displayVideoWidth = media.width;
  if (probedVideoSize.width > 0) displayVideoWidth = probedVideoSize.width;
  else if (decodedVideoSize.width > 0) displayVideoWidth = decodedVideoSize.width;

  let displayVideoHeight = media.height;
  if (probedVideoSize.height > 0) displayVideoHeight = probedVideoSize.height;
  else if (decodedVideoSize.height > 0) displayVideoHeight = decodedVideoSize.height;

  const watermarkWidth =
    corsState.status === "ready" ? corsState.naturalWidth : (selectedImage?.width ?? 0);
  const watermarkHeight =
    corsState.status === "ready" ? corsState.naturalHeight : (selectedImage?.height ?? 0);

  const videoRect = useMemo(
    () =>
      computeContainedMediaRect(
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

  const transformDirty =
    scalePct !== WATERMARK_SCALE_DEFAULT ||
    scaleInput !== String(WATERMARK_SCALE_DEFAULT) ||
    posXPermille !== WATERMARK_DEFAULT_POS_X_PERMILLE ||
    posYPermille !== WATERMARK_DEFAULT_POS_Y_PERMILLE ||
    posXInput !== defaultPosXText ||
    posYInput !== defaultPosYText;
  const compositeDirty =
    opacityPct !== WATERMARK_OPACITY_DEFAULT || opacityInput !== String(WATERMARK_OPACITY_DEFAULT);
  const isDirty = selectedImage !== null || transformDirty || compositeDirty;

  const syncPosition = useCallback((nextXPermille: number, nextYPermille: number) => {
    posXRef.current = nextXPermille;
    posYRef.current = nextYPermille;
    setPosXPermille(nextXPermille);
    setPosYPermille(nextYPermille);
    setPosXInput(formatPermilleAsPercent(nextXPermille));
    setPosYInput(formatPermilleAsPercent(nextYPermille));
    setSubmitError(null);
  }, []);

  const seekVideo = useCallback(
    (nextMs: number) => {
      const clamped = clampPlayheadMs(nextMs, durationMsRef.current);
      setPlayheadMs(clamped);
      playheadMsRef.current = clamped;
      if (videoEl) {
        videoEl.currentTime = clamped / 1000;
      }
    },
    [videoEl],
  );

  const pausePlayback = useCallback(() => {
    if (videoEl && !videoEl.paused) {
      videoEl.pause();
    }
    setPaused(true);
    pausedRef.current = true;
  }, [videoEl]);

  const togglePlayback = useCallback(() => {
    if (!videoEl || durationMsRef.current <= 0) return;
    if (!videoEl.paused) {
      videoEl.pause();
      setPaused(true);
      pausedRef.current = true;
      return;
    }
    setPaused(false);
    pausedRef.current = false;
    const playResult = videoEl.play();
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        setPaused(true);
        pausedRef.current = true;
      });
    }
  }, [videoEl]);

  const handleVideoMetadata = useCallback(() => {
    if (!videoEl) return;
    if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      setDecodedVideoSize({ width: videoEl.videoWidth, height: videoEl.videoHeight });
    }
    if (initialVideoDurationMs <= 0 && Number.isFinite(videoEl.duration)) {
      const probed = normalizeDurationMs(videoEl.duration * 1000);
      if (probed > 0) {
        durationMsRef.current = probed;
        setVideoDurationMs(probed);
      }
    }
  }, [initialVideoDurationMs, videoEl]);

  const handleVideoEnded = useCallback(() => {
    if (!videoEl) return;
    if (loopRef.current && !pausedRef.current && durationMsRef.current > 0) {
      videoEl.currentTime = 0;
      setPlayheadMs(0);
      playheadMsRef.current = 0;
      const playResult = videoEl.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          if (!mountedRef.current) return;
          setPaused(true);
          pausedRef.current = true;
        });
      }
      return;
    }
    setPaused(true);
    pausedRef.current = true;
  }, [videoEl]);

  const handleStagePointerDown = useCallback(() => {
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
      const stageRect = stageEl?.getBoundingClientRect();
      const effectiveContent =
        stageRect && stageRect.width > 0 && stageRect.height > 0
          ? computeContainedMediaRect(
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
    [displayVideoHeight, displayVideoWidth, stageEl, syncPosition, videoRect, watermarkRect],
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

  const startPlayheadDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (submitting || durationMsRef.current <= 0 || event.button !== 0) return;
      event.preventDefault();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      playheadDragRef.current = event.pointerId;
      tryCapturePointer(event.currentTarget, event.pointerId);
      seekVideo(pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current));
    },
    [seekVideo, submitting],
  );

  const movePlayheadDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (playheadDragRef.current !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      seekVideo(pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current));
    },
    [seekVideo],
  );

  const endPlayheadDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (playheadDragRef.current !== event.pointerId) return;
    playheadDragRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePlayheadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (submitting || durationMsRef.current <= 0) return;
      const step = event.shiftKey ? 1000 : 100;
      let nextMs: number | null = null;
      if (event.key === "ArrowLeft") nextMs = playheadMsRef.current - step;
      else if (event.key === "ArrowRight") nextMs = playheadMsRef.current + step;
      else if (event.key === "Home") nextMs = 0;
      else if (event.key === "End") nextMs = durationMsRef.current;
      if (nextMs === null) return;
      event.preventDefault();
      event.stopPropagation();
      seekVideo(nextMs);
    },
    [seekVideo, submitting],
  );

  const handleOpenPicker = useCallback(() => {
    pausePlayback();
    setSubmitError(null);
    setPickerOpen(true);
  }, [pausePlayback]);

  const handleReturnFromPicker = useCallback(() => {
    setPickerOpen(false);
    requestAnimationFrame(() => stageEl?.focus({ preventScroll: true }));
  }, [stageEl]);

  const handleSelectImage = useCallback(
    (image: SelectedInPlaceImage) => {
      setSelectedImage(image);
      setSubmitError(null);
      handleReturnFromPicker();
    },
    [handleReturnFromPicker],
  );

  const handleResetTransform = useCallback(() => {
    const defaults = createDefaultWatermarkParams();
    setScalePct(defaults.scalePct);
    setScaleInput(String(defaults.scalePct));
    syncPosition(defaults.positionXPermille, defaults.positionYPermille);
  }, [syncPosition]);

  const handleResetComposite = useCallback(() => {
    const defaults = createDefaultWatermarkParams();
    setOpacityPct(defaults.opacityPct);
    setOpacityInput(String(defaults.opacityPct));
    setSubmitError(null);
  }, []);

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

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || !selectedImage || previewImageLoading || previewImageError) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setSubmitError(null);
    pausePlayback();
    try {
      await onSubmit({
        kind: "video_overlay_watermark",
        sourceNodeID,
        sourceAssetID,
        imageSource: selectedImage.source,
        scalePct,
        opacityPct,
        positionXPermille: validation.positionXPermille,
        positionYPermille: validation.positionYPermille,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setSubmitError(formatVideoWatermarkError(cause));
    } finally {
      if (mountedRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
        onSubmittingChange(false);
      }
    }
  }, [
    onSubmit,
    onSubmittingChange,
    opacityPct,
    pausePlayback,
    previewImageError,
    previewImageLoading,
    scalePct,
    selectedImage,
    sourceAssetID,
    sourceNodeID,
    validation,
  ]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (pickerOpenRef.current) return;
      if (event.key === "Home" && !blocksMediaEditorSpaceShortcut(event.target)) {
        if (durationMsRef.current <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        seekVideo(0);
        return;
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [seekVideo, togglePlayback],
  );

  const handleEscape = useCallback(() => {
    if (!pickerOpenRef.current) return false;
    handleReturnFromPicker();
    return true;
  }, [handleReturnFromPicker]);

  const canSubmit = !pickerOpen && validation.valid && !previewImageLoading && !previewImageError;

  useLayoutEffect(() => {
    onToolHandleChange({
      isDirty,
      canSubmit,
      commitLabel: messages.videoWatermarkConfirm(),
      submit: handleConfirm,
      onKeyDown: handleKeyDown,
      onEscape: handleEscape,
    });
    return () => onToolHandleChange(null);
  }, [
    canSubmit,
    handleConfirm,
    handleEscape,
    handleKeyDown,
    isDirty,
    messages,
    onToolHandleChange,
  ]);

  const sourceTooShort = videoDurationMs > 0 && videoDurationMs < MIN_VIDEO_WATERMARK_DURATION_MS;
  const playheadPct =
    videoDurationMs > 0
      ? Math.min(
          100,
          Math.max(0, (clampPlayheadMs(playheadMs, videoDurationMs) / videoDurationMs) * 100),
        )
      : 0;
  const playheadText = formatTrimTimecode(playheadMs);
  const durationText = formatTrimTimecode(videoDurationMs);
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

  const alerts = [
    sourceTooShort && {
      testID: "video-watermark-short-notice",
      kind: "is-warning",
      text: messages.videoWatermarkSourceTooShort(),
    },
    inlineValidationMessage && {
      testID: "video-watermark-validation-error",
      kind: "is-error",
      text: inlineValidationMessage,
    },
    submitError && {
      testID: "video-watermark-error",
      kind: "is-error",
      text: submitError,
    },
  ].filter(Boolean) as Array<{ testID: string; kind: string; text: string }>;

  let stageStatusBanner: React.JSX.Element | null = null;
  if (videoError || previewImageError) {
    stageStatusBanner = (
      <div role="alert" className="media-editor-stage-error">
        <CircleAlert size={16} aria-hidden="true" />
        <span>{videoError ?? messages.videoWatermarkImageLoadFailed()}</span>
        {!videoError ? (
          <button
            type="button"
            className="media-editor-inline-retry"
            onClick={(event) => {
              event.stopPropagation();
              retryWatermarkImage();
            }}
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>{messages.sharedActionRetry()}</span>
          </button>
        ) : null}
      </div>
    );
  } else if (previewImageLoading) {
    stageStatusBanner = (
      <div className="media-editor-stage-error">
        <LoaderCircle size={15} className="spin" aria-hidden="true" />
      </div>
    );
  }

  const selectedDims =
    watermarkWidth > 0 && watermarkHeight > 0
      ? formatDimensions(watermarkWidth, watermarkHeight)
      : "";
  const thumbSrc = previewImageURL ?? selectedImage?.thumbnailURL ?? selectedImage?.mediaURL;
  const selectedThumbContent: React.JSX.Element = thumbSrc ? (
    <img src={thumbSrc} alt="" className="size-full object-contain" draggable={false} />
  ) : (
    <ImageIcon size={13} aria-hidden="true" />
  );

  const handleJumpToStart = useCallback(() => seekVideo(0), [seekVideo]);
  const handleToggleLoop = useCallback(() => setLoop((current) => !current), []);
  const videoRectStyle = useMemo(() => buildContainedVideoStyle(videoRect), [videoRect]);

  useLayoutEffect(() => {
    syncHandlers(
      {
        onLoadedMetadata: handleVideoMetadata,
        onDurationChange: handleVideoMetadata,
        onPlay: () => {
          setPaused(false);
          pausedRef.current = false;
        },
        onPause: (event) => {
          // Trigger: browser emits pause(ended=true) right before ended at EOF.
          // Without this guard, pausedRef flips true and handleVideoEnded aborts loop replay.
          // Guarded by tests/videoEditorPlaybackTools.test.tsx natural-end loop cases.
          if (event.currentTarget.ended) return;
          setPaused(true);
          pausedRef.current = true;
        },
        onTimeUpdate: (event) => {
          const nextMs = clampPlayheadMs(
            event.currentTarget.currentTime * 1000,
            durationMsRef.current,
          );
          setPlayheadMs(nextMs);
          playheadMsRef.current = nextMs;
        },
        onEnded: handleVideoEnded,
        onError: () => setVideoError(messages.videoWatermarkVideoLoadFailed()),
      },
      { onPointerDown: handleStagePointerDown, onClick: handleStageClick },
    );
    syncChrome({
      viewerHeader: {
        durationText,
        durationAriaLabel: messages.videoTrimOutputDurationAria(),
        durationTestID: "video-watermark-output-duration",
        playheadText,
        playheadAriaLabel: messages.videoTrimPlayheadAria(),
        playheadTestID: "video-watermark-playhead-clock",
      },
      stage: {
        stageAriaHidden: pickerOpen,
        stageTestID: "video-watermark-stage",
        stageFlush: true,
        stageFocusMode: "inset",
        videoTestID: "video-watermark-video",
        videoAriaLabel: messages.videoWatermarkVideoAriaLabel(),
        videoOffscreen: false,
        videoStyle: videoRectStyle,
      },
      transport: {
        paused,
        disabled: videoDurationMs <= 0,
        loop,
        playLabel: messages.videoWatermarkPlay(),
        pauseLabel: messages.videoWatermarkPause(),
        homeTestID: "video-watermark-home",
        playTestID: "video-watermark-play-toggle",
        loopTestID: "video-watermark-loop-toggle",
        volumeTestID: "video-watermark-volume",
        onJumpToStart: handleJumpToStart,
        onTogglePlay: togglePlayback,
        onToggleLoop: handleToggleLoop,
      },
    });
  }, [
    durationText,
    handleJumpToStart,
    handleStageClick,
    handleStagePointerDown,
    handleToggleLoop,
    handleVideoEnded,
    handleVideoMetadata,
    loop,
    messages,
    paused,
    pickerOpen,
    playheadText,
    syncChrome,
    syncHandlers,
    togglePlayback,
    videoDurationMs,
    videoRectStyle,
  ]);

  return (
    <>
      {(videoRect && watermarkRect && previewImageURL) || stageStatusBanner
        ? createPortal(
            <>
              {videoRect && watermarkRect && previewImageURL ? (
                <div
                  data-testid="video-watermark-content-box"
                  className="media-editor-wm-content-box"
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
                    className={cn("media-editor-wm-overlay", isDragging && "is-dragging")}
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
            </>,
            slots.stageOverlay,
          )
        : null}

      {alerts.length > 0
        ? createPortal(
            <div className="media-editor-stage-alerts">
              {alerts.map((alert) => (
                <div
                  key={alert.testID}
                  role="alert"
                  data-testid={alert.testID}
                  className={cn("media-editor-banner", alert.kind)}
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span className="min-w-0 flex-1 break-words">{alert.text}</span>
                </div>
              ))}
            </div>,
            slots.alerts,
          )
        : null}

      {createPortal(
        <div className="media-editor-timeline-dock">
          <div className="media-editor-tl-grid">
            <div className="media-editor-tl-hdrs">
              <div className="media-editor-tl-tc-corner" data-testid="video-watermark-tl-clock">
                {playheadText}
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge is-wm">
                  <span className="media-editor-trk-code">V2</span>
                  <span>{messages.videoEditorTrackWatermark()}</span>
                </span>
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge">
                  <span className="media-editor-trk-code">V1</span>
                  <span>{messages.videoEditorTrackVideo()}</span>
                </span>
              </div>
            </div>

            <div className="media-editor-tl-tracks">
              <div className="media-editor-tl-ruler" aria-hidden="true">
                {MEDIA_EDITOR_RULER_STOPS.map((stop) => (
                  <span key={stop}>{formatFrameTimestampTenths(videoDurationMs * stop)}</span>
                ))}
              </div>

              <div
                ref={trackRef}
                data-testid="video-watermark-timeline"
                role="group"
                aria-label={messages.videoTrimTimelineAriaLabel()}
                className="media-editor-tl-lane-area"
                onPointerDown={startPlayheadDrag}
                onPointerMove={movePlayheadDrag}
                onPointerUp={endPlayheadDrag}
                onPointerCancel={endPlayheadDrag}
                onLostPointerCapture={endPlayheadDrag}
              >
                <div className="media-editor-tl-lane" aria-hidden="true">
                  {selectedImage ? (
                    <div data-testid="video-watermark-clip" className="media-editor-wm-clip">
                      <span className="min-w-0 truncate">{selectedImage.name}</span>
                      <span className="flex-none font-mono text-ink-secondary tabular-nums">
                        {durationText}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div className="media-editor-v-strip" />
                </div>

                <div
                  role="slider"
                  tabIndex={submitting || videoDurationMs <= 0 ? -1 : 0}
                  data-testid="video-watermark-playhead"
                  data-media-focus="outer"
                  aria-label={messages.videoTrimPlayhead()}
                  aria-valuemin={0}
                  aria-valuemax={videoDurationMs}
                  aria-valuenow={clampPlayheadMs(playheadMs, videoDurationMs)}
                  aria-valuetext={playheadText}
                  aria-disabled={submitting || videoDurationMs <= 0 || undefined}
                  className="media-editor-tl-playhead"
                  style={{ left: `${playheadPct}%` }}
                  onPointerDown={startPlayheadDrag}
                  onPointerMove={movePlayheadDrag}
                  onPointerUp={endPlayheadDrag}
                  onPointerCancel={endPlayheadDrag}
                  onLostPointerCapture={endPlayheadDrag}
                  onKeyDown={handlePlayheadKeyDown}
                />
              </div>
            </div>
          </div>
        </div>,
        slots.timeline,
      )}

      {createPortal(
        <MediaEditorInspector
          footer={
            <div className="media-editor-insp-foot-r">
              <Button
                variant="secondary"
                size="sm"
                data-testid="video-watermark-cancel"
                disabled={submitting}
                onClick={onRequestClose}
              >
                {messages.sharedActionCancel()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="video-watermark-confirm"
                disabled={!canSubmit || submitting}
                aria-busy={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
                <span>{messages.videoWatermarkConfirm()}</span>
              </Button>
            </div>
          }
        >
          <InspectorSection title={messages.videoWatermarkSectionLabel()}>
            <div className="media-editor-media-well">
              <span className="media-editor-media-well-main">
                <span className="media-editor-wm-thumb image-editor-checkerboard">
                  {selectedThumbContent}
                </span>
                <span
                  data-testid="video-watermark-selected-name"
                  className={cn(
                    "truncate text-[12px] font-medium",
                    selectedImage ? "text-ink-primary" : "text-ink-muted",
                  )}
                >
                  {selectedImage ? selectedImage.name : messages.videoWatermarkUnselected()}
                </span>
              </span>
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
            {selectedDims ? (
              <div className="media-editor-media-meta">
                <span>{selectedDims}</span>
              </div>
            ) : null}
          </InspectorSection>

          <InspectorSection
            title={messages.videoWatermarkTransformSection()}
            resetLabel={messages.videoWatermarkResetTransform()}
            resetTestID="video-watermark-reset-transform"
            resetDisabled={submitting || !transformDirty}
            onReset={handleResetTransform}
          >
            <InspectorSliderRow
              label={messages.videoWatermarkScaleLabel()}
              sliderAriaLabel={messages.videoWatermarkScaleLabel()}
              sliderTestID="video-watermark-scale"
              sliderValue={Number.isFinite(scalePct) ? scalePct : WATERMARK_SCALE_DEFAULT}
              sliderMin={WATERMARK_SCALE_MIN}
              sliderMax={WATERMARK_SCALE_MAX}
              sliderStep={1}
              inputValue={scaleInput}
              inputTestID="video-watermark-scale-input"
              unit="%"
              disabled={submitting}
              onSliderChange={(nextValue) => {
                const clamped = clampWatermarkScalePct(nextValue);
                setScalePct(clamped);
                setScaleInput(String(clamped));
                setSubmitError(null);
              }}
              onInputChange={(raw) => {
                setScaleInput(raw);
                setScalePct(parseWholeNumber(raw));
                setSubmitError(null);
              }}
            />

            <div className="media-editor-drow is-top">
              <span className="media-editor-dlbl is-top">
                {messages.videoWatermarkPositionLabel()}
              </span>
              <div className="media-editor-wm-pos-ctrl">
                <div
                  className="media-editor-g9"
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
                        className={cn("media-editor-g9-btn", isActive && "is-active")}
                        style={presetDotAlignment(preset)}
                        aria-label={label}
                        title={label}
                        aria-pressed={isActive}
                        disabled={submitting}
                        onClick={() => syncPosition(preset.xPermille, preset.yPermille)}
                      >
                        <span className="media-editor-g9-dot" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>

                <div className="media-editor-xy-stack">
                  {(["x", "y"] as const).map((axis) => {
                    const label =
                      axis === "x"
                        ? messages.videoWatermarkPosXLabel()
                        : messages.videoWatermarkPosYLabel();
                    return (
                      <label key={axis} className="media-editor-well media-editor-well--xy">
                        <span className="media-editor-well-prefix">{label}</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          data-testid={`video-watermark-pos-${axis}`}
                          aria-label={label}
                          disabled={submitting || sourceTooShort}
                          value={axis === "x" ? posXInput : posYInput}
                          onChange={(event) => handlePosInputChange(axis, event.target.value)}
                        />
                        <span className="media-editor-well-unit">%</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
          </InspectorSection>

          <InspectorSection
            title={messages.videoWatermarkCompositeSection()}
            resetLabel={messages.videoWatermarkResetComposite()}
            resetTestID="video-watermark-reset-composite"
            resetDisabled={submitting || !compositeDirty}
            onReset={handleResetComposite}
          >
            <InspectorSliderRow
              label={messages.videoWatermarkOpacityLabel()}
              sliderAriaLabel={messages.videoWatermarkOpacityLabel()}
              sliderTestID="video-watermark-opacity"
              sliderValue={Number.isFinite(opacityPct) ? opacityPct : WATERMARK_OPACITY_DEFAULT}
              sliderMin={WATERMARK_OPACITY_MIN}
              sliderMax={WATERMARK_OPACITY_MAX}
              sliderStep={1}
              inputValue={opacityInput}
              inputTestID="video-watermark-opacity-input"
              unit="%"
              disabled={submitting}
              onSliderChange={(nextValue) => {
                const clamped = clampWatermarkOpacityPct(nextValue);
                setOpacityPct(clamped);
                setOpacityInput(String(clamped));
                setSubmitError(null);
              }}
              onInputChange={(raw) => {
                setOpacityInput(raw);
                setOpacityPct(parseWholeNumber(raw));
                setSubmitError(null);
              }}
            />
          </InspectorSection>
        </MediaEditorInspector>,
        slots.inspector,
      )}

      {createPortal(
        <InPlaceMediaPicker
          active={pickerOpen}
          mediaKind="image"
          projectID={projectID}
          sessionKey={pickerSessionKey}
          testIDPrefix="video-watermark-picker"
          onBack={handleReturnFromPicker}
          onSelect={handleSelectImage}
        />,
        slots.picker,
      )}
    </>
  );
}
