import type { VideoMuxAudioMode, VideoMuxDurationPolicy } from "@/api/client";
import { playbackVolumeToGain } from "@/components/shared/playbackVolume";
import { MIN_VIDEO_MUX_DURATION_MS } from "@/components/shared/videoMux";
import { formatTrimTimecode, normalizeDurationMs, parseTrimTimecode } from "./videoTrimModel";

export { formatTrimTimecode, normalizeDurationMs, parseTrimTimecode };

export type VideoMuxAlignPreset = "start" | "center" | "end";

type VideoMuxValidationReason =
  | "no_audio"
  | "source_too_short"
  | "audio_invalid_duration"
  | "invalid_offset_format"
  | "invalid_offset"
  | "output_too_short"
  | "source_no_audio"
  | "silent_output"
  | "invalid_volume";

export interface VideoMuxFormInput {
  readonly videoDurationMs: number;
  readonly audioDurationMs: number;
  readonly hasSelectedAudio: boolean;
  readonly sourceHasAudio: boolean | null;
  readonly mode: VideoMuxAudioMode;
  readonly originalVolumePct: number;
  readonly audioVolumePct: number;
  readonly offsetInput: string;
  readonly durationPolicy: VideoMuxDurationPolicy;
}

export type VideoMuxValidationResult =
  | {
      readonly valid: true;
      readonly expectedOutputMs: number;
      readonly normalizedOriginalVolumePct: number;
      readonly normalizedAudioVolumePct: number;
    }
  | {
      readonly valid: false;
      readonly reason: VideoMuxValidationReason;
    };

interface VideoMuxAlignmentSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly startPct: number;
  readonly widthPct: number;
  readonly looped: boolean;
}

export interface VideoMuxTimelineModel {
  readonly outputDurationMs: number;
  readonly outputEndPct: number;
  readonly segments: VideoMuxAlignmentSegment[];
  readonly truncatedVideo: boolean;
  readonly truncatedAudio: boolean;
  readonly loopCount: number;
}

export interface AudioPreviewState {
  readonly active: boolean;
  readonly audioTimeSec: number;
}

const MAX_TIMELINE_LOOP_SEGMENTS = 64;

export function clampMuxVolumePct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function isValidVolumePct(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 100;
}

export function computeTrackGain(globalSliderPct: number, trackPct: number): number {
  return playbackVolumeToGain(globalSliderPct) * (clampMuxVolumePct(trackPct) / 100);
}

export function computeMaxAudioOffsetMs(videoDurationMs: number, audioDurationMs: number): number {
  const video = normalizeDurationMs(videoDurationMs);
  const audio = normalizeDurationMs(audioDurationMs);
  if (video < MIN_VIDEO_MUX_DURATION_MS || audio <= 0) return 0;
  return Math.max(0, video - Math.min(MIN_VIDEO_MUX_DURATION_MS, audio));
}

export function canUseAlignPreset(
  preset: VideoMuxAlignPreset,
  videoDurationMs: number,
  audioDurationMs: number,
): boolean {
  const video = normalizeDurationMs(videoDurationMs);
  const audio = normalizeDurationMs(audioDurationMs);
  if (video < MIN_VIDEO_MUX_DURATION_MS || audio <= 0) return false;
  if (preset === "start") return true;
  return audio < video;
}

export function computeAlignOffsetMs(
  preset: VideoMuxAlignPreset,
  videoDurationMs: number,
  audioDurationMs: number,
): number | null {
  if (!canUseAlignPreset(preset, videoDurationMs, audioDurationMs)) return null;
  const video = normalizeDurationMs(videoDurationMs);
  const audio = normalizeDurationMs(audioDurationMs);
  if (preset === "start") return 0;
  if (preset === "center") return Math.round((video - audio) / 2);
  return Math.max(0, video - audio);
}

export function computeExpectedOutputDurationMs(
  videoDurationMs: number,
  audioDurationMs: number,
  audioOffsetMs: number,
  durationPolicy: VideoMuxDurationPolicy,
): number {
  const video = normalizeDurationMs(videoDurationMs);
  const audio = normalizeDurationMs(audioDurationMs);
  if (video <= 0) return 0;
  if (audio <= 0 || durationPolicy !== "shortest") return video;
  const offset =
    Number.isFinite(audioOffsetMs) && audioOffsetMs > 0 ? Math.round(audioOffsetMs) : 0;
  return Math.max(0, Math.min(video, offset + audio));
}

