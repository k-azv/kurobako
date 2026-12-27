import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { registerMediaConsumer, useManagedMediaSource } from "@/components/shared/managedMedia";
import { applyPlaybackVolume, usePlaybackVolume } from "@/components/shared/playbackVolume";
import {
  VIDEO_SPEED_DEFAULT_PERCENT,
  VIDEO_SPEED_MAX_PERCENT,
  VIDEO_SPEED_MAX_REVERSE_DURATION_MS,
  VIDEO_SPEED_MIN_OUTPUT_DURATION_MS,
  VIDEO_SPEED_MIN_PERCENT,
  VIDEO_SPEED_PRESET_PERCENTS,
  VIDEO_SPEED_SLIDER_STEP_PERCENT,
  formatSpeedMultiplier,
  formatVideoSpeedError,
  isVideoSpeedAudioMode,
  isVideoSpeedMode,
  type VideoSpeedAudioMode,
  type VideoSpeedMode,
} from "@/components/shared/videoSpeed";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, Pause, Play, RotateCcw, XIcon } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { formatFrameTimestampMillis } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { cn } from "@/lib/utils";
import {
  VIDEO_SPEED_SCRUB_STEP_LARGE_MS,
  VIDEO_SPEED_SCRUB_STEP_SMALL_MS,
  clampOutputTimeMs,
  computeExpectedOutputMs,
  formatSpeedInput,
  isValidSpeedPercent,
  mapOutputTimeToSource,
  normalizeSpeedDurationMs,
  parseSpeedInput,
  percentOnOutputTrack,
  pointerOutputMsFromTrack,
  validateVideoSpeedParams,
} from "./videoSpeedModel";

interface VideoSpeedSubmitParams {
  readonly mode: VideoSpeedMode;
  readonly speedPercent: number;
  readonly audioMode: VideoSpeedAudioMode;
}

export interface VideoSpeedModalProps {
  open: boolean;
  sourceURL: string;
  sourceName?: string;
  durationMs: number;
  onClose: () => void;
  onSubmit: (params: VideoSpeedSubmitParams) => Promise<void>;
}

const SEEK_THRESHOLD_SEC = 0.015;
const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[role='slider'],[role='tab'],[contenteditable='true']";

