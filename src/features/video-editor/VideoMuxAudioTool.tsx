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
import type { VideoMuxAudioMode, VideoMuxDurationPolicy } from "@/api/client";
import {
  InspectorRow,
  InspectorSection,
  InspectorSliderRow,
  MediaEditorInspector,
} from "@/components/shared/MediaEditorInspector";
import {
  DecorativeWaveformBars,
  MEDIA_EDITOR_A1_DECORATIVE_BARS,
  MEDIA_EDITOR_RULER_STOPS,
} from "@/components/shared/MediaEditorShell";
import { MIN_VIDEO_MUX_DURATION_MS, formatVideoMuxError } from "@/components/shared/videoMux";
import { Button } from "@/components/ui/button";
import {
  AlignCenterVertical,
  AlignEndVertical,
  AlignStartVertical,
  AudioLines,
  CircleAlert,
  LoaderCircle,
  RotateCcw,
} from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { blocksMediaEditorSpaceShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { InPlaceMediaPicker, type SelectedInPlaceAudio } from "./InPlaceMediaPicker";
import { useVideoMuxPlayback } from "./useVideoMuxPlayback";
import type { VideoEditorToolProps } from "./videoEditorTools";
import { resolveInitialVideoDurationMs } from "./videoWorkbenchHost";
import {
  canUseAlignPreset,
  clampMuxVolumePct,
  computeAlignOffsetMs,
  computeExpectedOutputDurationMs,
  computeMaxAudioOffsetMs,
  computeMuxTimeline,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  validateVideoMuxForm,
  type VideoMuxAlignPreset,
} from "./videoMuxModel";

type AudioProbeState =
  | { readonly status: "probing" }
  | { readonly status: "ready"; readonly hasAudio: boolean }
  | { readonly status: "error" };

type ActiveMuxDrag =
  | { readonly kind: "playhead"; readonly pointerId: number }
  | {
      readonly kind: "offset";
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startOffsetMs: number;
    };

const DURATION_POLICIES: readonly VideoMuxDurationPolicy[] = [
  "match_video",
  "loop_audio",
  "shortest",
];
const ALIGN_PRESETS: readonly VideoMuxAlignPreset[] = ["start", "center", "end"];
const A2_DECORATIVE_BARS = Array.from({ length: 40 }, (_unused, index) => {
  const wave = Math.sin(index * 0.55 + 1.1) * 0.28 + Math.cos(index * 0.9) * 0.18;
  return Math.max(20, Math.min(92, Math.round((0.52 + wave) * 100)));
});

function parseVolumeInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) return null;
  return clampMuxVolumePct(Number(trimmed));
}

function alignPresetLabel(
  preset: VideoMuxAlignPreset,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (preset) {
    case "start":
      return messages.videoMuxAlignStart();
    case "center":
      return messages.videoMuxAlignCenter();
    case "end":
      return messages.videoMuxAlignEnd();
  }
}

function AlignPresetIcon({ preset }: { readonly preset: VideoMuxAlignPreset }): React.JSX.Element {
  switch (preset) {
    case "start":
      return <AlignStartVertical size={12} aria-hidden="true" />;
    case "center":
      return <AlignCenterVertical size={12} aria-hidden="true" />;
    case "end":
      return <AlignEndVertical size={12} aria-hidden="true" />;
  }
}

function durationPolicyShortLabel(
  policy: VideoMuxDurationPolicy,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (policy) {
    case "match_video":
      return messages.videoMuxPolicyMatchShort();
    case "loop_audio":
      return messages.videoMuxPolicyLoopShort();
    case "shortest":
      return messages.videoMuxPolicyShortestShort();
  }
}