export function computeMuxTimeline(input: {
  readonly videoDurationMs: number;
  readonly audioDurationMs: number;
  readonly audioOffsetMs: number;
  readonly durationPolicy: VideoMuxDurationPolicy;
}): VideoMuxTimelineModel {
  const video = normalizeDurationMs(input.videoDurationMs);
  const audio = normalizeDurationMs(input.audioDurationMs);
  const rawOffset = Number.isFinite(input.audioOffsetMs) ? Math.round(input.audioOffsetMs) : 0;
  const outputDurationMs = computeExpectedOutputDurationMs(
    video,
    audio,
    Math.max(0, rawOffset),
    input.durationPolicy,
  );
  const outputEndPct = video > 0 ? Math.min(100, Math.max(0, (outputDurationMs / video) * 100)) : 0;
  const truncatedVideo =
    video > 0 && audio > 0 && input.durationPolicy === "shortest" && outputDurationMs < video;
  const truncatedAudio =
    video > 0 &&
    audio > 0 &&
    rawOffset >= 0 &&
    rawOffset < video &&
    input.durationPolicy === "match_video" &&
    rawOffset + audio > video;

  if (video <= 0 || audio <= 0 || rawOffset < 0 || rawOffset >= video) {
    return {
      outputDurationMs,
      outputEndPct,
      segments: [],
      truncatedVideo,
      truncatedAudio: false,
      loopCount: 0,
    };
  }

  const toSegment = (
    startMs: number,
    endMs: number,
    looped: boolean,
  ): VideoMuxAlignmentSegment => ({
    startMs,
    endMs,
    startPct: (startMs / video) * 100,
    widthPct: Math.max(0, ((endMs - startMs) / video) * 100),
    looped,
  });

  if (input.durationPolicy === "loop_audio") {
    const totalSpan = video - rawOffset;
    const rawCount = Math.ceil(totalSpan / audio);
    if (rawCount > MAX_TIMELINE_LOOP_SEGMENTS) {
      return {
        outputDurationMs,
        outputEndPct,
        segments: [toSegment(rawOffset, video, true)],
        truncatedVideo: false,
        truncatedAudio: false,
        loopCount: rawCount,
      };
    }
    const segments: VideoMuxAlignmentSegment[] = [];
    let cursor = rawOffset;
    let index = 0;
    while (cursor < video) {
      const endMs = Math.min(video, cursor + audio);
      segments.push(toSegment(cursor, endMs, index > 0));
      cursor = endMs;
      index += 1;
    }
    return {
      outputDurationMs,
      outputEndPct,
      segments,
      truncatedVideo: false,
      truncatedAudio: false,
      loopCount: segments.length,
    };
  }

  const endMs = Math.min(outputDurationMs, rawOffset + audio);
  return {
    outputDurationMs,
    outputEndPct,
    segments: [toSegment(rawOffset, endMs, false)],
    truncatedVideo,
    truncatedAudio,
    loopCount: 1,
  };
}

export function validateVideoMuxForm(input: VideoMuxFormInput): VideoMuxValidationResult {
  const video = normalizeDurationMs(input.videoDurationMs);
  if (video < MIN_VIDEO_MUX_DURATION_MS) {
    return { valid: false, reason: "source_too_short" };
  }
  if (!input.hasSelectedAudio) {
    return { valid: false, reason: "no_audio" };
  }
  const audio = normalizeDurationMs(input.audioDurationMs);
  if (audio <= 0) {
    return { valid: false, reason: "audio_invalid_duration" };
  }
  if (input.mode === "mix" && input.sourceHasAudio === false) {
    return { valid: false, reason: "source_no_audio" };
  }
  const parsedOffset = parseTrimTimecode(input.offsetInput);
  if (parsedOffset === null) {
    return { valid: false, reason: "invalid_offset_format" };
  }
  const maxOffset = computeMaxAudioOffsetMs(video, audio);
  if (parsedOffset < 0 || parsedOffset > maxOffset) {
    return { valid: false, reason: "invalid_offset" };
  }
  const expectedOutputMs = computeExpectedOutputDurationMs(
    video,
    audio,
    parsedOffset,
    input.durationPolicy,
  );
  if (input.durationPolicy === "shortest" && expectedOutputMs < MIN_VIDEO_MUX_DURATION_MS) {
    return { valid: false, reason: "output_too_short" };
  }
  if (!isValidVolumePct(input.originalVolumePct) || !isValidVolumePct(input.audioVolumePct)) {
    return { valid: false, reason: "invalid_volume" };
  }
  if (input.mode === "replace") {
    if (input.audioVolumePct < 1) {
      return { valid: false, reason: "silent_output" };
    }
    return {
      valid: true,
      expectedOutputMs,
      normalizedOriginalVolumePct: 0,
      normalizedAudioVolumePct: input.audioVolumePct,
    };
  }
  if (input.originalVolumePct + input.audioVolumePct < 1) {
    return { valid: false, reason: "silent_output" };
  }
  return {
    valid: true,
    expectedOutputMs,
    normalizedOriginalVolumePct: input.originalVolumePct,
    normalizedAudioVolumePct: input.audioVolumePct,
  };
}

export function resolveAudioPreviewState(
  playheadMs: number,
  input: {
    readonly audioOffsetMs: number;
    readonly audioDurationMs: number;
    readonly durationPolicy: VideoMuxDurationPolicy;
    readonly outputDurationMs: number;
  },
): AudioPreviewState {
  const audio = normalizeDurationMs(input.audioDurationMs);
  if (audio <= 0 || !Number.isFinite(playheadMs)) {
    return { active: false, audioTimeSec: 0 };
  }
  if (playheadMs < input.audioOffsetMs || playheadMs >= input.outputDurationMs) {
    return { active: false, audioTimeSec: 0 };
  }
  const elapsedMs = playheadMs - input.audioOffsetMs;
  if (input.durationPolicy === "loop_audio") {
    return { active: true, audioTimeSec: (elapsedMs % audio) / 1000 };
  }
  if (elapsedMs >= audio) {
    return { active: false, audioTimeSec: audio / 1000 };
  }
  return { active: true, audioTimeSec: elapsedMs / 1000 };
}
