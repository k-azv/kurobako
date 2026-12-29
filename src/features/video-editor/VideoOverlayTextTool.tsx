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
import type { OverlayFontCatalog } from "@/api/client";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
  MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO,
  VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS,
  formatVideoOverlayTextError,
} from "@/components/shared/videoOverlayText";
import { ArrowLeftToLine, ArrowRightToLine, CircleAlert } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import {
  blocksMediaEditorSpaceShortcut,
  isRedoShortcut,
  isTextEntryTarget,
  isUndoShortcut,
} from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import type { VideoEditorToolProps } from "./videoEditorTools";
import { resolveInitialVideoDurationMs } from "./videoWorkbenchHost";
import {
  applyDefaultFontToHistory,
  applyOverlayStylePreset,
  areOverlayItemsEqual,
  clampOverlayDragPermille,
  clampOverlayPreviewCoords,
  clampPlayheadMs,
  computeContainedVideoRect,
  createInitialSubtitleItem,
  createOverlayHistory,
  createSubtitlePresetItem,
  createTitlePresetItem,
  formatTrimTimecode,
  listVisibleOverlayItems,
  normalizeDurationMs,
  overlayContrastForColor,
  overlayFontFamilyCSS,
  parseTrimTimecode,
  pushOverlayHistory,
  redoOverlayHistory,
  snapOverlayCoords,
  undoOverlayHistory,
  validateOverlayTextDraft,
  type OverlayTextHistoryState,
  type OverlayTextSnapshot,
  type OverlayTextStylePresetID,
  type VideoOverlayTextDraftItem,
} from "./videoOverlayTextModel";
import { VideoOverlayTextSidebar } from "./VideoOverlayTextSidebar";
import { VideoOverlayTextTimeline } from "./VideoOverlayTextTimeline";

type TypingField = "text" | "start" | "end" | "posX" | "posY" | "size" | "opacity";

interface ActiveStageDrag {
  readonly pointerId: number;
  readonly itemIndex: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly origXPermille: number;
  readonly origYPermille: number;
  readonly startSnapshot: OverlayTextSnapshot;
}

interface SnapGuides {
  readonly x: number | null;
  readonly y: number | null;
}

