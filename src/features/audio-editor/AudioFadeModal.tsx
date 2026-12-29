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
import {
  InspectorRow,
  InspectorSection,
  InspectorSliderRow,
  InspectorValueWell,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import {
  MEDIA_EDITOR_RULER_STOPS,
  MediaEditorShell,
  MediaEditorTransport,
  MediaEditorUnsavedDialog,
  MediaEditorViewerHeader,
} from "@/components/shared/MediaEditorShell";
import { applyPlaybackVolumeWithGain, usePlaybackVolume } from "@/components/shared/playbackVolume";
import { useAudioWaveformOrigin } from "@/components/shared/useAudioWaveformOrigin";
import { Button } from "@/components/ui/button";
import { CircleAlert, LoaderCircle, RotateCcw } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatFrameTimestampMillis, formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { blocksMediaEditorSpaceShortcut, isSubmitShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import {
  AUDIO_FADE_PRESET_MS,
  AUDIO_FADE_STEP_LARGE_MS,
  AUDIO_FADE_STEP_SMALL_MS,
  clampAudioPlayheadMs,
  clampFadeInMs,
  clampFadeOutMs,
  computeLinearFadeGain,
  extractAudioFormatLabel,
  formatFadeOffsetBadge,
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

const FALLBACK_PEAKS = Array.from({ length: 96 }, (_unused, index) => {
  const wave = Math.sin(index * 0.27) * 0.28 + Math.cos(index * 0.63) * 0.2;
  const jitter = (((index * 37 + 17) % 29) / 29) * 0.34;
  return Math.max(0.18, Math.min(0.95, 0.48 + wave + jitter));
});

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
  const [loop, setLoop] = useState(false);
  const [unsavedDialogOpen, setUnsavedDialogOpen] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [decodedPeaks, setDecodedPeaks] = useState<readonly number[] | null>(null);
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
  const loopRef = useRef(false);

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
  loopRef.current = loop;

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
    loopRef.current = false;
    setDurationMs(nextDuration);
    setFadeInMs(0);
    setFadeOutMs(0);
    setFadeInInput("0");
    setFadeOutInput("0");
    setPlayheadMs(0);
    setPaused(true);
    setLoop(false);
    setUnsavedDialogOpen(false);
    setAudioError(null);
    setDecodeError(null);
    setDecodedPeaks(null);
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
  const isDirty = fadeInMs !== 0 || fadeOutMs !== 0 || fadeInInput !== "0" || fadeOutInput !== "0";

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

  const startPlaybackAtCurrent = useCallback(() => {
    if (!audioEl || durationMsRef.current <= 0) return;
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
  }, [audioEl, startRafLoop, stopRafLoop, syncAudioGain]);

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
    startPlaybackAtCurrent();
  }, [audioEl, pauseAudio, startPlaybackAtCurrent]);

  const handleJumpToStart = useCallback(() => {
    if (durationMsRef.current <= 0) return;
    seekAudio(0);
  }, [seekAudio]);

  const handleTimeUpdate = useCallback(() => {
    if (!audioEl) return;
    const currentMs = clampAudioPlayheadMs(audioEl.currentTime * 1000, durationMsRef.current);
    playheadMsRef.current = currentMs;
    setPlayheadMs(currentMs);
    syncAudioGain(audioEl, currentMs);
  }, [audioEl, syncAudioGain]);

  const handleEnded = useCallback(() => {
    if (loopRef.current && audioEl && durationMsRef.current > 0) {
      audioEl.currentTime = 0;
      playheadMsRef.current = 0;
      setPlayheadMs(0);
      startPlaybackAtCurrent();
      return;
    }
    stopRafLoop();
    const endMs = durationMsRef.current;
    playheadMsRef.current = endMs;
    setPlayheadMs(endMs);
    setPaused(true);
    pausedRef.current = true;
    syncAudioGain(audioEl, endMs);
  }, [audioEl, startPlaybackAtCurrent, stopRafLoop, syncAudioGain]);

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

  const handleResetSide = useCallback(
    (side: "in" | "out") => {
      if (controlsDisabled) return;
      if (side === "in") {
        fadeInInputRef.current = "0";
        setFadeInInput("0");
      } else {
        fadeOutInputRef.current = "0";
        setFadeOutInput("0");
      }
      setSubmitError(null);
      syncFadePairFromInputs(fadeInInputRef.current, fadeOutInputRef.current, side);
    },
    [controlsDisabled, syncFadePairFromInputs],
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
    setDecodedPeaks(null);
    setWaveformRetryToken((current) => current + 1);
    origin.retry();
  }, [origin]);

  const handleRequestClose = useCallback(() => {
    if (submittingRef.current) return;
    if (isDirty) {
      setUnsavedDialogOpen(true);
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || parsedFadeInMs === null || parsedFadeOutMs === null) return;
    if (submittingRef.current) return;
    const sessionId = sessionRef.current;
    submittingRef.current = true;
    setUnsavedDialogOpen(false);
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

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isImeComposingKeyEvent(event.nativeEvent, null)) return;
      if (isSubmitShortcut(event.nativeEvent)) {
        if (!validation.valid || submittingRef.current || unsavedDialogOpen) return;
        event.preventDefault();
        event.stopPropagation();
        void handleConfirm();
        return;
      }
      if (event.key === "Home" && !blocksMediaEditorSpaceShortcut(event.target)) {
        if (durationMsRef.current <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        seekAudio(0);
        return;
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [handleConfirm, seekAudio, togglePlayback, unsavedDialogOpen, validation.valid],
  );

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
  const activePeaks = decodedPeaks && decodedPeaks.length > 0 ? decodedPeaks : FALLBACK_PEAKS;
  const usingFallbackBars = decodedPeaks === null || !showLiveWaveform;
  const fadeInPct = percentOnAudioTrack(fadeInMs, durationMs);
  const fadeOutPct = percentOnAudioTrack(fadeOutMs, durationMs);
  const playheadPct = percentOnAudioTrack(playheadMs, durationMs);
  const maxFadeInAvailable = Math.max(0, durationMs - fadeOutMs);
  const maxFadeOutAvailable = Math.max(0, durationMs - fadeInMs);
  const fadeInBadge = formatFadeOffsetBadge("in", fadeInMs);
  const fadeOutBadge = formatFadeOffsetBadge("out", fadeOutMs);
  const formatLabel = extractAudioFormatLabel(sourceName);
  const maxSliderSeconds = Math.max(0, durationMs / 1000);
  const durationDisplay = formatFrameTimestampMillis(durationMs);

  const inspector = (
    <MediaEditorInspector
      footer={
        <>
          <TooltipHint label={messages.audioFadeReset()} delay={300} side="top" sideOffset={6}>
            <button
              type="button"
              className="media-editor-reset-btn"
              data-testid="audio-fade-reset"
              aria-label={messages.audioFadeReset()}
              disabled={controlsDisabled || !isDirty}
              onClick={handleReset}
            >
              <RotateCcw size={13} aria-hidden="true" />
            </button>
          </TooltipHint>
          <div className="media-editor-insp-foot-r">
            <Button
              variant="secondary"
              size="sm"
              data-testid="audio-fade-cancel"
              disabled={submitting}
              onClick={handleRequestClose}
            >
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
              {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
              <span>{messages.audioFadeConfirm()}</span>
            </Button>
          </div>
        </>
      }
    >
      <InspectorSection title={messages.audioFadeClipSection()}>
        {formatLabel ? (
          <InspectorRow label={messages.audioFadeFormatLabel()}>
            <InspectorValueWell value={formatLabel} />
          </InspectorRow>
        ) : null}
        <InspectorRow label={messages.audioFadeDurationLabel()}>
          <InspectorValueWell value={durationDisplay} />
        </InspectorRow>
      </InspectorSection>

      <InspectorSection
        title={messages.audioFadeInSection()}
        resetLabel={messages.audioFadeResetIn()}
        resetTestID="audio-fade-reset-in"
        resetDisabled={controlsDisabled || (fadeInMs === 0 && fadeInInput === "0")}
        onReset={() => handleResetSide("in")}
      >
        <InspectorSliderRow
          label={messages.audioFadeDurationLabel()}
          sliderAriaLabel={messages.audioFadeHandleIn()}
          sliderTestID="audio-fade-in-slider"
          sliderValue={fadeInMs / 1000}
          sliderMin={0}
          sliderMax={maxSliderSeconds}
          sliderStep={0.1}
          inputValue={fadeInInput}
          inputTestID="audio-fade-in-input"
          unit="s"
          disabled={controlsDisabled}
          onSliderChange={(nextSeconds) => applyFadeSide("in", Math.round(nextSeconds * 1000))}
          onInputChange={(nextRaw) => handleFadeInputChange("in", nextRaw)}
        />
        <div className="media-editor-fade-presets">
          {AUDIO_FADE_PRESET_MS.map((presetMs) => {
            const available = isFadePresetAvailable(presetMs, fadeOutMs, durationMs);
            const active = parsedFadeInMs === presetMs;
            return (
              <button
                key={presetMs}
                type="button"
                className={cn("media-editor-preset-btn", active && "is-active")}
                aria-pressed={active}
                disabled={controlsDisabled || !available}
                data-testid={`audio-fade-in-preset-${presetMs}`}
                onClick={() => applyFadeSide("in", presetMs)}
              >
                {`${presetMs / 1000}s`}
              </button>
            );
          })}
        </div>
      </InspectorSection>

      <InspectorSection
        title={messages.audioFadeOutSection()}
        resetLabel={messages.audioFadeResetOut()}
        resetTestID="audio-fade-reset-out"
        resetDisabled={controlsDisabled || (fadeOutMs === 0 && fadeOutInput === "0")}
        onReset={() => handleResetSide("out")}
      >
        <InspectorSliderRow
          label={messages.audioFadeDurationLabel()}
          sliderAriaLabel={messages.audioFadeHandleOut()}
          sliderTestID="audio-fade-out-slider"
          sliderValue={fadeOutMs / 1000}
          sliderMin={0}
          sliderMax={maxSliderSeconds}
          sliderStep={0.1}
          inputValue={fadeOutInput}
          inputTestID="audio-fade-out-input"
          unit="s"
          disabled={controlsDisabled}
          onSliderChange={(nextSeconds) => applyFadeSide("out", Math.round(nextSeconds * 1000))}
          onInputChange={(nextRaw) => handleFadeInputChange("out", nextRaw)}
        />
        <div className="media-editor-fade-presets">
          {AUDIO_FADE_PRESET_MS.map((presetMs) => {
            const available = isFadePresetAvailable(presetMs, fadeInMs, durationMs);
            const active = parsedFadeOutMs === presetMs;
            return (
              <button
                key={presetMs}
                type="button"
                className={cn("media-editor-preset-btn", active && "is-active")}
                aria-pressed={active}
                disabled={controlsDisabled || !available}
                data-testid={`audio-fade-out-preset-${presetMs}`}
                onClick={() => applyFadeSide("out", presetMs)}
              >
                {`${presetMs / 1000}s`}
              </button>
            );
          })}
        </div>
      </InspectorSection>
    </MediaEditorInspector>
  );

  return (
    <>
      <MediaEditorShell
        open={open}
        title={messages.audioFadeTitle()}
        sourceName={sourceName}
        closeLabel={messages.audioFadeClose()}
        busy={submitting}
        hasUnsavedChanges={isDirty}
        testID="audio-fade-modal"
        initialFocus={stageRef}
        onRequestClose={handleRequestClose}
        onKeyDown={handleDialogKeyDown}
        inspector={inspector}
      >
        <MediaEditorViewerHeader
          durationText={durationDisplay}
          durationAriaLabel={messages.audioFadeTotalDurationAria()}
          durationTestID="audio-fade-total-duration"
          playheadText={formatFrameTimestampMillis(playheadMs)}
          playheadAriaLabel={messages.audioFadePlayheadAria()}
          playheadTestID="audio-fade-playhead-clock"
        />

        <div
          ref={stageRef}
          tabIndex={-1}
          data-testid="audio-fade-stage"
          className="media-editor-wave-stage"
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
              // Trigger: browser emits pause(ended=true) right before ended at EOF.
              // Without this guard, pausedRef flips true and handleEnded aborts loop replay.
              // Guarded by tests/audioFadeModal.test.tsx natural-end loop cases.
              if (event.currentTarget.ended) return;
              stopRafLoop();
              setPaused(true);
              pausedRef.current = true;
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={() => setAudioError(messages.audioFadeAudioLoadFailed())}
          />

          <div className="media-editor-wave-well">
            <div className="media-editor-wave-ruler" aria-hidden="true">
              {MEDIA_EDITOR_RULER_STOPS.map((stop) => (
                <span key={stop}>{formatFrameTimestampTenths(durationMs * stop)}</span>
              ))}
            </div>

            <div className="media-editor-wave-body">
              <div
                ref={trackRef}
                data-testid="audio-fade-waveform-track"
                role="group"
                aria-label={messages.audioFadeWaveformAriaLabel()}
                className="media-editor-wave-canvas"
                onPointerDown={(event) => startDrag(event, "playhead")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
              >
                {showLiveWaveform && audioEl ? (
                  <AudioFadeWaveformDecoder
                    key={`${sourceURL}-${waveformRetryToken}`}
                    element={audioEl}
                    sourceURL={sourceURL}
                    onPeaks={(peaks) => setDecodedPeaks(peaks)}
                    onError={(message) => setDecodeError(message)}
                  />
                ) : null}

                <div
                  className={cn("media-editor-wave-bars", usingFallbackBars && "is-fallback")}
                  data-testid={usingFallbackBars ? "audio-fade-waveform-fallback" : undefined}
                  aria-hidden="true"
                >
                  {activePeaks.map((peak, index) => {
                    const frac = (index + 0.5) / activePeaks.length;
                    const gain = computeLinearFadeGain(
                      frac * durationMs,
                      durationMs,
                      fadeInMs,
                      fadeOutMs,
                    );
                    const played = frac * 100 <= playheadPct;
                    return (
                      <span
                        key={index}
                        className={cn("media-editor-wave-bar", played && "is-played")}
                        style={{
                          height: `${Math.max(4, Math.round(peak * gain * 100))}%`,
                          opacity: String(0.32 + gain * 0.68),
                        }}
                      />
                    );
                  })}
                </div>

                <svg
                  className="media-editor-fade-envelope"
                  data-testid="audio-fade-envelope"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {fadeInPct > 0 ? (
                    <>
                      <polygon
                        className="media-editor-fade-mask"
                        points={`0,0 ${fadeInPct},0 0,100`}
                      />
                      <line
                        className="media-editor-fade-ramp"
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
                        className="media-editor-fade-mask"
                        points={`${100 - fadeOutPct},0 100,0 100,100`}
                      />
                      <line
                        className="media-editor-fade-ramp"
                        x1={100 - fadeOutPct}
                        y1="0"
                        x2="100"
                        y2="100"
                      />
                    </>
                  ) : null}
                </svg>

                <div
                  className="media-editor-wave-playhead"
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
                className="media-editor-fade-handle is-in"
                style={{ left: `${fadeInPct}%` }}
                onPointerDown={(event) => startDrag(event, "in")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
                onKeyDown={(event) => handleFadeSliderKeyDown(event, "in")}
              />

              <div
                data-testid="audio-fade-badge-in"
                className={cn("media-editor-fade-badge", fadeInBadge && "is-visible")}
                style={{ left: `${Math.max(8, Math.min(44, fadeInPct))}%` }}
                aria-hidden="true"
              >
                {fadeInBadge}
              </div>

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
                className="media-editor-fade-handle is-out"
                style={{ left: `${100 - fadeOutPct}%` }}
                onPointerDown={(event) => startDrag(event, "out")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
                onKeyDown={(event) => handleFadeSliderKeyDown(event, "out")}
              />

              <div
                data-testid="audio-fade-badge-out"
                className={cn("media-editor-fade-badge", fadeOutBadge && "is-visible")}
                style={{ left: `${Math.max(56, Math.min(92, 100 - fadeOutPct))}%` }}
                aria-hidden="true"
              >
                {fadeOutBadge}
              </div>
            </div>
          </div>

          {waveformErrorMessage !== null ? (
            <div
              className="media-editor-wave-alert"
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
            <div role="alert" className="media-editor-wave-alert">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{audioError}</span>
            </div>
          ) : null}
        </div>

        {sourceTooShort || inlineValidationMessage || submitError ? (
          <div className="media-editor-stage-alerts">
            {sourceTooShort ? (
              <div
                role="alert"
                data-testid="audio-fade-short-notice"
                className="media-editor-banner is-warning"
              >
                <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                <span>{messages.audioFadeSourceTooShort()}</span>
              </div>
            ) : null}

            {inlineValidationMessage ? (
              <div
                role="alert"
                data-testid="audio-fade-validation-error"
                className="media-editor-banner is-error"
              >
                <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                <span>{inlineValidationMessage}</span>
              </div>
            ) : null}

            {submitError ? (
              <div
                role="alert"
                data-testid="audio-fade-error"
                className="media-editor-banner is-error"
              >
                <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{submitError}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <MediaEditorTransport
          paused={paused}
          disabled={durationMs <= 0}
          loop={loop}
          playLabel={messages.audioFadePlay()}
          pauseLabel={messages.audioFadePause()}
          homeTestID="audio-fade-home"
          playTestID="audio-fade-play-toggle"
          loopTestID="audio-fade-loop-toggle"
          volumeTestID="audio-fade-volume"
          onJumpToStart={handleJumpToStart}
          onTogglePlay={togglePlayback}
          onToggleLoop={() => setLoop((current) => !current)}
        />
      </MediaEditorShell>

      <MediaEditorUnsavedDialog
        open={unsavedDialogOpen}
        description={messages.audioFadeUnsavedDescription()}
        commitLabel={messages.audioFadeConfirm()}
        commitDisabled={!validation.valid}
        busy={submitting}
        testIDPrefix="audio-fade-unsaved"
        onDiscard={() => {
          setUnsavedDialogOpen(false);
          onClose();
        }}
        onKeepEditing={() => setUnsavedDialogOpen(false)}
        onCommit={() => {
          void handleConfirm();
        }}
      />
    </>
  );
}

interface AudioFadeWaveformDecoderProps {
  element: HTMLAudioElement;
  sourceURL: string;
  onPeaks: (peaks: readonly number[]) => void;
  onError: (message: string) => void;
}

function AudioFadeWaveformDecoder({
  element,
  sourceURL,
  onPeaks,
  onError,
}: AudioFadeWaveformDecoderProps): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null);
  const onPeaksRef = useRef(onPeaks);
  const onErrorRef = useRef(onError);
  onPeaksRef.current = onPeaks;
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
    const extractNormalizedPeaks = () => {
      try {
        const exported = wavesurfer.exportPeaks({ channels: 1, maxLength: 120 });
        const channel = exported[0];
        if (!channel || channel.length === 0) return;
        let maxAbs = 0;
        for (const sample of channel) {
          const magnitude = Math.abs(sample);
          if (magnitude > maxAbs) maxAbs = magnitude;
        }
        const normalized = channel.map((sample) => {
          if (maxAbs <= 0) return 0.08;
          return Math.max(0.08, Math.min(1, Math.abs(sample) / maxAbs));
        });
        onPeaksRef.current(normalized);
      } catch {
        // Keep fallback waveform bars if peak export fails before decoding completes.
      }
    };

    const unsubscribeReady = wavesurfer.on("ready", extractNormalizedPeaks);
    const unsubscribeError = wavesurfer.on("error", (cause) => {
      onErrorRef.current(cause instanceof Error && cause.message ? cause.message : "");
    });
    if (isReady) {
      extractNormalizedPeaks();
    }
    return () => {
      unsubscribeReady();
      unsubscribeError();
    };
  }, [isReady, wavesurfer]);

  return (
    <div
      ref={container}
      className="pointer-events-none absolute inset-0 opacity-0"
      data-testid="audio-fade-waveform"
      data-ready={isReady}
      aria-hidden="true"
    />
  );
}
