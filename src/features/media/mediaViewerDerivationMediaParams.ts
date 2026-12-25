import type { VideoMuxAudioMode, VideoMuxDurationPolicy } from "@/api/client";
import { MIN_AUDIO_FADE_DURATION_MS } from "@/components/shared/audioFade";
import type { VideoExtractFrameMode } from "@/components/shared/videoFrameExtract";
import { MIN_VIDEO_MUX_DURATION_MS } from "@/components/shared/videoMux";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
} from "@/components/shared/videoOverlayText";
import {
  MIN_VIDEO_WATERMARK_DURATION_MS,
  WATERMARK_OPACITY_MAX,
  WATERMARK_OPACITY_MIN,
  WATERMARK_PERMILLE_MAX,
  WATERMARK_PERMILLE_MIN,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  findMatchingWatermarkPreset,
  formatPermilleAsPercent,
  watermarkPresetLabel,
} from "@/components/shared/videoWatermark";
import {
  VIDEO_SPEED_MAX_PERCENT,
  VIDEO_SPEED_MIN_PERCENT,
  formatSpeedMultiplier,
  isVideoSpeedAudioMode,
  isVideoSpeedMode,
  type VideoSpeedMode,
} from "@/components/shared/videoSpeed";
import { MIN_VIDEO_TRIM_DURATION_MS } from "@/components/shared/videoTrim";
import {
  formatDimensions,
  formatDuration,
  formatFrameTimestampMillis,
  formatFrameTimestampTenths,
  formatList,
  formatNumber,
  formatPercent,
} from "@/lib/formatters";
import { activeLocale, type activeMessages } from "@/lib/i18n";

export type ViewerMessages = ReturnType<typeof activeMessages>;

export interface ViewerParameterRow {
  readonly key: string;
  readonly label: string;
  readonly rawKey?: string;
  readonly value: string;
  readonly rawValue: string;
}

export type ViewerParametersResult =
  | {
      readonly ok: true;
      readonly rows: ViewerParameterRow[];
      readonly extraPrompt?: string;
      readonly prompt?: string;
      readonly sectionTitle?: string;
    }
  | { readonly ok: false; readonly message: string };

export function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return isFiniteInteger(value) && value > 0;
}

