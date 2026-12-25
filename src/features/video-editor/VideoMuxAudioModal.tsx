import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { api, type VideoMuxAudioMode, type VideoMuxDurationPolicy } from "@/api/client";
import {
  MIN_VIDEO_MUX_DURATION_MS,
  formatVideoMuxError,
  type VideoMuxCommitInput,
} from "@/components/shared/videoMux";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  AudioLines,
  CircleAlert,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  XIcon,
} from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { useVideoMuxPlayback } from "./useVideoMuxPlayback";
import { VideoMuxAudioPickerView, type SelectedMuxAudio } from "./VideoMuxAudioPickerView";
import {
  canUseAlignPreset,
  clampMuxVolumePct,
  computeAlignOffsetMs,
  computeExpectedOutputDurationMs,
  computeMuxTimeline,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  validateVideoMuxForm,
  type VideoMuxAlignPreset,
} from "./videoMuxModel";

export interface VideoMuxAudioModalProps {
  readonly open: boolean;
  readonly projectID: string;
  readonly sourceAssetID: string;
  readonly sourceURL: string;
  readonly sourceName?: string;
  readonly videoDurationMs: number;
  readonly onClose: () => void;
  readonly onSubmit: (
    input: Omit<VideoMuxCommitInput, "sourceNodeID" | "sourceAssetID">,
  ) => Promise<void>;
}

type ModalView = "main" | "picker";

type AudioProbeState =
  | { readonly status: "probing" }
  | { readonly status: "ready"; readonly hasAudio: boolean }
  | { readonly status: "error" };

const SPACE_TOGGLE_BLOCKED_SELECTOR =
  "input,textarea,select,button,a[href],[role='slider'],[contenteditable='true']";

const DURATION_POLICIES: readonly VideoMuxDurationPolicy[] = [
  "match_video",
  "loop_audio",
  "shortest",
];
const ALIGN_PRESETS: readonly VideoMuxAlignPreset[] = ["start", "center", "end"];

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

function durationPolicyLabel(
  policy: VideoMuxDurationPolicy,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (policy) {
    case "match_video":
      return messages.viewerDerivationDurationMatchVideo();
    case "loop_audio":
      return messages.viewerDerivationDurationLoopAudio();
    case "shortest":
      return messages.viewerDerivationDurationShortest();
  }
}

interface MuxVolumeSliderProps {
  readonly label: string;
  readonly value: number;
  readonly testID: string;
  readonly disabled: boolean;
  readonly onChange: (nextValue: number) => void;
}

function MuxVolumeSlider({
  label,
  value,
  testID,
  disabled,
  onChange,
}: MuxVolumeSliderProps): React.JSX.Element {
  return (
    <div className="video-mux-slider-row">
      <span className="video-mux-slider-label">{label}</span>
      <Slider
        min={0}
        max={100}
        step={1}
        value={value}
        disabled={disabled}
        className="video-mux-slider-root"
        onValueChange={(nextValue) => {
          const val = Array.isArray(nextValue) ? nextValue[0] : nextValue;
          if (typeof val === "number") {
            onChange(clampMuxVolumePct(val));
          }
        }}
      >
        <SliderControl className="video-mux-slider-control">
          <SliderTrack className="video-mux-slider-track">
            <SliderIndicator />
            <SliderThumb data-testid={testID} aria-label={label} />
          </SliderTrack>
        </SliderControl>
      </Slider>
      <span data-testid={`${testID}-value`} className="video-mux-slider-value">
        {`${value}%`}
      </span>
    </div>
  );
}

