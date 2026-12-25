import { useCallback, useEffect, useRef, useState } from "react";
import type { VideoMuxAudioMode, VideoMuxDurationPolicy } from "@/api/client";
import { registerMediaConsumer } from "@/components/shared/managedMedia";
import { applyPlaybackGain, usePlaybackVolume } from "@/components/shared/playbackVolume";
import { useLocale } from "@/lib/i18n";
import { computeTrackGain, normalizeDurationMs, resolveAudioPreviewState } from "./videoMuxModel";

const SYNC_DRIFT_TOLERANCE_SEC = 0.18;

interface AudioPreviewConfig {
  readonly audioOffsetMs: number;
  readonly audioDurationMs: number;
  readonly durationPolicy: VideoMuxDurationPolicy;
  readonly outputDurationMs: number;
  readonly hasAudio: boolean;
}

interface OneShotAudioCap {
  readonly maxAudioSec: number;
  readonly maxPlayheadMs: number;
}

function computeOneShotCap(
  cfg: AudioPreviewConfig,
  maxMs: number,
  startPlayheadMs: number,
): OneShotAudioCap | null {
  if (cfg.durationPolicy === "loop_audio") return null;
  const windowMs = Math.min(cfg.audioDurationMs, Math.max(0, maxMs - cfg.audioOffsetMs));
  if (windowMs <= 0) return null;
  return {
    maxAudioSec: windowMs / 1000,
    maxPlayheadMs: startPlayheadMs + windowMs,
  };
}

export interface UseVideoMuxPlaybackOptions {
  readonly open: boolean;
  readonly sessionID: number;
  readonly sourceURL: string;
  readonly selectedAudioURL: string;
  readonly hasSelectedAudio: boolean;
  readonly videoDurationMs: number;
  readonly initialVideoDurationMs: number;
  readonly audioDurationMs: number;
  readonly audioOffsetMs: number;
  readonly durationPolicy: VideoMuxDurationPolicy;
  readonly expectedOutputMs: number;
  readonly mode: VideoMuxAudioMode;
  readonly originalVolumePct: number;
  readonly audioVolumePct: number;
  readonly onVideoDurationDetected: (durationMs: number) => void;
  readonly onAudioDurationDetected: (durationMs: number) => void;
}

export interface VideoMuxPlaybackController {
  readonly setVideoEl: (el: HTMLVideoElement | null) => void;
  readonly setAudioEl: (el: HTMLAudioElement | null) => void;
  readonly playheadMs: number;
  readonly paused: boolean;
  readonly videoError: string | null;
  readonly audioError: string | null;
  readonly clearAudioError: () => void;
  readonly pausePlayback: () => void;
  readonly seekTo: (nextMs: number) => void;
  readonly togglePlayback: () => void;
  readonly handleVideoPlay: () => void;
  readonly handleVideoPause: (ended: boolean) => void;
  readonly handleVideoTimeUpdate: () => void;
  readonly handleVideoEnded: () => void;
  readonly handleVideoLoadedMetadata: () => void;
  readonly handleVideoError: () => void;
  readonly handleAudioLoadedMetadata: () => void;
  readonly handleAudioEnded: () => void;
  readonly handleAudioError: () => void;
}

function didCrossAudioStart(prevMs: number, nextMs: number, cfg: AudioPreviewConfig): boolean {
  if (!cfg.hasAudio || cfg.audioDurationMs <= 0 || nextMs <= prevMs) return false;
  const windowStart = cfg.audioOffsetMs;
  const windowEnd =
    cfg.durationPolicy === "loop_audio"
      ? cfg.outputDurationMs
      : Math.min(cfg.outputDurationMs, cfg.audioOffsetMs + cfg.audioDurationMs);
  if (windowEnd <= windowStart) return false;
  return prevMs < windowStart && nextMs >= windowStart;
}

