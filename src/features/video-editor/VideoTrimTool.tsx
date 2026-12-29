import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  InspectorRow,
  InspectorSection,
  InspectorValueWell,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import {
  DecorativeWaveformBars,
  MEDIA_EDITOR_A1_DECORATIVE_BARS,
  MEDIA_EDITOR_RULER_STOPS,
} from "@/components/shared/MediaEditorShell";
import { MIN_VIDEO_TRIM_DURATION_MS, formatVideoTrimError } from "@/components/shared/videoTrim";
import { Button } from "@/components/ui/button";
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  CircleAlert,
  LoaderCircle,
} from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { blocksMediaEditorSpaceShortcut, isTextEntryTarget } from "@/lib/uiTargets";
import type { VideoEditorToolProps } from "./videoEditorTools";
import { resolveInitialVideoDurationMs } from "./videoWorkbenchHost";
import {
  TRIM_STEP_LARGE_MS,
  TRIM_STEP_SMALL_MS,
  applySetInFromPlayhead,
  applySetOutFromPlayhead,
  clampPlayheadMs,
  clampTrimEndMs,
  clampTrimStartMs,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
  validateVideoTrimRange,
} from "./videoTrimModel";

type TimelineDragKind = "start" | "end" | "playhead";

interface ActiveTimelineDrag {
  readonly kind: TimelineDragKind;
  readonly pointerId: number;
}