type ParsedDerivationParams =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export function parseDerivationParamsObject(
  paramsJSON: string,
  messages: ViewerMessages,
): ParsedDerivationParams {
  let parsed: unknown;
  try {
    parsed = JSON.parse(paramsJSON || "{}");
  } catch {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function isVideoExtractFrameMode(value: unknown): value is VideoExtractFrameMode {
  return value === "first" || value === "current" || value === "last";
}

function derivationFrameModeLabel(mode: VideoExtractFrameMode, messages: ViewerMessages): string {
  switch (mode) {
    case "first":
      return messages.viewerDerivationFrameModeFirst();
    case "current":
      return messages.viewerDerivationFrameModeCurrent();
    case "last":
      return messages.viewerDerivationFrameModeLast();
  }
}

export function resolveVideoExtractFrameParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    mode,
    timestamp_ms,
    duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
  } = parsed.value;
  if (
    !isVideoExtractFrameMode(mode) ||
    !isPositiveInteger(duration_ms) ||
    !isFiniteInteger(timestamp_ms) ||
    timestamp_ms < 0 ||
    timestamp_ms > duration_ms ||
    (mode === "first" && timestamp_ms !== 0) ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const modeText = derivationFrameModeLabel(mode, messages);
  const timestampText = formatFrameTimestampMillis(timestamp_ms);
  const outputSize = formatDimensions(output_width, output_height);
  const sourceVideoSize = formatDimensions(source_width, source_height);
  const sourceDuration = formatDuration(duration_ms);
  return {
    ok: true,
    rows: [
      {
        key: "frame_mode",
        label: messages.viewerDerivationParamFrameMode(),
        value: modeText,
        rawValue: modeText,
      },
      {
        key: "timestamp_ms",
        label: messages.viewerDerivationParamFrameTimestamp(),
        value: timestampText,
        rawValue: timestampText,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "source_video_size",
        label: messages.viewerDerivationParamSourceVideoSize(),
        value: sourceVideoSize,
        rawValue: sourceVideoSize,
      },
      {
        key: "source_duration",
        label: messages.viewerDerivationParamSourceDuration(),
        value: sourceDuration,
        rawValue: sourceDuration,
      },
    ],
  };
}

function formatDerivationTimestamp(milliseconds: number, useMillis: boolean): string {
  return useMillis
    ? formatFrameTimestampMillis(milliseconds)
    : formatFrameTimestampTenths(milliseconds);
}

const AUDIO_FADE_OUTPUT_FORMATS: ReadonlySet<string> = new Set(["wav", "mp3", "flac", "ogg"]);

export function resolveAudioFadeParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const { fade_in_ms, fade_out_ms, curve, source_duration_ms, output_duration_ms, output_format } =
    parsed.value;
  if (
    !isFiniteInteger(fade_in_ms) ||
    fade_in_ms < 0 ||
    !isFiniteInteger(fade_out_ms) ||
    fade_out_ms < 0 ||
    (fade_in_ms === 0 && fade_out_ms === 0) ||
    (fade_in_ms > 0 && fade_in_ms < MIN_AUDIO_FADE_DURATION_MS) ||
    (fade_out_ms > 0 && fade_out_ms < MIN_AUDIO_FADE_DURATION_MS) ||
    curve !== "tri" ||
    !isPositiveInteger(source_duration_ms) ||
    source_duration_ms < MIN_AUDIO_FADE_DURATION_MS ||
    fade_in_ms + fade_out_ms > source_duration_ms ||
    !isPositiveInteger(output_duration_ms) ||
    typeof output_format !== "string" ||
    !AUDIO_FADE_OUTPUT_FORMATS.has(output_format)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const fadeInText =
    fade_in_ms === 0
      ? messages.viewerDerivationFadeNone()
      : formatDerivationTimestamp(fade_in_ms, fade_in_ms % 100 !== 0);
  const fadeOutText =
    fade_out_ms === 0
      ? messages.viewerDerivationFadeNone()
      : formatDerivationTimestamp(fade_out_ms, fade_out_ms % 100 !== 0);
  const durationText = formatDerivationTimestamp(
    output_duration_ms,
    output_duration_ms % 100 !== 0,
  );
  const formatText = output_format.toUpperCase();
  return {
    ok: true,
    rows: [
      {
        key: "fade_in",
        label: messages.viewerDerivationParamFadeIn(),
        value: fadeInText,
        rawValue: fadeInText,
      },
      {
        key: "fade_out",
        label: messages.viewerDerivationParamFadeOut(),
        value: fadeOutText,
        rawValue: fadeOutText,
      },
      {
        key: "audio_duration",
        label: messages.viewerDerivationParamAudioDuration(),
        value: durationText,
        rawValue: durationText,
      },
      {
        key: "output_format",
        label: messages.viewerDerivationParamOutputFormat(),
        value: formatText,
        rawValue: formatText,
      },
    ],
  };
}

export function resolveVideoTrimParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    start_ms,
    end_ms,
    clip_duration_ms,
    source_duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
    has_audio,
  } = parsed.value;
  if (
    !isFiniteInteger(start_ms) ||
    start_ms < 0 ||
    !isFiniteInteger(end_ms) ||
    end_ms <= start_ms ||
    !isPositiveInteger(source_duration_ms) ||
    end_ms > source_duration_ms ||
    !isFiniteInteger(clip_duration_ms) ||
    clip_duration_ms !== end_ms - start_ms ||
    clip_duration_ms < MIN_VIDEO_TRIM_DURATION_MS ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height) ||
    typeof has_audio !== "boolean"
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const useRangeMillis = start_ms % 100 !== 0 || end_ms % 100 !== 0;
  const trimRange = `${formatDerivationTimestamp(start_ms, useRangeMillis)} – ${formatDerivationTimestamp(end_ms, useRangeMillis)}`;
  const clipDuration = formatDerivationTimestamp(clip_duration_ms, clip_duration_ms % 100 !== 0);
  const outputSize = formatDimensions(output_width, output_height);
  const sourceDuration = formatDerivationTimestamp(
    source_duration_ms,
    source_duration_ms % 100 !== 0,
  );
  const audioTrack = has_audio
    ? messages.viewerDerivationAudioKept()
    : messages.viewerDerivationAudioNone();
  return {
    ok: true,
    rows: [
      {
        key: "trim_range",
        label: messages.viewerDerivationParamTrimRange(),
        value: trimRange,
        rawValue: trimRange,
      },
      {
        key: "clip_duration",
        label: messages.viewerDerivationParamClipDuration(),
        value: clipDuration,
        rawValue: clipDuration,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "source_duration",
        label: messages.viewerDerivationParamSourceDuration(),
        value: sourceDuration,
        rawValue: sourceDuration,
      },
      {
        key: "audio_track",
        label: messages.viewerDerivationParamAudioTrack(),
        value: audioTrack,
        rawValue: audioTrack,
      },
    ],
  };
}

