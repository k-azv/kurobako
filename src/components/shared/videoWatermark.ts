import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canTrimVideoSource, type VideoTrimTarget } from "./videoTrim";

export const MIN_VIDEO_WATERMARK_DURATION_MS = 100;
export const VIDEO_WATERMARK_NOTICE_DURATION_MS = 4000;

export const WATERMARK_SCALE_MIN = 5;
export const WATERMARK_SCALE_MAX = 100;
export const WATERMARK_SCALE_DEFAULT = 20;

export const WATERMARK_OPACITY_MIN = 10;
export const WATERMARK_OPACITY_MAX = 100;
export const WATERMARK_OPACITY_DEFAULT = 80;

export const WATERMARK_PERMILLE_MIN = 0;
export const WATERMARK_PERMILLE_MAX = 1000;
export const WATERMARK_DEFAULT_POS_X_PERMILLE = 960;
export const WATERMARK_DEFAULT_POS_Y_PERMILLE = 960;

export const WATERMARK_PRESET_STOPS = [40, 500, 960] as const;

export type WatermarkPresetKey =
  | "top_left"
  | "top_center"
  | "top_right"
  | "middle_left"
  | "center"
  | "middle_right"
  | "bottom_left"
  | "bottom_center"
  | "bottom_right";

export interface WatermarkPreset {
  readonly key: WatermarkPresetKey;
  readonly xPermille: number;
  readonly yPermille: number;
}

const [STOP_MIN, STOP_MID, STOP_MAX] = WATERMARK_PRESET_STOPS;

export const WATERMARK_PRESETS: readonly WatermarkPreset[] = [
  { key: "top_left", xPermille: STOP_MIN, yPermille: STOP_MIN },
  { key: "top_center", xPermille: STOP_MID, yPermille: STOP_MIN },
  { key: "top_right", xPermille: STOP_MAX, yPermille: STOP_MIN },
  { key: "middle_left", xPermille: STOP_MIN, yPermille: STOP_MID },
  { key: "center", xPermille: STOP_MID, yPermille: STOP_MID },
  { key: "middle_right", xPermille: STOP_MAX, yPermille: STOP_MID },
  { key: "bottom_left", xPermille: STOP_MIN, yPermille: STOP_MAX },
  { key: "bottom_center", xPermille: STOP_MID, yPermille: STOP_MAX },
  { key: "bottom_right", xPermille: STOP_MAX, yPermille: STOP_MAX },
];

const ALLOWED_WATERMARK_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
]);

export type VideoWatermarkTarget = VideoTrimTarget;

export type VideoWatermarkImageSource =
  | { readonly kind: "project_asset"; readonly assetID: string }
  | { readonly kind: "library_item"; readonly libraryItemID: string };

export interface VideoWatermarkCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly imageSource: VideoWatermarkImageSource;
  readonly scalePct: number;
  readonly opacityPct: number;
  readonly positionXPermille: number;
  readonly positionYPermille: number;
}

export const canWatermarkVideoSource = canTrimVideoSource;

export function isAllowedWatermarkMime(mime: string | null | undefined): boolean {
  if (!mime) return false;
  return ALLOWED_WATERMARK_MIMES.has(mime.trim().toLowerCase());
}

export function findMatchingWatermarkPreset(
  posXPermille: number,
  posYPermille: number,
): WatermarkPresetKey | null {
  const hit = WATERMARK_PRESETS.find(
    (preset) => preset.xPermille === posXPermille && preset.yPermille === posYPermille,
  );
  return hit?.key ?? null;
}

export function watermarkPresetLabel(key: WatermarkPresetKey): string {
  const messages = activeMessages();
  switch (key) {
    case "top_left":
      return messages.videoWatermarkPresetTopLeft();
    case "top_center":
      return messages.videoWatermarkPresetTopCenter();
    case "top_right":
      return messages.videoWatermarkPresetTopRight();
    case "middle_left":
      return messages.videoWatermarkPresetMiddleLeft();
    case "center":
      return messages.videoWatermarkPresetCenter();
    case "middle_right":
      return messages.videoWatermarkPresetMiddleRight();
    case "bottom_left":
      return messages.videoWatermarkPresetBottomLeft();
    case "bottom_center":
      return messages.videoWatermarkPresetBottomCenter();
    case "bottom_right":
      return messages.videoWatermarkPresetBottomRight();
  }
}

export function formatPermilleAsPercent(permille: number): string {
  const value = permille / 10;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatVideoWatermarkQueuedNotice(name: string): string {
  return activeMessages().canvasVideoWatermarkQueued(name);
}

export function formatVideoWatermarkError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().videoWatermarkSubmitFailed());
}
