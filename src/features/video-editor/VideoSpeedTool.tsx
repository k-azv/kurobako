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
  InspectorSliderRow,
  InspectorValueWell,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import {
  DecorativeWaveformBars,
  MEDIA_EDITOR_A1_DECORATIVE_BARS,
  MEDIA_EDITOR_RULER_STOPS,
} from "@/components/shared/MediaEditorShell";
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
import {
  ArrowLeftRight,
  CircleAlert,
  FastForward,
  LoaderCircle,
  Rewind,
} from "@/components/ui/icons";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatFrameTimestampMillis, formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { blocksMediaEditorSpaceShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import type { VideoEditorToolProps } from "./videoEditorTools";
import { resolveInitialVideoDurationMs } from "./videoWorkbenchHost";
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

const SEEK_THRESHOLD_SEC = 0.015;

export function VideoSpeedTool({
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
  const sourceURL = media.media_url;
  const authoritativeDurationMs = normalizeSpeedDurationMs(
    media.video_duration_ms || media.duration_ms,
  );
  const [durationMs, setDurationMs] = useState(() =>
    resolveInitialVideoDurationMs(authoritativeDurationMs, videoEl, normalizeSpeedDurationMs),
  );
  const [mode, setMode] = useState<VideoSpeedMode>("normal");
  const [speedPercent, setSpeedPercent] = useState(VIDEO_SPEED_DEFAULT_PERCENT);
  const [speedInput, setSpeedInput] = useState(() => formatSpeedInput(VIDEO_SPEED_DEFAULT_PERCENT));
  const [audioMode, setAudioMode] = useState<VideoSpeedAudioMode>("sync");
  const [outputTimeMs, setOutputTimeMs] = useState(() =>
    clampOutputTimeMs((videoEl?.currentTime ?? 0) * 1000, durationMs),
  );
  const [paused, setPaused] = useState(true);
  const [loop, setLoop] = useState(true);
  const [canvasHasFrame, setCanvasHasFrame] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(() =>
    videoLoadFailed ? messages.videoSpeedVideoLoadFailed() : null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTimestampRef = useRef<number | null>(null);
  const pendingSeekSecRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  const modeRef = useRef<VideoSpeedMode>("normal");
  const speedPercentRef = useRef(VIDEO_SPEED_DEFAULT_PERCENT);
  const audioModeRef = useRef<VideoSpeedAudioMode>("sync");
  const durationMsRef = useRef(durationMs);
  const outputTimeMsRef = useRef(outputTimeMs);
  const pausedRef = useRef(true);
  const loopRef = useRef(true);

  const volumeState = usePlaybackVolume();
  const volumeStateRef = useRef(volumeState);
  volumeStateRef.current = volumeState;

  modeRef.current = mode;
  speedPercentRef.current = speedPercent;
  audioModeRef.current = audioMode;
  durationMsRef.current = durationMs;
  outputTimeMsRef.current = outputTimeMs;
  pausedRef.current = paused;
  loopRef.current = loop;

  useEffect(() => {
    setCanvasHasFrame(false);
  }, [sourceURL]);

  const ensureCanvasContext = useCallback((): CanvasRenderingContext2D | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    if (canvasCtxRef.current) return canvasCtxRef.current;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    canvasCtxRef.current = ctx;
    return ctx;
  }, []);

  // Trigger: rapid seeks on single-keyframe WebM clips inside Linux WebKitGTK (GStreamer).
  // Without blitting settled decoded frames (readyState >= 2) into a persistent canvas, the video texture flashes black.
  // Guarded by tests/videoEditorPlaybackTools.test.tsx (canvas double-buffer test); exit once WebKitGTK retains the last frame during seeks.
  const drawFrameToCanvas = useCallback(
    (element: HTMLVideoElement | null, ctxOverride?: CanvasRenderingContext2D | null): boolean => {
      const canvas = canvasRef.current;
      const ctx = ctxOverride ?? canvasCtxRef.current;
      if (!element || !canvas || !ctx) return false;
      if (element.readyState < 2 || element.videoWidth <= 0 || element.videoHeight <= 0) {
        return false;
      }
      const width = element.videoWidth;
      const height = element.videoHeight;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.drawImage(element, 0, 0, width, height);
      setCanvasHasFrame(true);
      return true;
    },
    [],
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
      onSubmittingChange(false);
    };
  }, [onSubmittingChange, stopRafLoop]);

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
  const isDirty =
    mode !== "normal" ||
    speedPercent !== VIDEO_SPEED_DEFAULT_PERCENT ||
    audioMode !== "sync" ||
    speedInput !== formatSpeedInput(VIDEO_SPEED_DEFAULT_PERCENT);
  const showCanvasBuffer = mode !== "normal" && canvasHasFrame;

  useEffect(() => {
    const point = mapOutputTimeToSource(outputTimeMsRef.current, mode, speedPercent, durationMs);
    syncVideoState(videoEl, point.isReverseLeg);
  }, [audioMode, durationMs, mode, speedPercent, syncVideoState, videoEl, volumeState]);

  // If entering Speed while the shared video is parked past effective video_duration_ms (audio-longer container),
  // align the preview frame to the clamped playhead so timecode and frame stay in sync.
  useEffect(() => {
    if (!videoEl || durationMs <= 0) return;
    if (videoEl.currentTime * 1000 > durationMs + 1) {
      videoEl.currentTime = durationMs / 1000;
    }
  }, [durationMs, videoEl]);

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
    if (!videoEl) return;
    if (modeRef.current !== "normal") {
      drawFrameToCanvas(videoEl);
    }
    const targetSec = pendingSeekSecRef.current;
    if (targetSec === null) return;
    pendingSeekSecRef.current = null;
    // 虚拟循环播放期间交由 rAF 步进最新墙钟帧，避免旧目标回拉
    if (!pausedRef.current && modeRef.current !== "normal") return;
    if (Math.abs(videoEl.currentTime - targetSec) >= 0.001) {
      videoEl.currentTime = targetSec;
    }
  }, [drawFrameToCanvas, videoEl]);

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
        let finishedNonLoop = false;
        if (nextOutputMs >= expected) {
          if (loopRef.current) {
            nextOutputMs = nextOutputMs % expected;
          } else {
            nextOutputMs = expected;
            finishedNonLoop = true;
          }
        }
        const point = mapOutputTimeToSource(nextOutputMs, curMode, curSpeed, curDuration);
        outputTimeMsRef.current = point.outputTimeMs;
        setOutputTimeMs(point.outputTimeMs);
        syncVideoState(element, point.isReverseLeg);
        if (point.isReverseLeg && !element.paused) {
          element.pause();
        }
        const targetSec = point.sourceTimeMs / 1000;
        if (finishedNonLoop) {
          stopRafLoop();
          setPaused(true);
          pausedRef.current = true;
          requestVideoSeek(element, targetSec, true);
          return;
        }
        if (!element.seeking && Math.abs(element.currentTime - targetSec) >= SEEK_THRESHOLD_SEC) {
          element.currentTime = targetSec;
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [requestVideoSeek, stopRafLoop, syncVideoState],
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
    requestVideoSeek(videoEl, 0, true);
    outputTimeMsRef.current = 0;
    setOutputTimeMs(0);
    if (loopRef.current && !pausedRef.current) {
      syncVideoState(videoEl, false);
      const playResult = videoEl.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          if (!mountedRef.current) return;
          stopRafLoop();
          setPaused(true);
          pausedRef.current = true;
        });
      }
      return;
    }
    stopRafLoop();
    videoEl.pause();
    setPaused(true);
    pausedRef.current = true;
  }, [requestVideoSeek, stopRafLoop, syncVideoState, videoEl]);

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
            if (!loopRef.current || pausedRef.current) return;
          } else {
            syncNormalOutputTime(element.currentTime);
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [handleNativeEnded, stopRafLoop, syncNormalOutputTime],
  );

  const syncDurationFromVideo = useCallback(() => {
    // Keep authoritative asset effective video duration when supplied to match backend validation bounds.
    if (authoritativeDurationMs > 0) {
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
  }, [authoritativeDurationMs, startNormalBoundaryLoop, syncVideoState, videoEl]);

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

  const handleJumpToStart = useCallback(() => {
    if (durationMsRef.current <= 0) return;
    seekToOutputMs(0, true);
  }, [seekToOutputMs]);

  const handleNativeTimeUpdate = useCallback(() => {
    if (!videoEl || modeRef.current !== "normal") return;
    if (videoEl.seeking || pendingSeekSecRef.current !== null) return;
    // Browsers fire timeupdate with paused=true when seeking to durationMs while paused; without this guard,
    // pressing End or scrubbing to the end while paused would invoke handleNativeEnded and jump back to 0.
    // Guarded by tests/videoEditorPlaybackTools.test.tsx ("stops normal playback at effective video_duration_ms...").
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
      // Seed the stable canvas buffer before issuing the initial seek so WebKitGTK never flashes black on switch.
      if (nextMode !== "normal") {
        const ctx = ensureCanvasContext();
        if (ctx && videoEl && !videoEl.seeking) {
          drawFrameToCanvas(videoEl, ctx);
        }
      } else {
        setCanvasHasFrame(false);
      }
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
    [
      drawFrameToCanvas,
      ensureCanvasContext,
      pausePlayback,
      requestVideoSeek,
      submitting,
      syncVideoState,
      videoEl,
    ],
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
    setCanvasHasFrame(false);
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

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Home" && !blocksMediaEditorSpaceShortcut(event.target)) {
        if (durationMsRef.current <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        seekToOutputMs(0, true);
        return;
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [seekToOutputMs, togglePlayback],
  );

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || parsedSpeedPercent === null || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setSubmitError(null);
    pausePlayback();
    try {
      await onSubmit({
        kind: "video_speed",
        sourceNodeID,
        sourceAssetID,
        mode: modeRef.current,
        speedPercent: parsedSpeedPercent,
        audioMode: audioModeRef.current,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setSubmitError(formatVideoSpeedError(cause));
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
    parsedSpeedPercent,
    pausePlayback,
    sourceAssetID,
    sourceNodeID,
    validation.valid,
  ]);

  useLayoutEffect(() => {
    onToolHandleChange({
      isDirty,
      canSubmit: validation.valid,
      commitLabel: messages.videoSpeedConfirm(),
      submit: handleConfirm,
      onKeyDown: handleKeyDown,
    });
    return () => onToolHandleChange(null);
  }, [handleConfirm, handleKeyDown, isDirty, messages, onToolHandleChange, validation.valid]);

  let inlineErrorMessage: string | null = null;
  if (!validation.valid) {
    if (validation.reason === "invalid_speed") {
      inlineErrorMessage = messages.videoSpeedInvalidSpeedFormat();
    } else if (validation.reason === "output_too_short") {
      inlineErrorMessage = messages.errVideoSpeedOutputTooShort();
    }
  }

  const playheadPct = percentOnOutputTrack(outputTimeMs, expectedOutputMs);
  const playheadText = formatFrameTimestampMillis(outputTimeMs);
  const outputDurationText = formatFrameTimestampMillis(expectedOutputMs);
  const sourceDurationText = formatFrameTimestampMillis(durationMs);

  const handleToggleLoop = useCallback(() => setLoop((current) => !current), []);

  useLayoutEffect(() => {
    syncHandlers(
      {
        onLoadedMetadata: () => {
          syncDurationFromVideo();
          const point = mapOutputTimeToSource(
            outputTimeMsRef.current,
            modeRef.current,
            speedPercentRef.current,
            durationMsRef.current,
          );
          syncVideoState(videoEl, point.isReverseLeg);
        },
        onLoadedData: () => {
          if (videoEl && modeRef.current !== "normal" && !videoEl.seeking) {
            drawFrameToCanvas(videoEl);
          }
        },
        onDurationChange: syncDurationFromVideo,
        onPlay: () => {
          if (modeRef.current !== "normal") return;
          setPaused(false);
          pausedRef.current = false;
          if (videoEl && rafRef.current === null) {
            startNormalBoundaryLoop(videoEl);
          }
        },
        onPause: (event) => {
          // Trigger: browser emits pause(ended=true) right before ended at EOF.
          // Without this guard, pausedRef flips true and handleNativeEnded aborts loop replay.
          // Guarded by tests/videoEditorPlaybackTools.test.tsx natural-end loop cases.
          if (modeRef.current !== "normal" || event.currentTarget.ended) return;
          stopRafLoop();
          setPaused(true);
          pausedRef.current = true;
        },
        onTimeUpdate: handleNativeTimeUpdate,
        onSeeked: handleVideoSeeked,
        onEnded: handleNativeEnded,
        onError: () => setVideoError(messages.videoSpeedVideoLoadFailed()),
      },
      {
        onClick: togglePlayback,
      },
    );
  }, [
    drawFrameToCanvas,
    handleNativeEnded,
    handleNativeTimeUpdate,
    handleVideoSeeked,
    messages,
    startNormalBoundaryLoop,
    stopRafLoop,
    syncDurationFromVideo,
    syncHandlers,
    syncVideoState,
    togglePlayback,
    videoEl,
  ]);

  useLayoutEffect(() => {
    syncChrome({
      viewerHeader: {
        durationText: outputDurationText,
        durationAriaLabel: messages.videoSpeedOutputDurationAria(),
        durationTestID: "video-speed-header-duration",
        playheadText,
        playheadAriaLabel: messages.videoSpeedPlayheadAria(),
        playheadTestID: "video-speed-playhead-clock",
      },
      stage: {
        stageAriaHidden: false,
        stageTestID: "video-speed-stage",
        stageFlush: false,
        videoTestID: "video-speed-video",
        videoAriaLabel: messages.videoSpeedVideoAriaLabel(),
        videoOffscreen: showCanvasBuffer,
      },
      transport: {
        paused,
        disabled: playDisabled,
        loop,
        playLabel: messages.videoSpeedPlay(),
        pauseLabel: messages.videoSpeedPause(),
        homeTestID: "video-speed-home",
        playTestID: "video-speed-play-toggle",
        loopTestID: "video-speed-loop-toggle",
        volumeTestID: "video-speed-volume",
        onJumpToStart: handleJumpToStart,
        onTogglePlay: togglePlayback,
        onToggleLoop: handleToggleLoop,
      },
    });
  }, [
    handleJumpToStart,
    handleToggleLoop,
    loop,
    messages,
    outputDurationText,
    paused,
    playDisabled,
    playheadText,
    showCanvasBuffer,
    syncChrome,
    togglePlayback,
  ]);

  return (
    <>
      {createPortal(
        <>
          <canvas
            ref={canvasRef}
            data-testid="video-speed-canvas"
            className="media-editor-speed-canvas"
            hidden={!showCanvasBuffer}
            aria-hidden="true"
          />
          {videoError ? (
            <div role="alert" className="media-editor-stage-error">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{videoError}</span>
            </div>
          ) : null}
        </>,
        slots.stageOverlay,
      )}

      {reverseTooLong || inlineErrorMessage || submitError
        ? createPortal(
            <div className="media-editor-stage-alerts">
              {reverseTooLong ? (
                <div
                  role="alert"
                  data-testid="video-speed-reverse-too-long"
                  className="media-editor-banner is-warning"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{messages.videoSpeedReverseTooLongWarning()}</span>
                </div>
              ) : null}
              {inlineErrorMessage ? (
                <div
                  role="alert"
                  data-testid="video-speed-validation-error"
                  className="media-editor-banner is-error"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{inlineErrorMessage}</span>
                </div>
              ) : null}
              {submitError ? (
                <div
                  role="alert"
                  data-testid="video-speed-error"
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
              <div className="media-editor-tl-tc-corner" data-testid="video-speed-tl-clock">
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
                  <span key={stop}>{formatFrameTimestampTenths(expectedOutputMs * stop)}</span>
                ))}
              </div>

              <div
                ref={trackRef}
                data-testid="video-speed-timeline-track"
                role="group"
                aria-label={messages.videoSpeedTimelineAriaLabel()}
                className="media-editor-tl-lane-area"
                onPointerDown={startScrubDrag}
                onPointerMove={moveScrubDrag}
                onPointerUp={endScrubDrag}
                onPointerCancel={endScrubDrag}
                onLostPointerCapture={endScrubDrag}
              >
                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div className="media-editor-v-strip" />
                </div>
                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div
                    data-testid="video-speed-a1-strip"
                    data-muted={audioMode === "mute" ? "true" : "false"}
                    className={cn("media-editor-a1-strip", audioMode === "mute" && "is-muted")}
                  >
                    <DecorativeWaveformBars
                      bars={MEDIA_EDITOR_A1_DECORATIVE_BARS}
                      barClassName="media-editor-a1-bar"
                    />
                  </div>
                </div>

                <div
                  role="slider"
                  tabIndex={controlsDisabled ? -1 : 0}
                  data-testid="video-speed-playhead"
                  data-media-focus="outer"
                  aria-label={messages.videoSpeedTimelineAriaLabel()}
                  aria-valuemin={0}
                  aria-valuemax={expectedOutputMs}
                  aria-valuenow={Math.round(outputTimeMs)}
                  aria-valuetext={playheadText}
                  aria-disabled={controlsDisabled || undefined}
                  className="media-editor-tl-playhead"
                  style={{ left: `${playheadPct}%` }}
                  onPointerDown={startScrubDrag}
                  onPointerMove={moveScrubDrag}
                  onPointerUp={endScrubDrag}
                  onPointerCancel={endScrubDrag}
                  onLostPointerCapture={endScrubDrag}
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
                data-testid="video-speed-cancel"
                disabled={submitting}
                onClick={onRequestClose}
              >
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
                {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
                <span>{messages.videoSpeedConfirm()}</span>
              </Button>
            </div>
          }
        >
          <InspectorSection
            title={messages.videoSpeedSectionTitle()}
            resetLabel={messages.videoSpeedReset()}
            resetTestID="video-speed-reset"
            resetDisabled={submitting || durationMs <= 0 || !isDirty}
            onReset={handleReset}
          >
            <InspectorRow label={messages.videoSpeedModeLabel()}>
              <Tabs
                className="media-editor-tabs"
                value={mode}
                onValueChange={(nextValue) => {
                  if (isVideoSpeedMode(nextValue)) applyMode(nextValue);
                }}
              >
                <TabsList variant="segmented" aria-label={messages.videoSpeedModeLabel()}>
                  <TooltipHint label={messages.videoSpeedModeNormal()} delay={300} side="top">
                    <TabsTab
                      value="normal"
                      data-testid="video-speed-mode-normal"
                      aria-label={messages.videoSpeedModeNormal()}
                      disabled={submitting}
                    >
                      <FastForward size={13} aria-hidden="true" />
                    </TabsTab>
                  </TooltipHint>
                  <TooltipHint label={messages.videoSpeedModeReverse()} delay={300} side="top">
                    <TabsTab
                      value="reverse"
                      data-testid="video-speed-mode-reverse"
                      aria-label={messages.videoSpeedModeReverse()}
                      disabled={submitting}
                    >
                      <Rewind size={13} aria-hidden="true" />
                    </TabsTab>
                  </TooltipHint>
                  <TooltipHint label={messages.videoSpeedModePingPong()} delay={300} side="top">
                    <TabsTab
                      value="ping_pong"
                      data-testid="video-speed-mode-ping_pong"
                      aria-label={messages.videoSpeedModePingPong()}
                      disabled={submitting}
                    >
                      <ArrowLeftRight size={13} aria-hidden="true" />
                    </TabsTab>
                  </TooltipHint>
                </TabsList>
              </Tabs>
            </InspectorRow>

            <InspectorSliderRow
              label={messages.videoSpeedSpeedLabel()}
              sliderAriaLabel={messages.videoSpeedSpeedSliderAriaLabel()}
              sliderTestID="video-speed-slider"
              sliderValue={speedPercent}
              sliderMin={VIDEO_SPEED_MIN_PERCENT}
              sliderMax={VIDEO_SPEED_MAX_PERCENT}
              sliderStep={VIDEO_SPEED_SLIDER_STEP_PERCENT}
              inputValue={speedInput}
              inputTestID="video-speed-input"
              unit="×"
              disabled={controlsDisabled}
              onSliderChange={applySpeedPercent}
              onInputChange={handleSpeedInputChange}
            />

            <InspectorRow label="">
              <div className="media-editor-speed-presets">
                {VIDEO_SPEED_PRESET_PERCENTS.map((preset) => {
                  const active = parsedSpeedPercent === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={cn("media-editor-preset-btn", active && "is-active")}
                      aria-pressed={active}
                      disabled={controlsDisabled}
                      data-testid={`video-speed-preset-${preset}`}
                      onClick={() => applySpeedPercent(preset)}
                    >
                      {formatSpeedMultiplier(preset)}
                    </button>
                  );
                })}
              </div>
            </InspectorRow>

            <InspectorRow label={messages.videoSpeedSourceDurationLabel()}>
              <InspectorValueWell value={sourceDurationText} testID="video-speed-source-duration" />
            </InspectorRow>

            <InspectorRow label={messages.videoSpeedOutputDurationLabel()}>
              <div
                className="media-editor-well is-readonly is-accent"
                data-testid="video-speed-output-duration"
              >
                <span>{outputDurationText}</span>
              </div>
            </InspectorRow>

            <InspectorRow label={messages.videoSpeedAudioLabel()}>
              <Tabs
                className="media-editor-tabs"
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
            </InspectorRow>
          </InspectorSection>
        </MediaEditorInspector>,
        slots.inspector,
      )}
    </>
  );
}
