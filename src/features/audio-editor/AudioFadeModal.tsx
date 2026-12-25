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
import { useWavesurfer } from "@wavesurfer/react";
import { MIN_AUDIO_FADE_DURATION_MS, formatAudioFadeError } from "@/components/shared/audioFade";
import { registerMediaConsumer, useManagedMediaSource } from "@/components/shared/managedMedia";
import { applyPlaybackVolumeWithGain, usePlaybackVolume } from "@/components/shared/playbackVolume";
import { useAudioWaveformOrigin } from "@/components/shared/useAudioWaveformOrigin";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, Pause, Play, RotateCcw, XIcon } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { formatFrameTimestampMillis } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { cn } from "@/lib/utils";
import {
  AUDIO_FADE_PRESET_MS,
  AUDIO_FADE_STEP_LARGE_MS,
  AUDIO_FADE_STEP_SMALL_MS,
  clampAudioPlayheadMs,
  clampFadeInMs,
  clampFadeOutMs,
  computeLinearFadeGain,
  formatFadeSecondsInput,
  isFadePresetAvailable,
  normalizeAudioDurationMs,
  parseFadeSecondsInput,
  percentOnAudioTrack,
  pointerMsFromAudioTrack,
  validateAudioFadeParams,
} from "./audioFadeModel";

export interface AudioFadeModalProps {
  open: boolean;
  sourceURL: string;
  sourceName?: string;
  durationMs: number;
  onClose: () => void;
  onSubmit: (fadeInMs: number, fadeOutMs: number) => Promise<void>;
}

type FadeDragKind = "in" | "out" | "playhead";

interface ActiveFadeDrag {
  readonly kind: FadeDragKind;
  readonly pointerId: number;
}

const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[contenteditable='true']";

const FALLBACK_BARS = Array.from({ length: 64 }, (_unused, index) => 16 + ((index * 17) % 68));

