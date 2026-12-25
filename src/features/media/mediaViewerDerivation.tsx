import type {
  AssetDerivation,
  AssetMetadata,
  MediaPreview,
  VideoMuxAudioMode,
  VideoMuxDurationPolicy,
} from "@/api/client";
import { CircleSlash2, FileText } from "@/components/ui/icons";
import { MIN_AUDIO_FADE_DURATION_MS } from "@/components/shared/audioFade";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type { VideoExtractFrameMode } from "@/components/shared/videoFrameExtract";
import {
  VIDEO_SPEED_MAX_PERCENT,
  VIDEO_SPEED_MIN_PERCENT,
  formatSpeedMultiplier,
  isVideoSpeedAudioMode,
  isVideoSpeedMode,
  type VideoSpeedMode,
} from "@/components/shared/videoSpeed";
import { MIN_VIDEO_MUX_DURATION_MS } from "@/components/shared/videoMux";
import { MIN_VIDEO_TRIM_DURATION_MS } from "@/components/shared/videoTrim";
import { derivationInputRoleLabel } from "@/lib/catalogLabels";
import {
  formatDimensions,
  formatDuration,
  formatFrameTimestampMillis,
  formatFrameTimestampTenths,
  formatList,
  formatNumber,
  formatPercent,
} from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import { IMAGE_ANNOTATE_TOOLS, type ImageAnnotateTool } from "@/lib/imageAnnotate";
import {
  IMAGE_ANGLE_AZIMUTH_MAX,
  IMAGE_ANGLE_AZIMUTH_MIN,
  IMAGE_ANGLE_DISTANCES,
  IMAGE_ANGLE_ELEVATION_MAX,
  IMAGE_ANGLE_ELEVATION_MIN,
  imageAngleAzimuthLabel,
  imageAngleDistanceLabel,
  imageAngleElevationLabel,
  type ImageAngleDistance,
} from "@/lib/imageAngle";
import { formatInpaintModelLabel } from "@/lib/imageInpaint";
import { cn } from "@/lib/utils";

type ViewerMessages = ReturnType<typeof activeMessages>;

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

export function isDerivationSourceInfoMode(
  media: Pick<MediaPreview, "has_metadata" | "has_derivation"> | undefined,
  metadata: AssetMetadata | null,
  derivation: AssetDerivation | null,
): boolean {
  return (
    !metadata && (Boolean(derivation) || (!media?.has_metadata && Boolean(media?.has_derivation)))
  );
}

export interface MediaSourceInputRow {
  readonly slot_index: number;
  readonly role: string;
  readonly kind: string;
  readonly name: string;
  readonly input_asset_id: string;
  readonly removed: boolean;
}

export function renderSourceInputRows(
  inputs: readonly MediaSourceInputRow[],
  previews: Record<string, MediaPreview>,
  highlightedSlotIndex: number | null,
  emptyMessage: string,
  describe: (input: MediaSourceInputRow) => { displayName: string; slotMeta: string },
): React.JSX.Element {
  const messages = activeMessages();
  const rowBase =
    "flex min-w-0 items-center gap-2.5 rounded-xs px-1.5 py-1.5 transition-[background-color,box-shadow] duration-150 ease-optical";
  const visualBase =
    "grid size-8 flex-none place-items-center overflow-hidden rounded-xs bg-sunken text-ink-secondary";

  return inputs.length ? (
    <div className="grid gap-1">
      {inputs.map((input, index) => {
        const highlighted = highlightedSlotIndex === input.slot_index;
        const { displayName, slotMeta } = describe(input);
        let visual = <CircleSlash2 size={15} />;
        if (!input.removed) {
          visual =
            input.kind === "text" ? (
              <FileText size={15} />
            ) : (
              <MediaAssetVisual
                kind={input.kind}
                media={previews[input.input_asset_id]}
                name={input.name}
                mode={input.kind === "audio" ? "icon" : "thumbnail"}
              />
            );
        }
        return (
          <div
            key={input.slot_index}
            className={cn(
              rowBase,
              index > 0 && "border-t border-border-subtle/60",
              input.removed && "bg-status-failed-soft/55 text-status-failed",
              highlighted &&
                (input.removed
                  ? "bg-status-failed-soft ring-1 ring-inset ring-status-failed/45"
                  : "bg-interactive-hover ring-1 ring-inset ring-border-emphasis"),
            )}
            data-testid={`metadata-input-${input.removed ? "removed-" : ""}${input.slot_index}`}
            data-highlighted={highlighted ? "true" : undefined}
          >
            <span
              className={cn(
                visualBase,
                input.removed && "bg-status-failed-soft text-status-failed",
              )}
            >
              {visual}
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="flex min-w-0 items-center justify-between gap-2">
                <strong
                  className={cn(
                    "min-w-0 flex-1 truncate text-[11px] font-semibold",
                    input.removed
                      ? "text-status-failed line-through decoration-status-failed/50"
                      : "text-ink-primary",
                  )}
                  title={displayName}
                >
                  {displayName}
                </strong>
                {input.removed ? (
                  <em className="shrink-0 rounded-xs bg-status-failed-soft px-1.5 py-0.5 text-[11px] leading-[1.2] font-medium whitespace-nowrap text-status-failed not-italic">
                    {messages.viewerMetaInputRemovedBadge()}
                  </em>
                ) : null}
              </span>
              <small
                className={cn(
                  "truncate font-mono text-[11px]",
                  input.removed ? "text-status-failed-muted" : "text-ink-muted",
                )}
                title={slotMeta}
              >
                {slotMeta}
              </small>
            </span>
          </div>
        );
      })}
    </div>
  ) : (
    <p className="m-0 text-[11px] text-ink-muted select-text">{emptyMessage}</p>
  );
}