export function VideoTrimTool({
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
  const { videoEl, slots, syncChrome, syncHandlers, videoLoadFailed } = host;
  const initialDurationMs = normalizeDurationMs(media.duration_ms);
  const [durationMs, setDurationMs] = useState(() =>
    resolveInitialVideoDurationMs(initialDurationMs, videoEl, normalizeDurationMs),
  );
  const [startMs, setStartMs] = useState(0);
  const [endMs, setEndMs] = useState(durationMs);
  const [startInput, setStartInput] = useState(() => formatTrimTimecode(0));
  const [endInput, setEndInput] = useState(() => formatTrimTimecode(durationMs));
  const [playheadMs, setPlayheadMs] = useState(() =>
    clampPlayheadMs((videoEl?.currentTime ?? 0) * 1000, durationMs),
  );
  const [paused, setPaused] = useState(true);
  const [loop, setLoop] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(() =>
    videoLoadFailed ? messages.videoTrimVideoLoadFailed() : null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveTimelineDrag | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const startMsRef = useRef(startMs);
  const endMsRef = useRef(endMs);
  const durationMsRef = useRef(durationMs);
  const playheadMsRef = useRef(playheadMs);
  const pausedRef = useRef(paused);
  const loopRef = useRef(loop);

  startMsRef.current = startMs;
  endMsRef.current = endMs;
  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  pausedRef.current = paused;
  loopRef.current = loop;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onSubmittingChange(false);
    };
  }, [onSubmittingChange]);

  const parsedStartMs = useMemo(() => parseTrimTimecode(startInput), [startInput]);
  const parsedEndMs = useMemo(() => parseTrimTimecode(endInput), [endInput]);

  const validation = useMemo(
    () => validateVideoTrimRange(parsedStartMs, parsedEndMs, durationMs),
    [durationMs, parsedEndMs, parsedStartMs],
  );
  const sourceTooShort = durationMs > 0 && durationMs <= MIN_VIDEO_TRIM_DURATION_MS;
  const controlsDisabled = submitting || durationMs <= MIN_VIDEO_TRIM_DURATION_MS;
  const fullRangeStart = formatTrimTimecode(0);
  const fullRangeEnd = formatTrimTimecode(durationMs);
  const isDirty =
    startMs !== 0 ||
    endMs !== durationMs ||
    startInput !== fullRangeStart ||
    endInput !== fullRangeEnd;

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

  const applyRange = useCallback((nextStart: number, nextEnd: number) => {
    setStartMs(nextStart);
    setEndMs(nextEnd);
    startMsRef.current = nextStart;
    endMsRef.current = nextEnd;
    setStartInput(formatTrimTimecode(nextStart));
    setEndInput(formatTrimTimecode(nextEnd));
    setSubmitError(null);
  }, []);

  const syncDurationFromVideo = useCallback(() => {
    // 以源素材记录的 duration_ms 为准，防止 NTSC 等非整数帧率视频因播放器舍入（如 1001ms vs 1000ms）导致提交越界
    if (normalizeDurationMs(media.duration_ms) > 0) return;
    if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    const nextDuration = normalizeDurationMs(videoEl.duration * 1000);
    if (nextDuration <= 0 || nextDuration === durationMsRef.current) return;
    const wasFullRange = startMsRef.current === 0 && endMsRef.current === durationMsRef.current;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
    if (wasFullRange) {
      applyRange(0, nextDuration);
    } else {
      const nextStart = clampTrimStartMs(startMsRef.current, endMsRef.current, nextDuration);
      const nextEnd = clampTrimEndMs(endMsRef.current, nextStart, nextDuration);
      applyRange(nextStart, nextEnd);
    }
  }, [applyRange, media.duration_ms, videoEl]);

  const togglePlayback = useCallback(() => {
    if (!videoEl || durationMsRef.current <= 0) return;
    if (!videoEl.paused) {
      videoEl.pause();
      setPaused(true);
      pausedRef.current = true;
      return;
    }
    const curStart = startMsRef.current;
    const curEnd = endMsRef.current;
    const curPlayhead = playheadMsRef.current;
    if (curEnd > curStart && (curPlayhead < curStart || curPlayhead >= curEnd)) {
      videoEl.currentTime = curStart / 1000;
      setPlayheadMs(curStart);
      playheadMsRef.current = curStart;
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

  const handleTimeUpdate = useCallback(() => {
    if (!videoEl) return;
    const currentMs = clampPlayheadMs(videoEl.currentTime * 1000, durationMsRef.current);
    const curStart = startMsRef.current;
    const curEnd = endMsRef.current;
    if (
      !videoEl.paused &&
      durationMsRef.current > MIN_VIDEO_TRIM_DURATION_MS &&
      curEnd > curStart &&
      currentMs >= curEnd
    ) {
      if (loopRef.current) {
        videoEl.currentTime = curStart / 1000;
        setPlayheadMs(curStart);
        playheadMsRef.current = curStart;
      } else {
        videoEl.pause();
        videoEl.currentTime = curEnd / 1000;
        setPlayheadMs(curEnd);
        playheadMsRef.current = curEnd;
        setPaused(true);
        pausedRef.current = true;
      }
      return;
    }
    setPlayheadMs(currentMs);
    playheadMsRef.current = currentMs;
  }, [videoEl]);

  const handleEnded = useCallback(() => {
    if (!videoEl) return;
    const curStart = startMsRef.current;
    const curEnd = endMsRef.current;
    if (
      loopRef.current &&
      !pausedRef.current &&
      durationMsRef.current > MIN_VIDEO_TRIM_DURATION_MS &&
      curEnd > curStart
    ) {
      videoEl.currentTime = curStart / 1000;
      setPlayheadMs(curStart);
      playheadMsRef.current = curStart;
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

  const applyTimelinePosition = useCallback(
    (kind: TimelineDragKind, rawMs: number) => {
      const curDuration = durationMsRef.current;
      if (kind === "playhead") {
        seekVideo(rawMs);
        return;
      }
      // Pause immediately when adjusting In/Out handles so the preview frame matches the handle
      pauseVideo();
      if (kind === "start") {
        const nextStart = clampTrimStartMs(rawMs, endMsRef.current, curDuration);
        applyRange(nextStart, endMsRef.current);
        seekVideo(nextStart);
      } else {
        const nextEnd = clampTrimEndMs(rawMs, startMsRef.current, curDuration);
        applyRange(startMsRef.current, nextEnd);
        seekVideo(nextEnd);
      }
    },
    [applyRange, pauseVideo, seekVideo],
  );

  const startTimelineDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, kind: TimelineDragKind) => {
      if (controlsDisabled || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragRef.current = { kind, pointerId: event.pointerId };
      tryCapturePointer(event.currentTarget, event.pointerId);
      const ms = pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current);
      applyTimelinePosition(kind, ms);
    },
    [applyTimelinePosition, controlsDisabled],
  );

  const moveTimelineDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const ms = pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current);
      applyTimelinePosition(active.kind, ms);
    },
    [applyTimelinePosition],
  );

  const endTimelineDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handleSliderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, kind: TimelineDragKind) => {
      if (controlsDisabled) return;
      const step = event.shiftKey ? TRIM_STEP_LARGE_MS : TRIM_STEP_SMALL_MS;
      let nextMs: number | null = null;
      let current = playheadMsRef.current;
      if (kind === "start") current = startMsRef.current;
      else if (kind === "end") current = endMsRef.current;

      if (event.key === "ArrowLeft") nextMs = current - step;
      else if (event.key === "ArrowRight") nextMs = current + step;
      else if (event.key === "Home") nextMs = 0;
      else if (event.key === "End") nextMs = durationMsRef.current;

      if (nextMs === null) return;
      event.preventDefault();
      event.stopPropagation();
      applyTimelinePosition(kind, nextMs);
    },
    [applyTimelinePosition, controlsDisabled],
  );

  const handleStartInputChange = useCallback(
    (value: string) => {
      setStartInput(value);
      setSubmitError(null);
      const parsed = parseTrimTimecode(value);
      if (parsed !== null) {
        setStartMs(parsed);
        startMsRef.current = parsed;
        if (parsed >= 0 && parsed <= durationMsRef.current) {
          pauseVideo();
          seekVideo(parsed);
        }
      }
    },
    [pauseVideo, seekVideo],
  );

  const handleEndInputChange = useCallback(
    (value: string) => {
      setEndInput(value);
      setSubmitError(null);
      const parsed = parseTrimTimecode(value);
      if (parsed !== null) {
        setEndMs(parsed);
        endMsRef.current = parsed;
        if (parsed >= 0 && parsed <= durationMsRef.current) {
          pauseVideo();
          seekVideo(parsed);
        }
      }
    },
    [pauseVideo, seekVideo],
  );

  const handleSetIn = useCallback(() => {
    if (controlsDisabled) return;
    const next = applySetInFromPlayhead(
      playheadMsRef.current,
      endMsRef.current,
      durationMsRef.current,
    );
    if (!next) return;
    applyRange(next.startMs, next.endMs);
  }, [applyRange, controlsDisabled]);

  const handleSetOut = useCallback(() => {
    if (controlsDisabled) return;
    const next = applySetOutFromPlayhead(
      playheadMsRef.current,
      startMsRef.current,
      durationMsRef.current,
    );
    if (!next) return;
    applyRange(next.startMs, next.endMs);
  }, [applyRange, controlsDisabled]);

  const handleReset = useCallback(() => {
    if (submitting || durationMsRef.current <= 0) return;
    pauseVideo();
    applyRange(0, durationMsRef.current);
    seekVideo(0);
  }, [applyRange, pauseVideo, seekVideo, submitting]);

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || parsedStartMs === null || parsedEndMs === null) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setSubmitError(null);
    pauseVideo();
    try {
      await onSubmit({
        kind: "video_trim",
        sourceNodeID,
        sourceAssetID,
        startMs: parsedStartMs,
        endMs: parsedEndMs,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setSubmitError(formatVideoTrimError(cause));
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
    parsedEndMs,
    parsedStartMs,
    pauseVideo,
    sourceAssetID,
    sourceNodeID,
    validation.valid,
  ]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [controlsDisabled, handleSetIn, handleSetOut, seekVideo, togglePlayback],
  );

  useLayoutEffect(() => {
    onToolHandleChange({
      isDirty,
      canSubmit: validation.valid,
      commitLabel: messages.videoTrimConfirm(),
      submit: handleConfirm,
      onKeyDown: handleKeyDown,
    });
    return () => onToolHandleChange(null);
  }, [handleConfirm, handleKeyDown, isDirty, messages, onToolHandleChange, validation.valid]);

  const canSetIn =
    !controlsDisabled && applySetInFromPlayhead(playheadMs, endMs, durationMs) !== null;
  const canSetOut =
    !controlsDisabled && applySetOutFromPlayhead(playheadMs, startMs, durationMs) !== null;

  let inlineValidationMessage: string | null = null;
  if (!sourceTooShort && !validation.valid) {
    if (validation.reason === "invalid_format") {
      inlineValidationMessage = messages.videoTrimInvalidTimeFormat();
    } else if (validation.reason === "invalid_range") {
      inlineValidationMessage = messages.errVideoTrimInvalidRange();
    } else if (validation.reason === "too_short") {
      inlineValidationMessage = messages.errVideoTrimTooShort();
    }
  }

  const startPct = percentOnTrack(clampPlayheadMs(startMs, durationMs), durationMs);
  const endPct = percentOnTrack(clampPlayheadMs(endMs, durationMs), durationMs);
  const playheadPct = percentOnTrack(clampPlayheadMs(playheadMs, durationMs), durationMs);
  const effectiveClipMs =
    parsedStartMs !== null && parsedEndMs !== null && parsedEndMs > parsedStartMs
      ? parsedEndMs - parsedStartMs
      : 0;
  const clipDurationText = formatTrimTimecode(effectiveClipMs);
  const playheadText = formatTrimTimecode(playheadMs);

  const handleToggleLoop = useCallback(() => setLoop((current) => !current), []);

  const transportRight = useMemo(
    () => (
      <>
        <TooltipHint
          label={`${messages.videoTrimSetIn()} (I)`}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid="video-trim-set-in"
            aria-label={messages.videoTrimSetIn()}
            disabled={!canSetIn}
            onClick={handleSetIn}
          >
            <ArrowRightToLine size={13} aria-hidden="true" />
          </button>
        </TooltipHint>
        <TooltipHint
          label={`${messages.videoTrimSetOut()} (O)`}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid="video-trim-set-out"
            aria-label={messages.videoTrimSetOut()}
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
        onLoadedMetadata: syncDurationFromVideo,
        onDurationChange: syncDurationFromVideo,
        onPlay: () => {
          setPaused(false);
          pausedRef.current = false;
        },
        onPause: (event) => {
          // Trigger: browser emits pause(ended=true) right before ended at EOF.
          // Without this guard, pausedRef flips true and handleEnded aborts loop replay.
          // Guarded by tests/videoEditorPlaybackTools.test.tsx ("loops across ended sequence...").
          if (event.currentTarget.ended) return;
          setPaused(true);
          pausedRef.current = true;
        },
        onTimeUpdate: handleTimeUpdate,
        onEnded: handleEnded,
        onError: () => setVideoError(messages.videoTrimVideoLoadFailed()),
      },
      {
        onClick: togglePlayback,
      },
    );
  }, [
    handleEnded,
    handleTimeUpdate,
    messages,
    syncDurationFromVideo,
    syncHandlers,
    togglePlayback,
  ]);

  useLayoutEffect(() => {
    syncChrome({
      viewerHeader: {
        durationText: clipDurationText,
        durationAriaLabel: messages.videoTrimOutputDurationAria(),
        durationTestID: "video-trim-header-duration",
        playheadText,
        playheadAriaLabel: messages.videoTrimPlayheadAria(),
        playheadTestID: "video-trim-playhead-clock",
      },
      stage: {
        stageAriaHidden: false,
        stageTestID: "video-trim-stage",
        stageFlush: false,
        videoTestID: "video-trim-video",
        videoAriaLabel: messages.videoTrimVideoAriaLabel(),
        videoOffscreen: false,
      },
      transport: {
        paused,
        disabled: durationMs <= 0,
        loop,
        playLabel: messages.videoTrimPlay(),
        pauseLabel: messages.videoTrimPause(),
        homeTestID: "video-trim-home",
        playTestID: "video-trim-play-toggle",
        loopTestID: "video-trim-loop-toggle",
        volumeTestID: "video-trim-volume",
        onJumpToStart: handleJumpToStart,
        onTogglePlay: togglePlayback,
        onToggleLoop: handleToggleLoop,
        right: transportRight,
      },
    });
  }, [
    clipDurationText,
    durationMs,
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
      {videoError
        ? createPortal(
            <div role="alert" className="media-editor-stage-error">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{videoError}</span>
            </div>,
            slots.stageOverlay,
          )
        : null}

      {sourceTooShort || inlineValidationMessage || submitError
        ? createPortal(
            <div className="media-editor-stage-alerts">
              {sourceTooShort ? (
                <div
                  role="alert"
                  data-testid="video-trim-short-notice"
                  className="media-editor-banner is-warning"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{messages.videoTrimSourceTooShort()}</span>
                </div>
              ) : null}
              {inlineValidationMessage ? (
                <div
                  role="alert"
                  data-testid="video-trim-validation-error"
                  className="media-editor-banner is-error"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{inlineValidationMessage}</span>
                </div>
              ) : null}
              {submitError ? (
                <div
                  role="alert"
                  data-testid="video-trim-error"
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
        <div className="media-editor-timeline-dock">
          <div className="media-editor-tl-grid">
            <div className="media-editor-tl-hdrs">
              <div className="media-editor-tl-tc-corner" data-testid="video-trim-tl-clock">
                {playheadText}
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge">
                  <span className="media-editor-trk-code">V1</span>
                  <span>{messages.videoEditorTrackVideo()}</span>
                </span>
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge is-audio">
                  <span className="media-editor-trk-code">A1</span>
                  <span>{messages.videoEditorTrackAudio()}</span>
                </span>
              </div>
            </div>

            <div className="media-editor-tl-tracks">
              <div className="media-editor-tl-ruler" aria-hidden="true">
                {MEDIA_EDITOR_RULER_STOPS.map((stop) => (
                  <span key={stop}>{formatFrameTimestampTenths(durationMs * stop)}</span>
                ))}
              </div>

              <div
                ref={trackRef}
                data-testid="video-trim-timeline-track"
                role="group"
                aria-label={messages.videoTrimTimelineAriaLabel()}
                className="media-editor-tl-lane-area"
                onPointerDown={(event) => startTimelineDrag(event, "playhead")}
                onPointerMove={moveTimelineDrag}
                onPointerUp={endTimelineDrag}
                onPointerCancel={endTimelineDrag}
                onLostPointerCapture={endTimelineDrag}
              >
                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div className="media-editor-v-strip" />
                </div>
                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div className="media-editor-a1-strip">
                    <DecorativeWaveformBars
                      bars={MEDIA_EDITOR_A1_DECORATIVE_BARS}
                      barClassName="media-editor-a1-bar"
                    />
                  </div>
                </div>

                <div
                  className="media-editor-trim-mask is-left"
                  style={{ width: `${startPct}%` }}
                  aria-hidden="true"
                />
                <div
                  className="media-editor-trim-mask is-right"
                  style={{ width: `${Math.max(0, 100 - endPct)}%` }}
                  aria-hidden="true"
                />
                <div
                  className="media-editor-trim-box"
                  style={{
                    left: `${startPct}%`,
                    width: `${Math.max(0, endPct - startPct)}%`,
                  }}
                  aria-hidden="true"
                />

                <div
                  role="slider"
                  tabIndex={controlsDisabled ? -1 : 0}
                  data-testid="video-trim-handle-start"
                  data-media-focus="outer"
                  aria-label={messages.videoTrimHandleStart()}
                  aria-valuemin={0}
                  aria-valuemax={durationMs}
                  aria-valuenow={clampPlayheadMs(startMs, durationMs)}
                  aria-valuetext={formatTrimTimecode(startMs)}
                  aria-disabled={controlsDisabled || undefined}
                  className="media-editor-trim-handle is-start"
                  style={{ left: `${startPct}%` }}
                  onPointerDown={(event) => startTimelineDrag(event, "start")}
                  onPointerMove={moveTimelineDrag}
                  onPointerUp={endTimelineDrag}
                  onPointerCancel={endTimelineDrag}
                  onLostPointerCapture={endTimelineDrag}
                  onKeyDown={(event) => handleSliderKeyDown(event, "start")}
                />
                <div
                  role="slider"
                  tabIndex={controlsDisabled ? -1 : 0}
                  data-testid="video-trim-handle-end"
                  data-media-focus="outer"
                  aria-label={messages.videoTrimHandleEnd()}
                  aria-valuemin={0}
                  aria-valuemax={durationMs}
                  aria-valuenow={clampPlayheadMs(endMs, durationMs)}
                  aria-valuetext={formatTrimTimecode(endMs)}
                  aria-disabled={controlsDisabled || undefined}
                  className="media-editor-trim-handle is-end"
                  style={{ left: `${endPct}%` }}
                  onPointerDown={(event) => startTimelineDrag(event, "end")}
                  onPointerMove={moveTimelineDrag}
                  onPointerUp={endTimelineDrag}
                  onPointerCancel={endTimelineDrag}
                  onLostPointerCapture={endTimelineDrag}
                  onKeyDown={(event) => handleSliderKeyDown(event, "end")}
                />
                <div
                  role="slider"
                  tabIndex={controlsDisabled ? -1 : 0}
                  data-testid="video-trim-playhead"
                  data-media-focus="outer"
                  aria-label={messages.videoTrimPlayhead()}
                  aria-valuemin={0}
                  aria-valuemax={durationMs}
                  aria-valuenow={clampPlayheadMs(playheadMs, durationMs)}
                  aria-valuetext={formatTrimTimecode(playheadMs)}
                  aria-disabled={controlsDisabled || undefined}
                  className="media-editor-tl-playhead"
                  style={{ left: `${playheadPct}%` }}
                  onPointerDown={(event) => startTimelineDrag(event, "playhead")}
                  onPointerMove={moveTimelineDrag}
                  onPointerUp={endTimelineDrag}
                  onPointerCancel={endTimelineDrag}
                  onLostPointerCapture={endTimelineDrag}
                  onKeyDown={(event) => handleSliderKeyDown(event, "playhead")}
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
                data-testid="video-trim-cancel"
                disabled={submitting}
                onClick={onRequestClose}
              >
                {messages.videoTrimCancel()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="video-trim-confirm"
                disabled={!validation.valid || submitting}
                aria-busy={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
                <span>{messages.videoTrimConfirm()}</span>
              </Button>
            </div>
          }
        >
          <InspectorSection
            title={messages.videoTrimRangeSection()}
            resetLabel={messages.videoTrimResetRange()}
            resetTestID="video-trim-reset"
            resetDisabled={submitting || durationMs <= 0 || !isDirty}
            onReset={handleReset}
          >
            <InspectorRow label={messages.videoTrimStartLabel()}>
              <div className="media-editor-well media-editor-well--input">
                <input
                  type="text"
                  data-testid="video-trim-start-input"
                  aria-label={messages.videoTrimStartLabel()}
                  disabled={controlsDisabled}
                  value={startInput}
                  onChange={(event) => handleStartInputChange(event.target.value)}
                />
              </div>
            </InspectorRow>
            <InspectorRow label={messages.videoTrimEndLabel()}>
              <div className="media-editor-well media-editor-well--input">
                <input
                  type="text"
                  data-testid="video-trim-end-input"
                  aria-label={messages.videoTrimEndLabel()}
                  disabled={controlsDisabled}
                  value={endInput}
                  onChange={(event) => handleEndInputChange(event.target.value)}
                />
              </div>
            </InspectorRow>
            <InspectorRow label={messages.videoTrimDurationLabel()}>
              <InspectorValueWell value={clipDurationText} testID="video-trim-duration" />
            </InspectorRow>
            <InspectorRow label={messages.videoTrimSourceDurationLabel()}>
              <InspectorValueWell
                value={formatTrimTimecode(durationMs)}
                testID="video-trim-source-duration"
              />
            </InspectorRow>
          </InspectorSection>
        </MediaEditorInspector>,
        slots.inspector,
      )}
    </>
  );
}
