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
import { api, type OverlayFontCatalog, type VideoOverlayTextItem } from "@/api/client";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
  MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  VIDEO_OVERLAY_TEXT_POSITIONS,
  VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO,
  formatVideoOverlayTextError,
} from "@/components/shared/videoOverlayText";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, Pause, Play, XIcon } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { VideoOverlayTextInspector } from "./VideoOverlayTextInspector";
import {
  clampPlayheadMs,
  computeContainedVideoRect,
  createInitialSubtitleItem,
  createSubtitlePresetItem,
  createTitlePresetItem,
  formatTrimTimecode,
  groupVisibleOverlayItemsByAnchor,
  normalizeDurationMs,
  overlayContrastForColor,
  overlayFontFamilyCSS,
  parseTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
  validateOverlayTextDraft,
  type OverlayTextDraftValidationResult,
  type VideoOverlayTextDraftItem,
} from "./videoOverlayTextModel";
import { TRIM_STEP_LARGE_MS, TRIM_STEP_SMALL_MS } from "./videoTrimModel";

export interface VideoOverlayTextModalProps {
  open: boolean;
  sourceURL: string;
  sourceName?: string;
  durationMs: number;
  videoWidth?: number;
  videoHeight?: number;
  onClose: () => void;
  onSubmit: (items: VideoOverlayTextItem[]) => Promise<void>;
}

const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[contenteditable='true'],[role='combobox'],[role='slider'],[role='option']";

function formatValidationMessage(
  validation: OverlayTextDraftValidationResult,
  messages: ReturnType<typeof useLocale>["messages"],
): string | null {
  if (validation.valid) return null;
  if (validation.reason === "too_many_items") {
    return messages.videoOverlayTextTooManyItems(MAX_VIDEO_OVERLAY_TEXT_ITEMS);
  }
  if (validation.reason !== "item_invalid") return null;
  const displayIndex = validation.itemIndex + 1;
  switch (validation.itemReason) {
    case "empty_text":
      return messages.videoOverlayTextItemErrorEmpty(displayIndex);
    case "text_too_long":
      return messages.videoOverlayTextItemErrorTooLong(displayIndex, MAX_VIDEO_OVERLAY_TEXT_RUNES);
    case "invalid_time_format":
      return messages.videoOverlayTextItemErrorTimeFormat(displayIndex);
    case "invalid_range":
      return messages.videoOverlayTextItemErrorRange(displayIndex);
    case "range_too_short":
      return messages.videoOverlayTextItemErrorTooShort(displayIndex);
    case "invalid_font_family":
      return messages.videoOverlayTextItemErrorInvalidFont(displayIndex);
    case "invalid_style":
      return messages.videoOverlayTextItemErrorInvalidStyle(displayIndex);
  }
}