function derivationSpeedModeLabel(mode: VideoSpeedMode, messages: ViewerMessages): string {
  switch (mode) {
    case "normal":
      return messages.videoSpeedModeNormal();
    case "reverse":
      return messages.videoSpeedModeReverse();
    case "ping_pong":
      return messages.videoSpeedModePingPong();
  }
}

export function resolveVideoSpeedParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    mode,
    speed_percent,
    audio_mode,
    has_audio,
    source_duration_ms,
    output_duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
  } = parsed.value;
  if (
    !isVideoSpeedMode(mode) ||
    !isFiniteInteger(speed_percent) ||
    speed_percent < VIDEO_SPEED_MIN_PERCENT ||
    speed_percent > VIDEO_SPEED_MAX_PERCENT ||
    (mode === "normal" && speed_percent === 100) ||
    !isVideoSpeedAudioMode(audio_mode) ||
    typeof has_audio !== "boolean" ||
    (audio_mode === "mute" && has_audio) ||
    !isPositiveInteger(source_duration_ms) ||
    !isPositiveInteger(output_duration_ms) ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const modeText = derivationSpeedModeLabel(mode, messages);
  const speedText = formatSpeedMultiplier(speed_percent);
  const outputDuration = formatDerivationTimestamp(
    output_duration_ms,
    output_duration_ms % 100 !== 0,
  );
  const sourceDuration = formatDerivationTimestamp(
    source_duration_ms,
    source_duration_ms % 100 !== 0,
  );
  const outputSize = formatDimensions(output_width, output_height);
  let audioTrack = messages.viewerDerivationAudioNone();
  if (has_audio) {
    audioTrack = messages.viewerDerivationAudioSynced();
  } else if (audio_mode === "mute") {
    audioTrack = messages.viewerDerivationAudioMuted();
  }
  return {
    ok: true,
    rows: [
      {
        key: "playback_mode",
        label: messages.viewerDerivationParamPlaybackMode(),
        value: modeText,
        rawValue: modeText,
      },
      {
        key: "speed",
        label: messages.viewerDerivationParamSpeed(),
        value: speedText,
        rawValue: speedText,
      },
      {
        key: "output_duration",
        label: messages.viewerDerivationParamOutputDuration(),
        value: outputDuration,
        rawValue: outputDuration,
      },
      {
        key: "source_duration",
        label: messages.viewerDerivationParamSourceDuration(),
        value: sourceDuration,
        rawValue: sourceDuration,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "audio_track",
        label: messages.viewerDerivationParamAudioTrack(),
        value: audioTrack,
        rawValue: audioTrack,
      },
    ],
  };
}

function isVideoMuxMode(value: unknown): value is VideoMuxAudioMode {
  return value === "replace" || value === "mix";
}

function isVideoMuxDurationPolicy(value: unknown): value is VideoMuxDurationPolicy {
  return value === "match_video" || value === "loop_audio" || value === "shortest";
}

function isVolumePercent(value: unknown): value is number {
  return isFiniteInteger(value) && value >= 0 && value <= 100;
}

function derivationMuxModeLabel(mode: VideoMuxAudioMode, messages: ViewerMessages): string {
  return mode === "mix"
    ? messages.viewerDerivationMuxModeMix()
    : messages.viewerDerivationMuxModeReplace();
}