export function VideoMuxAudioTool({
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
    slots,
    syncChrome,
    syncHandlers,
    videoLoadFailed,
    videoProbe,
    ensureVideoProbe,
  } = host;
  const initialVideoDurationMs = normalizeDurationMs(media.duration_ms);
  const pickerSessionKey = `${projectID}:${sourceNodeID}:${sourceAssetID}:${media.media_url}:${media.duration_ms}`;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [videoDurationMs, setVideoDurationMs] = useState(() =>
    resolveInitialVideoDurationMs(initialVideoDurationMs, videoEl, normalizeDurationMs),
  );
  const [selectedAudio, setSelectedAudio] = useState<SelectedInPlaceAudio | null>(null);
  const [mode, setMode] = useState<VideoMuxAudioMode>("replace");
  const [originalVolumePct, setOriginalVolumePct] = useState(100);
  const [audioVolumePct, setAudioVolumePct] = useState(100);
  const [offsetInput, setOffsetInput] = useState(() => formatTrimTimecode(0));
  const [offsetMs, setOffsetMs] = useState(0);
  const [durationPolicy, setDurationPolicy] = useState<VideoMuxDurationPolicy>("match_video");
  const [loop, setLoop] = useState(true);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveMuxDrag | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const pickerOpenRef = useRef(false);
  const videoDurationRef = useRef(videoDurationMs);
  const audioDurationRef = useRef(0);
  const offsetMsRef = useRef(offsetMs);

  pickerOpenRef.current = pickerOpen;
  videoDurationRef.current = videoDurationMs;
  audioDurationRef.current = selectedAudio?.durationMs ?? 0;
  offsetMsRef.current = offsetMs;

  const probeState: AudioProbeState = useMemo(() => {
    if (videoProbe.status === "ready") {
      return { status: "ready", hasAudio: Boolean(videoProbe.data.has_audio) };
    }
    if (videoProbe.status === "error") {
      return { status: "error" };
    }
    return { status: "probing" };
  }, [videoProbe]);

  const runProbe = useCallback(() => {
    ensureVideoProbe(true);
  }, [ensureVideoProbe]);

  useEffect(() => {
    mountedRef.current = true;
    ensureVideoProbe();
    return () => {
      mountedRef.current = false;
      onSubmittingChange(false);
    };
  }, [ensureVideoProbe, onSubmittingChange]);

  useEffect(() => {
    if (probeState.status === "error" || (probeState.status === "ready" && !probeState.hasAudio)) {
      setMode("replace");
    }
  }, [probeState]);

  const sourceHasAudio = probeState.status === "ready" ? probeState.hasAudio : null;
  const mixAvailable = probeState.status === "ready" && probeState.hasAudio;
  const a1Muted = mode === "replace" || sourceHasAudio === false;

  const parsedOffsetMs = useMemo(() => parseTrimTimecode(offsetInput), [offsetInput]);
  const effectiveOffsetMs = parsedOffsetMs ?? offsetMs;
  offsetMsRef.current = effectiveOffsetMs;
  const audioDurationMs = selectedAudio?.durationMs ?? 0;
  const maxOffsetMs = useMemo(
    () => computeMaxAudioOffsetMs(videoDurationMs, audioDurationMs),
    [audioDurationMs, videoDurationMs],
  );

  const expectedOutputMs = useMemo(
    () =>
      computeExpectedOutputDurationMs(
        videoDurationMs,
        audioDurationMs,
        effectiveOffsetMs,
        durationPolicy,
      ),
    [audioDurationMs, durationPolicy, effectiveOffsetMs, videoDurationMs],
  );

  const timeline = useMemo(
    () =>
      computeMuxTimeline({
        videoDurationMs,
        audioDurationMs,
        audioOffsetMs: effectiveOffsetMs,
        durationPolicy,
      }),
    [audioDurationMs, durationPolicy, effectiveOffsetMs, videoDurationMs],
  );

  const validation = useMemo(
    () =>
      validateVideoMuxForm({
        videoDurationMs,
        audioDurationMs,
        hasSelectedAudio: selectedAudio !== null,
        sourceHasAudio,
        mode,
        originalVolumePct,
        audioVolumePct,
        offsetInput,
        durationPolicy,
      }),
    [
      audioDurationMs,
      audioVolumePct,
      durationPolicy,
      mode,
      offsetInput,
      originalVolumePct,
      selectedAudio,
      sourceHasAudio,
      videoDurationMs,
    ],
  );

  const zeroOffsetText = formatTrimTimecode(0);
  const mixDirty = mode !== "replace" || originalVolumePct !== 100 || audioVolumePct !== 100;
  const alignDirty =
    offsetMs !== 0 || offsetInput !== zeroOffsetText || durationPolicy !== "match_video";
  const isDirty = selectedAudio !== null || mixDirty || alignDirty;

  const handleAudioDurationDetected = useCallback((probedMs: number) => {
    setSelectedAudio((current) =>
      current && current.durationMs <= 0 && probedMs > 0
        ? { ...current, durationMs: probedMs }
        : current,
    );
  }, []);

  const {
    setAudioEl,
    playheadMs,
    paused,
    videoError,
    audioError,
    clearAudioError,
    pausePlayback,
    seekTo,
    togglePlayback,
    handleVideoPlay,
    handleVideoPause,
    handleVideoTimeUpdate,
    handleVideoEnded,
    handleVideoLoadedMetadata,
    handleVideoError,
    handleAudioLoadedMetadata,
    handleAudioEnded,
    handleAudioError,
  } = useVideoMuxPlayback({
    videoEl,
    initialVideoLoadFailed: videoLoadFailed,
    selectedAudioURL: selectedAudio?.mediaURL ?? "",
    hasSelectedAudio: selectedAudio !== null,
    videoDurationMs,
    initialVideoDurationMs,
    audioDurationMs,
    audioOffsetMs: effectiveOffsetMs,
    durationPolicy,
    expectedOutputMs,
    mode,
    originalVolumePct,
    audioVolumePct,
    loop,
    onVideoDurationDetected: setVideoDurationMs,
    onAudioDurationDetected: handleAudioDurationDetected,
  });

  const playheadMsRef = useRef(playheadMs);
  playheadMsRef.current = playheadMs;

  const applyOffset = useCallback((nextMs: number) => {
    const clamped = Math.max(0, Math.round(nextMs));
    setOffsetMs(clamped);
    offsetMsRef.current = clamped;
    setOffsetInput(formatTrimTimecode(clamped));
    setSubmitError(null);
  }, []);

  const pointerMsFromTimeline = useCallback((clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    const curDuration = videoDurationRef.current;
    if (!rect || rect.width <= 0 || curDuration <= 0) return 0;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(ratio * curDuration);
  }, []);

  const startPlayheadDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (submitting || videoDurationRef.current <= 0 || event.button !== 0) return;
      event.preventDefault();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragRef.current = { kind: "playhead", pointerId: event.pointerId };
      tryCapturePointer(event.currentTarget, event.pointerId);
      seekTo(pointerMsFromTimeline(event.clientX));
    },
    [pointerMsFromTimeline, seekTo, submitting],
  );

  const startSegmentDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        submitting ||
        selectedAudio === null ||
        videoDurationRef.current <= 0 ||
        event.button !== 0
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragRef.current = {
        kind: "offset",
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startOffsetMs: offsetMsRef.current,
      };
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [selectedAudio, submitting],
  );

  const moveTimelineDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      if (active.kind === "playhead") {
        seekTo(pointerMsFromTimeline(event.clientX));
        return;
      }
      const rect = trackRef.current?.getBoundingClientRect();
      const curDuration = videoDurationRef.current;
      if (!rect || rect.width <= 0 || curDuration <= 0) return;
      const deltaMs = Math.round(
        ((event.clientX - active.startClientX) / rect.width) * curDuration,
      );
      const maxOffset = computeMaxAudioOffsetMs(curDuration, audioDurationRef.current);
      const nextOffset = Math.min(maxOffset, Math.max(0, active.startOffsetMs + deltaMs));
      applyOffset(nextOffset);
    },
    [applyOffset, pointerMsFromTimeline, seekTo],
  );

  const endTimelineDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  }, []);

  const handlePlayheadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (submitting || videoDurationRef.current <= 0) return;
      const step = event.shiftKey ? 1000 : 100;
      let nextMs: number | null = null;
      if (event.key === "ArrowLeft") nextMs = playheadMsRef.current - step;
      else if (event.key === "ArrowRight") nextMs = playheadMsRef.current + step;
      else if (event.key === "Home") nextMs = 0;
      else if (event.key === "End") nextMs = expectedOutputMs;
      if (nextMs === null) return;
      event.preventDefault();
      event.stopPropagation();
      seekTo(nextMs);
    },
    [expectedOutputMs, seekTo, submitting],
  );

  const handleSegmentKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (submitting || selectedAudio === null || videoDurationRef.current <= 0) return;
      const maxOffset = computeMaxAudioOffsetMs(videoDurationRef.current, audioDurationRef.current);
      const step = event.shiftKey ? 1000 : 100;
      let nextMs: number | null = null;
      if (event.key === "ArrowLeft") nextMs = offsetMsRef.current - step;
      else if (event.key === "ArrowRight") nextMs = offsetMsRef.current + step;
      else if (event.key === "Home") nextMs = 0;
      else if (event.key === "End") nextMs = maxOffset;
      if (nextMs === null) return;
      event.preventDefault();
      event.stopPropagation();
      applyOffset(Math.min(maxOffset, Math.max(0, nextMs)));
    },
    [applyOffset, selectedAudio, submitting],
  );

  const handleOpenPicker = useCallback(() => {
    pausePlayback();
    setSubmitError(null);
    setPickerOpen(true);
  }, [pausePlayback]);

  const handleReturnFromPicker = useCallback(() => {
    setPickerOpen(false);
    requestAnimationFrame(() => host.stageEl?.focus({ preventScroll: true }));
  }, [host.stageEl]);

  const handleSelectAudio = useCallback(
    (audio: SelectedInPlaceAudio) => {
      setSelectedAudio(audio);
      clearAudioError();
      setSubmitError(null);
      handleReturnFromPicker();
    },
    [clearAudioError, handleReturnFromPicker],
  );

  const handleOffsetInputChange = (value: string) => {
    setOffsetInput(value);
    setSubmitError(null);
    const parsed = parseTrimTimecode(value);
    if (parsed !== null && parsed >= 0) {
      setOffsetMs(parsed);
      offsetMsRef.current = parsed;
    }
  };

  const handleAlignPreset = (preset: VideoMuxAlignPreset) => {
    const next = computeAlignOffsetMs(preset, videoDurationMs, audioDurationMs);
    if (next === null) return;
    applyOffset(next);
  };

  const handleResetMix = () => {
    setMode("replace");
    setOriginalVolumePct(100);
    setAudioVolumePct(100);
    setSubmitError(null);
  };

  const handleResetAlign = () => {
    applyOffset(0);
    setDurationPolicy("match_video");
  };

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || !selectedAudio || parsedOffsetMs === null) return;
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setSubmitError(null);
    pausePlayback();
    try {
      await onSubmit({
        kind: "video_mux_audio",
        sourceNodeID,
        sourceAssetID,
        audioSource: selectedAudio.source,
        mode,
        originalVolumePct: validation.normalizedOriginalVolumePct,
        audioVolumePct: validation.normalizedAudioVolumePct,
        audioOffsetMs: parsedOffsetMs,
        durationPolicy,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setSubmitError(formatVideoMuxError(cause));
    } finally {
      if (mountedRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
        onSubmittingChange(false);
      }
    }
  }, [
    durationPolicy,
    mode,
    onSubmit,
    onSubmittingChange,
    parsedOffsetMs,
    pausePlayback,
    selectedAudio,
    sourceAssetID,
    sourceNodeID,
    validation,
  ]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (pickerOpenRef.current) return;
      if (event.key === "Home" && !blocksMediaEditorSpaceShortcut(event.target)) {
        if (videoDurationRef.current <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        seekTo(0);
        return;
      }
      if (event.code !== "Space" && event.key !== " ") return;
      if (blocksMediaEditorSpaceShortcut(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      togglePlayback();
    },
    [seekTo, togglePlayback],
  );

  const handleEscape = useCallback(() => {
    if (!pickerOpenRef.current) return false;
    handleReturnFromPicker();
    return true;
  }, [handleReturnFromPicker]);

  useLayoutEffect(() => {
    onToolHandleChange({
      isDirty,
      canSubmit: !pickerOpen && validation.valid,
      commitLabel: messages.videoMuxConfirm(),
      submit: handleConfirm,
      onKeyDown: handleKeyDown,
      onEscape: handleEscape,
    });
    return () => onToolHandleChange(null);
  }, [
    handleConfirm,
    handleEscape,
    handleKeyDown,
    isDirty,
    messages,
    onToolHandleChange,
    pickerOpen,
    validation.valid,
  ]);

  const sourceTooShort = videoDurationMs > 0 && videoDurationMs < MIN_VIDEO_MUX_DURATION_MS;
  const playheadPct =
    videoDurationMs > 0 ? Math.min(100, Math.max(0, (playheadMs / videoDurationMs) * 100)) : 0;
  const playheadText = formatTrimTimecode(playheadMs);
  const outputDurationText = formatTrimTimecode(expectedOutputMs);
  const effectiveOriginalPct = mode === "replace" ? 0 : originalVolumePct;

  let inlineValidationMessage: string | null = null;
  if (!sourceTooShort && !validation.valid) {
    switch (validation.reason) {
      case "no_audio":
        inlineValidationMessage = null;
        break;
      case "audio_invalid_duration":
        inlineValidationMessage = messages.videoMuxAudioInvalidDuration();
        break;
      case "invalid_offset_format":
        inlineValidationMessage = messages.videoTrimInvalidTimeFormat();
        break;
      case "invalid_offset":
        inlineValidationMessage = messages.errVideoMuxInvalidOffset();
        break;
      case "output_too_short":
        inlineValidationMessage = messages.errVideoMuxOutputTooShort();
        break;
      case "source_no_audio":
        inlineValidationMessage = messages.errVideoMuxSourceNoAudio();
        break;
      case "silent_output":
        inlineValidationMessage = messages.errVideoMuxSilentOutput();
        break;
      case "invalid_volume":
        inlineValidationMessage = messages.errVideoMuxInvalidParams();
        break;
      case "source_too_short":
        inlineValidationMessage = messages.videoMuxSourceTooShort();
        break;
    }
  }

  const handleJumpToStart = useCallback(() => seekTo(0), [seekTo]);
  const handleToggleLoop = useCallback(() => setLoop((current) => !current), []);

  useLayoutEffect(() => {
    syncHandlers(
      {
        onLoadedMetadata: handleVideoLoadedMetadata,
        onDurationChange: handleVideoLoadedMetadata,
        onPlay: handleVideoPlay,
        onPause: (event) => handleVideoPause(event.currentTarget.ended),
        onTimeUpdate: handleVideoTimeUpdate,
        onEnded: handleVideoEnded,
        onError: handleVideoError,
      },
      {
        onClick: togglePlayback,
      },
    );
  }, [
    handleVideoEnded,
    handleVideoError,
    handleVideoLoadedMetadata,
    handleVideoPause,
    handleVideoPlay,
    handleVideoTimeUpdate,
    syncHandlers,
    togglePlayback,
  ]);

  useLayoutEffect(() => {
    syncChrome({
      viewerHeader: {
        durationText: outputDurationText,
        durationAriaLabel: messages.viewerDerivationParamOutputDuration(),
        durationTestID: "video-mux-output-duration",
        playheadText,
        playheadAriaLabel: messages.videoTrimPlayheadAria(),
        playheadTestID: "video-mux-playhead-clock",
      },
      stage: {
        stageAriaHidden: pickerOpen,
        stageTestID: "video-mux-stage",
        stageFlush: false,
        videoTestID: "video-mux-video",
        videoAriaLabel: messages.videoMuxVideoAriaLabel(),
        videoOffscreen: false,
      },
      transport: {
        paused,
        disabled: videoDurationMs <= 0,
        loop,
        playLabel: messages.videoMuxPlay(),
        pauseLabel: messages.videoMuxPause(),
        homeTestID: "video-mux-home",
        playTestID: "video-mux-play-toggle",
        loopTestID: "video-mux-loop-toggle",
        volumeTestID: "video-mux-volume",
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
    pickerOpen,
    playheadText,
    syncChrome,
    togglePlayback,
    videoDurationMs,
  ]);

  return (
    <>
      {selectedAudio !== null || videoError || audioError
        ? createPortal(
            <>
              {selectedAudio !== null ? (
                <audio
                  ref={setAudioEl}
                  data-testid="video-mux-audio"
                  preload="metadata"
                  hidden
                  onLoadedMetadata={handleAudioLoadedMetadata}
                  onDurationChange={handleAudioLoadedMetadata}
                  onEnded={handleAudioEnded}
                  onError={handleAudioError}
                />
              ) : null}
              {videoError || audioError ? (
                <div role="alert" className="media-editor-stage-error">
                  <CircleAlert size={16} aria-hidden="true" />
                  <span>{videoError ?? audioError}</span>
                </div>
              ) : null}
            </>,
            slots.stageOverlay,
          )
        : null}

      {sourceTooShort || inlineValidationMessage || submitError
        ? createPortal(
            <div className="media-editor-stage-alerts">
              {sourceTooShort ? (
                <div
                  role="alert"
                  data-testid="video-mux-short-notice"
                  className="media-editor-banner is-warning"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{messages.videoMuxSourceTooShort()}</span>
                </div>
              ) : null}
              {inlineValidationMessage ? (
                <div
                  role="alert"
                  data-testid="video-mux-validation-error"
                  className="media-editor-banner is-error"
                >
                  <CircleAlert size={14} className="flex-none" aria-hidden="true" />
                  <span>{inlineValidationMessage}</span>
                </div>
              ) : null}
              {submitError ? (
                <div
                  role="alert"
                  data-testid="video-mux-error"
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
        <div className="media-editor-timeline-dock is-three-track">
          <div className="media-editor-tl-grid">
            <div className="media-editor-tl-hdrs">
              <div className="media-editor-tl-tc-corner" data-testid="video-mux-tl-clock">
                {playheadText}
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge">
                  <span className="media-editor-trk-code">V1</span>
                  <span>{messages.videoEditorTrackVideo()}</span>
                </span>
              </div>
              <div className="media-editor-tl-hdr">
                <span className={cn("media-editor-trk-badge is-audio", a1Muted && "is-muted")}>
                  <span className="media-editor-trk-code">A1</span>
                  <span>{messages.videoEditorTrackAudio()}</span>
                </span>
              </div>
              <div className="media-editor-tl-hdr">
                <span className="media-editor-trk-badge is-a2">
                  <span className="media-editor-trk-code">A2</span>
                  <span>{messages.videoEditorTrackNewAudio()}</span>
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
                data-testid="video-mux-timeline"
                role="group"
                aria-label={messages.videoMuxTimelineAriaLabel()}
                className="media-editor-tl-lane-area"
                onPointerDown={startPlayheadDrag}
                onPointerMove={moveTimelineDrag}
                onPointerUp={endTimelineDrag}
                onPointerCancel={endTimelineDrag}
                onLostPointerCapture={endTimelineDrag}
              >
                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div className="media-editor-v-strip" />
                  {timeline.truncatedVideo ? (
                    <div
                      data-testid="video-mux-video-cut"
                      className="media-editor-v-cut"
                      style={{
                        left: `${timeline.outputEndPct}%`,
                        width: `${Math.max(0, 100 - timeline.outputEndPct)}%`,
                      }}
                      title={messages.videoMuxTrackTrimmedLabel()}
                    />
                  ) : null}
                </div>

                <div className="media-editor-tl-lane" aria-hidden="true">
                  <div
                    data-testid="video-mux-a1-strip"
                    className={cn("media-editor-a1-strip", a1Muted && "is-muted")}
                  >
                    <DecorativeWaveformBars
                      bars={MEDIA_EDITOR_A1_DECORATIVE_BARS}
                      barClassName="media-editor-a1-bar"
                    />
                  </div>
                  {timeline.truncatedVideo ? (
                    <div
                      className="media-editor-v-cut"
                      style={{
                        left: `${timeline.outputEndPct}%`,
                        width: `${Math.max(0, 100 - timeline.outputEndPct)}%`,
                      }}
                    />
                  ) : null}
                </div>

                <div className="media-editor-tl-lane">
                  {timeline.segments.map((segment, index) => {
                    const isPrimary = index === 0;
                    return (
                      <div
                        key={isPrimary ? "primary" : `loop-${index}`}
                        data-testid={`video-mux-audio-seg-${index}`}
                        role={isPrimary ? "slider" : undefined}
                        tabIndex={isPrimary && !submitting ? 0 : undefined}
                        aria-label={
                          isPrimary ? messages.viewerDerivationParamAudioOffset() : undefined
                        }
                        aria-valuemin={isPrimary ? 0 : undefined}
                        aria-valuemax={isPrimary ? maxOffsetMs : undefined}
                        aria-valuenow={
                          isPrimary ? Math.min(effectiveOffsetMs, maxOffsetMs) : undefined
                        }
                        aria-valuetext={
                          isPrimary ? formatTrimTimecode(effectiveOffsetMs) : undefined
                        }
                        className={cn(
                          "media-editor-a2-seg",
                          segment.looped && "is-looped",
                          submitting && "is-disabled",
                        )}
                        style={{ left: `${segment.startPct}%`, width: `${segment.widthPct}%` }}
                        title={
                          durationPolicy === "loop_audio" && timeline.loopCount > 1
                            ? messages.videoMuxTrackLoopBadge(timeline.loopCount)
                            : selectedAudio?.name
                        }
                        onPointerDown={startSegmentDrag}
                        onPointerMove={moveTimelineDrag}
                        onPointerUp={endTimelineDrag}
                        onPointerCancel={endTimelineDrag}
                        onLostPointerCapture={endTimelineDrag}
                        onKeyDown={isPrimary ? handleSegmentKeyDown : undefined}
                      >
                        {!segment.looped ? (
                          <div className="media-editor-a2-wave" aria-hidden="true">
                            <DecorativeWaveformBars
                              bars={A2_DECORATIVE_BARS}
                              barClassName="media-editor-a2-bar"
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                  {timeline.truncatedAudio ? (
                    <div
                      data-testid="video-mux-audio-cut"
                      className="media-editor-v-cut is-a2-tail"
                      title={messages.videoMuxTrackTrimmedLabel()}
                    />
                  ) : null}
                </div>

                {timeline.truncatedVideo || timeline.truncatedAudio ? (
                  <div
                    data-testid="video-mux-output-end-line"
                    className="media-editor-output-end-line"
                    style={{ left: `${timeline.outputEndPct}%` }}
                    aria-hidden="true"
                  />
                ) : null}

                <div
                  role="slider"
                  tabIndex={submitting || videoDurationMs <= 0 ? -1 : 0}
                  data-testid="video-mux-playhead"
                  data-media-focus="outer"
                  aria-label={messages.videoTrimPlayhead()}
                  aria-valuemin={0}
                  aria-valuemax={Math.max(0, expectedOutputMs)}
                  aria-valuenow={Math.min(playheadMs, Math.max(0, expectedOutputMs))}
                  aria-valuetext={playheadText}
                  aria-disabled={submitting || videoDurationMs <= 0 || undefined}
                  className="media-editor-tl-playhead"
                  style={{ left: `${playheadPct}%` }}
                  onPointerDown={startPlayheadDrag}
                  onPointerMove={moveTimelineDrag}
                  onPointerUp={endTimelineDrag}
                  onPointerCancel={endTimelineDrag}
                  onLostPointerCapture={endTimelineDrag}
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
                data-testid="video-mux-cancel"
                disabled={submitting}
                onClick={onRequestClose}
              >
                {messages.videoTrimCancel()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="video-mux-confirm"
                disabled={!validation.valid || submitting}
                aria-busy={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
                <span>{messages.videoMuxConfirm()}</span>
              </Button>
            </div>
          }
        >
          <InspectorSection title={messages.videoMuxMediaSection()}>
            <div className="media-editor-media-well">
              <span className="media-editor-media-well-main">
                <AudioLines size={13} className="flex-none text-ink-secondary" aria-hidden="true" />
                <span
                  data-testid="video-mux-selected-audio-name"
                  className={cn(
                    "truncate text-[12px] font-medium",
                    selectedAudio ? "text-ink-primary" : "text-ink-muted",
                  )}
                >
                  {selectedAudio ? selectedAudio.name : messages.videoMuxAudioUnselected()}
                </span>
              </span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="video-mux-choose-audio"
                disabled={submitting}
                onClick={handleOpenPicker}
              >
                {selectedAudio ? messages.videoMuxChangeShort() : messages.videoMuxChooseShort()}
              </Button>
            </div>
            {selectedAudio ? (
              <div className="media-editor-media-meta">
                <span>
                  {selectedAudio.durationMs > 0
                    ? formatTrimTimecode(selectedAudio.durationMs)
                    : messages.videoMuxPickerAudioDurationUnknown()}
                </span>
              </div>
            ) : null}
          </InspectorSection>

          <InspectorSection
            title={messages.videoMuxMixSection()}
            resetLabel={messages.videoMuxResetMix()}
            resetTestID="video-mux-reset-mix"
            resetDisabled={submitting || !mixDirty}
            onReset={handleResetMix}
          >
            <InspectorRow label={messages.viewerDerivationParamMuxMode()}>
              <div
                className="media-editor-seg"
                role="group"
                aria-label={messages.viewerDerivationParamMuxMode()}
              >
                <button
                  type="button"
                  data-testid="video-mux-mode-replace"
                  className={cn("media-editor-seg-btn", mode === "replace" && "is-active")}
                  aria-pressed={mode === "replace"}
                  disabled={submitting}
                  onClick={() => {
                    setMode("replace");
                    setSubmitError(null);
                  }}
                >
                  {messages.videoMuxModeReplaceShort()}
                </button>
                <button
                  type="button"
                  data-testid="video-mux-mode-mix"
                  className={cn("media-editor-seg-btn", mode === "mix" && "is-active")}
                  aria-pressed={mode === "mix"}
                  disabled={submitting || !mixAvailable}
                  onClick={() => {
                    setMode("mix");
                    setSubmitError(null);
                  }}
                >
                  {messages.videoMuxModeMixShort()}
                </button>
              </div>
            </InspectorRow>

            {probeState.status === "probing" ? (
              <span
                data-testid="video-mux-probe-pending"
                className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary"
              >
                <LoaderCircle size={11} className="spin" aria-hidden="true" />
                <span>{messages.videoMuxProbePending()}</span>
              </span>
            ) : null}
            {probeState.status === "ready" && !probeState.hasAudio ? (
              <span
                data-testid="video-mux-source-no-audio"
                className="text-[11px] text-status-warning"
              >
                {messages.videoMuxSourceNoAudioHint()}
              </span>
            ) : null}
            {probeState.status === "error" ? (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-status-warning">
                <span>{messages.videoMuxProbeFailedHint()}</span>
                <button
                  type="button"
                  data-testid="video-mux-probe-retry"
                  className="media-editor-inline-retry"
                  onClick={() => void runProbe()}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>{messages.sharedActionRetry()}</span>
                </button>
              </span>
            ) : null}

            <div className={cn(mode === "replace" && "media-editor-muted-row")}>
              <InspectorSliderRow
                label={messages.videoMuxOrigShort()}
                sliderAriaLabel={messages.viewerDerivationParamOriginalVolume()}
                sliderTestID="video-mux-original-volume"
                sliderValue={effectiveOriginalPct}
                sliderMin={0}
                sliderMax={100}
                sliderStep={1}
                inputValue={String(effectiveOriginalPct)}
                inputTestID="video-mux-original-volume-input"
                unit="%"
                disabled={submitting || mode === "replace"}
                onSliderChange={(nextValue) => {
                  setOriginalVolumePct(clampMuxVolumePct(nextValue));
                  setSubmitError(null);
                }}
                onInputChange={(raw) => {
                  const parsed = parseVolumeInput(raw);
                  if (parsed !== null) {
                    setOriginalVolumePct(parsed);
                    setSubmitError(null);
                  }
                }}
              />
            </div>

            <InspectorSliderRow
              label={messages.videoMuxNewShort()}
              sliderAriaLabel={messages.viewerDerivationParamNewAudioVolume()}
              sliderTestID="video-mux-audio-volume"
              sliderValue={audioVolumePct}
              sliderMin={0}
              sliderMax={100}
              sliderStep={1}
              inputValue={String(audioVolumePct)}
              inputTestID="video-mux-audio-volume-input"
              unit="%"
              disabled={submitting}
              onSliderChange={(nextValue) => {
                setAudioVolumePct(clampMuxVolumePct(nextValue));
                setSubmitError(null);
              }}
              onInputChange={(raw) => {
                const parsed = parseVolumeInput(raw);
                if (parsed !== null) {
                  setAudioVolumePct(parsed);
                  setSubmitError(null);
                }
              }}
            />
          </InspectorSection>

          <InspectorSection
            title={messages.videoMuxAlignSection()}
            resetLabel={messages.videoMuxResetAlign()}
            resetTestID="video-mux-reset-align"
            resetDisabled={submitting || !alignDirty}
            onReset={handleResetAlign}
          >
            <InspectorRow label={messages.viewerDerivationParamAudioOffset()}>
              <div className="media-editor-well media-editor-well--input">
                <input
                  type="text"
                  data-testid="video-mux-offset-input"
                  aria-label={messages.viewerDerivationParamAudioOffset()}
                  disabled={submitting || sourceTooShort}
                  value={offsetInput}
                  onChange={(event) => handleOffsetInputChange(event.target.value)}
                />
              </div>
              <div
                className="media-editor-align-group"
                role="group"
                aria-label={messages.videoMuxAlignAriaLabel()}
              >
                {ALIGN_PRESETS.map((preset) => {
                  const enabled =
                    !submitting &&
                    selectedAudio !== null &&
                    canUseAlignPreset(preset, videoDurationMs, audioDurationMs);
                  const label = alignPresetLabel(preset, messages);
                  return (
                    <TooltipHint key={preset} label={label} delay={300} side="top" sideOffset={6}>
                      <button
                        type="button"
                        className="media-editor-icon-btn is-compact"
                        data-testid={`video-mux-align-${preset}`}
                        aria-label={label}
                        disabled={!enabled}
                        onClick={() => handleAlignPreset(preset)}
                      >
                        <AlignPresetIcon preset={preset} />
                      </button>
                    </TooltipHint>
                  );
                })}
              </div>
            </InspectorRow>

            <InspectorRow label={messages.viewerDerivationParamDurationPolicy()}>
              <div
                className="media-editor-seg"
                role="group"
                aria-label={messages.viewerDerivationParamDurationPolicy()}
              >
                {DURATION_POLICIES.map((policy) => (
                  <button
                    key={policy}
                    type="button"
                    data-testid={`video-mux-policy-${policy}`}
                    className={cn("media-editor-seg-btn", durationPolicy === policy && "is-active")}
                    aria-pressed={durationPolicy === policy}
                    disabled={submitting}
                    onClick={() => {
                      setDurationPolicy(policy);
                      setSubmitError(null);
                    }}
                  >
                    {durationPolicyShortLabel(policy, messages)}
                  </button>
                ))}
              </div>
            </InspectorRow>
          </InspectorSection>
        </MediaEditorInspector>,
        slots.inspector,
      )}

      {createPortal(
        <InPlaceMediaPicker
          active={pickerOpen}
          mediaKind="audio"
          projectID={projectID}
          sessionKey={pickerSessionKey}
          testIDPrefix="video-mux-picker"
          onBack={handleReturnFromPicker}
          onSelect={handleSelectAudio}
        />,
        slots.picker,
      )}
    </>
  );
}