export function VideoSpeedModal({
  open,
  sourceURL,
  sourceName,
  durationMs: initialDurationMs,
  onClose,
  onSubmit,
}: VideoSpeedModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalizedInitial = normalizeSpeedDurationMs(initialDurationMs);
  const [durationMs, setDurationMs] = useState(normalizedInitial);
  const [mode, setMode] = useState<VideoSpeedMode>("normal");
  const [speedPercent, setSpeedPercent] = useState(VIDEO_SPEED_DEFAULT_PERCENT);
  const [speedInput, setSpeedInput] = useState(() => formatSpeedInput(VIDEO_SPEED_DEFAULT_PERCENT));
  const [audioMode, setAudioMode] = useState<VideoSpeedAudioMode>("sync");
  const [outputTimeMs, setOutputTimeMs] = useState(0);
  const [paused, setPaused] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTimestampRef = useRef<number | null>(null);
  const pendingSeekSecRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  const modeRef = useRef<VideoSpeedMode>("normal");
  const speedPercentRef = useRef(VIDEO_SPEED_DEFAULT_PERCENT);
  const audioModeRef = useRef<VideoSpeedAudioMode>("sync");
  const durationMsRef = useRef(normalizedInitial);
  const outputTimeMsRef = useRef(0);
  const pausedRef = useRef(true);

  const volumeState = usePlaybackVolume();
  const volumeStateRef = useRef(volumeState);
  volumeStateRef.current = volumeState;

  modeRef.current = mode;
  speedPercentRef.current = speedPercent;
  audioModeRef.current = audioMode;
  durationMsRef.current = durationMs;
  outputTimeMsRef.current = outputTimeMs;
  pausedRef.current = paused;

  // Use useManagedMediaSource (never useManagedMediaElement) so only syncVideoState writes volume, muted, and playbackRate.
  useManagedMediaSource(sourceURL, open, videoEl);
  useEffect(
    () => (open && sourceURL ? registerMediaConsumer(sourceURL) : undefined),
    [open, sourceURL],
  );

  const syncVideoState = useCallback((element: HTMLVideoElement | null, isReverseLeg: boolean) => {
    if (!element) return;
    const effectiveMuted =
      volumeStateRef.current.muted || audioModeRef.current === "mute" || isReverseLeg;
    applyPlaybackVolume(element, {
      sliderPct: volumeStateRef.current.sliderPct,
      muted: effectiveMuted,
    });
    const nextRate = modeRef.current === "normal" ? speedPercentRef.current / 100 : 1;
    if (element.playbackRate !== nextRate) {
      element.playbackRate = nextRate;
    }
  }, []);

  const stopRafLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    lastTimestampRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRafLoop();
    };
  }, [stopRafLoop]);

  useEffect(() => {
    sessionRef.current += 1;
    stopRafLoop();
    dragPointerIdRef.current = null;
    pendingSeekSecRef.current = null;
    submittingRef.current = false;
    const nextDuration = normalizeSpeedDurationMs(initialDurationMs);
    const defaultInput = formatSpeedInput(VIDEO_SPEED_DEFAULT_PERCENT);
    durationMsRef.current = nextDuration;
    modeRef.current = "normal";
    speedPercentRef.current = VIDEO_SPEED_DEFAULT_PERCENT;
    audioModeRef.current = "sync";
    outputTimeMsRef.current = 0;
    pausedRef.current = true;
    setDurationMs(nextDuration);
    setMode("normal");
    setSpeedPercent(VIDEO_SPEED_DEFAULT_PERCENT);
    setSpeedInput(defaultInput);
    setAudioMode("sync");
    setOutputTimeMs(0);
    setPaused(true);
    setVideoError(null);
    setSubmitError(null);
    setSubmitting(false);
  }, [initialDurationMs, open, sourceURL, stopRafLoop]);

  const parsedSpeedPercent = useMemo(() => parseSpeedInput(speedInput), [speedInput]);
  const validation = useMemo(
    () => validateVideoSpeedParams(mode, parsedSpeedPercent, durationMs),
    [durationMs, mode, parsedSpeedPercent],
  );
  const expectedOutputMs = useMemo(
    () => computeExpectedOutputMs(mode, speedPercent, durationMs),
    [durationMs, mode, speedPercent],
  );
  const reverseTooLong = !validation.valid && validation.reason === "reverse_too_long";
  const controlsDisabled = submitting || durationMs <= 0;
  const playDisabled = durationMs <= 0 || reverseTooLong;

  // Single coordinated sync for volume/mute/playbackRate when parameters, global volume, or mounted video element change.
  useEffect(() => {
    const point = mapOutputTimeToSource(outputTimeMsRef.current, mode, speedPercent, durationMs);
    syncVideoState(videoEl, point.isReverseLeg);
  }, [
    audioMode,
    durationMs,
    mode,
    open,
    sourceURL,
    speedPercent,
    syncVideoState,
    videoEl,
    volumeState,
  ]);

  const requestVideoSeek = useCallback(
    (element: HTMLVideoElement | null, targetSec: number, force = true) => {
      if (!element) {
        pendingSeekSecRef.current = null;
        return;
      }
      const clampedSec = Math.max(0, targetSec);
      if (element.seeking) {
        pendingSeekSecRef.current = clampedSec;
        return;
      }
      pendingSeekSecRef.current = null;
      if (force || Math.abs(element.currentTime - clampedSec) >= SEEK_THRESHOLD_SEC) {
        element.currentTime = clampedSec;
      }
    },
    [],
  );

  const pausePlayback = useCallback(
    (syncVirtualFrame = true) => {
      const wasPlaying = !pausedRef.current;
      stopRafLoop();
      if (videoEl && !videoEl.paused) {
        videoEl.pause();
      }
      setPaused(true);
      pausedRef.current = true;
      if (syncVirtualFrame && wasPlaying && videoEl && modeRef.current !== "normal") {
        const point = mapOutputTimeToSource(
          outputTimeMsRef.current,
          modeRef.current,
          speedPercentRef.current,
          durationMsRef.current,
        );
        requestVideoSeek(videoEl, point.sourceTimeMs / 1000, true);
      }
    },
    [requestVideoSeek, stopRafLoop, videoEl],
  );

  const handleVideoSeeked = useCallback(() => {
    const targetSec = pendingSeekSecRef.current;
    if (!videoEl || targetSec === null) return;
    pendingSeekSecRef.current = null;
    // 虚拟循环播放期间交由 rAF 步进最新墙钟帧，避免旧目标回拉
    if (!pausedRef.current && modeRef.current !== "normal") return;
    if (Math.abs(videoEl.currentTime - targetSec) >= 0.001) {
      videoEl.currentTime = targetSec;
    }
  }, [videoEl]);

  const seekToOutputMs = useCallback(
    (rawOutputMs: number, force = true) => {
      const curMode = modeRef.current;
      const curSpeed = speedPercentRef.current;
      const curDuration = durationMsRef.current;
      const point = mapOutputTimeToSource(rawOutputMs, curMode, curSpeed, curDuration);
      outputTimeMsRef.current = point.outputTimeMs;
      setOutputTimeMs(point.outputTimeMs);
      syncVideoState(videoEl, point.isReverseLeg);
      if (point.isReverseLeg && videoEl && !videoEl.paused) {
        videoEl.pause();
      }
      requestVideoSeek(videoEl, point.sourceTimeMs / 1000, force);
    },
    [requestVideoSeek, syncVideoState, videoEl],
  );

  const startVirtualLoop = useCallback(
    (element: HTMLVideoElement) => {
      stopRafLoop();
      const tick = (now: number) => {
        if (!mountedRef.current || pausedRef.current || modeRef.current === "normal") {
          rafRef.current = null;
          lastTimestampRef.current = null;
          return;
        }
        if (lastTimestampRef.current === null) {
          lastTimestampRef.current = now;
          rafRef.current = requestAnimationFrame(tick);
          return;
        }
        const deltaMs = Math.max(0, now - lastTimestampRef.current);
        lastTimestampRef.current = now;

        const curMode = modeRef.current;
        const curSpeed = speedPercentRef.current;
        const curDuration = durationMsRef.current;
        const expected = computeExpectedOutputMs(curMode, curSpeed, curDuration);
        if (expected <= 0) {
          stopRafLoop();
          setPaused(true);
          pausedRef.current = true;
          return;
        }
        // Advance virtual output time at 1x wall clock; speed is applied only inside mapOutputTimeToSource.
        let nextOutputMs = outputTimeMsRef.current + deltaMs;
        if (nextOutputMs >= expected) {
          nextOutputMs = nextOutputMs % expected;
        }
        const point = mapOutputTimeToSource(nextOutputMs, curMode, curSpeed, curDuration);
        outputTimeMsRef.current = point.outputTimeMs;
        setOutputTimeMs(point.outputTimeMs);
        syncVideoState(element, point.isReverseLeg);
        if (point.isReverseLeg && !element.paused) {
          element.pause();
        }
        const targetSec = point.sourceTimeMs / 1000;
        if (!element.seeking && Math.abs(element.currentTime - targetSec) >= SEEK_THRESHOLD_SEC) {
          element.currentTime = targetSec;
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [stopRafLoop, syncVideoState],
  );

  const syncNormalOutputTime = useCallback((sourceTimeSec: number) => {
    const expected = computeExpectedOutputMs(
      "normal",
      speedPercentRef.current,
      durationMsRef.current,
    );
    const speed = speedPercentRef.current / 100;
    const nextOutputMs = clampOutputTimeMs((sourceTimeSec * 1000) / speed, expected);
    outputTimeMsRef.current = nextOutputMs;
    setOutputTimeMs(nextOutputMs);
  }, []);

  const handleNativeEnded = useCallback(() => {
    if (!videoEl || modeRef.current !== "normal") return;
    stopRafLoop();
    videoEl.pause();
    requestVideoSeek(videoEl, 0, true);
    outputTimeMsRef.current = 0;
    setOutputTimeMs(0);
    setPaused(true);
    pausedRef.current = true;
  }, [requestVideoSeek, stopRafLoop, videoEl]);

  const startNormalBoundaryLoop = useCallback(
    (element: HTMLVideoElement) => {
      stopRafLoop();
      // Only watch frame boundaries when container tail exceeds effective video duration (e.g. longer audio track),
      // so normal equal-length videos incur zero extra rAF wakeups.
      if (
        !Number.isFinite(element.duration) ||
        durationMsRef.current <= 0 ||
        element.duration * 1000 <= durationMsRef.current + 1
      ) {
        return;
      }
      const tick = () => {
        if (!mountedRef.current || pausedRef.current || modeRef.current !== "normal") {
          rafRef.current = null;
          return;
        }
        if (!element.seeking && pendingSeekSecRef.current === null && durationMsRef.current > 0) {
          if (element.currentTime * 1000 >= durationMsRef.current) {
            handleNativeEnded();
            return;
          }
          syncNormalOutputTime(element.currentTime);
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [handleNativeEnded, stopRafLoop, syncNormalOutputTime],
  );

  const syncDurationFromVideo = useCallback(() => {
    // Keep authoritative asset effective video duration when supplied to match backend validation bounds.
    if (normalizeSpeedDurationMs(initialDurationMs) > 0) {
      if (
        videoEl &&
        !pausedRef.current &&
        modeRef.current === "normal" &&
        rafRef.current === null
      ) {
        startNormalBoundaryLoop(videoEl);
      }
      return;
    }
    if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    const nextDuration = normalizeSpeedDurationMs(videoEl.duration * 1000);
    if (nextDuration <= 0 || nextDuration === durationMsRef.current) return;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
    const point = mapOutputTimeToSource(
      outputTimeMsRef.current,
      modeRef.current,
      speedPercentRef.current,
      nextDuration,
    );
    syncVideoState(videoEl, point.isReverseLeg);
  }, [initialDurationMs, startNormalBoundaryLoop, syncVideoState, videoEl]);

  const togglePlayback = useCallback(() => {
    if (!videoEl || durationMsRef.current <= 0) return;
    if (!pausedRef.current) {
      pausePlayback();
      return;
    }
    if (
      (modeRef.current === "reverse" || modeRef.current === "ping_pong") &&
      durationMsRef.current > VIDEO_SPEED_MAX_REVERSE_DURATION_MS
    ) {
      return;
    }
    const curMode = modeRef.current;
    const curSpeed = speedPercentRef.current;
    const curDuration = durationMsRef.current;
    const expected = computeExpectedOutputMs(curMode, curSpeed, curDuration);
    if (expected <= 0) return;

    if (curMode !== "normal") {
      if (outputTimeMsRef.current >= expected) {
        seekToOutputMs(0);
      } else {
        const point = mapOutputTimeToSource(
          outputTimeMsRef.current,
          curMode,
          curSpeed,
          curDuration,
        );
        syncVideoState(videoEl, point.isReverseLeg);
      }
      if (!videoEl.paused) videoEl.pause();
      setPaused(false);
      pausedRef.current = false;
      startVirtualLoop(videoEl);
      return;
    }

    if (videoEl.ended || outputTimeMsRef.current >= expected) {
      requestVideoSeek(videoEl, 0, true);
      outputTimeMsRef.current = 0;
      setOutputTimeMs(0);
    }
    syncVideoState(videoEl, false);
    setPaused(false);
    pausedRef.current = false;
    startNormalBoundaryLoop(videoEl);
    const playResult = videoEl.play();
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        stopRafLoop();
        setPaused(true);
        pausedRef.current = true;
      });
    }
  }, [
    pausePlayback,
    requestVideoSeek,
    seekToOutputMs,
    startNormalBoundaryLoop,
    startVirtualLoop,
    stopRafLoop,
    syncVideoState,
    videoEl,
  ]);

  const handleNativeTimeUpdate = useCallback(() => {
    if (!videoEl || modeRef.current !== "normal") return;
    if (videoEl.seeking || pendingSeekSecRef.current !== null) return;
    // Browsers fire timeupdate with paused=true when seeking to durationMs while paused; without this guard,
    // pressing End or scrubbing to the end while paused would invoke handleNativeEnded and jump back to 0.
    // Guarded by tests/videoSpeedModal.test.tsx ("stops normal playback at effective video duration...").
    if (
      !pausedRef.current &&
      !videoEl.paused &&
      durationMsRef.current > 0 &&
      videoEl.currentTime * 1000 >= durationMsRef.current
    ) {
      handleNativeEnded();
      return;
    }
    syncNormalOutputTime(videoEl.currentTime);
  }, [handleNativeEnded, syncNormalOutputTime, videoEl]);

  const applyMode = useCallback(
    (nextMode: VideoSpeedMode) => {
      if (submitting || nextMode === modeRef.current) return;
      pausePlayback(false);
      modeRef.current = nextMode;
      setMode(nextMode);
      setSubmitError(null);
      outputTimeMsRef.current = 0;
      setOutputTimeMs(0);
      const point = mapOutputTimeToSource(
        0,
        nextMode,
        speedPercentRef.current,
        durationMsRef.current,
      );
      syncVideoState(videoEl, point.isReverseLeg);
      requestVideoSeek(videoEl, point.sourceTimeMs / 1000, true);
    },
    [pausePlayback, requestVideoSeek, submitting, syncVideoState, videoEl],
  );

  const commitSpeedPercent = useCallback(
    (nextPercent: number, syncInput: boolean) => {
      speedPercentRef.current = nextPercent;
      setSpeedPercent(nextPercent);
      if (syncInput) {
        setSpeedInput(formatSpeedInput(nextPercent));
      }
      setSubmitError(null);

      const curMode = modeRef.current;
      const curDuration = durationMsRef.current;
      const nextExpected = computeExpectedOutputMs(curMode, nextPercent, curDuration);
      if (nextExpected < VIDEO_SPEED_MIN_OUTPUT_DURATION_MS) {
        pausePlayback(false);
      }

      // 正放播放中改倍速保持平滑播放不回拉 seek，仅更新 playbackRate 与当前源位置对应的 outputTimeMs
      if (curMode === "normal" && !pausedRef.current && videoEl) {
        const sourceTimeMs =
          pendingSeekSecRef.current !== null
            ? pendingSeekSecRef.current * 1000
            : videoEl.currentTime * 1000;
        const nextOutputMs = clampOutputTimeMs(sourceTimeMs / (nextPercent / 100), nextExpected);
        outputTimeMsRef.current = nextOutputMs;
        setOutputTimeMs(nextOutputMs);
        syncVideoState(videoEl, false);
        return;
      }

      const clampedOutput = clampOutputTimeMs(outputTimeMsRef.current, nextExpected);
      const point = mapOutputTimeToSource(clampedOutput, curMode, nextPercent, curDuration);
      outputTimeMsRef.current = point.outputTimeMs;
      setOutputTimeMs(point.outputTimeMs);
      syncVideoState(videoEl, point.isReverseLeg);
      if (point.isReverseLeg && videoEl && !videoEl.paused) {
        videoEl.pause();
      }
      requestVideoSeek(videoEl, point.sourceTimeMs / 1000, true);
    },
    [pausePlayback, requestVideoSeek, syncVideoState, videoEl],
  );

  const applySpeedPercent = useCallback(
    (nextPercent: number) => {
      if (submitting || !isValidSpeedPercent(nextPercent)) return;
      commitSpeedPercent(nextPercent, true);
    },
    [commitSpeedPercent, submitting],
  );

  const handleSpeedInputChange = useCallback(
    (value: string) => {
      setSpeedInput(value);
      setSubmitError(null);
      const parsed = parseSpeedInput(value);
      if (!isValidSpeedPercent(parsed)) {
        pausePlayback();
        return;
      }
      commitSpeedPercent(parsed, false);
    },
    [commitSpeedPercent, pausePlayback],
  );

  const applyAudioMode = useCallback(
    (nextAudioMode: VideoSpeedAudioMode) => {
      if (submitting || nextAudioMode === audioModeRef.current) return;
      audioModeRef.current = nextAudioMode;
      setAudioMode(nextAudioMode);
      setSubmitError(null);
      const point = mapOutputTimeToSource(
        outputTimeMsRef.current,
        modeRef.current,
        speedPercentRef.current,
        durationMsRef.current,
      );
      syncVideoState(videoEl, point.isReverseLeg);
    },
    [submitting, syncVideoState, videoEl],
  );

  const handleReset = useCallback(() => {
    if (submitting) return;
    pausePlayback(false);
    modeRef.current = "normal";
    speedPercentRef.current = VIDEO_SPEED_DEFAULT_PERCENT;
    audioModeRef.current = "sync";
    outputTimeMsRef.current = 0;
    setMode("normal");
    setSpeedPercent(VIDEO_SPEED_DEFAULT_PERCENT);
    setSpeedInput(formatSpeedInput(VIDEO_SPEED_DEFAULT_PERCENT));
    setAudioMode("sync");
    setOutputTimeMs(0);
    setSubmitError(null);
    syncVideoState(videoEl, false);
    requestVideoSeek(videoEl, 0, true);
  }, [pausePlayback, requestVideoSeek, submitting, syncVideoState, videoEl]);

  const startScrubDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (controlsDisabled || expectedOutputMs <= 0 || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragPointerIdRef.current = event.pointerId;
      tryCapturePointer(event.currentTarget, event.pointerId);
      const ms = pointerOutputMsFromTrack(event.clientX, trackRef.current, expectedOutputMs);
      seekToOutputMs(ms, true);
    },
    [controlsDisabled, expectedOutputMs, seekToOutputMs],
  );

  const moveScrubDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (dragPointerIdRef.current !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const ms = pointerOutputMsFromTrack(event.clientX, trackRef.current, expectedOutputMs);
      seekToOutputMs(ms, true);
    },
    [expectedOutputMs, seekToOutputMs],
  );

  const endScrubDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    dragPointerIdRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePlayheadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (controlsDisabled || expectedOutputMs <= 0) return;
      const step = event.shiftKey
        ? VIDEO_SPEED_SCRUB_STEP_LARGE_MS
        : VIDEO_SPEED_SCRUB_STEP_SMALL_MS;
      let nextMs: number | null = null;
      if (event.key === "ArrowLeft") nextMs = outputTimeMsRef.current - step;
      else if (event.key === "ArrowRight") nextMs = outputTimeMsRef.current + step;
      else if (event.key === "Home") nextMs = 0;
      else if (event.key === "End") nextMs = expectedOutputMs;
      if (nextMs === null) return;
      event.preventDefault();
      event.stopPropagation();
      seekToOutputMs(nextMs, true);
    },
    [controlsDisabled, expectedOutputMs, seekToOutputMs],
  );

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
    if (!validation.valid || parsedSpeedPercent === null || submittingRef.current) return;
    const sessionId = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    pausePlayback();
    try {
      await onSubmit({
        mode: modeRef.current,
        speedPercent: parsedSpeedPercent,
        audioMode: audioModeRef.current,
      });
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatVideoSpeedError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [onSubmit, parsedSpeedPercent, pausePlayback, validation.valid]);

  let inlineErrorMessage: string | null = null;
  if (!validation.valid) {
    if (validation.reason === "invalid_speed") {
      inlineErrorMessage = messages.videoSpeedInvalidSpeedFormat();
    } else if (validation.reason === "output_too_short") {
      inlineErrorMessage = messages.errVideoSpeedOutputTooShort();
    }
  }

  const playheadPct = percentOnOutputTrack(outputTimeMs, expectedOutputMs);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <DialogContent
        size="stage"
        className="image-editor-dialog video-speed-dialog"
        data-testid="video-speed-modal"
        disableEscapeDismiss={submitting}
        initialFocus={stageRef}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="image-editor-header">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
              {messages.videoSpeedTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.videoSpeedClose()}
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
          data-testid="video-speed-stage"
          className="video-speed-stage"
          onClick={togglePlayback}
        >
          <video
            ref={setVideoEl}
            data-testid="video-speed-video"
            className="video-speed-video"
            aria-label={messages.videoSpeedVideoAriaLabel()}
            playsInline
            preload="metadata"
            onLoadedMetadata={() => {
              syncDurationFromVideo();
              const point = mapOutputTimeToSource(
                outputTimeMsRef.current,
                modeRef.current,
                speedPercentRef.current,
                durationMsRef.current,
              );
              syncVideoState(videoEl, point.isReverseLeg);
            }}
            onDurationChange={syncDurationFromVideo}
            onPlay={() => {
              if (modeRef.current !== "normal") return;
              setPaused(false);
              pausedRef.current = false;
              if (videoEl && rafRef.current === null) {
                startNormalBoundaryLoop(videoEl);
              }
            }}
            onPause={(event) => {
              if (modeRef.current !== "normal" || event.currentTarget.ended) return;
              stopRafLoop();
              setPaused(true);
              pausedRef.current = true;
            }}
            onTimeUpdate={handleNativeTimeUpdate}
            onSeeked={handleVideoSeeked}
            onEnded={handleNativeEnded}
            onError={() => setVideoError(messages.videoSpeedVideoLoadFailed())}
          />
          {videoError ? (
            <div role="alert" className="video-speed-stage-error">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{videoError}</span>
            </div>
          ) : null}
        </div>

        <div className="video-speed-deck">
          <div className="video-speed-transport">
            <button
              type="button"
              data-testid="video-speed-play-toggle"
              className="video-speed-play-btn"
              aria-label={paused ? messages.videoSpeedPlay() : messages.videoSpeedPause()}
              disabled={playDisabled}
              onClick={togglePlayback}
            >
              {paused ? (
                <Play size={15} variant="fill" aria-hidden="true" />
              ) : (
                <Pause size={15} variant="fill" aria-hidden="true" />
              )}
            </button>

            <div
              ref={trackRef}
              data-testid="video-speed-timeline-track"
              role="group"
              aria-label={messages.videoSpeedTimelineAriaLabel()}
              className="video-speed-timeline"
              onPointerDown={startScrubDrag}
              onPointerMove={moveScrubDrag}
              onPointerUp={endScrubDrag}
              onPointerCancel={endScrubDrag}
              onLostPointerCapture={endScrubDrag}
            >
              <div className="video-speed-rail" aria-hidden="true" />
              <div
                className="video-speed-progress"
                style={{ width: `${playheadPct}%` }}
                aria-hidden="true"
              />
              <div
                role="slider"
                tabIndex={controlsDisabled ? -1 : 0}
                data-testid="video-speed-playhead"
                data-media-focus="outer"
                aria-label={messages.videoSpeedTimelineAriaLabel()}
                aria-valuemin={0}
                aria-valuemax={expectedOutputMs}
                aria-valuenow={Math.round(outputTimeMs)}
                aria-valuetext={formatFrameTimestampMillis(outputTimeMs)}
                aria-disabled={controlsDisabled || undefined}
                className="video-speed-playhead"
                style={{ left: `${playheadPct}%` }}
                onPointerDown={startScrubDrag}
                onPointerMove={moveScrubDrag}
                onPointerUp={endScrubDrag}
                onPointerCancel={endScrubDrag}
                onLostPointerCapture={endScrubDrag}
                onKeyDown={handlePlayheadKeyDown}
              />
            </div>

            <span className="video-speed-clock" data-testid="video-speed-clock">
              {`${formatFrameTimestampMillis(outputTimeMs)} / ${formatFrameTimestampMillis(durationMs)} → ${formatFrameTimestampMillis(expectedOutputMs)}`}
            </span>

            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="video-speed-reset"
              disabled={submitting || durationMs <= 0}
              onClick={handleReset}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{messages.videoSpeedReset()}</span>
            </Button>
          </div>

          <div className="video-speed-controls-row">
            <div className="video-speed-control-group">
              <span className="video-speed-control-label">{messages.videoSpeedModeLabel()}</span>
              <Tabs
                value={mode}
                onValueChange={(nextValue) => {
                  if (isVideoSpeedMode(nextValue)) applyMode(nextValue);
                }}
              >
                <TabsList variant="segmented" aria-label={messages.videoSpeedModeLabel()}>
                  <TabsTab
                    value="normal"
                    data-testid="video-speed-mode-normal"
                    disabled={submitting}
                  >
                    {messages.videoSpeedModeNormal()}
                  </TabsTab>
                  <TabsTab
                    value="reverse"
                    data-testid="video-speed-mode-reverse"
                    disabled={submitting}
                  >
                    {messages.videoSpeedModeReverse()}
                  </TabsTab>
                  <TabsTab
                    value="ping_pong"
                    data-testid="video-speed-mode-ping_pong"
                    disabled={submitting}
                  >
                    {messages.videoSpeedModePingPong()}
                  </TabsTab>
                </TabsList>
              </Tabs>
            </div>

            <div className="video-speed-control-group video-speed-audio-group">
              <span className="video-speed-control-label">{messages.videoSpeedAudioLabel()}</span>
              <Tabs
                value={audioMode}
                onValueChange={(nextValue) => {
                  if (isVideoSpeedAudioMode(nextValue)) applyAudioMode(nextValue);
                }}
              >
                <TabsList variant="segmented" aria-label={messages.videoSpeedAudioLabel()}>
                  <TabsTab value="sync" data-testid="video-speed-audio-sync" disabled={submitting}>
                    {messages.videoSpeedAudioSync()}
                  </TabsTab>
                  <TabsTab value="mute" data-testid="video-speed-audio-mute" disabled={submitting}>
                    {messages.videoSpeedAudioMute()}
                  </TabsTab>
                </TabsList>
              </Tabs>
            </div>
          </div>

          <div className="video-speed-speed-row">
            <span className="video-speed-control-label">{messages.videoSpeedSpeedLabel()}</span>
            <div className="video-speed-presets">
              {VIDEO_SPEED_PRESET_PERCENTS.map((preset) => {
                const active = parsedSpeedPercent === preset;
                return (
                  <Chip
                    key={preset}
                    interactive
                    size="xs"
                    tabular
                    variant={active ? "parameter" : "subtle"}
                    className={cn(active && "video-speed-preset-active")}
                    aria-pressed={active}
                    disabled={controlsDisabled}
                    data-testid={`video-speed-preset-${preset}`}
                    onClick={() => applySpeedPercent(preset)}
                  >
                    {formatSpeedMultiplier(preset)}
                  </Chip>
                );
              })}
            </div>

            <div className="video-speed-slider-wrap">
              <Slider
                value={speedPercent}
                min={VIDEO_SPEED_MIN_PERCENT}
                max={VIDEO_SPEED_MAX_PERCENT}
                step={VIDEO_SPEED_SLIDER_STEP_PERCENT}
                disabled={controlsDisabled}
                className="video-speed-slider"
                data-testid="video-speed-slider"
                onValueChange={(nextValue) => {
                  if (typeof nextValue === "number") applySpeedPercent(nextValue);
                }}
              >
                <SliderControl>
                  <SliderTrack>
                    <SliderIndicator />
                    <SliderThumb aria-label={messages.videoSpeedSpeedSliderAriaLabel()} />
                  </SliderTrack>
                </SliderControl>
              </Slider>
            </div>

            <div className="video-speed-input-wrap">
              <InputWell
                radius="sm"
                size="sm"
                inputMode="decimal"
                aria-label={messages.videoSpeedSpeedInputAriaLabel()}
                data-testid="video-speed-input"
                className="video-speed-number-input"
                disabled={controlsDisabled}
                value={speedInput}
                onChange={(event) => handleSpeedInputChange(event.target.value)}
              />
              <span className="video-speed-input-unit" aria-hidden="true">
                ×
              </span>
            </div>
          </div>
        </div>

        {reverseTooLong ? (
          <div
            role="alert"
            data-testid="video-speed-reverse-too-long"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.videoSpeedReverseTooLongWarning()}</span>
          </div>
        ) : null}

        {inlineErrorMessage ? (
          <div
            role="alert"
            data-testid="video-speed-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineErrorMessage}</span>
          </div>
        ) : null}

        {submitError ? (
          <div role="alert" data-testid="video-speed-error" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        <footer className="image-editor-footer">
          {!validation.valid && validation.reason === "unchanged" ? (
            <span data-testid="video-speed-unchanged-hint" className="video-speed-hint">
              {messages.videoSpeedUnchangedHint()}
            </span>
          ) : (
            <span />
          )}
          <div className="image-editor-actions">
            <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
              {messages.videoSpeedCancel()}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="video-speed-confirm"
              disabled={!validation.valid || submitting}
              aria-busy={submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : null}
              <span>{messages.videoSpeedConfirm()}</span>
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