function derivationDurationPolicyLabel(
  policy: VideoMuxDurationPolicy,
  messages: ViewerMessages,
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

export function resolveVideoMuxAudioParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    mode,
    original_volume_pct,
    audio_volume_pct,
    audio_offset_ms,
    duration_policy,
    source_video_has_audio,
    source_video_duration_ms,
    source_audio_duration_ms,
    output_duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
  } = parsed.value;
  if (
    !isVideoMuxMode(mode) ||
    !isVideoMuxDurationPolicy(duration_policy) ||
    !isVolumePercent(original_volume_pct) ||
    !isVolumePercent(audio_volume_pct) ||
    typeof source_video_has_audio !== "boolean" ||
    !isPositiveInteger(source_video_duration_ms) ||
    source_video_duration_ms < MIN_VIDEO_MUX_DURATION_MS ||
    !isPositiveInteger(source_audio_duration_ms) ||
    !isFiniteInteger(audio_offset_ms) ||
    audio_offset_ms < 0 ||
    audio_offset_ms >
      source_video_duration_ms - Math.min(MIN_VIDEO_MUX_DURATION_MS, source_audio_duration_ms) ||
    !isPositiveInteger(output_duration_ms) ||
    output_duration_ms < MIN_VIDEO_MUX_DURATION_MS ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  if (mode === "replace" && audio_volume_pct < 1) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  if (mode === "mix" && (!source_video_has_audio || original_volume_pct + audio_volume_pct < 1)) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }

  const muxModeText = derivationMuxModeLabel(mode, messages);
  const rows: ViewerParameterRow[] = [
    {
      key: "mux_mode",
      label: messages.viewerDerivationParamMuxMode(),
      value: muxModeText,
      rawValue: muxModeText,
    },
  ];
  if (mode === "mix") {
    const origVolumeText = formatPercent(original_volume_pct / 100, { maximumFractionDigits: 0 });
    rows.push({
      key: "original_volume",
      label: messages.viewerDerivationParamOriginalVolume(),
      value: origVolumeText,
      rawValue: origVolumeText,
    });
  }
  const newVolumeText = formatPercent(audio_volume_pct / 100, { maximumFractionDigits: 0 });
  const offsetText = formatDerivationTimestamp(audio_offset_ms, audio_offset_ms % 100 !== 0);
  const policyText = derivationDurationPolicyLabel(duration_policy, messages);
  const outputDurationText = formatDerivationTimestamp(
    output_duration_ms,
    output_duration_ms % 100 !== 0,
  );
  const outputSizeText = formatDimensions(output_width, output_height);
  rows.push(
    {
      key: "audio_volume",
      label: messages.viewerDerivationParamNewAudioVolume(),
      value: newVolumeText,
      rawValue: newVolumeText,
    },
    {
      key: "audio_offset",
      label: messages.viewerDerivationParamAudioOffset(),
      value: offsetText,
      rawValue: offsetText,
    },
    {
      key: "duration_policy",
      label: messages.viewerDerivationParamDurationPolicy(),
      value: policyText,
      rawValue: policyText,
    },
    {
      key: "output_duration",
      label: messages.viewerDerivationParamOutputDuration(),
      value: outputDurationText,
      rawValue: outputDurationText,
    },
    {
      key: "output_size",
      label: messages.viewerDerivationParamOutputSize(),
      value: outputSizeText,
      rawValue: outputSizeText,
    },
  );
  return { ok: true, rows };
}

export function resolveVideoOverlayTextParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    item_count,
    font_families,
    preview_text,
    source_duration_ms,
    output_duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
    has_audio,
  } = parsed.value;
  if (
    !isPositiveInteger(item_count) ||
    item_count > MAX_VIDEO_OVERLAY_TEXT_ITEMS ||
    !Array.isArray(font_families) ||
    font_families.length === 0 ||
    font_families.length > item_count ||
    !font_families.every((family) => typeof family === "string" && family.trim() !== "") ||
    typeof preview_text !== "string" ||
    preview_text.trim() === "" ||
    !isPositiveInteger(source_duration_ms) ||
    source_duration_ms < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS ||
    !isPositiveInteger(output_duration_ms) ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height) ||
    typeof has_audio !== "boolean"
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const itemCountText = formatNumber(item_count, { useGrouping: false });
  const fontsText = formatList(font_families);
  const outputDurationText = formatDerivationTimestamp(
    output_duration_ms,
    output_duration_ms % 100 !== 0,
  );
  const outputSizeText = formatDimensions(output_width, output_height);
  const audioTrackText = has_audio
    ? messages.viewerDerivationAudioKept()
    : messages.viewerDerivationAudioNone();
  return {
    ok: true,
    rows: [
      {
        key: "item_count",
        label: messages.viewerDerivationParamTextItemCount(),
        value: itemCountText,
        rawValue: itemCountText,
      },
      {
        key: "font_families",
        label: messages.viewerDerivationParamFontsUsed(),
        value: fontsText,
        rawValue: fontsText,
      },
      {
        key: "preview_text",
        label: messages.viewerDerivationParamPreviewText(),
        value: preview_text,
        rawValue: preview_text,
      },
      {
        key: "output_duration",
        label: messages.viewerDerivationParamOutputDuration(),
        value: outputDurationText,
        rawValue: outputDurationText,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSizeText,
        rawValue: outputSizeText,
      },
      {
        key: "audio_track",
        label: messages.viewerDerivationParamAudioTrack(),
        value: audioTrackText,
        rawValue: audioTrackText,
      },
    ],
  };
}

