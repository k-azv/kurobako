import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import { MIN_VIDEO_TRIM_DURATION_MS, formatVideoTrimError } from "@/components/shared/videoTrim";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, Pause, Play, RotateCcw, XIcon } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import {
  TRIM_STEP_LARGE_MS,
  TRIM_STEP_SMALL_MS,
  applySetInFromPlayhead,
  applySetOutFromPlayhead,
  clampPlayheadMs,
  clampTrimEndMs,
  clampTrimStartMs,
  createInitialTrimRange,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
  validateVideoTrimRange,
} from "./videoTrimModel";

export interface VideoTrimModalProps {
  open: boolean;
  sourceURL: string;
  sourceName?: string;
  durationMs: number;
  onClose: () => void;
  onSubmit: (startMs: number, endMs: number) => Promise<void>;
}

type TimelineDragKind = "start" | "end" | "playhead";

interface ActiveTimelineDrag {
  readonly kind: TimelineDragKind;
  readonly pointerId: number;
}

const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[contenteditable='true']";

export function VideoTrimModal({
  open,
  sourceURL,
  sourceName,
  durationMs: initialDurationMs,
  onClose,
  onSubmit,
}: VideoTrimModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalizedInitial = normalizeDurationMs(initialDurationMs);
  const [durationMs, setDurationMs] = useState(normalizedInitial);
  const [startMs, setStartMs] = useState(0);
  const [endMs, setEndMs] = useState(normalizedInitial);
  const [startInput, setStartInput] = useState(() => formatTrimTimecode(0));
  const [endInput, setEndInput] = useState(() => formatTrimTimecode(normalizedInitial));
  const [playheadMs, setPlayheadMs] = useState(0);
  const [paused, setPaused] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveTimelineDrag | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const startMsRef = useRef(startMs);
  const endMsRef = useRef(endMs);
  const durationMsRef = useRef(durationMs);
  const playheadMsRef = useRef(playheadMs);
  const pausedRef = useRef(paused);

  startMsRef.current = startMs;
  endMsRef.current = endMs;
  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  pausedRef.current = paused;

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

  // Isolate trim state, inputs, and pending submissions per open/source session
  useEffect(() => {
    sessionRef.current += 1;
    dragRef.current = null;
    submittingRef.current = false;
    const nextDuration = normalizeDurationMs(initialDurationMs);
    const initial = createInitialTrimRange(nextDuration);
    setDurationMs(nextDuration);
    setStartMs(initial.startMs);
    setEndMs(initial.endMs);
    setStartInput(formatTrimTimecode(initial.startMs));
    setEndInput(formatTrimTimecode(initial.endMs));
    setPlayheadMs(0);
    setPaused(true);
    setVideoError(null);
    setSubmitError(null);
    setSubmitting(false);
  }, [initialDurationMs, open, sourceURL]);

  const parsedStartMs = useMemo(() => parseTrimTimecode(startInput), [startInput]);
  const parsedEndMs = useMemo(() => parseTrimTimecode(endInput), [endInput]);

  const validation = useMemo(
    () => validateVideoTrimRange(parsedStartMs, parsedEndMs, durationMs),
    [durationMs, parsedEndMs, parsedStartMs],
  );
  const sourceTooShort = durationMs > 0 && durationMs <= MIN_VIDEO_TRIM_DURATION_MS;
  const controlsDisabled = submitting || durationMs <= MIN_VIDEO_TRIM_DURATION_MS;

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
    if (normalizeDurationMs(initialDurationMs) > 0) return;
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
  }, [applyRange, initialDurationMs, videoEl]);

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
      videoEl.currentTime = curStart / 1000;
      setPlayheadMs(curStart);
      playheadMsRef.current = curStart;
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
      // Pause immediately when adjusting In/Out handles so the frame preview stays exact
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
    const next = applySetInFromPlayhead(
      playheadMsRef.current,
      endMsRef.current,
      durationMsRef.current,
    );
    if (!next) return;
    applyRange(next.startMs, next.endMs);
  }, [applyRange]);

  const handleSetOut = useCallback(() => {
    const next = applySetOutFromPlayhead(
      playheadMsRef.current,
      startMsRef.current,
      durationMsRef.current,
    );
    if (!next) return;
    applyRange(next.startMs, next.endMs);
  }, [applyRange]);

  const handleReset = useCallback(() => {
    if (submitting) return;
    pauseVideo();
    applyRange(0, durationMsRef.current);
    seekVideo(0);
  }, [applyRange, pauseVideo, seekVideo, submitting]);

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

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || parsedStartMs === null || parsedEndMs === null) return;
    if (submittingRef.current) return;
    const sessionId = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    pauseVideo();
    try {
      await onSubmit(parsedStartMs, parsedEndMs);
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatVideoTrimError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [onSubmit, parsedEndMs, parsedStartMs, pauseVideo, validation.valid]);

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
        data-testid="video-trim-modal"
        disableEscapeDismiss={submitting}
        initialFocus={stageRef}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="image-editor-header">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
              {messages.videoTrimTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.videoTrimClose()}
            disabled={submitting}
            onClick={() => {
              if (!submitting) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div
          ref={stageRef}
          tabIndex={-1}
          data-testid="video-trim-stage"
          className="video-trim-stage"
          onClick={togglePlayback}
        >
          <video
            ref={setVideoEl}
            data-testid="video-trim-video"
            className="video-trim-video"
            aria-label={messages.videoTrimVideoAriaLabel()}
            playsInline
            preload="metadata"
            onLoadedMetadata={syncDurationFromVideo}
            onDurationChange={syncDurationFromVideo}
            onPlay={() => {
              setPaused(false);
              pausedRef.current = false;
            }}
            onPause={(event) => {
              // 浏览器自然播放至原片末尾会先派发 pause（video.ended=true）再派发 ended；
              // 若此时置 pausedRef=true，紧随其后的 handleEnded 会误判为用户主动暂停而中止循环
              if (event.currentTarget.ended) return;
              setPaused(true);
              pausedRef.current = true;
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={() => setVideoError(messages.videoTrimVideoLoadFailed())}
          />
          {videoError ? (
            <div role="alert" className="video-trim-stage-error">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{videoError}</span>
            </div>
          ) : null}
        </div>

        <div className="video-trim-deck">
          <div className="video-trim-transport">
            <button
              type="button"
              data-testid="video-trim-play-toggle"
              className="video-trim-play-btn"
              aria-label={paused ? messages.videoTrimPlay() : messages.videoTrimPause()}
              disabled={durationMs <= 0}
              onClick={togglePlayback}
            >
              {paused ? (
                <Play size={15} variant="fill" aria-hidden="true" />
              ) : (
                <Pause size={15} variant="fill" aria-hidden="true" />
              )}
            </button>

            <span className="video-trim-clock" data-testid="video-trim-playhead-clock">
              {`${formatTrimTimecode(playheadMs)} / ${formatTrimTimecode(durationMs)}`}
            </span>

            <div className="video-trim-mark-actions">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="video-trim-set-in"
                disabled={!canSetIn}
                onClick={handleSetIn}
              >
                {messages.videoTrimSetIn()}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="video-trim-set-out"
                disabled={!canSetOut}
                onClick={handleSetOut}
              >
                {messages.videoTrimSetOut()}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="video-trim-reset"
                disabled={submitting || durationMs <= 0}
                onClick={handleReset}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{messages.videoTrimReset()}</span>
              </Button>
            </div>
          </div>

          <div
            ref={trackRef}
            data-testid="video-trim-timeline-track"
            role="group"
            aria-label={messages.videoTrimTimelineAriaLabel()}
            className="video-trim-timeline"
            onPointerDown={(event) => startTimelineDrag(event, "playhead")}
            onPointerMove={moveTimelineDrag}
            onPointerUp={endTimelineDrag}
            onPointerCancel={endTimelineDrag}
            onLostPointerCapture={endTimelineDrag}
          >
            <div className="video-trim-rail" aria-hidden="true" />
            <div
              className="video-trim-selection"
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
              className="video-trim-handle video-trim-handle--start"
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
              className="video-trim-handle video-trim-handle--end"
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
              className="video-trim-playhead"
              style={{ left: `${playheadPct}%` }}
              onPointerDown={(event) => startTimelineDrag(event, "playhead")}
              onPointerMove={moveTimelineDrag}
              onPointerUp={endTimelineDrag}
              onPointerCancel={endTimelineDrag}
              onLostPointerCapture={endTimelineDrag}
              onKeyDown={(event) => handleSliderKeyDown(event, "playhead")}
            />
          </div>

          <div className="video-trim-fields">
            <label className="video-trim-field">
              <span className="video-trim-field-label">{messages.videoTrimStartLabel()}</span>
              <InputWell
                radius="sm"
                size="sm"
                data-testid="video-trim-start-input"
                className="video-trim-time-input"
                disabled={controlsDisabled}
                value={startInput}
                onChange={(event) => handleStartInputChange(event.target.value)}
              />
            </label>
            <label className="video-trim-field">
              <span className="video-trim-field-label">{messages.videoTrimEndLabel()}</span>
              <InputWell
                radius="sm"
                size="sm"
                data-testid="video-trim-end-input"
                className="video-trim-time-input"
                disabled={controlsDisabled}
                value={endInput}
                onChange={(event) => handleEndInputChange(event.target.value)}
              />
            </label>
            <div className="video-trim-field">
              <span className="video-trim-field-label">{messages.videoTrimDurationLabel()}</span>
              <span data-testid="video-trim-duration" className="video-trim-duration-readout">
                {formatTrimTimecode(effectiveClipMs)}
              </span>
            </div>
          </div>
        </div>

        {sourceTooShort ? (
          <div
            role="alert"
            data-testid="video-trim-short-notice"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.videoTrimSourceTooShort()}</span>
          </div>
        ) : null}

        {inlineValidationMessage ? (
          <div
            role="alert"
            data-testid="video-trim-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineValidationMessage}</span>
          </div>
        ) : null}

        {submitError ? (
          <div role="alert" data-testid="video-trim-error" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        <footer className="image-editor-footer">
          {!sourceTooShort && !validation.valid && validation.reason === "full_range_unchanged" ? (
            <span data-testid="video-trim-full-range-hint" className="video-trim-hint">
              {messages.videoTrimFullRangeHint()}
            </span>
          ) : (
            <span />
          )}
          <div className="image-editor-actions">
            <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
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
              {submitting ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : null}
              <span>{messages.videoTrimConfirm()}</span>
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