function formatValidationMessage(
  validation: ReturnType<typeof validateOverlayTextDraft>,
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

function fillEmptyFont(
  items: readonly VideoOverlayTextDraftItem[],
  defaultFamily: string,
): readonly VideoOverlayTextDraftItem[] {
  if (!defaultFamily || !items.some((item) => item.fontFamily === "")) return items;
  return items.map((item) =>
    item.fontFamily === "" ? { ...item, fontFamily: defaultFamily } : item,
  );
}

export function VideoOverlayTextTool({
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
    stageSize,
    slots,
    syncChrome,
    syncHandlers,
    videoLoadFailed,
    fontCatalog: fontCacheState,
    ensureFontCatalog,
  } = host;
  const recordedDurationMs = normalizeDurationMs(media.duration_ms);
  const initialDurationMs = resolveInitialVideoDurationMs(
    recordedDurationMs,
    videoEl,
    normalizeDurationMs,
  );
  const initialDefaultFamily =
    fontCacheState.status === "ready" ? fontCacheState.data.default_family : "";
  const nextItemIDRef = useRef(1);

  const [durationMs, setDurationMs] = useState(initialDurationMs);
  const [history, setHistoryState] = useState<OverlayTextHistoryState>(() =>
    createOverlayHistory(
      [createInitialSubtitleItem("item-0", initialDurationMs, initialDefaultFamily)],
      0,
    ),
  );
  const [baselineItems, setBaselineItems] = useState<readonly VideoOverlayTextDraftItem[]>(
    () => history.present.items,
  );
  const [playheadMs, setPlayheadMs] = useState(() =>
    clampPlayheadMs((videoEl?.currentTime ?? 0) * 1000, initialDurationMs),
  );
  const [paused, setPaused] = useState(true);
  const [loop, setLoop] = useState(true);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [snapGuides, setSnapGuides] = useState<SnapGuides>({ x: null, y: null });
  const [videoError, setVideoError] = useState<string | null>(() =>
    videoLoadFailed ? messages.videoOverlayTextVideoLoadFailed() : null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const fontCatalog: OverlayFontCatalog | null =
    fontCacheState.status === "ready" ? fontCacheState.data : null;
  const fontLoading = fontCacheState.status === "loading" || fontCacheState.status === "idle";
  const fontLoadError = fontCacheState.status === "error";

  const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number }>(() => {
    if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
      return { width: videoEl.videoWidth, height: videoEl.videoHeight };
    }
    return {
      width: media.width > 0 ? media.width : 0,
      height: media.height > 0 ? media.height : 0,
    };
  });

  const stageDragRef = useRef<ActiveStageDrag | null>(null);
  const typingFieldRef = useRef<TypingField | null>(null);
  const sliderStartSnapshotRef = useRef<OverlayTextSnapshot | null>(null);
  const historyRef = useRef(history);
  const baselineItemsRef = useRef(baselineItems);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const durationMsRef = useRef(durationMs);
  const playheadMsRef = useRef(playheadMs);
  const pausedRef = useRef(paused);
  const loopRef = useRef(loop);
  const snapEnabledRef = useRef(snapEnabled);
  const fontCatalogRef = useRef(fontCatalog);

  historyRef.current = history;
  baselineItemsRef.current = baselineItems;
  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  pausedRef.current = paused;
  loopRef.current = loop;
  snapEnabledRef.current = snapEnabled;
  fontCatalogRef.current = fontCatalog;

  const setHistory = useCallback((next: OverlayTextHistoryState) => {
    historyRef.current = next;
    setHistoryState(next);
  }, []);

  const items = history.present.items;
  const selectedIndex = history.present.selectedIndex;
  const selectedItem = items[selectedIndex] ?? items[0];
  const canUndo = history.past.length > 0;
  const isDirty = !areOverlayItemsEqual(items, baselineItems);

  useEffect(() => {
    mountedRef.current = true;
    ensureFontCatalog();
    return () => {
      mountedRef.current = false;
      onSubmittingChange(false);
    };
  }, [ensureFontCatalog, onSubmittingChange]);

  const loadFonts = useCallback(() => {
    ensureFontCatalog(true);
  }, [ensureFontCatalog]);

  const defaultFontFamily = fontCatalog?.default_family ?? "";
  useEffect(() => {
    if (!defaultFontFamily) return;
    // 同步填充初始基线与历史快照的空字体字段，避免默认字体就绪误标未保存或污染撤销栈
    const nextBaseline = fillEmptyFont(baselineItemsRef.current, defaultFontFamily);
    if (nextBaseline !== baselineItemsRef.current) {
      baselineItemsRef.current = nextBaseline;
      setBaselineItems(nextBaseline);
    }
    const nextHistory = applyDefaultFontToHistory(historyRef.current, defaultFontFamily);
    if (nextHistory !== historyRef.current) {
      setHistory(nextHistory);
    }
  }, [defaultFontFamily, setHistory]);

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
    if (recordedDurationMs > 0) return;
    if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    const nextDuration = normalizeDurationMs(videoEl.duration * 1000);
    if (nextDuration <= 0 || nextDuration === durationMsRef.current) return;
    const prevDuration = durationMsRef.current;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
    const patchFullDuration = (list: readonly VideoOverlayTextDraftItem[]) =>
      list.map((item) =>
        item.startMs === 0 && (prevDuration === 0 || item.endMs === prevDuration)
          ? { ...item, endMs: nextDuration, endInput: formatTrimTimecode(nextDuration) }
          : item,
      );
    const nextBaseline = patchFullDuration(baselineItemsRef.current);
    baselineItemsRef.current = nextBaseline;
    setBaselineItems(nextBaseline);
    const current = historyRef.current;
    setHistory({
      past: current.past.map((snap) => ({ ...snap, items: patchFullDuration(snap.items) })),
      present: { ...current.present, items: patchFullDuration(current.present.items) },
      future: current.future.map((snap) => ({ ...snap, items: patchFullDuration(snap.items) })),
    });
  }, [recordedDurationMs, setHistory, videoEl]);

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
    if (playheadMsRef.current >= durationMsRef.current) {
      videoEl.currentTime = 0;
      setPlayheadMs(0);
      playheadMsRef.current = 0;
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

  const handleJumpToStart = useCallback(() => {
    if (durationMsRef.current <= 0) return;
    seekVideo(0);
  }, [seekVideo]);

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
    if (paused || !videoEl) return undefined;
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
  }, [paused, videoEl]);

  const handleTimeUpdate = useCallback(() => {
    if (!videoEl) return;
    const currentMs = clampPlayheadMs(videoEl.currentTime * 1000, durationMsRef.current);
    if (currentMs !== playheadMsRef.current) {
      playheadMsRef.current = currentMs;
      setPlayheadMs(currentMs);
    }
  }, [videoEl]);

  const handleEnded = useCallback(() => {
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
    const endMs = durationMsRef.current;
    if (endMs > 0) {
      setPlayheadMs(endMs);
      playheadMsRef.current = endMs;
    }
  }, [videoEl]);

  const flushTypingBurst = useCallback(() => {
    typingFieldRef.current = null;
  }, []);

  const commitItemPatchAt = useCallback(
    (index: number, patch: Partial<VideoOverlayTextDraftItem>) => {
      flushTypingBurst();
      setSubmitError(null);
      const current = historyRef.current;
      const target = current.present.items[index];
      if (!target) return;
      const nextItems = current.present.items.slice();
      nextItems[index] = { ...target, ...patch };
      setHistory(pushOverlayHistory(current, nextItems, index));
    },
    [flushTypingBurst, setHistory],
  );

  const commitSelectedPatch = useCallback(
    (patch: Partial<VideoOverlayTextDraftItem>) => {
      commitItemPatchAt(historyRef.current.present.selectedIndex, patch);
    },
    [commitItemPatchAt],
  );

  const previewItemPatchAt = useCallback(
    (index: number, patch: Partial<VideoOverlayTextDraftItem>) => {
      setSubmitError(null);
      const current = historyRef.current;
      const target = current.present.items[index];
      if (!target) return;
      const nextItems = current.present.items.slice();
      nextItems[index] = { ...target, ...patch };
      setHistory({
        ...current,
        present: { items: nextItems, selectedIndex: index },
      });
    },
    [setHistory],
  );

  const handleApplyTextEdit = useCallback(
    (field: TypingField, rawPatch: Partial<VideoOverlayTextDraftItem>) => {
      setSubmitError(null);
      let patch = rawPatch;
      if (field === "start" && typeof rawPatch.startInput === "string") {
        const parsed = parseTrimTimecode(rawPatch.startInput);
        patch = parsed !== null ? { ...rawPatch, startMs: parsed } : rawPatch;
      } else if (field === "end" && typeof rawPatch.endInput === "string") {
        const parsed = parseTrimTimecode(rawPatch.endInput);
        patch = parsed !== null ? { ...rawPatch, endMs: parsed } : rawPatch;
      }
      const current = historyRef.current;
      const idx = current.present.selectedIndex;
      const target = current.present.items[idx];
      if (!target) return;
      const nextItems = current.present.items.slice();
      nextItems[idx] = { ...target, ...patch };
      if (typingFieldRef.current !== field) {
        typingFieldRef.current = field;
        setHistory(pushOverlayHistory(current, nextItems, idx));
      } else {
        setHistory({
          ...current,
          present: { items: nextItems, selectedIndex: idx },
        });
      }
    },
    [setHistory],
  );

  const handleSliderPatch = useCallback(
    (patch: Partial<VideoOverlayTextDraftItem>, isDragging: boolean) => {
      flushTypingBurst();
      if (!isDragging) {
        sliderStartSnapshotRef.current = null;
        commitSelectedPatch(patch);
        return;
      }
      if (!sliderStartSnapshotRef.current) {
        sliderStartSnapshotRef.current = historyRef.current.present;
      }
      previewItemPatchAt(historyRef.current.present.selectedIndex, patch);
    },
    [commitSelectedPatch, flushTypingBurst, previewItemPatchAt],
  );

  const handleSliderCommit = useCallback(() => {
    const startSnap = sliderStartSnapshotRef.current;
    sliderStartSnapshotRef.current = null;
    if (!startSnap) return;
    const current = historyRef.current;
    setHistory(
      pushOverlayHistory(current, current.present.items, current.present.selectedIndex, startSnap),
    );
  }, [setHistory]);

  const handleSelectItem = useCallback(
    (index: number) => {
      flushTypingBurst();
      const current = historyRef.current;
      const clamped = Math.max(0, Math.min(index, current.present.items.length - 1));
      if (current.present.selectedIndex === clamped) return;
      setHistory({
        ...current,
        present: { ...current.present, selectedIndex: clamped },
      });
    },
    [flushTypingBurst, setHistory],
  );

  const handleAddPreset = useCallback(
    (kind: "title" | "subtitle") => {
      flushTypingBurst();
      setSubmitError(null);
      const current = historyRef.current;
      const existing = current.present.items[0];
      const replacePlaceholder =
        current.present.items.length === 1 &&
        existing !== undefined &&
        existing.text.trim() === "" &&
        areOverlayItemsEqual(current.present.items, baselineItemsRef.current);
      if (!replacePlaceholder && current.present.items.length >= MAX_VIDEO_OVERLAY_TEXT_ITEMS)
        return;
      const id = replacePlaceholder ? existing.id : `item-${nextItemIDRef.current++}`;
      const defaultFont = fontCatalogRef.current?.default_family ?? "";
      const livePlayheadMs = readLivePlayheadMs();
      const created =
        kind === "title"
          ? createTitlePresetItem(id, livePlayheadMs, durationMsRef.current, defaultFont)
          : createSubtitlePresetItem(id, livePlayheadMs, durationMsRef.current, defaultFont);
      const nextItems = replacePlaceholder ? [created] : [...current.present.items, created];
      setHistory(pushOverlayHistory(current, nextItems, nextItems.length - 1));
    },
    [flushTypingBurst, readLivePlayheadMs, setHistory],
  );

  const handleDeleteSelected = useCallback(() => {
    flushTypingBurst();
    setSubmitError(null);
    const current = historyRef.current;
    if (current.present.items.length <= 1) return;
    const idx = current.present.selectedIndex;
    const nextItems = current.present.items.filter((_item, itemIdx) => itemIdx !== idx);
    const nextIndex = Math.min(idx, nextItems.length - 1);
    setHistory(pushOverlayHistory(current, nextItems, nextIndex));
  }, [flushTypingBurst, setHistory]);

  const handleUndo = useCallback(() => {
    flushTypingBurst();
    sliderStartSnapshotRef.current = null;
    if (submittingRef.current) return;
    const next = undoOverlayHistory(historyRef.current);
    if (next !== historyRef.current) {
      setSubmitError(null);
      setHistory(next);
    }
  }, [flushTypingBurst, setHistory]);

  const handleRedo = useCallback(() => {
    flushTypingBurst();
    sliderStartSnapshotRef.current = null;
    if (submittingRef.current) return;
    const next = redoOverlayHistory(historyRef.current);
    if (next !== historyRef.current) {
      setSubmitError(null);
      setHistory(next);
    }
  }, [flushTypingBurst, setHistory]);

  const handleApplyStylePreset = useCallback(
    (presetID: OverlayTextStylePresetID) => {
      commitSelectedPatch(applyOverlayStylePreset(presetID));
    },
    [commitSelectedPatch],
  );

  const handleResetTextStyle = useCallback(() => {
    commitSelectedPatch({
      fontFamily: fontCatalogRef.current?.default_family ?? "",
      fontWeight: "normal",
      fontSizePct: 5,
      color: "white",
      opacityPct: 100,
    });
  }, [commitSelectedPatch]);

  const handleResetTransform = useCallback(() => {
    commitSelectedPatch({
      backdrop: "outline",
      positionXPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.xPermille,
      positionYPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.yPermille,
    });
  }, [commitSelectedPatch]);

  const handleSetIn = useCallback(() => {
    const item = historyRef.current.present.items[historyRef.current.present.selectedIndex];
    if (!item || durationMsRef.current < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    const clamped = readLivePlayheadMs();
    if (item.endMs - clamped < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    commitSelectedPatch({ startMs: clamped, startInput: formatTrimTimecode(clamped) });
  }, [commitSelectedPatch, readLivePlayheadMs]);

  const handleSetOut = useCallback(() => {
    const item = historyRef.current.present.items[historyRef.current.present.selectedIndex];
    if (!item || durationMsRef.current < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    const clamped = readLivePlayheadMs();
    if (clamped - item.startMs < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) return;
    commitSelectedPatch({ endMs: clamped, endInput: formatTrimTimecode(clamped) });
  }, [commitSelectedPatch, readLivePlayheadMs]);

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

  const startStageItemDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, index: number) => {
      if (submittingRef.current || sourceTooShortFlag(durationMsRef.current) || event.button !== 0)
        return;
      event.preventDefault();
      event.stopPropagation();
      flushTypingBurst();
      event.currentTarget.focus({ preventScroll: true });
      const current = historyRef.current;
      const item = current.present.items[index];
      if (!item) return;
      const startSnapshot = current.present;
      if (current.present.selectedIndex !== index) {
        setHistory({
          ...current,
          present: { ...current.present, selectedIndex: index },
        });
      }
      stageDragRef.current = {
        pointerId: event.pointerId,
        itemIndex: index,
        startClientX: event.clientX,
        startClientY: event.clientY,
        origXPermille: item.positionXPermille,
        origYPermille: item.positionYPermille,
        startSnapshot,
      };
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [flushTypingBurst, setHistory],
  );

  const moveStageItemDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = stageDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      if (videoRect.width <= 0 || videoRect.height <= 0) return;
      const rawX =
        drag.origXPermille + ((event.clientX - drag.startClientX) / videoRect.width) * 1000;
      const rawY =
        drag.origYPermille + ((event.clientY - drag.startClientY) / videoRect.height) * 1000;
      const snapped = snapOverlayCoords(rawX, rawY, snapEnabledRef.current);
      setSnapGuides({ x: snapped.snappedX, y: snapped.snappedY });
      previewItemPatchAt(drag.itemIndex, {
        positionXPermille: snapped.xPermille,
        positionYPermille: snapped.yPermille,
      });
    },
    [previewItemPatchAt, videoRect.height, videoRect.width],
  );

  const endStageItemDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = stageDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      stageDragRef.current = null;
      setSnapGuides({ x: null, y: null });
      tryReleasePointer(event.currentTarget, event.pointerId);
      const current = historyRef.current;
      setHistory(
        pushOverlayHistory(current, current.present.items, drag.itemIndex, drag.startSnapshot),
      );
    },
    [setHistory],
  );

  const handleStageItemKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
      if (submittingRef.current || sourceTooShortFlag(durationMsRef.current)) return;
      const step = event.shiftKey ? 50 : 10;
      const item = historyRef.current.present.items[index];
      if (!item) return;
      let dx = 0;
      let dy = 0;
      if (event.key === "ArrowLeft") dx = -step;
      else if (event.key === "ArrowRight") dx = step;
      else if (event.key === "ArrowUp") dy = -step;
      else if (event.key === "ArrowDown") dy = step;
      if (dx === 0 && dy === 0) return;
      event.preventDefault();
      event.stopPropagation();
      commitItemPatchAt(index, {
        positionXPermille: clampOverlayDragPermille(item.positionXPermille + dx),
        positionYPermille: clampOverlayDragPermille(item.positionYPermille + dy),
      });
    },
    [commitItemPatchAt],
  );

  const getSnapshot = useCallback(() => historyRef.current.present, []);

  const handleCommitDragSnapshot = useCallback(
    (index: number, startSnapshot: OverlayTextSnapshot) => {
      const current = historyRef.current;
      setHistory(pushOverlayHistory(current, current.present.items, index, startSnapshot));
    },
    [setHistory],
  );

  const handleToggleSnap = useCallback(() => {
    setSnapEnabled((prev) => !prev);
  }, []);

  const validation = useMemo(
    () => validateOverlayTextDraft(items, durationMs),
    [durationMs, items],
  );
  const sourceTooShort = sourceTooShortFlag(durationMs);
  const controlsDisabled = submitting || sourceTooShort;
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
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setSubmitError(null);
    pauseVideo();
    try {
      await onSubmit({
        kind: "video_overlay_text",
        sourceNodeID,
        sourceAssetID,
        items: validation.payload,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setSubmitError(formatVideoOverlayTextError(cause));
    } finally {
      if (mountedRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
        onSubmittingChange(false);
      }
    }
  }, [onSubmit, onSubmittingChange, pauseVideo, sourceAssetID, sourceNodeID, validation]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!isTextEntryTarget(event.target)) {
        if (isUndoShortcut(event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          handleUndo();
          return;
        }
        if (isRedoShortcut(event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          handleRedo();
          return;
        }
      }
      if (event.key === "Home" && !blocksMediaEditorSpaceShortcut(event.target)) {
        if (durationMsRef.current <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        seekVideo(0);
        return;
      }
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isTextEntryTarget(event.target) &&
        !controlsDisabled
      ) {
        const lower = event.key.toLowerCase();
        if (lower === "i") {
          event.preventDefault();
          event.stopPropagation();
          handleSetIn();
          return;
        }
        if (lower === "o") {
          event.preventDefault();
          event.stopPropagation();
          handleSetOut();
          return;
        }
        if (lower === "n") {
          event.preventDefault();
          event.stopPropagation();
          setSnapEnabled((prev) => !prev);
          return;
        }
        if (event.key === "Delete" && historyRef.current.present.items.length > 1) {
          event.preventDefault();
          event.stopPropagation();
          handleDeleteSelected();
          return;
        }
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [
      controlsDisabled,
      handleDeleteSelected,
      handleRedo,
      handleSetIn,
      handleSetOut,
      handleUndo,
      seekVideo,
      togglePlayback,
    ],
  );

  useLayoutEffect(() => {
    onToolHandleChange({
      isDirty,
      canSubmit: validation.valid,
      commitLabel: messages.videoOverlayTextConfirm(),
      submit: handleConfirm,
      onKeyDown: handleKeyDown,
    });
    return () => onToolHandleChange(null);
  }, [handleConfirm, handleKeyDown, isDirty, messages, onToolHandleChange, validation.valid]);

  const visibleItems = useMemo(
    () => listVisibleOverlayItems(items, playheadMs, durationMs, paused),
    [durationMs, items, paused, playheadMs],
  );

  const canSetIn = Boolean(
    !controlsDisabled &&
    selectedItem &&
    durationMs >= MIN_VIDEO_OVERLAY_TEXT_DURATION_MS &&
    selectedItem.endMs - clampPlayheadMs(playheadMs, durationMs) >=
      MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  );
  const canSetOut = Boolean(
    !controlsDisabled &&
    selectedItem &&
    durationMs >= MIN_VIDEO_OVERLAY_TEXT_DURATION_MS &&
    clampPlayheadMs(playheadMs, durationMs) - selectedItem.startMs >=
      MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  );

  const playheadText = formatTrimTimecode(playheadMs);
  const durationText = formatTrimTimecode(durationMs);

  const handleToggleLoop = useCallback(() => setLoop((current) => !current), []);

  const transportRight = useMemo(
    () => (
      <>
        <TooltipHint
          label={`${messages.videoOverlayTextSetIn()} (I)`}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid="video-overlay-set-in"
            aria-label={messages.videoOverlayTextSetIn()}
            disabled={!canSetIn}
            onClick={handleSetIn}
          >
            <ArrowRightToLine size={13} aria-hidden="true" />
          </button>
        </TooltipHint>
        <TooltipHint
          label={`${messages.videoOverlayTextSetOut()} (O)`}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid="video-overlay-set-out"
            aria-label={messages.videoOverlayTextSetOut()}
            disabled={!canSetOut}
            onClick={handleSetOut}
          >
            <ArrowLeftToLine size={13} aria-hidden="true" />
          </button>
        </TooltipHint>
      </>
    ),
    [canSetIn, canSetOut, handleSetIn, handleSetOut, messages],
  );

  useLayoutEffect(() => {
    syncHandlers(
      {
        onLoadedMetadata: syncMetadataFromVideo,
        onDurationChange: syncMetadataFromVideo,
        onPlay: () => {
          setPaused(false);
          pausedRef.current = false;
        },
        onPause: (event) => {
          // Trigger: browser emits pause(ended=true) right before ended at EOF.
          // Without this guard, pausedRef flips true and handleEnded aborts loop replay.
          // Guarded by tests/videoEditorPlaybackTools.test.tsx natural-end loop cases.
          if (event.currentTarget.ended) return;
          setPaused(true);
          pausedRef.current = true;
        },
        onTimeUpdate: handleTimeUpdate,
        onEnded: handleEnded,
        onError: () => setVideoError(messages.videoOverlayTextVideoLoadFailed()),
      },
      {
        onClick: togglePlayback,
      },
    );
  }, [
    handleEnded,
    handleTimeUpdate,
    messages,
    syncHandlers,
    syncMetadataFromVideo,
    togglePlayback,
  ]);

  useLayoutEffect(() => {
    syncChrome({
      viewerHeader: {
        durationText,
        durationAriaLabel: messages.videoOverlayTextOutputDurationAria(),
        durationTestID: "video-overlay-header-duration",
        playheadText,
        playheadAriaLabel: messages.videoOverlayTextPlayheadAria(),
        playheadTestID: "video-overlay-playhead-clock",
      },
      stage: {
        stageAriaHidden: false,
        stageTestID: "video-overlay-stage",
        stageFlush: true,
        videoTestID: "video-overlay-video",
        videoAriaLabel: messages.videoOverlayTextVideoAriaLabel(),
        videoOffscreen: false,
      },
      transport: {
        paused,
        disabled: durationMs <= 0,
        loop,
        playLabel: messages.videoOverlayTextPlay(),
        pauseLabel: messages.videoOverlayTextPause(),
        homeTestID: "video-overlay-home",
        playTestID: "video-overlay-play-toggle",
        loopTestID: "video-overlay-loop-toggle",
        volumeTestID: "video-overlay-volume",
        onJumpToStart: handleJumpToStart,
        onTogglePlay: togglePlayback,
        onToggleLoop: handleToggleLoop,
        right: transportRight,
      },
    });
  }, [
    durationMs,
    durationText,
    handleJumpToStart,
    handleToggleLoop,
    loop,
    messages,
    paused,
    playheadText,
    syncChrome,
    togglePlayback,
    transportRight,
  ]);

  return (
    <>
      {createPortal(
        <>
          <div
            data-testid="video-overlay-rect"
            className="media-editor-overlay-layer"
            style={
              {
                left: `${videoRect.left}px`,
                top: `${videoRect.top}px`,
                width: `${videoRect.width}px`,
                height: `${videoRect.height}px`,
                "--overlay-safe-margin": `${VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO * 100}%`,
              } as CSSProperties
            }
          >
            {snapGuides.x !== null ? (
              <div
                data-testid="video-overlay-snap-x"
                className="media-editor-snap-guide is-vertical"
                style={{ left: `${snapGuides.x / 10}%` }}
                aria-hidden="true"
              />
            ) : null}
            {snapGuides.y !== null ? (
              <div
                data-testid="video-overlay-snap-y"
                className="media-editor-snap-guide is-horizontal"
                style={{ top: `${snapGuides.y / 10}%` }}
                aria-hidden="true"
              />
            ) : null}

            {visibleItems.map(({ item, index }) => {
              const fontSizePx =
                videoRect.height > 0 ? videoRect.height * (item.fontSizePct / 100) : 14;
              // CSS -webkit-text-stroke 为居中描边且 paint-order: stroke fill 仅外半边可见，
              // 故乘 0.12 以匹配后端 ASS 外扩 0.06 的视觉描边厚度
              const strokeWidthPx = Math.max(1, fontSizePx * 0.12);
              const coords = clampOverlayPreviewCoords(
                item.positionXPermille,
                item.positionYPermille,
              );
              const selected = index === selectedIndex;
              const itemStyle = {
                left: `${coords.xPct}%`,
                top: `${coords.yPct}%`,
                fontSize: `${fontSizePx}px`,
                fontFamily: overlayFontFamilyCSS(item.fontFamily),
                fontWeight: item.fontWeight === "bold" ? 700 : 400,
                opacity: item.opacityPct / 100,
                "--overlay-stroke-width": `${strokeWidthPx}px`,
              } as CSSProperties;
              return (
                <div
                  key={item.id}
                  tabIndex={controlsDisabled ? -1 : 0}
                  role="group"
                  aria-label={messages.videoOverlayTextDragAria(index + 1)}
                  data-testid={`video-overlay-preview-item-${index}`}
                  data-media-focus="inset"
                  data-pos-x={item.positionXPermille}
                  data-pos-y={item.positionYPermille}
                  data-overlay-color={item.color}
                  data-overlay-contrast={overlayContrastForColor(item.color)}
                  data-overlay-backdrop={item.backdrop}
                  data-selected={selected ? "true" : undefined}
                  className={cn("media-editor-overlay-item", selected && "is-selected")}
                  style={itemStyle}
                  onPointerDown={(event) => startStageItemDrag(event, index)}
                  onPointerMove={moveStageItemDrag}
                  onPointerUp={endStageItemDrag}
                  onPointerCancel={endStageItemDrag}
                  onLostPointerCapture={endStageItemDrag}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleSelectItem(index);
                  }}
                  onKeyDown={(event) => handleStageItemKeyDown(event, index)}
                >
                  {item.text}
                </div>
              );
            })}
          </div>

          {videoError ? (
            <div role="alert" className="media-editor-stage-error">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{videoError}</span>
            </div>
          ) : null}
        </>,
        slots.stageOverlay,
      )}

      {sourceTooShort || inlineErrorMessage || submitError
        ? createPortal(
            <div className="media-editor-stage-alerts">
              {sourceTooShort ? (
                <div
                  role="alert"
                  data-testid="video-overlay-short-notice"
                  className="media-editor-banner is-warning"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{messages.videoOverlayTextSourceTooShort()}</span>
                </div>
              ) : null}
              {inlineErrorMessage ? (
                <div
                  role="alert"
                  data-testid="video-overlay-validation-error"
                  className="media-editor-banner is-error"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{inlineErrorMessage}</span>
                </div>
              ) : null}
              {submitError ? (
                <div
                  role="alert"
                  data-testid="video-overlay-error"
                  className="media-editor-banner is-error"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span className="min-w-0 flex-1 break-words">{submitError}</span>
                </div>
              ) : null}
            </div>,
            slots.alerts,
          )
        : null}

      {createPortal(
        <VideoOverlayTextTimeline
          items={items}
          selectedIndex={selectedIndex}
          durationMs={durationMs}
          playheadMs={playheadMs}
          controlsDisabled={controlsDisabled}
          submitting={submitting}
          canUndo={canUndo}
          snapEnabled={snapEnabled}
          getSnapshot={getSnapshot}
          onSelectItem={handleSelectItem}
          onAddPreset={handleAddPreset}
          onDeleteSelected={handleDeleteSelected}
          onUndo={handleUndo}
          onToggleSnap={handleToggleSnap}
          onSeek={seekVideo}
          onPause={pauseVideo}
          onFlushTyping={flushTypingBurst}
          onPreviewItemPatch={previewItemPatchAt}
          onCommitItemPatch={commitItemPatchAt}
          onCommitDragSnapshot={handleCommitDragSnapshot}
        />,
        slots.timeline,
      )}

      {createPortal(
        <VideoOverlayTextSidebar
          selectedItem={selectedItem}
          disabled={controlsDisabled}
          submitting={submitting}
          canSubmit={validation.valid}
          defaultFontFamily={defaultFontFamily}
          fontCatalog={fontCatalog}
          fontLoading={fontLoading}
          fontLoadError={fontLoadError}
          onRetryFonts={loadFonts}
          onApplyTextEdit={handleApplyTextEdit}
          onTypingBlur={flushTypingBurst}
          onCommitPatch={commitSelectedPatch}
          onSliderPatch={handleSliderPatch}
          onSliderCommit={handleSliderCommit}
          onApplyStylePreset={handleApplyStylePreset}
          onResetTextStyle={handleResetTextStyle}
          onResetTransform={handleResetTransform}
          onCancel={onRequestClose}
          onConfirm={() => void handleConfirm()}
        />,
        slots.inspector,
      )}
    </>
  );
}

function sourceTooShortFlag(durationMs: number): boolean {
  return durationMs > 0 && durationMs < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS;
}