export function useVideoMuxPlayback({
  open,
  sessionID,
  sourceURL,
  selectedAudioURL,
  hasSelectedAudio,
  videoDurationMs,
  initialVideoDurationMs,
  audioDurationMs,
  audioOffsetMs,
  durationPolicy,
  expectedOutputMs,
  mode,
  originalVolumePct,
  audioVolumePct,
  onVideoDurationDetected,
  onAudioDurationDetected,
}: UseVideoMuxPlaybackOptions): VideoMuxPlaybackController {
  const { messages } = useLocale();
  const globalVolume = usePlaybackVolume();

  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [paused, setPaused] = useState(true);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const sessionRef = useRef(sessionID);
  const selectedAudioURLRef = useRef(selectedAudioURL);
  const pausedRef = useRef(true);
  const playheadMsRef = useRef(0);
  const prevPlayheadMsRef = useRef(0);
  const oneShotCapRef = useRef<OneShotAudioCap | null>(null);
  const previewConfigRef = useRef<AudioPreviewConfig>({
    audioOffsetMs,
    audioDurationMs,
    durationPolicy,
    outputDurationMs: expectedOutputMs,
    hasAudio: hasSelectedAudio,
  });

  sessionRef.current = sessionID;
  selectedAudioURLRef.current = selectedAudioURL;
  pausedRef.current = paused;
  playheadMsRef.current = playheadMs;
  previewConfigRef.current = {
    audioOffsetMs,
    audioDurationMs,
    durationPolicy,
    outputDurationMs: expectedOutputMs,
    hasAudio: hasSelectedAudio,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(
    () => (open && sourceURL ? registerMediaConsumer(sourceURL) : undefined),
    [open, sourceURL],
  );
  useEffect(
    () => (open && selectedAudioURL ? registerMediaConsumer(selectedAudioURL) : undefined),
    [open, selectedAudioURL],
  );

  // Own video src lifecycle directly because useManagedMediaElement resets volume/muted on global volume changes
  useEffect(() => {
    if (!videoEl || !open || !sourceURL) return;
    videoEl.src = sourceURL;
    videoEl.load();
    return () => {
      videoEl.pause();
      videoEl.removeAttribute("src");
      videoEl.load();
    };
  }, [open, sourceURL, videoEl]);

  useEffect(() => {
    if (!audioEl || !open || !selectedAudioURL) {
      if (audioEl) {
        audioEl.pause();
        audioEl.removeAttribute("src");
        audioEl.load();
      }
      return;
    }
    audioEl.src = selectedAudioURL;
    audioEl.load();
    return () => {
      audioEl.pause();
      audioEl.removeAttribute("src");
      audioEl.load();
    };
  }, [audioEl, open, selectedAudioURL]);

  useEffect(() => {
    setPlayheadMs(0);
    playheadMsRef.current = 0;
    prevPlayheadMsRef.current = 0;
    oneShotCapRef.current = null;
    setPaused(true);
    pausedRef.current = true;
    setVideoError(null);
    setAudioError(null);
  }, [sessionID]);

  // Apply quadratic global gain scaled linearly by each track's percentage; replace mode always mutes source video
  useEffect(() => {
    if (videoEl) {
      const videoMuted = mode === "replace" || globalVolume.muted;
      const videoGain =
        mode === "replace" ? 0 : computeTrackGain(globalVolume.sliderPct, originalVolumePct);
      applyPlaybackGain(videoEl, videoGain, videoMuted);
    }
    if (audioEl) {
      const audioMuted = globalVolume.muted || !hasSelectedAudio;
      const audioGain = computeTrackGain(globalVolume.sliderPct, audioVolumePct);
      applyPlaybackGain(audioEl, audioGain, audioMuted);
      audioEl.loop = durationPolicy === "loop_audio";
    }
  }, [
    audioEl,
    audioVolumePct,
    durationPolicy,
    globalVolume,
    hasSelectedAudio,
    mode,
    originalVolumePct,
    videoEl,
  ]);

  const triggerAudioPlay = useCallback(
    (target: HTMLAudioElement) => {
      const reqSession = sessionRef.current;
      const reqAudioURL = selectedAudioURLRef.current;
      const playResult = target.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          if (
            !mountedRef.current ||
            sessionRef.current !== reqSession ||
            selectedAudioURLRef.current !== reqAudioURL
          ) {
            return;
          }
          setAudioError(messages.videoMuxAudioLoadFailed());
        });
      }
    },
    [messages],
  );

  const pausePlayback = useCallback(() => {
    oneShotCapRef.current = null;
    if (videoEl && !videoEl.paused) {
      videoEl.pause();
    }
    if (audioEl && !audioEl.paused) {
      audioEl.pause();
    }
    setPaused(true);
    pausedRef.current = true;
  }, [audioEl, videoEl]);

  const syncAudioForPlayhead = useCallback(
    (nextMs: number, shouldPlay: boolean, forceSeek: boolean, prevMs?: number) => {
      if (!audioEl) return;
      const cfg = previewConfigRef.current;
      if (!cfg.hasAudio || cfg.audioDurationMs <= 0) {
        oneShotCapRef.current = null;
        if (!audioEl.paused) audioEl.pause();
        return;
      }
      const state = resolveAudioPreviewState(nextMs, cfg);
      if (!state.active) {
        if (
          !forceSeek &&
          shouldPlay &&
          prevMs !== undefined &&
          didCrossAudioStart(prevMs, nextMs, cfg)
        ) {
          oneShotCapRef.current = computeOneShotCap(cfg, cfg.outputDurationMs, nextMs);
          audioEl.currentTime = 0;
          triggerAudioPlay(audioEl);
          return;
        }
        const cap = oneShotCapRef.current;
        if (
          !forceSeek &&
          shouldPlay &&
          cap !== null &&
          !audioEl.paused &&
          !audioEl.ended &&
          audioEl.currentTime < cap.maxAudioSec &&
          nextMs < cap.maxPlayheadMs
        ) {
          return;
        }
        oneShotCapRef.current = null;
        if (!audioEl.paused) audioEl.pause();
        if (forceSeek) {
          audioEl.currentTime = state.audioTimeSec;
        }
        return;
      }
      oneShotCapRef.current = null;
      const rawDiff = Math.abs(audioEl.currentTime - state.audioTimeSec);
      const audioSec = cfg.audioDurationMs / 1000;
      const drift =
        cfg.durationPolicy === "loop_audio" && audioSec > 0
          ? Math.min(rawDiff, Math.abs(audioSec - rawDiff))
          : rawDiff;
      if (forceSeek || drift > SYNC_DRIFT_TOLERANCE_SEC) {
        audioEl.currentTime = state.audioTimeSec;
      }
      if (shouldPlay && audioEl.paused) {
        triggerAudioPlay(audioEl);
      }
    },
    [audioEl, triggerAudioPlay],
  );

  useEffect(() => {
    oneShotCapRef.current = null;
    const maxPlayhead = expectedOutputMs > 0 ? expectedOutputMs : videoDurationMs;
    const clampedPlayhead = Math.min(playheadMsRef.current, Math.max(0, maxPlayhead));
    if (clampedPlayhead !== playheadMsRef.current) {
      playheadMsRef.current = clampedPlayhead;
      setPlayheadMs(clampedPlayhead);
      if (videoEl) {
        videoEl.currentTime = clampedPlayhead / 1000;
      }
    }
    prevPlayheadMsRef.current = clampedPlayhead;
    syncAudioForPlayhead(clampedPlayhead, !pausedRef.current, true);
  }, [
    audioDurationMs,
    audioOffsetMs,
    durationPolicy,
    expectedOutputMs,
    hasSelectedAudio,
    selectedAudioURL,
    syncAudioForPlayhead,
    videoDurationMs,
    videoEl,
  ]);

  const seekTo = useCallback(
    (nextMs: number) => {
      oneShotCapRef.current = null;
      const maxMs = Math.max(0, previewConfigRef.current.outputDurationMs || videoDurationMs);
      const clamped = Math.min(maxMs, Math.max(0, Math.round(nextMs)));
      prevPlayheadMsRef.current = clamped;
      playheadMsRef.current = clamped;
      setPlayheadMs(clamped);
      if (videoEl) {
        videoEl.currentTime = clamped / 1000;
      }
      syncAudioForPlayhead(clamped, !pausedRef.current, true);
    },
    [syncAudioForPlayhead, videoDurationMs, videoEl],
  );

  const togglePlayback = useCallback(() => {
    if (!videoEl || videoDurationMs <= 0) return;
    if (!videoEl.paused) {
      pausePlayback();
      return;
    }
    const maxMs = previewConfigRef.current.outputDurationMs || videoDurationMs;
    let startMs = playheadMsRef.current;
    if (maxMs > 0 && startMs >= maxMs) {
      startMs = 0;
      playheadMsRef.current = 0;
      setPlayheadMs(0);
      videoEl.currentTime = 0;
    }
    prevPlayheadMsRef.current = startMs;
    setPaused(false);
    pausedRef.current = false;
    const playResult = videoEl.play();
    if (playResult && typeof playResult.catch === "function") {
      void playResult.catch(() => {
        if (!mountedRef.current) return;
        pausePlayback();
      });
    }
    syncAudioForPlayhead(startMs, true, true);
  }, [pausePlayback, syncAudioForPlayhead, videoDurationMs, videoEl]);

  const advancePlayhead = useCallback(() => {
    if (!videoEl) return;
    // 自然播至末尾时浏览器可能先触发 paused=true && ended=true 的尾帧 timeupdate；
    // 保留 prevPlayheadMsRef 供紧随其后的 handleVideoEnded 判定是否跨越尾段音效起点
    if (videoEl.paused && videoEl.ended && !pausedRef.current) {
      return;
    }
    const prevMs = prevPlayheadMsRef.current;
    const currentMs = Math.max(0, Math.round(videoEl.currentTime * 1000));
    const cfg = previewConfigRef.current;
    const maxMs = cfg.outputDurationMs || videoDurationMs;
    const playing = !videoEl.paused;

    if (playing && maxMs > 0 && currentMs >= maxMs) {
      const crossedOnWrap = Boolean(audioEl) && didCrossAudioStart(prevMs, currentMs, cfg);
      prevPlayheadMsRef.current = 0;
      playheadMsRef.current = 0;
      setPlayheadMs(0);
      videoEl.currentTime = 0;
      if (crossedOnWrap && audioEl) {
        oneShotCapRef.current = computeOneShotCap(cfg, maxMs, 0);
        audioEl.currentTime = 0;
        triggerAudioPlay(audioEl);
      } else {
        syncAudioForPlayhead(0, true, oneShotCapRef.current === null);
      }
      return;
    }

    prevPlayheadMsRef.current = currentMs;
    if (currentMs !== playheadMsRef.current) {
      playheadMsRef.current = currentMs;
      setPlayheadMs(currentMs);
    }
    syncAudioForPlayhead(currentMs, playing, false, prevMs);
  }, [audioEl, syncAudioForPlayhead, triggerAudioPlay, videoDurationMs, videoEl]);

  useEffect(() => {
    if (!open || paused || !videoEl) return;
    let frameID = 0;
    const tick = () => {
      advancePlayhead();
      frameID = window.requestAnimationFrame(tick);
    };
    frameID = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frameID);
    };
  }, [advancePlayhead, open, paused, sessionID, videoEl]);

  const handleVideoPlay = useCallback(() => {
    setPaused(false);
    pausedRef.current = false;
  }, []);

  const handleVideoPause = useCallback(
    (ended: boolean) => {
      if (ended) return;
      oneShotCapRef.current = null;
      if (audioEl && !audioEl.paused) audioEl.pause();
      setPaused(true);
      pausedRef.current = true;
    },
    [audioEl],
  );

  const handleVideoEnded = useCallback(() => {
    if (!videoEl) return;
    const cfg = previewConfigRef.current;
    const maxMs = cfg.outputDurationMs || videoDurationMs;
    if (!pausedRef.current && maxMs > 0) {
      const crossedOnWrap =
        Boolean(audioEl) && didCrossAudioStart(prevPlayheadMsRef.current, maxMs, cfg);
      prevPlayheadMsRef.current = 0;
      playheadMsRef.current = 0;
      setPlayheadMs(0);
      videoEl.currentTime = 0;
      const playResult = videoEl.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          if (!mountedRef.current) return;
          pausePlayback();
        });
      }
      if (crossedOnWrap && audioEl) {
        oneShotCapRef.current = computeOneShotCap(cfg, maxMs, 0);
        audioEl.currentTime = 0;
        triggerAudioPlay(audioEl);
      } else {
        syncAudioForPlayhead(0, true, oneShotCapRef.current === null);
      }
      return;
    }
    pausePlayback();
  }, [audioEl, pausePlayback, syncAudioForPlayhead, triggerAudioPlay, videoDurationMs, videoEl]);

  const handleVideoLoadedMetadata = useCallback(() => {
    if (normalizeDurationMs(initialVideoDurationMs) > 0) return;
    if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;
    onVideoDurationDetected(normalizeDurationMs(videoEl.duration * 1000));
  }, [initialVideoDurationMs, onVideoDurationDetected, videoEl]);

  const handleAudioLoadedMetadata = useCallback(() => {
    if (!audioEl || !Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    const probedMs = normalizeDurationMs(audioEl.duration * 1000);
    if (probedMs > 0) {
      onAudioDurationDetected(probedMs);
    }
  }, [audioEl, onAudioDurationDetected]);

  const handleAudioEnded = useCallback(() => {
    oneShotCapRef.current = null;
    if (!pausedRef.current && durationPolicy === "loop_audio" && audioEl) {
      audioEl.currentTime = 0;
      triggerAudioPlay(audioEl);
    }
  }, [audioEl, durationPolicy, triggerAudioPlay]);

  const handleVideoError = useCallback(() => {
    setVideoError(messages.videoMuxVideoLoadFailed());
  }, [messages]);

  const handleAudioError = useCallback(() => {
    if (hasSelectedAudio) {
      setAudioError(messages.videoMuxAudioLoadFailed());
    }
  }, [hasSelectedAudio, messages]);

  const clearAudioError = useCallback(() => setAudioError(null), []);

  return {
    setVideoEl,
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
    handleVideoTimeUpdate: advancePlayhead,
    handleVideoEnded,
    handleVideoLoadedMetadata,
    handleVideoError,
    handleAudioLoadedMetadata,
    handleAudioEnded,
    handleAudioError,
  };
}