function formatWatermarkPositionText(posXPermille: number, posYPermille: number): string {
  const xText = formatPermilleAsPercent(posXPermille);
  const yText = formatPermilleAsPercent(posYPermille);
  const preset = findMatchingWatermarkPreset(posXPermille, posYPermille);
  if (!preset) {
    return `X ${xText}%, Y ${yText}%`;
  }
  const coords = `${xText}%, ${yText}%`;
  const label = watermarkPresetLabel(preset);
  if (activeLocale().toLowerCase().startsWith("zh")) {
    return `${label}（${coords}）`;
  }
  return `${label} (${coords})`;
}

export function resolveVideoOverlayWatermarkParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    scale_pct,
    opacity_pct,
    position_x_permille,
    position_y_permille,
    source_duration_ms,
    output_duration_ms,
    source_width,
    source_height,
    output_width,
    output_height,
    watermark_width,
    watermark_height,
    rendered_width,
    rendered_height,
    offset_x,
    offset_y,
    has_audio,
  } = parsed.value;
  if (
    !isFiniteInteger(scale_pct) ||
    scale_pct < WATERMARK_SCALE_MIN ||
    scale_pct > WATERMARK_SCALE_MAX ||
    !isFiniteInteger(opacity_pct) ||
    opacity_pct < WATERMARK_OPACITY_MIN ||
    opacity_pct > WATERMARK_OPACITY_MAX ||
    !isFiniteInteger(position_x_permille) ||
    position_x_permille < WATERMARK_PERMILLE_MIN ||
    position_x_permille > WATERMARK_PERMILLE_MAX ||
    !isFiniteInteger(position_y_permille) ||
    position_y_permille < WATERMARK_PERMILLE_MIN ||
    position_y_permille > WATERMARK_PERMILLE_MAX ||
    !isPositiveInteger(source_duration_ms) ||
    source_duration_ms < MIN_VIDEO_WATERMARK_DURATION_MS ||
    !isPositiveInteger(output_duration_ms) ||
    output_duration_ms < MIN_VIDEO_WATERMARK_DURATION_MS ||
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(output_width) ||
    !isPositiveInteger(output_height) ||
    !isPositiveInteger(watermark_width) ||
    !isPositiveInteger(watermark_height) ||
    !isPositiveInteger(rendered_width) ||
    !isPositiveInteger(rendered_height) ||
    !isFiniteInteger(offset_x) ||
    offset_x < 0 ||
    !isFiniteInteger(offset_y) ||
    offset_y < 0 ||
    rendered_width > output_width ||
    rendered_height > output_height ||
    offset_x + rendered_width > output_width ||
    offset_y + rendered_height > output_height ||
    typeof has_audio !== "boolean"
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }

  const positionText = formatWatermarkPositionText(position_x_permille, position_y_permille);
  const scaleText = formatPercent(scale_pct / 100, { maximumFractionDigits: 0 });
  const opacityText = formatPercent(opacity_pct / 100, { maximumFractionDigits: 0 });
  const outputDurationText = formatDerivationTimestamp(
    output_duration_ms,
    output_duration_ms % 100 !== 0,
  );
  const outputSizeText = formatDimensions(output_width, output_height);
  const audioTrackText = has_audio
    ? messages.viewerDerivationAudioKept()
    : messages.viewerDerivationAudioNone();

  return {
    ok: true,
    rows: [
      {
        key: "position",
        label: messages.viewerDerivationParamWatermarkPosition(),
        value: positionText,
        rawValue: positionText,
      },
      {
        key: "scale",
        label: messages.viewerDerivationParamWatermarkScale(),
        value: scaleText,
        rawValue: scaleText,
      },
      {
        key: "opacity",
        label: messages.viewerDerivationParamWatermarkOpacity(),
        value: opacityText,
        rawValue: opacityText,
      },
      {
        key: "output_duration",
        label: messages.viewerDerivationParamOutputDuration(),
        value: outputDurationText,
        rawValue: outputDurationText,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSizeText,
        rawValue: outputSizeText,
      },
      {
        key: "audio_track",
        label: messages.viewerDerivationParamAudioTrack(),
        value: audioTrackText,
        rawValue: audioTrackText,
      },
    ],
  };
}