export function VideoOverlayTextModal({
  open,
  sourceURL,
  sourceName,
  durationMs: initialDurationMs,
  videoWidth: initialVideoWidth = 0,
  videoHeight: initialVideoHeight = 0,
  onClose,
  onSubmit,
}: VideoOverlayTextModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalizedInitial = normalizeDurationMs(initialDurationMs);
  const nextItemIDRef = useRef(1);

  const [durationMs, setDurationMs] = useState(normalizedInitial);
  const [items, setItems] = useState<VideoOverlayTextDraftItem[]>(() => [
    createInitialSubtitleItem("item-0", normalizedInitial, ""),
  ]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [paused, setPaused] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [fontCatalog, setFontCatalog] = useState<OverlayFontCatalog | null>(null);
  const [fontLoading, setFontLoading] = useState(false);
  const [fontLoadError, setFontLoadError] = useState(false);

  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number }>({
    width: initialVideoWidth > 0 ? initialVideoWidth : 0,
    height: initialVideoHeight > 0 ? initialVideoHeight : 0,
  });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragPointerRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const fontSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const durationMsRef = useRef(durationMs);
  const playheadMsRef = useRef(playheadMs);
  const selectedIndexRef = useRef(selectedIndex);
  const fontCatalogRef = useRef(fontCatalog);

  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  selectedIndexRef.current = selectedIndex;
  fontCatalogRef.current = fontCatalog;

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

  const loadFonts = useCallback(() => {
    const reqSession = fontSessionRef.current + 1;
    fontSessionRef.current = reqSession;
    setFontLoading(true);
    setFontLoadError(false);
    void api.mediaJobs
      .listOverlayFonts()
      .then((catalog) => {
        if (!mountedRef.current || fontSessionRef.current !== reqSession) return;
        const normalizedCatalog: OverlayFontCatalog = {
          default_family: catalog?.default_family ?? "",
          fonts: Array.isArray(catalog?.fonts) ? catalog.fonts : [],
        };
        setFontCatalog(normalizedCatalog);
        setFontLoading(false);
        setFontLoadError(false);
        if (normalizedCatalog.default_family) {
          setItems((current) =>
            current.map((item) =>
              item.fontFamily === ""
                ? { ...item, fontFamily: normalizedCatalog.default_family }
                : item,
            ),
          );
        }
      })
      .catch(() => {
        if (!mountedRef.current || fontSessionRef.current !== reqSession) return;
        setFontLoading(false);
        setFontLoadError(true);
      });
  }, []);

  // 按会话隔离编辑草稿、字体查询与提交锁，杜绝旧源异步结果污染新会话
  useEffect(() => {
    sessionRef.current += 1;
    fontSessionRef.current += 1;
    dragPointerRef.current = null;
    submittingRef.current = false;
    nextItemIDRef.current = 1;
    const nextDuration = normalizeDurationMs(initialDurationMs);
    setDurationMs(nextDuration);
    setItems([createInitialSubtitleItem("item-0", nextDuration, "")]);
    setSelectedIndex(0);
    setPlayheadMs(0);
    setPaused(true);
    setVideoError(null);
    setSubmitError(null);
    setSubmitting(false);
    setFontCatalog(null);
    setFontLoading(false);
    setFontLoadError(false);
    setIntrinsicSize({
      width: initialVideoWidth > 0 ? initialVideoWidth : 0,
      height: initialVideoHeight > 0 ? initialVideoHeight : 0,
    });
    if (open) {
      loadFonts();
    }
  }, [initialDurationMs, initialVideoHeight, initialVideoWidth, loadFonts, open, sourceURL]);

  // 测量舞台尺寸以精确计算 object-contain 真实画面内容区矩形
  useEffect(() => {
    if (!open || !stageEl) return undefined;
    const updateSize = () => {
      const rect = stageEl.getBoundingClientRect();
      setStageSize((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => updateSize());
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [open, stageEl]);

  const syncMetadataFromVideo = useCallback(() => {
    if (!videoEl) return;
    if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      setIntrinsicSize((prev) =>
        prev.width === videoEl.videoWidth && prev.height === videoEl.videoHeight
          ? prev
          : { width: videoEl.videoWidth, height: videoEl.videoHeight },
      );
    }
    // 源素材记录的 duration_ms 优先，防止 NTSC 非整数帧率视频因播放器舍入越界
    if (normalizeDurationMs(initialDurationMs) > 0) return;
    if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    const nextDuration = normalizeDurationMs(videoEl.duration * 1000);
    if (nextDuration <= 0 || nextDuration === durationMsRef.current) return;
    const prevDuration = durationMsRef.current;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
    setItems((current) =>
      current.map((item) => {
        if (item.startMs === 0 && (prevDuration === 0 || item.endMs === prevDuration)) {
          return { ...item, endMs: nextDuration, endInput: formatTrimTimecode(nextDuration) };
        }
        return item;
      }),
    );
  }, [initialDurationMs, videoEl]);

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

  const pauseVideo = useCallback(() => {
    if (videoEl && !videoEl.paused) {
      videoEl.pause();
    }
    setPaused(true);
  }, [videoEl]);

  const togglePlayback = useCallback(() => {
    if (!videoEl || durationMsRef.current <= 0) return;
    if (!videoEl.paused) {
      videoEl.pause();
      setPaused(true);
      return;
    }
    if (playheadMsRef.current >= durationMsRef.current) {
      videoEl.currentTime = 0;
      setPlayheadMs(0);
      playheadMsRef.current = 0;
    }
    setPaused(false);
    const playResult = videoEl.play();
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        setPaused(true);
      });
    }
  }, [videoEl]);

  const readLivePlayheadMs = useCallback((): number => {
    const liveMs =
      videoEl && Number.isFinite(videoEl.currentTime)
        ? clampPlayheadMs(videoEl.currentTime * 1000, durationMsRef.current)
        : clampPlayheadMs(playheadMsRef.current, durationMsRef.current);
    if (liveMs !== playheadMsRef.current) {
      playheadMsRef.current = liveMs;
      setPlayheadMs(liveMs);
    }
    return liveMs;
  }, [videoEl]);

  // 播放中 timeupdate 触发频率低（~250ms），改用 rAF 帧级同步避免跳过合法的 100ms 短字幕
  useEffect(() => {
    if (!open || paused || !videoEl) return undefined;
    let rafId: number | null = null;
    const syncFrame = () => {
      const currentMs = clampPlayheadMs(videoEl.currentTime * 1000, durationMsRef.current);
      if (currentMs !== playheadMsRef.current) {
        playheadMsRef.current = currentMs;
        setPlayheadMs(currentMs);
      }
      rafId = requestAnimationFrame(syncFrame);
    };
    rafId = requestAnimationFrame(syncFrame);
    return () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [open, paused, videoEl]);

  const handleTimeUpdate = useCallback(() => {
    if (!videoEl) return;
    const currentMs = clampPlayheadMs(videoEl.currentTime * 1000, durationMsRef.current);
    if (currentMs !== playheadMsRef.current) {
      playheadMsRef.current = currentMs;
      setPlayheadMs(currentMs);
    }
  }, [videoEl]);

  const startTrackDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (submitting || durationMsRef.current <= 0 || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragPointerRef.current = event.pointerId;
      tryCapturePointer(event.currentTarget, event.pointerId);
      const ms = pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current);
      seekVideo(ms);
    },
    [seekVideo, submitting],
  );

  const moveTrackDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (dragPointerRef.current !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const ms = pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current);
      seekVideo(ms);
    },
    [seekVideo],
  );

  const endTrackDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragPointerRef.current !== event.pointerId) return;
    dragPointerRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePlayheadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (submitting || durationMsRef.current <= 0) return;
      const step = event.shiftKey ? TRIM_STEP_LARGE_MS : TRIM_STEP_SMALL_MS;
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

  const updateSelectedItem = useCallback((patch: Partial<VideoOverlayTextDraftItem>) => {
    setSubmitError(null);
    setItems((current) => {
      const idx = selectedIndexRef.current;
      if (!current[idx]) return current;
      const next = current.slice();
      next[idx] = { ...current[idx]!, ...patch };
      return next;
    });
  }, []);

  const handleStartInputChange = useCallback(
    (value: string) => {
      const parsed = parseTrimTimecode(value);
      updateSelectedItem(
        parsed !== null ? { startInput: value, startMs: parsed } : { startInput: value },
      );
    },
    [updateSelectedItem],
  );

  const handleEndInputChange = useCallback(
    (value: string) => {
      const parsed = parseTrimTimecode(value);
      updateSelectedItem(
        parsed !== null ? { endInput: value, endMs: parsed } : { endInput: value },
      );
    },
    [updateSelectedItem],
  );

  const handleAddPreset = useCallback(
    (kind: "title" | "subtitle") => {
      setSubmitError(null);
      const id = `item-${nextItemIDRef.current++}`;
      const defaultFont = fontCatalogRef.current?.default_family ?? "";
      const livePlayheadMs = readLivePlayheadMs();
      const created =
        kind === "title"
          ? createTitlePresetItem(id, livePlayheadMs, durationMsRef.current, defaultFont)
          : createSubtitlePresetItem(id, livePlayheadMs, durationMsRef.current, defaultFont);
      setItems((current) => {
        if (current.length >= MAX_VIDEO_OVERLAY_TEXT_ITEMS) return current;
        const next = [...current, created];
        setSelectedIndex(next.length - 1);
        selectedIndexRef.current = next.length - 1;
        return next;
      });
    },
    [readLivePlayheadMs],
  );

  const handleDeleteItem = useCallback((index: number) => {
    setSubmitError(null);
    setItems((current) => {
      if (current.length <= 1) return current;
      const next = current.filter((_item, idx) => idx !== index);
      const nextIndex = Math.min(selectedIndexRef.current, next.length - 1);
      setSelectedIndex(nextIndex);
      selectedIndexRef.current = nextIndex;
      return next;
    });
  }, []);

  const selectedItem = items[selectedIndex] ?? items[0];

  const handleSetIn = useCallback(() => {
    if (!selectedItem) return;
    const clamped = readLivePlayheadMs();
    if (selectedItem.endMs - clamped < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    updateSelectedItem({ startMs: clamped, startInput: formatTrimTimecode(clamped) });
  }, [readLivePlayheadMs, selectedItem, updateSelectedItem]);

  const handleSetOut = useCallback(() => {
    if (!selectedItem) return;
    const clamped = readLivePlayheadMs();
    if (clamped - selectedItem.startMs < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    updateSelectedItem({ endMs: clamped, endInput: formatTrimTimecode(clamped) });
  }, [readLivePlayheadMs, selectedItem, updateSelectedItem]);

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.code !== "Space" && event.key !== " ") return;
      const target = event.target;
      if (target instanceof Element && target.closest(SPACE_TOGGLE_BLOCKED_SELECTOR)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [togglePlayback],
  );

  const validation = useMemo(
    () => validateOverlayTextDraft(items, durationMs),
    [durationMs, items],
  );
  const sourceTooShort = durationMs > 0 && durationMs < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS;
  const isOnlyBlankItems =
    !sourceTooShort &&
    !validation.valid &&
    validation.reason === "item_invalid" &&
    validation.itemReason === "empty_text" &&
    items.every((item) => item.text.trim() === "");

  const inlineErrorMessage =
    !sourceTooShort && !isOnlyBlankItems ? formatValidationMessage(validation, messages) : null;

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || submittingRef.current) return;
    const sessionId = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    pauseVideo();
    try {
      await onSubmit(validation.payload);
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatVideoOverlayTextError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [onSubmit, pauseVideo, validation]);

  const videoRect = useMemo(
    () =>
      computeContainedVideoRect(
        stageSize.width,
        stageSize.height,
        intrinsicSize.width,
        intrinsicSize.height,
      ),
    [intrinsicSize.height, intrinsicSize.width, stageSize.height, stageSize.width],
  );

  const anchorGroups = useMemo(
    () => groupVisibleOverlayItemsByAnchor(items, playheadMs, durationMs, paused),
    [durationMs, items, paused, playheadMs],
  );

  const canSetIn = Boolean(
    selectedItem &&
    durationMs >= MIN_VIDEO_OVERLAY_TEXT_DURATION_MS &&
    selectedItem.endMs - clampPlayheadMs(playheadMs, durationMs) >=
      MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  );
  const canSetOut = Boolean(
    selectedItem &&
    durationMs >= MIN_VIDEO_OVERLAY_TEXT_DURATION_MS &&
    clampPlayheadMs(playheadMs, durationMs) - selectedItem.startMs >=
      MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  );

  const playheadPct = percentOnTrack(clampPlayheadMs(playheadMs, durationMs), durationMs);
  const selectedStartPct = selectedItem
    ? percentOnTrack(clampPlayheadMs(selectedItem.startMs, durationMs), durationMs)
    : 0;
  const selectedEndPct = selectedItem
    ? percentOnTrack(clampPlayheadMs(selectedItem.endMs, durationMs), durationMs)
    : 0;
  const controlsDisabled = submitting || sourceTooShort;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <DialogContent
        size="stage"
        className="image-editor-dialog video-overlay-dialog"
        data-testid="video-overlay-text-modal"
        disableEscapeDismiss={submitting}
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
              {messages.videoOverlayTextTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.videoOverlayTextClose()}
            disabled={submitting}
            onClick={() => {
              if (!submitting) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="video-overlay-body">
          <div className="video-overlay-main">
            <div
              ref={(node) => {
                stageRef.current = node;
                setStageEl(node);
              }}
              tabIndex={-1}
              data-testid="video-overlay-stage"
              className="video-overlay-stage"
              onClick={togglePlayback}
            >
              <video
                ref={setVideoEl}
                data-testid="video-overlay-video"
                className="video-trim-video"
                aria-label={messages.videoOverlayTextVideoAriaLabel()}
                playsInline
                preload="metadata"
                onLoadedMetadata={syncMetadataFromVideo}
                onDurationChange={syncMetadataFromVideo}
                onPlay={() => setPaused(false)}
                onPause={(event) => {
                  if (event.currentTarget.ended) return;
                  setPaused(true);
                }}
                onTimeUpdate={handleTimeUpdate}
                onEnded={() => {
                  setPaused(true);
                  const endMs = durationMsRef.current;
                  if (endMs > 0) {
                    setPlayheadMs(endMs);
                    playheadMsRef.current = endMs;
                  }
                }}
                onError={() => setVideoError(messages.videoOverlayTextVideoLoadFailed())}
              />

              <div
                data-testid="video-overlay-rect"
                className="video-overlay-layer"
                style={
                  {
                    left: `${videoRect.left}px`,
                    top: `${videoRect.top}px`,
                    width: `${videoRect.width}px`,
                    height: `${videoRect.height}px`,
                    "--overlay-safe-margin": `${VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO * 100}%`,
                  } as CSSProperties
                }
                aria-hidden="true"
              >
                {VIDEO_OVERLAY_TEXT_POSITIONS.map((position) => {
                  const entries = anchorGroups[position];
                  if (entries.length === 0) return null;
                  const renderPreviewItem = ({
                    item,
                    index,
                  }: (typeof entries)[number]): React.JSX.Element => {
                    const fontSizePx =
                      videoRect.height > 0 ? videoRect.height * (item.fontSizePct / 100) : 14;
                    // CSS -webkit-text-stroke 为居中描边且 paint-order: stroke fill 仅外半边可见，
                    // 故乘 0.12 以匹配后端 ASS 外扩 0.06 的视觉描边厚度
                    const strokeWidthPx = Math.max(1, fontSizePx * 0.12);
                    const itemStyle = {
                      fontSize: `${fontSizePx}px`,
                      fontFamily: overlayFontFamilyCSS(item.fontFamily),
                      fontWeight: item.fontWeight === "bold" ? 700 : 400,
                      opacity: item.opacityPct / 100,
                      "--overlay-stroke-width": `${strokeWidthPx}px`,
                    } as CSSProperties;
                    return (
                      <div
                        key={item.id}
                        data-testid={`video-overlay-preview-item-${index}`}
                        data-position={position}
                        data-overlay-color={item.color}
                        data-overlay-contrast={overlayContrastForColor(item.color)}
                        data-overlay-backdrop={item.backdrop}
                        data-selected={index === selectedIndex ? "true" : undefined}
                        className={cn(
                          "video-overlay-item",
                          index === selectedIndex && "is-selected",
                        )}
                        style={itemStyle}
                      >
                        {item.text}
                      </div>
                    );
                  };
                  if (position.startsWith("middle_")) {
                    const [primaryEntry, ...tailEntries] = entries;
                    return (
                      <div
                        key={position}
                        data-testid={`video-overlay-anchor-${position}`}
                        data-position={position}
                        className="video-overlay-anchor"
                      >
                        <div className="video-overlay-middle-slot">
                          {renderPreviewItem(primaryEntry!)}
                          {tailEntries.length > 0 ? (
                            <div className="video-overlay-middle-tail">
                              {tailEntries.map(renderPreviewItem)}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={position}
                      data-testid={`video-overlay-anchor-${position}`}
                      data-position={position}
                      className="video-overlay-anchor"
                    >
                      {entries.map(renderPreviewItem)}
                    </div>
                  );
                })}
              </div>

              {videoError ? (
                <div role="alert" className="video-trim-stage-error">
                  <CircleAlert size={16} aria-hidden="true" />
                  <span>{videoError}</span>
                </div>
              ) : null}
            </div>

            <div className="video-overlay-transport-deck">
              <div className="video-trim-transport">
                <button
                  type="button"
                  data-testid="video-overlay-play-toggle"
                  className="video-trim-play-btn"
                  aria-label={
                    paused ? messages.videoOverlayTextPlay() : messages.videoOverlayTextPause()
                  }
                  disabled={durationMs <= 0}
                  onClick={togglePlayback}
                >
                  {paused ? (
                    <Play size={15} variant="fill" aria-hidden="true" />
                  ) : (
                    <Pause size={15} variant="fill" aria-hidden="true" />
                  )}
                </button>
                <span className="video-trim-clock" data-testid="video-overlay-playhead-clock">
                  {`${formatTrimTimecode(playheadMs)} / ${formatTrimTimecode(durationMs)}`}
                </span>
              </div>

              <div
                ref={trackRef}
                data-testid="video-overlay-timeline-track"
                role="group"
                aria-label={messages.videoOverlayTextTimelineAriaLabel()}
                className="video-trim-timeline"
                onPointerDown={startTrackDrag}
                onPointerMove={moveTrackDrag}
                onPointerUp={endTrackDrag}
                onPointerCancel={endTrackDrag}
                onLostPointerCapture={endTrackDrag}
              >
                <div className="video-trim-rail" aria-hidden="true" />
                {selectedItem && selectedEndPct > selectedStartPct ? (
                  <div
                    data-testid="video-overlay-selection"
                    className="video-trim-selection"
                    style={{
                      left: `${selectedStartPct}%`,
                      width: `${Math.max(0, selectedEndPct - selectedStartPct)}%`,
                    }}
                    aria-hidden="true"
                  />
                ) : null}
                <div
                  role="slider"
                  tabIndex={submitting || durationMs <= 0 ? -1 : 0}
                  data-testid="video-overlay-playhead"
                  data-media-focus="outer"
                  aria-label={messages.videoOverlayTextPlayhead()}
                  aria-valuemin={0}
                  aria-valuemax={durationMs}
                  aria-valuenow={clampPlayheadMs(playheadMs, durationMs)}
                  aria-valuetext={formatTrimTimecode(playheadMs)}
                  aria-disabled={submitting || durationMs <= 0 || undefined}
                  className="video-trim-playhead"
                  style={{ left: `${playheadPct}%` }}
                  onPointerDown={startTrackDrag}
                  onPointerMove={moveTrackDrag}
                  onPointerUp={endTrackDrag}
                  onPointerCancel={endTrackDrag}
                  onLostPointerCapture={endTrackDrag}
                  onKeyDown={handlePlayheadKeyDown}
                />
              </div>
            </div>
          </div>

          <VideoOverlayTextInspector
            items={items}
            selectedIndex={selectedIndex}
            durationMs={durationMs}
            disabled={controlsDisabled}
            canSetIn={canSetIn}
            canSetOut={canSetOut}
            fontCatalog={fontCatalog}
            fontLoading={fontLoading}
            fontLoadError={fontLoadError}
            onRetryFonts={loadFonts}
            onSelectItem={(index) => {
              setSelectedIndex(index);
              selectedIndexRef.current = index;
            }}
            onAddTitle={() => handleAddPreset("title")}
            onAddSubtitle={() => handleAddPreset("subtitle")}
            onDeleteItem={handleDeleteItem}
            onUpdateSelected={updateSelectedItem}
            onStartInputChange={handleStartInputChange}
            onEndInputChange={handleEndInputChange}
            onSetIn={handleSetIn}
            onSetOut={handleSetOut}
          />
        </div>

        {sourceTooShort ? (
          <div
            role="alert"
            data-testid="video-overlay-short-notice"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.videoOverlayTextSourceTooShort()}</span>
          </div>
        ) : null}

        {inlineErrorMessage ? (
          <div
            role="alert"
            data-testid="video-overlay-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineErrorMessage}</span>
          </div>
        ) : null}

        {submitError ? (
          <div role="alert" data-testid="video-overlay-error" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        <footer className="image-editor-footer">
          {isOnlyBlankItems ? (
            <span data-testid="video-overlay-empty-hint" className="video-trim-hint">
              {messages.videoOverlayTextEmptyHint()}
            </span>
          ) : (
            <span />
          )}
          <div className="image-editor-actions">
            <Button
              variant="secondary"
              size="sm"
              data-testid="video-overlay-cancel"
              disabled={submitting}
              onClick={onClose}
            >
              {messages.videoOverlayTextCancel()}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="video-overlay-confirm"
              disabled={!validation.valid || submitting}
              aria-busy={submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : null}
              <span>{messages.videoOverlayTextConfirm()}</span>
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