export function VideoMuxAudioModal({
  open,
  projectID,
  sourceAssetID,
  sourceURL,
  sourceName,
  videoDurationMs: initialVideoDurationMs,
  onClose,
  onSubmit,
}: VideoMuxAudioModalProps): React.JSX.Element {
  const { messages } = useLocale();

  const [sessionID, setSessionID] = useState(0);
  const [view, setView] = useState<ModalView>("main");
  const [videoDurationMs, setVideoDurationMs] = useState(() =>
    normalizeDurationMs(initialVideoDurationMs),
  );
  const [probeState, setProbeState] = useState<AudioProbeState>({ status: "probing" });
  const [selectedAudio, setSelectedAudio] = useState<SelectedMuxAudio | null>(null);
  const [mode, setMode] = useState<VideoMuxAudioMode>("replace");
  const [originalVolumePct, setOriginalVolumePct] = useState(100);
  const [audioVolumePct, setAudioVolumePct] = useState(100);
  const [offsetInput, setOffsetInput] = useState(() => formatTrimTimecode(0));
  const [offsetMs, setOffsetMs] = useState(0);
  const [durationPolicy, setDurationPolicy] = useState<VideoMuxDurationPolicy>("match_video");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const dragPointerRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runProbe = useCallback(
    async (requestSession: number) => {
      if (!projectID || !sourceAssetID) return;
      setProbeState({ status: "probing" });
      try {
        const result = await api.mediaJobs.probeVideoAudio(projectID, sourceAssetID);
        if (!mountedRef.current || sessionRef.current !== requestSession) return;
        const hasAudio = Boolean(result.has_audio);
        setProbeState({ status: "ready", hasAudio });
        if (!hasAudio) {
          setMode("replace");
        }
      } catch {
        if (!mountedRef.current || sessionRef.current !== requestSession) return;
        setProbeState({ status: "error" });
        setMode("replace");
      }
    },
    [projectID, sourceAssetID],
  );

  useEffect(() => {
    sessionRef.current += 1;
    const nextSession = sessionRef.current;
    setSessionID(nextSession);
    dragPointerRef.current = null;
    submittingRef.current = false;
    setView("main");
    setVideoDurationMs(normalizeDurationMs(initialVideoDurationMs));
    setSelectedAudio(null);
    setMode("replace");
    setOriginalVolumePct(100);
    setAudioVolumePct(100);
    setOffsetInput(formatTrimTimecode(0));
    setOffsetMs(0);
    setDurationPolicy("match_video");
    setSubmitError(null);
    setSubmitting(false);

    if (open && projectID && sourceAssetID) {
      void runProbe(nextSession);
    } else {
      setProbeState({ status: "probing" });
    }
  }, [initialVideoDurationMs, open, projectID, runProbe, sourceAssetID]);

  const sourceHasAudio = probeState.status === "ready" ? probeState.hasAudio : null;
  const mixAvailable = probeState.status === "ready" && probeState.hasAudio;

  const parsedOffsetMs = useMemo(() => parseTrimTimecode(offsetInput), [offsetInput]);
  const effectiveOffsetMs = parsedOffsetMs ?? offsetMs;
  const audioDurationMs = selectedAudio?.durationMs ?? 0;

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

  const handleAudioDurationDetected = useCallback((probedMs: number) => {
    setSelectedAudio((current) =>
      current && current.durationMs <= 0 && probedMs > 0
        ? { ...current, durationMs: probedMs }
        : current,
    );
  }, []);

  const playback = useVideoMuxPlayback({
    open,
    sessionID,
    sourceURL,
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
    onVideoDurationDetected: setVideoDurationMs,
    onAudioDurationDetected: handleAudioDurationDetected,
  });

  const pointerMsFromTimeline = useCallback(
    (clientX: number): number => {
      const rect = timelineRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || videoDurationMs <= 0) return 0;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return Math.round(ratio * videoDurationMs);
    },
    [videoDurationMs],
  );

  const handleTimelinePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || videoDurationMs <= 0 || submitting) return;
    event.preventDefault();
    dragPointerRef.current = event.pointerId;
    tryCapturePointer(event.currentTarget, event.pointerId);
    playback.seekTo(pointerMsFromTimeline(event.clientX));
  };

  const handleTimelinePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerRef.current !== event.pointerId) return;
    event.preventDefault();
    playback.seekTo(pointerMsFromTimeline(event.clientX));
  };

  const handleTimelinePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerRef.current !== event.pointerId) return;
    dragPointerRef.current = null;
    tryReleasePointer(event.currentTarget, event.pointerId);
  };

  const handleOpenPicker = () => {
    playback.pausePlayback();
    setSubmitError(null);
    setView("picker");
  };

  const handleReturnFromPicker = useCallback(() => {
    setView("main");
    requestAnimationFrame(() => stageRef.current?.focus({ preventScroll: true }));
  }, []);

  const handleSelectAudio = useCallback(
    (audio: SelectedMuxAudio) => {
      setSelectedAudio(audio);
      playback.clearAudioError();
      setSubmitError(null);
      // Keep compatible user choices (mode, volumes, offset, durationPolicy) intact
      handleReturnFromPicker();
    },
    [handleReturnFromPicker, playback.clearAudioError],
  );

  const handleOffsetInputChange = (value: string) => {
    setOffsetInput(value);
    setSubmitError(null);
    const parsed = parseTrimTimecode(value);
    if (parsed !== null && parsed >= 0) {
      setOffsetMs(parsed);
    }
  };

  const handleAlignPreset = (preset: VideoMuxAlignPreset) => {
    const next = computeAlignOffsetMs(preset, videoDurationMs, audioDurationMs);
    if (next === null) return;
    setOffsetMs(next);
    setOffsetInput(formatTrimTimecode(next));
    setSubmitError(null);
  };

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (view !== "main") return;
      if (event.code !== "Space" && event.key !== " ") return;
      const target = event.target;
      if (target instanceof Element && target.closest(SPACE_TOGGLE_BLOCKED_SELECTOR)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      playback.togglePlayback();
    },
    [playback.togglePlayback, view],
  );

  const handleConfirm = useCallback(async () => {
    if (!validation.valid || !selectedAudio || parsedOffsetMs === null) return;
    if (submittingRef.current) return;
    const requestSession = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    playback.pausePlayback();
    try {
      await onSubmit({
        audioSource: selectedAudio.source,
        mode,
        originalVolumePct: validation.normalizedOriginalVolumePct,
        audioVolumePct: validation.normalizedAudioVolumePct,
        audioOffsetMs: parsedOffsetMs,
        durationPolicy,
      });
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== requestSession) return;
      setSubmitError(formatVideoMuxError(cause));
    } finally {
      if (mountedRef.current && sessionRef.current === requestSession) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    durationPolicy,
    mode,
    onSubmit,
    parsedOffsetMs,
    playback.pausePlayback,
    selectedAudio,
    validation,
  ]);

  const sourceTooShort = videoDurationMs > 0 && videoDurationMs < MIN_VIDEO_MUX_DURATION_MS;
  const playheadPct =
    videoDurationMs > 0
      ? Math.min(100, Math.max(0, (playback.playheadMs / videoDurationMs) * 100))
      : 0;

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
        data-testid="video-mux-modal"
        disableEscapeDismiss={submitting}
        onEscapeDismiss={() => {
          if (view === "picker") {
            handleReturnFromPicker();
          } else if (!submitting) {
            onClose();
          }
        }}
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
              {messages.videoMuxTitle()}
            </DialogTitle>
            {sourceName ? (
              <span className="truncate text-[12px] text-ink-secondary">{sourceName}</span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-dialog-close"
            aria-label={messages.sharedActionClose()}
            disabled={submitting}
            onClick={() => {
              if (!submitting) onClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="video-mux-view-host">
          <div
            data-testid="video-mux-main"
            hidden={view === "picker"}
            className="video-mux-view video-mux-view--main"
          >
            <div
              ref={stageRef}
              tabIndex={-1}
              data-testid="video-mux-stage"
              data-media-focus="inner"
              className="video-mux-stage"
              onClick={playback.togglePlayback}
            >
              <video
                ref={playback.setVideoEl}
                data-testid="video-mux-video"
                className="video-trim-video"
                aria-label={messages.videoMuxVideoAriaLabel()}
                playsInline
                preload="metadata"
                onLoadedMetadata={playback.handleVideoLoadedMetadata}
                onDurationChange={playback.handleVideoLoadedMetadata}
                onPlay={playback.handleVideoPlay}
                onPause={(event) => playback.handleVideoPause(event.currentTarget.ended)}
                onTimeUpdate={playback.handleVideoTimeUpdate}
                onEnded={playback.handleVideoEnded}
                onError={playback.handleVideoError}
              />
              <audio
                ref={playback.setAudioEl}
                data-testid="video-mux-audio"
                preload="metadata"
                hidden
                onLoadedMetadata={playback.handleAudioLoadedMetadata}
                onDurationChange={playback.handleAudioLoadedMetadata}
                onEnded={playback.handleAudioEnded}
                onError={playback.handleAudioError}
              />
              {playback.videoError || playback.audioError ? (
                <div role="alert" className="video-trim-stage-error">
                  <CircleAlert size={16} aria-hidden="true" />
                  <span>{playback.videoError ?? playback.audioError}</span>
                </div>
              ) : null}
            </div>

            <div className="video-mux-deck">
              <div className="video-trim-transport">
                <button
                  type="button"
                  data-testid="video-mux-play-toggle"
                  className="video-trim-play-btn"
                  aria-label={playback.paused ? messages.videoMuxPlay() : messages.videoMuxPause()}
                  disabled={videoDurationMs <= 0}
                  onClick={playback.togglePlayback}
                >
                  {playback.paused ? (
                    <Play size={15} variant="fill" aria-hidden="true" />
                  ) : (
                    <Pause size={15} variant="fill" aria-hidden="true" />
                  )}
                </button>

                <span className="video-trim-clock" data-testid="video-mux-playhead-clock">
                  {`${formatTrimTimecode(playback.playheadMs)} / ${formatTrimTimecode(expectedOutputMs)}`}
                </span>

                <div className="video-mux-output-readout">
                  <span className="video-trim-field-label">
                    {messages.viewerDerivationParamOutputDuration()}
                  </span>
                  <span
                    data-testid="video-mux-output-duration"
                    className="font-mono text-[11px] font-semibold text-ink-primary tabular-nums"
                  >
                    {formatTrimTimecode(expectedOutputMs)}
                  </span>
                </div>
              </div>

              <div
                ref={timelineRef}
                data-testid="video-mux-timeline"
                role="slider"
                tabIndex={submitting || videoDurationMs <= 0 ? -1 : 0}
                aria-label={messages.videoMuxTimelineAriaLabel()}
                aria-valuemin={0}
                aria-valuemax={Math.max(0, expectedOutputMs)}
                aria-valuenow={Math.min(playback.playheadMs, Math.max(0, expectedOutputMs))}
                aria-valuetext={formatTrimTimecode(playback.playheadMs)}
                className="video-mux-timeline"
                onPointerDown={handleTimelinePointerDown}
                onPointerMove={handleTimelinePointerMove}
                onPointerUp={handleTimelinePointerUp}
                onPointerCancel={handleTimelinePointerUp}
                onLostPointerCapture={handleTimelinePointerUp}
                onKeyDown={(event) => {
                  const step = event.shiftKey ? 1000 : 100;
                  if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    playback.seekTo(playback.playheadMs - step);
                  } else if (event.key === "ArrowRight") {
                    event.preventDefault();
                    playback.seekTo(playback.playheadMs + step);
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    playback.seekTo(0);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    playback.seekTo(expectedOutputMs);
                  }
                }}
              >
                <div className="video-mux-track-row">
                  <span className="video-mux-track-label">
                    {messages.videoMuxTrackVideoLabel()}
                  </span>
                  <div className="video-mux-track-lane">
                    <div
                      className="video-mux-track-video-bar"
                      style={{ width: `${timeline.outputEndPct}%` }}
                    />
                    {timeline.truncatedVideo ? (
                      <div
                        className="video-mux-track-video-cut"
                        style={{
                          left: `${timeline.outputEndPct}%`,
                          width: `${Math.max(0, 100 - timeline.outputEndPct)}%`,
                        }}
                        title={messages.videoMuxTrackTrimmedLabel()}
                      />
                    ) : null}
                    <div
                      className="video-mux-playhead-line"
                      style={{ left: `${playheadPct}%` }}
                      aria-hidden="true"
                    />
                  </div>
                </div>

                <div className="video-mux-track-row">
                  <span className="video-mux-track-label flex items-center gap-1">
                    <span className="truncate">{messages.videoMuxTrackAudioLabel()}</span>
                  </span>
                  <div className="video-mux-track-lane">
                    {timeline.segments.map((segment, index) => (
                      <div
                        key={`${segment.startMs}-${index}`}
                        data-testid={`video-mux-audio-seg-${index}`}
                        className={cn(
                          "video-mux-track-audio-seg",
                          segment.looped && "video-mux-track-audio-seg--looped",
                        )}
                        style={{ left: `${segment.startPct}%`, width: `${segment.widthPct}%` }}
                        title={
                          durationPolicy === "loop_audio" && timeline.loopCount > 1
                            ? messages.videoMuxTrackLoopBadge(timeline.loopCount)
                            : undefined
                        }
                      />
                    ))}
                    <div
                      className="video-mux-playhead-line"
                      style={{ left: `${playheadPct}%` }}
                      aria-hidden="true"
                    />
                  </div>
                </div>
              </div>

              <div className="video-mux-controls-grid">
                <div className="video-mux-control-block">
                  <span className="video-trim-field-label">
                    {messages.videoMuxAudioSectionLabel()}
                  </span>
                  <div className="video-mux-audio-selector">
                    <span className="video-mux-audio-icon" aria-hidden="true">
                      <AudioLines size={14} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        data-testid="video-mux-selected-audio-name"
                        className={cn(
                          "truncate text-[13px] font-medium",
                          selectedAudio ? "text-ink-primary" : "text-ink-muted",
                        )}
                      >
                        {selectedAudio ? selectedAudio.name : messages.videoMuxAudioUnselected()}
                      </div>
                      {selectedAudio ? (
                        <div className="font-mono text-[11px] font-semibold text-ink-secondary tabular-nums">
                          {selectedAudio.durationMs > 0
                            ? formatTrimTimecode(selectedAudio.durationMs)
                            : messages.videoMuxPickerAudioDurationUnknown()}
                        </div>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid="video-mux-choose-audio"
                      disabled={submitting}
                      onClick={handleOpenPicker}
                    >
                      {selectedAudio
                        ? messages.videoMuxChangeAudio()
                        : messages.videoMuxChooseAudio()}
                    </Button>
                  </div>
                </div>

                <div className="video-mux-control-block">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="video-trim-field-label">
                      {messages.viewerDerivationParamMuxMode()}
                    </span>
                    {probeState.status === "probing" ? (
                      <span
                        data-testid="video-mux-probe-pending"
                        className="inline-flex items-center gap-1 text-[11px] text-ink-secondary"
                      >
                        <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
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
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-status-warning">
                        <span>{messages.videoMuxProbeFailedHint()}</span>
                        <button
                          type="button"
                          data-testid="video-mux-probe-retry"
                          className="video-mux-inline-retry"
                          onClick={() => void runProbe(sessionRef.current)}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                          <span>{messages.sharedActionRetry()}</span>
                        </button>
                      </span>
                    ) : null}
                  </div>
                  <div
                    className="video-mux-segment"
                    role="group"
                    aria-label={messages.viewerDerivationParamMuxMode()}
                  >
                    <button
                      type="button"
                      data-testid="video-mux-mode-replace"
                      className={cn("video-mux-segment-btn", mode === "replace" && "is-active")}
                      aria-pressed={mode === "replace"}
                      disabled={submitting}
                      onClick={() => {
                        setMode("replace");
                        setSubmitError(null);
                      }}
                    >
                      {messages.viewerDerivationMuxModeReplace()}
                    </button>
                    <button
                      type="button"
                      data-testid="video-mux-mode-mix"
                      className={cn("video-mux-segment-btn", mode === "mix" && "is-active")}
                      aria-pressed={mode === "mix"}
                      disabled={submitting || !mixAvailable}
                      onClick={() => {
                        setMode("mix");
                        setSubmitError(null);
                      }}
                    >
                      {messages.viewerDerivationMuxModeMix()}
                    </button>
                  </div>
                </div>

                <div className="video-mux-control-block">
                  <span className="video-trim-field-label">{messages.videoMuxVolumeLabel()}</span>
                  <div className="video-mux-sliders">
                    {mode === "mix" ? (
                      <MuxVolumeSlider
                        label={messages.viewerDerivationParamOriginalVolume()}
                        value={originalVolumePct}
                        testID="video-mux-original-volume"
                        disabled={submitting}
                        onChange={(nextValue) => {
                          setOriginalVolumePct(nextValue);
                          setSubmitError(null);
                        }}
                      />
                    ) : null}
                    <MuxVolumeSlider
                      label={messages.viewerDerivationParamNewAudioVolume()}
                      value={audioVolumePct}
                      testID="video-mux-audio-volume"
                      disabled={submitting}
                      onChange={(nextValue) => {
                        setAudioVolumePct(nextValue);
                        setSubmitError(null);
                      }}
                    />
                  </div>
                </div>

                <div className="video-mux-control-block">
                  <span className="video-trim-field-label">
                    {messages.viewerDerivationParamAudioOffset()}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <InputWell
                      radius="sm"
                      size="sm"
                      data-testid="video-mux-offset-input"
                      aria-label={messages.viewerDerivationParamAudioOffset()}
                      className="video-trim-time-input"
                      disabled={submitting || sourceTooShort}
                      value={offsetInput}
                      onChange={(event) => handleOffsetInputChange(event.target.value)}
                    />
                    <div
                      className="flex flex-wrap items-center gap-1"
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
                          <Button
                            key={preset}
                            type="button"
                            variant="secondary"
                            size="xs"
                            data-testid={`video-mux-align-${preset}`}
                            disabled={!enabled}
                            onClick={() => handleAlignPreset(preset)}
                          >
                            {label}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="video-mux-control-block video-mux-control-block--wide">
                  <span className="video-trim-field-label">
                    {messages.viewerDerivationParamDurationPolicy()}
                  </span>
                  <div
                    className="video-mux-segment"
                    role="group"
                    aria-label={messages.viewerDerivationParamDurationPolicy()}
                  >
                    {DURATION_POLICIES.map((policy) => {
                      const label = durationPolicyLabel(policy, messages);
                      return (
                        <button
                          key={policy}
                          type="button"
                          data-testid={`video-mux-policy-${policy}`}
                          className={cn(
                            "video-mux-segment-btn",
                            durationPolicy === policy && "is-active",
                          )}
                          aria-pressed={durationPolicy === policy}
                          disabled={submitting}
                          onClick={() => {
                            setDurationPolicy(policy);
                            setSubmitError(null);
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <VideoMuxAudioPickerView
            active={view === "picker"}
            modalOpen={open}
            projectID={projectID}
            sessionID={sessionID}
            onBack={handleReturnFromPicker}
            onSelect={handleSelectAudio}
          />
        </div>

        {view === "main" && sourceTooShort ? (
          <div
            role="alert"
            data-testid="video-mux-short-notice"
            className="image-editor-notice-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{messages.videoMuxSourceTooShort()}</span>
          </div>
        ) : null}

        {view === "main" && inlineValidationMessage ? (
          <div
            role="alert"
            data-testid="video-mux-validation-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span>{inlineValidationMessage}</span>
          </div>
        ) : null}

        {view === "main" && submitError ? (
          <div role="alert" data-testid="video-mux-error" className="image-editor-error-banner">
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{submitError}</span>
          </div>
        ) : null}

        {view === "main" ? (
          <footer className="image-editor-footer">
            {!sourceTooShort && selectedAudio === null ? (
              <span className="video-trim-hint">{messages.videoMuxSelectAudioRequired()}</span>
            ) : (
              <span />
            )}
            <div className="image-editor-actions">
              <Button variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
                {messages.sharedActionCancel()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="video-mux-confirm"
                disabled={!validation.valid || submitting}
                aria-busy={submitting}
                onClick={() => void handleConfirm()}
              >
                {submitting ? (
                  <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                ) : null}
                <span>{messages.videoMuxConfirm()}</span>
              </Button>
            </div>
          </footer>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