function derivationOperationLabel(operation: string, messages: ViewerMessages): string {
  switch (operation) {
    case "image_crop":
      return messages.viewerDerivationOpImageCrop();
    case "image_annotate":
      return messages.viewerDerivationOpImageAnnotate();
    case "image_inpaint":
      return messages.viewerDerivationOpImageInpaint();
    case "image_angle":
      return messages.viewerDerivationOpImageAngle();
    case "video_extract_frame":
      return messages.viewerDerivationOpVideoExtractFrame();
    case "video_trim":
      return messages.viewerDerivationOpVideoTrim();
    case "video_speed":
      return messages.viewerDerivationOpVideoSpeed();
    case "audio_fade":
      return messages.viewerDerivationOpAudioFade();
    case "video_mux_audio":
      return messages.viewerDerivationOpVideoMuxAudio();
    default:
      return operation;
  }
}

function derivationParamsSectionLabel(operation: string, messages: ViewerMessages): string {
  switch (operation) {
    case "image_crop":
      return messages.viewerDerivationSectionParams();
    case "image_annotate":
      return messages.viewerDerivationSectionAnnotateParams();
    case "image_inpaint":
      return messages.viewerDerivationSectionInpaintParams();
    case "image_angle":
      return messages.viewerDerivationSectionAngleParams();
    case "video_extract_frame":
      return messages.viewerDerivationSectionVideoExtractFrameParams();
    case "video_trim":
      return messages.viewerDerivationSectionVideoTrimParams();
    case "video_speed":
      return messages.viewerDerivationSectionVideoSpeedParams();
    case "audio_fade":
      return messages.viewerDerivationSectionAudioFadeParams();
    case "video_mux_audio":
      return messages.viewerDerivationSectionVideoMuxAudioParams();
    default:
      return messages.viewerDerivationSectionGenericParams();
  }
}

function derivationToolLabel(tool: ImageAnnotateTool, messages: ViewerMessages): string {
  switch (tool) {
    case "brush":
      return messages.viewerDerivationToolBrush();
    case "arrow":
      return messages.viewerDerivationToolArrow();
    case "rect":
      return messages.viewerDerivationToolRect();
    case "ellipse":
      return messages.viewerDerivationToolEllipse();
    case "text":
      return messages.viewerDerivationToolText();
  }
}

const IMAGE_ANNOTATE_TOOL_SET: ReadonlySet<string> = new Set(IMAGE_ANNOTATE_TOOLS);

function isImageAnnotateTool(value: unknown): value is ImageAnnotateTool {
  return typeof value === "string" && IMAGE_ANNOTATE_TOOL_SET.has(value);
}

const IMAGE_ANGLE_DISTANCE_SET: ReadonlySet<string> = new Set(IMAGE_ANGLE_DISTANCES);
const IMAGE_ANGLE_RESOLUTIONS: ReadonlySet<string> = new Set(["1K", "2K", "4K"]);

function isImageAngleDistance(value: unknown): value is ImageAngleDistance {
  return typeof value === "string" && IMAGE_ANGLE_DISTANCE_SET.has(value);
}