export function AudioFadeModal({
  open,
  sourceURL,
  sourceName,
  durationMs: initialDurationMs,
  onClose,
  onSubmit,
}: AudioFadeModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalizedInitial = normalizeAudioDurationMs(initialDurationMs);
  const [durationMs, setDurationMs] = useState(normalizedInitial);
  const [fadeInMs, setFadeInMs] = useState(0);
  const [fadeOutMs, setFadeOutMs] = useState(0);
  const [fadeInInput, setFadeInInput] = useState("0");
  const [fadeOutInput, setFadeOutInput] = useState("0");
  const [playheadMs, setPlayheadMs] = useState(0);
  const [paused, setPaused] = useState(true);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [waveformRetryToken, setWaveformRetryToken] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveFadeDrag | null>(null);
  const rafRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const fadeInMsRef = useRef(0);
  const fadeOutMsRef = useRef(0);
  const fadeInInputRef = useRef("0");
  const fadeOutInputRef = useRef("0");
  const durationMsRef = useRef(normalizedInitial);
  const playheadMsRef = useRef(0);
  const pausedRef = useRef(true);

  const volumeState = usePlaybackVolume();
  const volumeStateRef = useRef(volumeState);
  volumeStateRef.current = volumeState;

  fadeInMsRef.current = fadeInMs;
  fadeOutMsRef.current = fadeOutMs;
  fadeInInputRef.current = fadeInInput;
  fadeOutInputRef.current = fadeOutInput;
  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  pausedRef.current = paused;

  // AudioFadeModal uses useManagedMediaSource (never useManagedMediaElement) so only syncAudioGain/applyPlaybackVolumeWithGain writes volume/muted.
  useManagedMediaSource(sourceURL, open, audioEl);
  useEffect(
    () => (open && sourceURL ? registerMediaConsumer(sourceURL) : undefined),
    [open, sourceURL],
  );
  const origin = useAudioWaveformOrigin(open);

  const syncAudioGain = useCallback((element: HTMLAudioElement | null, positionMs: number) => {
    if (!element) return;
    const gain = computeLinearFadeGain(
      positionMs,
      durationMsRef.current,
      fadeInMsRef.current,
      fadeOutMsRef.current,
    );
    applyPlaybackVolumeWithGain(element, volumeStateRef.current, gain);
  }, []);

  const stopRafLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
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
    dragRef.current = null;
    submittingRef.current = false;
    const nextDuration = normalizeAudioDurationMs(initialDurationMs);
    durationMsRef.current = nextDuration;
    fadeInMsRef.current = 0;
    fadeOutMsRef.current = 0;
    fadeInInputRef.current = "0";
    fadeOutInputRef.current = "0";
    playheadMsRef.current = 0;
    pausedRef.current = true;
    setDurationMs(nextDuration);
    setFadeInMs(0);
    setFadeOutMs(0);
    setFadeInInput("0");
    setFadeOutInput("0");
    setPlayheadMs(0);
    setPaused(true);
    setAudioError(null);
    setDecodeError(null);
    setSubmitError(null);
    setSubmitting(false);
  }, [initialDurationMs, open, sourceURL, stopRafLoop]);

  // Single writer sync for paused/playing fade parameter, global volume/mute, and element mount updates.
  useEffect(() => {
    syncAudioGain(audioEl, playheadMsRef.current);
  }, [audioEl, open, sourceURL, volumeState, fadeInMs, fadeOutMs, durationMs, syncAudioGain]);

  const parsedFadeInMs = useMemo(() => parseFadeSecondsInput(fadeInInput), [fadeInInput]);
  const parsedFadeOutMs = useMemo(() => parseFadeSecondsInput(fadeOutInput), [fadeOutInput]);

  const validation = useMemo(
    () => validateAudioFadeParams(parsedFadeInMs, parsedFadeOutMs, durationMs),
    [durationMs, parsedFadeInMs, parsedFadeOutMs],
  );
  const sourceTooShort = durationMs > 0 && durationMs < MIN_AUDIO_FADE_DURATION_MS;
  const controlsDisabled = submitting || durationMs < MIN_AUDIO_FADE_DURATION_MS;

  const seekAudio = useCallback(
    (nextMs: number) => {
      const clamped = clampAudioPlayheadMs(nextMs, durationMsRef.current);
      setPlayheadMs(clamped);
      playheadMsRef.current = clamped;
      if (audioEl) {
        audioEl.currentTime = clamped / 1000;
        syncAudioGain(audioEl, clamped);
      }
    },
    [audioEl, syncAudioGain],
  );

  const pauseAudio = useCallback(() => {
    stopRafLoop();
    if (audioEl && !audioEl.paused) {
      audioEl.pause();
    }
    setPaused(true);
    pausedRef.current = true;
  }, [audioEl, stopRafLoop]);

  const startRafLoop = useCallback(
    (element: HTMLAudioElement) => {
      stopRafLoop();
      const tick = () => {
        if (!mountedRef.current || element.paused) {
          rafRef.current = null;
          return;
        }
        const currentMs = clampAudioPlayheadMs(element.currentTime * 1000, durationMsRef.current);
        playheadMsRef.current = currentMs;
        setPlayheadMs(currentMs);
        syncAudioGain(element, currentMs);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [stopRafLoop, syncAudioGain],
  );

  const syncDurationFromAudio = useCallback(() => {
    if (normalizeAudioDurationMs(initialDurationMs) > 0) return;
    if (!audioEl || !Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    const nextDuration = normalizeAudioDurationMs(audioEl.duration * 1000);
    if (nextDuration <= 0 || nextDuration === durationMsRef.current) return;
    durationMsRef.current = nextDuration;
    setDurationMs(nextDuration);
    const nextIn = clampFadeInMs(fadeInMsRef.current, fadeOutMsRef.current, nextDuration);
    const nextOut = clampFadeOutMs(fadeOutMsRef.current, nextIn, nextDuration);
    fadeInMsRef.current = nextIn;
    fadeOutMsRef.current = nextOut;
    const formattedIn = formatFadeSecondsInput(nextIn);
    const formattedOut = formatFadeSecondsInput(nextOut);
    fadeInInputRef.current = formattedIn;
    fadeOutInputRef.current = formattedOut;
    setFadeInMs(nextIn);
    setFadeOutMs(nextOut);
    setFadeInInput(formattedIn);
    setFadeOutInput(formattedOut);
    syncAudioGain(audioEl, playheadMsRef.current);
  }, [audioEl, initialDurationMs, syncAudioGain]);

  const togglePlayback = useCallback(() => {
    if (!audioEl || durationMsRef.current <= 0) return;
    if (!audioEl.paused) {
      pauseAudio();
      return;
    }
    const maxDuration = durationMsRef.current;
    if (audioEl.ended || playheadMsRef.current >= maxDuration) {
      audioEl.currentTime = 0;
      playheadMsRef.current = 0;
      setPlayheadMs(0);
    }
    // Apply exact linear envelope gain synchronously before invoking play() to prevent un-attenuated burst.
    syncAudioGain(audioEl, playheadMsRef.current);
    setPaused(false);
    pausedRef.current = false;
    const playResult = audioEl.play();
    startRafLoop(audioEl);
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        stopRafLoop();
        setPaused(true);
        pausedRef.current = true;
      });
    }
  }, [audioEl, pauseAudio, startRafLoop, stopRafLoop, syncAudioGain]);

  const handleTimeUpdate = useCallback(() => {
    if (!audioEl) return;
    const currentMs = clampAudioPlayheadMs(audioEl.currentTime * 1000, durationMsRef.current);
    playheadMsRef.current = currentMs;
    setPlayheadMs(currentMs);
    syncAudioGain(audioEl, currentMs);
  }, [audioEl, syncAudioGain]);

  const handleEnded = useCallback(() => {
    stopRafLoop();
    const endMs = durationMsRef.current;
    playheadMsRef.current = endMs;
    setPlayheadMs(endMs);
    setPaused(true);
    pausedRef.current = true;
    syncAudioGain(audioEl, endMs);
  }, [audioEl, stopRafLoop, syncAudioGain]);

  const syncFadePairFromInputs = useCallback(
    (nextInRaw: string, nextOutRaw: string, changedSide: "in" | "out") => {
      const nextIn = parseFadeSecondsInput(nextInRaw);
      const nextOut = parseFadeSecondsInput(nextOutRaw);
      const pairCheck = validateAudioFadeParams(nextIn, nextOut, durationMsRef.current);
      // Re-commit both sides when a temporarily overlapping edit becomes valid again.
      if (pairCheck.valid || pairCheck.reason === "unchanged") {
        fadeInMsRef.current = nextIn!;
        fadeOutMsRef.current = nextOut!;
        setFadeInMs(nextIn!);
        setFadeOutMs(nextOut!);
        syncAudioGain(audioEl, playheadMsRef.current);
        return;
      }
      const parsed = changedSide === "in" ? nextIn : nextOut;
      const opposite = changedSide === "in" ? fadeOutMsRef.current : fadeInMsRef.current;
      if (
        parsed !== null &&
        (parsed === 0 ||
          (parsed >= MIN_AUDIO_FADE_DURATION_MS && parsed + opposite <= durationMsRef.current))
      ) {
        if (changedSide === "in") {
          fadeInMsRef.current = parsed;
          setFadeInMs(parsed);
        } else {
          fadeOutMsRef.current = parsed;
          setFadeOutMs(parsed);
        }
        syncAudioGain(audioEl, playheadMsRef.current);
      }
    },
    [audioEl, syncAudioGain],
  );

  const applyFadeSide = useCallback(
    (side: "in" | "out", nextMs: number) => {
      const clamped =
        side === "in"
          ? clampFadeInMs(nextMs, fadeOutMsRef.current, durationMsRef.current)
          : clampFadeOutMs(nextMs, fadeInMsRef.current, durationMsRef.current);
      const formatted = formatFadeSecondsInput(clamped);
      if (side === "in") {
        fadeInInputRef.current = formatted;
        setFadeInInput(formatted);
      } else {
        fadeOutInputRef.current = formatted;
        setFadeOutInput(formatted);
      }
      setSubmitError(null);
      syncFadePairFromInputs(fadeInInputRef.current, fadeOutInputRef.current, side);
    },
    [syncFadePairFromInputs],
  );

  const applyDragPosition = useCallback(
    (kind: FadeDragKind, pointerMs: number) => {
      if (kind === "playhead") {
        seekAudio(pointerMs);
        return;
      }
      // Adjusting fade handles never pauses or moves the playhead so users can tune while listening.
      if (kind === "in") {
        applyFadeSide("in", pointerMs);
      } else {
        applyFadeSide("out", durationMsRef.current - pointerMs);
      }
    },
    [applyFadeSide, seekAudio],
  );

  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, kind: FadeDragKind) => {
      if (event.button !== 0) return;
      if (kind !== "playhead" && controlsDisabled) return;
      if (kind === "playhead" && durationMsRef.current <= 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragRef.current = { kind, pointerId: event.pointerId };
      tryCapturePointer(event.currentTarget, event.pointerId);
      const ms = pointerMsFromAudioTrack(event.clientX, trackRef.current, durationMsRef.current);
      applyDragPosition(kind, ms);
    },
    [applyDragPosition, controlsDisabled],
  );

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const ms = pointerMsFromAudioTrack(event.clientX, trackRef.current, durationMsRef.current);
      applyDragPosition(active.kind, ms);
    },
    [applyDragPosition],
  );

  const endDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handleFadeSliderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, side: "in" | "out") => {
      if (controlsDisabled) return;
      const step = event.shiftKey ? AUDIO_FADE_STEP_LARGE_MS : AUDIO_FADE_STEP_SMALL_MS;
      const maxAvailable = Math.max(
        0,
        durationMsRef.current - (side === "in" ? fadeOutMsRef.current : fadeInMsRef.current),
      );
      const current = side === "in" ? fadeInMsRef.current : fadeOutMsRef.current;
      let next: number | null = null;

      if (side === "in") {
        if (event.key === "ArrowRight") next = current + step;
        else if (event.key === "ArrowLeft") next = current - step;
      } else {
        // Right-side fade-out handle moves left when increasing fade-out duration.
        if (event.key === "ArrowLeft") next = current + step;
        else if (event.key === "ArrowRight") next = current - step;
      }
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = maxAvailable;

      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      applyFadeSide(side, next);
    },
    [applyFadeSide, controlsDisabled],
  );

  const handleFadeInputChange = useCallback(
    (side: "in" | "out", value: string) => {
      if (side === "in") {
        fadeInInputRef.current = value;
        setFadeInInput(value);
      } else {
        fadeOutInputRef.current = value;
        setFadeOutInput(value);
      }
      setSubmitError(null);
      syncFadePairFromInputs(fadeInInputRef.current, fadeOutInputRef.current, side);
    },
    [syncFadePairFromInputs],
  );

  const handleReset = useCallback(() => {
    if (controlsDisabled) return;
    fadeInMsRef.current = 0;
    fadeOutMsRef.current = 0;
    fadeInInputRef.current = "0";
    fadeOutInputRef.current = "0";
    setFadeInMs(0);
    setFadeOutMs(0);
    setFadeInInput("0");
    setFadeOutInput("0");
    setSubmitError(null);
    syncAudioGain(audioEl, playheadMsRef.current);
  }, [audioEl, controlsDisabled, syncAudioGain]);

  const handleWaveformRetry = useCallback(() => {
    setDecodeError(null);
    setWaveformRetryToken((current) => current + 1);
    origin.retry();
  }, [origin]);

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
    if (!validation.valid || parsedFadeInMs === null || parsedFadeOutMs === null) return;
    if (submittingRef.current) return;
    const sessionId = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    pauseAudio();
    try {
      await onSubmit(parsedFadeInMs, parsedFadeOutMs);
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setSubmitError(formatAudioFadeError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === sessionId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [onSubmit, parsedFadeInMs, parsedFadeOutMs, pauseAudio, validation.valid]);

  let inlineValidationMessage: string | null = null;
  if (!sourceTooShort && !validation.valid) {
    if (validation.reason === "invalid_format") {
      inlineValidationMessage = messages.audioFadeInvalidFormat();
    } else if (validation.reason === "invalid_range") {
      inlineValidationMessage = messages.errAudioFadeInvalidParams();
    } else if (validation.reason === "too_short") {
      inlineValidationMessage = messages.errAudioFadeTooShort();
    } else if (validation.reason === "overlap") {
      inlineValidationMessage = messages.errAudioFadeOverlap();
    }
  }

  const waveformErrorMessage = origin.error ?? decodeError;
  const showLiveWaveform = origin.ready && Boolean(audioEl) && decodeError === null;
  const fadeInPct = percentOnAudioTrack(fadeInMs, durationMs);
  const fadeOutPct = percentOnAudioTrack(fadeOutMs, durationMs);
  const playheadPct = percentOnAudioTrack(playheadMs, durationMs);
  const maxFadeInAvailable = Math.max(0, durationMs - fadeOutMs);
  const maxFadeOutAvailable = Math.max(0, durationMs - fadeInMs);
  const fadeInSummary =
    fadeInMs > 0 ? formatFrameTimestampMillis(fadeInMs) : messages.viewerDerivationFadeNone();
  const fadeOutSummary =
    fadeOutMs > 0 ? formatFrameTimestampMillis(fadeOutMs) : messages.viewerDerivationFadeNone();

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <DialogContent
        size="stage"
        className="image-editor-dialog audio-fade-dialog"
        data-testid="audio-fade-modal"
        disableEscapeDismiss={submitting}
        initialFocus={stageRef}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="image-editor-header">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="truncate text-[14px] font-semibold text-ink-primary">
              {messages.audioFadeTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.audioFadeClose()}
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
          data-testid="audio-fade-stage"
          className="audio-fade-stage"
        >
          <audio
            ref={setAudioEl}
            className="pointer-events-none absolute size-0 opacity-0"
            data-testid="audio-fade-audio"
            aria-label={messages.audioFadeAudioAriaLabel()}
            preload="metadata"
            onLoadedMetadata={() => {
              syncDurationFromAudio();
              syncAudioGain(audioEl, playheadMsRef.current);
            }}
            onDurationChange={syncDurationFromAudio}
            onPlay={() => {
              setPaused(false);
              pausedRef.current = false;
              if (audioEl) startRafLoop(audioEl);
            }}
            onPause={(event) => {
              // Natural completion dispatches pause(ended=true) before ended.
              if (event.currentTarget.ended) return;
              stopRafLoop();
              setPaused(true);
              pausedRef.current = true;
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={() => setAudioError(messages.audioFadeAudioLoadFailed())}
          />

          <div className="audio-fade-waveform-area">
            <div
              ref={trackRef}
              data-testid="audio-fade-waveform-track"
              role="group"
              aria-label={messages.audioFadeWaveformAriaLabel()}
              className="audio-fade-waveform-inner"
              onPointerDown={(event) => startDrag(event, "playhead")}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
            >
              {showLiveWaveform && audioEl ? (
                <AudioFadeWaveform
                  key={`${sourceURL}-${waveformRetryToken}`}
                  element={audioEl}
                  sourceURL={sourceURL}
                  onError={(message) => setDecodeError(message)}
                />
              ) : (
                <div
                  className="audio-fade-fallback-bars"
                  data-testid="audio-fade-waveform-fallback"
                  aria-hidden="true"
                >
                  {FALLBACK_BARS.map((heightPct, index) => (
                    <span
                      key={index}
                      className="audio-fade-fallback-bar"
                      style={{ height: `${heightPct}%` }}
                    />
                  ))}
                </div>
              )}

              <svg
                className="audio-fade-envelope"
                data-testid="audio-fade-envelope"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {fadeInPct > 0 ? (
                  <>
                    <polygon
                      className="audio-fade-envelope-mask"
                      points={`0,0 ${fadeInPct},0 0,100`}
                    />
                    <line
                      className="audio-fade-envelope-ramp"
                      x1="0"
                      y1="100"
                      x2={fadeInPct}
                      y2="0"
                    />
                  </>
                ) : null}
                {fadeOutPct > 0 ? (
                  <>
                    <polygon
                      className="audio-fade-envelope-mask"
                      points={`${100 - fadeOutPct},0 100,0 100,100`}
                    />
                    <line
                      className="audio-fade-envelope-ramp"
                      x1={100 - fadeOutPct}
                      y1="0"
                      x2="100"
                      y2="100"
                    />
                  </>
                ) : null}
              </svg>

              <div
                className="audio-fade-playhead"
                data-testid="audio-fade-playhead"
                style={{ left: `${playheadPct}%` }}
                aria-hidden="true"
              />
            </div>

            <div
              role="slider"
              tabIndex={controlsDisabled ? -1 : 0}
              data-testid="audio-fade-handle-in"
              data-media-focus="outer"
              aria-label={messages.audioFadeHandleIn()}
              aria-valuemin={0}
              aria-valuemax={maxFadeInAvailable}
              aria-valuenow={fadeInMs}
              aria-valuetext={formatFrameTimestampMillis(fadeInMs)}
              aria-disabled={controlsDisabled || undefined}
              className="audio-fade-handle audio-fade-handle--in"
              style={{ left: `${fadeInPct}%` }}
              onPointerDown={(event) => startDrag(event, "in")}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={(event) => handleFadeSliderKeyDown(event, "in")}
            />

            <div
              role="slider"
              tabIndex={controlsDisabled ? -1 : 0}
              data-testid="audio-fade-handle-out"
              data-media-focus="outer"
              aria-label={messages.audioFadeHandleOut()}
              aria-valuemin={0}
              aria-valuemax={maxFadeOutAvailable}
              aria-valuenow={fadeOutMs}
              aria-valuetext={formatFrameTimestampMillis(fadeOutMs)}
              aria-disabled={controlsDisabled || undefined}
              className="audio-fade-handle audio-fade-handle--out"
              style={{ left: `${100 - fadeOutPct}%` }}
              onPointerDown={(event) => startDrag(event, "out")}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={(event) => handleFadeSliderKeyDown(event, "out")}
            />
          </div>

          {waveformErrorMessage !== null ? (
            <div
              className="audio-fade-waveform-alert"
              role="alert"
              data-testid="audio-fade-waveform-error"
            >
              <span>
                {waveformErrorMessage
                  ? messages.viewerWaveformInitFailedWithReason(waveformErrorMessage)
                  : messages.viewerWaveformInitFailed()}
              </span>
              <Button
                variant="secondary"
                size="xs"
                type="button"
                data-testid="audio-fade-waveform-retry"
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onClick={handleWaveformRetry}
              >
                {messages.viewerWaveformRetry()}
              </Button>
            </div>
          ) : null}

          {audioError ? (
            <div role="alert" className="audio-fade-waveform-alert">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{audioError}</span>
            </div>
          ) : null}
        </div>

        <div className="audio-fade-deck">
          <div className="audio-fade-transport">
            <button
              type="button"
              data-testid="audio-fade-play-toggle"
              className="audio-fade-play-btn"
              aria-label={paused ? messages.audioFadePlay() : messages.audioFadePause()}
              disabled={durationMs <= 0}
              onClick={togglePlayback}
            >
              {paused ? (
                <Play size={15} variant="fill" aria-hidden="true" />
              ) : (
                <Pause size={15} variant="fill" aria-hidden="true" />
              )}
            </button>

            <span className="audio-fade-clock" data-testid="audio-fade-playhead-clock">
              {`${formatFrameTimestampMillis(playheadMs)} / ${formatFrameTimestampMillis(durationMs)}`}
            </span>

            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ml-auto"
              data-testid="audio-fade-reset"
              disabled={controlsDisabled}
              onClick={handleReset}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{messages.audioFadeReset()}</span>
            </Button>
          </div>

          <div className="audio-fade-controls">
            <div className="audio-fade-control-group">
              <label className="audio-fade-field">
                <span className="audio-fade-field-label">{messages.audioFadeFadeInLabel()}</span>
                <InputWell
                  radius="sm"
                  size="sm"
                  inputMode="decimal"
                  data-testid="audio-fade-in-input"
                  className="audio-fade-seconds-input"
                  disabled={controlsDisabled}
                  value={fadeInInput}
                  onChange={(event) => handleFadeInputChange("in", event.target.value)}
                />
              </label>
              <div className="audio-fade-presets">
                {AUDIO_FADE_PRESET_MS.map((presetMs) => {
                  const available = isFadePresetAvailable(presetMs, fadeOutMs, durationMs);
                  const active = parsedFadeInMs === presetMs;
                  return (
                    <Chip
                      key={presetMs}
                      interactive
                      size="xs"
                      tabular
                      variant={active ? "parameter" : "subtle"}
                      className={cn(active && "audio-fade-preset-active")}
                      aria-pressed={active}
                      disabled={controlsDisabled || !available}
                      data-testid={`audio-fade-in-preset-${presetMs}`}
                      onClick={() => applyFadeSide("in", presetMs)}
                    >
                      {`${presetMs / 1000}s`}
                    </Chip>
                  );
                })}
              </div>
            </div>

            <div className="audio-fade-control-group">
              <label className="audio-fade-field">
                <span className="audio-fade-field-label">{messages.audioFadeFadeOutLabel()}</span>
                <InputWell
                  radius="sm"
                  size="sm"
                  inputMode="decimal"
                  data-testid="audio-fade-out-input"
                  className="audio-fade-seconds-input"
                  disabled={controlsDisabled}
                  value={fadeOutInput}
                  onChange={(event) => handleFadeInputChange("out", event.target.value)}
                />
              </label>
              <div className="audio-fade-presets">
                {AUDIO_FADE_PRESET_MS.map((presetMs) => {
                  const available = isFadePresetAvailable(presetMs, fadeInMs, durationMs);
                  const active = parsedFadeOutMs === presetMs;
                  return (
                    <Chip
                      key={presetMs}
                      interactive
                      size="xs"
                      tabular
                      variant={active ? "parameter" : "subtle"}
                      className={cn(active && "audio-fade-preset-active")}
                      aria-pressed={active}
                      disabled={controlsDisabled || !available}
                      data-testid={`audio-fade-out-preset-${presetMs}`}
                      onClick={() => applyFadeSide("out", presetMs)}
                    >
                      {`${presetMs / 1000}s`}
                    </Chip>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {sourceTooShort ? (
          <div
            role="alert"
            data-testid="audio-fade-short-notice"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.audioFadeSourceTooShort()}</span>
          </div>
        ) : null}

        {inlineValidationMessage ? (
          <div
            role="alert"
            data-testid="audio-fade-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineValidationMessage}</span>
          </div>
        ) : null}

        {submitError ? (
          <div role="alert" data-testid="audio-fade-error" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        <footer className="image-editor-footer">
          {!sourceTooShort && !validation.valid && validation.reason === "unchanged" ? (
            <span data-testid="audio-fade-unchanged-hint" className="audio-fade-hint">
              {messages.audioFadeUnchangedHint()}
            </span>
          ) : (
            <span data-testid="audio-fade-summary" className="audio-fade-summary">
              {messages.audioFadeSummary(fadeInSummary, fadeOutSummary)}
            </span>
          )}
          <div className="image-editor-actions">
            <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
              {messages.audioFadeCancel()}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="audio-fade-confirm"
              disabled={!validation.valid || submitting}
              aria-busy={submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : null}
              <span>{messages.audioFadeConfirm()}</span>
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

interface AudioFadeWaveformProps {
  element: HTMLAudioElement;
  sourceURL: string;
  onError: (message: string) => void;
}

function AudioFadeWaveform({
  element,
  sourceURL,
  onError,
}: AudioFadeWaveformProps): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const { wavesurfer, isReady } = useWavesurfer({
    container,
    media: element,
    url: sourceURL,
    height: 120,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });

  useLayoutEffect(() => {
    if (!wavesurfer) return;
    const style = getComputedStyle(document.documentElement);
    const waveColor = style.getPropertyValue("--wave-unplayed").trim();
    const progressColor = style.getPropertyValue("--wave-played").trim();
    if (waveColor || progressColor) {
      wavesurfer.setOptions({
        ...(waveColor ? { waveColor } : {}),
        ...(progressColor ? { progressColor } : {}),
      });
    }
  }, [wavesurfer]);

  useEffect(() => {
    if (!wavesurfer) return;
    const unsubscribe = wavesurfer.on("error", (cause) => {
      onErrorRef.current(cause instanceof Error && cause.message ? cause.message : "");
    });
    return () => {
      unsubscribe();
    };
  }, [wavesurfer]);

  return (
    <div
      ref={container}
      className="h-full w-full"
      data-testid="audio-fade-waveform"
      data-ready={isReady}
    />
  );
}