function derivationAspectLabel(aspectRatio: string, messages: ViewerMessages): string {
  switch (aspectRatio) {
    case "free":
      return messages.viewerDerivationAspectFree();
    case "original":
      return messages.viewerDerivationAspectOriginal();
    default:
      return aspectRatio;
  }
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

type ParsedDerivationParams =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function parseDerivationParamsObject(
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

function resolveImageCropParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    x: cropX,
    y: cropY,
    width,
    height,
    source_width,
    source_height,
    aspect_ratio,
  } = parsed.value;
  if (
    !isFiniteInteger(cropX) ||
    !isFiniteInteger(cropY) ||
    !isFiniteInteger(width) ||
    !isFiniteInteger(height) ||
    !isFiniteInteger(source_width) ||
    !isFiniteInteger(source_height) ||
    typeof aspect_ratio !== "string"
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const region = `X ${formatNumber(cropX, { useGrouping: false })}, Y ${formatNumber(cropY, { useGrouping: false })}`;
  const outputSize = formatDimensions(width, height);
  const sourceSize = formatDimensions(source_width, source_height);
  const aspectLabel = derivationAspectLabel(aspect_ratio, messages);
  return {
    ok: true,
    rows: [
      {
        key: "region",
        label: messages.viewerDerivationParamRegion(),
        value: region,
        rawValue: region,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "source_size",
        label: messages.viewerDerivationParamSourceSize(),
        value: sourceSize,
        rawValue: sourceSize,
      },
      {
        key: "aspect_ratio",
        label: messages.viewerDerivationParamAspectRatio(),
        value: aspectLabel,
        rawValue: aspectLabel,
      },
    ],
  };
}

function isPositiveInteger(value: unknown): value is number {
  return isFiniteInteger(value) && value > 0;
}

function resolveAngleOutputDimension(
  preferred: number | undefined,
  fallback: unknown,
): number | null {
  if (isPositiveInteger(preferred)) return preferred;
  if (isPositiveInteger(fallback)) return fallback;
  return null;
}

function resolveImageAnnotateParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const { source_width, source_height, annotation_count, tools_used } = parsed.value;
  if (
    !isPositiveInteger(source_width) ||
    !isPositiveInteger(source_height) ||
    !isPositiveInteger(annotation_count) ||
    !Array.isArray(tools_used) ||
    tools_used.length === 0 ||
    !tools_used.every(isImageAnnotateTool)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const outputSize = formatDimensions(source_width, source_height);
  const countText = formatNumber(annotation_count, { useGrouping: false });
  const toolsText = formatList(tools_used.map((tool) => derivationToolLabel(tool, messages)));
  return {
    ok: true,
    rows: [
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "annotation_count",
        label: messages.viewerDerivationParamAnnotationCount(),
        value: countText,
        rawValue: countText,
      },
      {
        key: "tools_used",
        label: messages.viewerDerivationParamToolsUsed(),
        value: toolsText,
        rawValue: toolsText,
      },
    ],
  };
}

function resolveImageAngleParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
  outputSize?: { readonly width?: number; readonly height?: number },
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    azimuth,
    elevation,
    distance,
    extra_prompt,
    provider_name,
    model_id,
    model_display_name,
    resolution,
    source_width,
    source_height,
  } = parsed.value;
  if (
    !isFiniteInteger(azimuth) ||
    azimuth < IMAGE_ANGLE_AZIMUTH_MIN ||
    azimuth > IMAGE_ANGLE_AZIMUTH_MAX ||
    !isFiniteInteger(elevation) ||
    elevation < IMAGE_ANGLE_ELEVATION_MIN ||
    elevation > IMAGE_ANGLE_ELEVATION_MAX ||
    !isImageAngleDistance(distance) ||
    typeof extra_prompt !== "string" ||
    typeof provider_name !== "string" ||
    provider_name.trim() === "" ||
    typeof model_id !== "string" ||
    model_id.trim() === "" ||
    (model_display_name !== undefined && typeof model_display_name !== "string") ||
    typeof resolution !== "string" ||
    !IMAGE_ANGLE_RESOLUTIONS.has(resolution)
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const outputWidth = resolveAngleOutputDimension(outputSize?.width, source_width);
  const outputHeight = resolveAngleOutputDimension(outputSize?.height, source_height);
  const outputSizeText =
    outputWidth !== null && outputHeight !== null
      ? formatDimensions(outputWidth, outputHeight)
      : messages.sharedConfigUnrecorded();
  const modelDisplayName =
    typeof model_display_name === "string" && model_display_name.trim() !== ""
      ? model_display_name.trim()
      : model_id;
  const modelText = `${modelDisplayName} · ${provider_name}`;
  const azimuthText = imageAngleAzimuthLabel(azimuth, messages);
  const elevationText = imageAngleElevationLabel(elevation, messages);
  const distanceText = imageAngleDistanceLabel(distance, messages);
  const resolutionText = resolution;
  const rows: ViewerParameterRow[] = [
    {
      key: "azimuth",
      label: messages.viewerDerivationParamAzimuth(),
      value: azimuthText,
      rawValue: azimuthText,
    },
    {
      key: "elevation",
      label: messages.viewerDerivationParamElevation(),
      value: elevationText,
      rawValue: elevationText,
    },
    {
      key: "distance",
      label: messages.viewerDerivationParamDistance(),
      value: distanceText,
      rawValue: distanceText,
    },
    {
      key: "model",
      label: messages.viewerDerivationParamModel(),
      value: modelText,
      rawValue: modelText,
    },
    {
      key: "output_size",
      label: messages.viewerDerivationParamOutputSize(),
      value: outputSizeText,
      rawValue: outputSizeText,
    },
    {
      key: "resolution",
      label: messages.viewerDerivationParamResolution(),
      value: resolutionText,
      rawValue: resolutionText,
    },
  ];
  const extraPrompt = extra_prompt.trim() !== "" ? extra_prompt : undefined;
  return extraPrompt ? { ok: true, rows, extraPrompt } : { ok: true, rows };
}

function resolveImageInpaintParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  const parsed = parseDerivationParamsObject(paramsJSON, messages);
  if (!parsed.ok) return parsed;
  const {
    prompt,
    provider_name,
    model_id,
    model_display_name,
    source_width,
    source_height,
    mask_bounds,
    mask_coverage,
  } = parsed.value;
  if (
    typeof prompt !== "string" ||
    !prompt.trim() ||
    typeof model_id !== "string" ||
    !isFiniteInteger(source_width) ||
    source_width < 1 ||
    !isFiniteInteger(source_height) ||
    source_height < 1 ||
    !mask_bounds ||
    typeof mask_bounds !== "object" ||
    Array.isArray(mask_bounds) ||
    typeof mask_coverage !== "number" ||
    !Number.isFinite(mask_coverage) ||
    mask_coverage <= 0 ||
    mask_coverage > 1
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const {
    x: maskX,
    y: maskY,
    width: maskWidth,
    height: maskHeight,
  } = mask_bounds as Record<string, unknown>;
  if (
    !isFiniteInteger(maskX) ||
    maskX < 0 ||
    !isFiniteInteger(maskY) ||
    maskY < 0 ||
    !isFiniteInteger(maskWidth) ||
    maskWidth < 1 ||
    !isFiniteInteger(maskHeight) ||
    maskHeight < 1
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const modelText = formatInpaintModelLabel(model_display_name, model_id, provider_name);
  const outputSize = formatDimensions(source_width, source_height);
  const maskRegion = `X ${formatNumber(maskX, { useGrouping: false })}, Y ${formatNumber(maskY, { useGrouping: false })} · ${formatDimensions(maskWidth, maskHeight)}`;
  const coverageText = formatPercent(mask_coverage, {
    maximumFractionDigits: mask_coverage < 0.01 ? 2 : 1,
  });
  return {
    ok: true,
    prompt,
    sectionTitle: messages.viewerDerivationSectionInpaintParams(),
    rows: [
      {
        key: "model",
        label: messages.viewerDerivationParamModel(),
        value: modelText,
        rawValue: modelText,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "mask_bounds",
        label: messages.viewerDerivationParamInpaintRegion(),
        value: maskRegion,
        rawValue: maskRegion,
      },
      {
        key: "mask_coverage",
        label: messages.viewerDerivationParamMaskCoverage(),
        value: coverageText,
        rawValue: coverageText,
      },
    ],
  };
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

function resolveVideoExtractFrameParameterRows(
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

function resolveAudioFadeParameterRows(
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

function resolveVideoTrimParameterRows(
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

function resolveVideoSpeedParameterRows(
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

function resolveVideoMuxAudioParameterRows(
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

export function resolveDerivationParameterRows(
  derivation: AssetDerivation,
  messages: ViewerMessages,
  outputSize?: { readonly width?: number; readonly height?: number },
): ViewerParametersResult {
  switch (derivation.operation) {
    case "image_crop":
      return resolveImageCropParameterRows(derivation.params_json, messages);
    case "image_annotate":
      return resolveImageAnnotateParameterRows(derivation.params_json, messages);
    case "image_inpaint":
      return resolveImageInpaintParameterRows(derivation.params_json, messages);
    case "image_angle":
      return resolveImageAngleParameterRows(derivation.params_json, messages, outputSize);
    case "video_extract_frame":
      return resolveVideoExtractFrameParameterRows(derivation.params_json, messages);
    case "video_trim":
      return resolveVideoTrimParameterRows(derivation.params_json, messages);
    case "video_speed":
      return resolveVideoSpeedParameterRows(derivation.params_json, messages);
    case "audio_fade":
      return resolveAudioFadeParameterRows(derivation.params_json, messages);
    case "video_mux_audio":
      return resolveVideoMuxAudioParameterRows(derivation.params_json, messages);
    default:
      return { ok: true, rows: [] };
  }
}

export interface DerivationSourceContentProps {
  derivation: AssetDerivation;
  previews: Record<string, MediaPreview>;
  parameters: ViewerParametersResult;
  renderTable: (rows: ViewerParameterRow[], caption?: string) => React.JSX.Element;
}

export function DerivationSourceContent({
  derivation,
  previews,
  parameters,
  renderTable,
}: DerivationSourceContentProps): React.JSX.Element {
  const { messages } = useLocale();
  const paramsHeading =
    parameters.ok && parameters.sectionTitle
      ? parameters.sectionTitle
      : derivationParamsSectionLabel(derivation.operation, messages);
  return (
    <>
      <div className="grid gap-2.5">
        <div className="grid min-w-0 gap-0.5" data-testid="viewer-derivation-operation">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
            {messages.viewerDerivationSectionOperation()}
          </span>
          <strong className="text-xs leading-[1.4] font-semibold text-ink-primary [overflow-wrap:anywhere]">
            {derivationOperationLabel(derivation.operation, messages)}
          </strong>
        </div>
      </div>
      {parameters.ok && parameters.prompt ? (
        <div className="grid gap-1.5 border-t border-border-subtle pt-3">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
            {messages.viewerDerivationSectionInpaintPrompt()}
          </span>
          <p
            className="m-0 max-h-28 overflow-y-auto rounded-xs bg-sunken px-2.5 py-2 text-xs leading-[1.65] whitespace-pre-wrap text-ink-secondary select-text"
            data-testid="viewer-derivation-prompt"
          >
            {parameters.prompt}
          </p>
        </div>
      ) : null}
      <div className="grid gap-1.5 border-t border-border-subtle pt-3">
        <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
          {paramsHeading}
        </span>
        {parameters.ok ? (
          renderTable(parameters.rows, paramsHeading)
        ) : (
          <p
            className="m-0 text-[11px] text-status-failed select-text"
            role="alert"
            data-testid="viewer-params-error"
          >
            {parameters.message}
          </p>
        )}
      </div>
      {parameters.ok && parameters.extraPrompt ? (
        <div className="grid gap-1.5 border-t border-border-subtle pt-3">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
            {messages.viewerDerivationParamExtraPrompt()}
          </span>
          <p
            className="m-0 max-h-40 overflow-y-auto rounded-xs bg-sunken px-2.5 py-2 text-[11px] leading-[1.55] whitespace-pre-wrap text-ink-secondary select-text"
            data-testid="viewer-derivation-extra-prompt"
          >
            {parameters.extraPrompt}
          </p>
        </div>
      ) : null}
      <div className="grid gap-2 border-t border-border-subtle pt-3">
        <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
          {messages.viewerDerivationSectionSources()}
        </span>
        {renderSourceInputRows(
          derivation.inputs,
          previews,
          null,
          messages.viewerDerivationNoSources(),
          (input) => {
            let fallbackName: string;
            switch (input.kind) {
              case "video":
                fallbackName = messages.viewerDerivationSourceVideoFallback();
                break;
              case "audio":
                fallbackName =
                  input.role === "source"
                    ? messages.viewerDerivationSourceAudioFallback()
                    : messages.viewerDerivationAudioAssetFallback();
                break;
              default:
                fallbackName = messages.viewerDerivationSourceFallback();
                break;
            }
            return {
              displayName: input.name || fallbackName,
              slotMeta: derivationInputRoleLabel(input.role, input.kind),
            };
          },
        )}
      </div>
    </>
  );
}
