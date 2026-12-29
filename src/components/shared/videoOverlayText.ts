import type {
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextItem,
  VideoOverlayTextWeight,
} from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canTrimVideoSource } from "./videoTrim";

export const MIN_VIDEO_OVERLAY_TEXT_DURATION_MS = 100;
export const MAX_VIDEO_OVERLAY_TEXT_ITEMS = 50;
export const MAX_VIDEO_OVERLAY_TEXT_RUNES = 500;
export const MAX_VIDEO_OVERLAY_TEXT_FONT_RUNES = 200;
export const MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT = 2;
export const MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT = 15;
export const MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT = 20;
export const MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT = 100;
export const VIDEO_OVERLAY_TEXT_MIN_PERMILLE = 0;
export const VIDEO_OVERLAY_TEXT_MAX_PERMILLE = 1000;
export const VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO = 0.06;
export const VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS = 4000;

export type VideoOverlayTextPositionPresetID =
  | "top_left"
  | "top_center"
  | "top_right"
  | "middle_left"
  | "middle_center"
  | "middle_right"
  | "bottom_left"
  | "bottom_center"
  | "bottom_right";

export interface VideoOverlayTextPositionPreset {
  readonly id: VideoOverlayTextPositionPresetID;
  readonly xPermille: number;
  readonly yPermille: number;
}

export const VIDEO_OVERLAY_TEXT_TITLE_DEFAULT_COORDS = {
  xPermille: 500,
  yPermille: 180,
} as const;

export const VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS = {
  xPermille: 500,
  yPermille: 840,
} as const;

export const VIDEO_OVERLAY_TEXT_POSITION_PRESETS: readonly VideoOverlayTextPositionPreset[] = [
  { id: "top_left", xPermille: 160, yPermille: 160 },
  { id: "top_center", xPermille: 500, yPermille: 160 },
  { id: "top_right", xPermille: 840, yPermille: 160 },
  { id: "middle_left", xPermille: 160, yPermille: 500 },
  { id: "middle_center", xPermille: 500, yPermille: 500 },
  { id: "middle_right", xPermille: 840, yPermille: 500 },
  { id: "bottom_left", xPermille: 160, yPermille: 840 },
  { id: "bottom_center", xPermille: 500, yPermille: 840 },
  { id: "bottom_right", xPermille: 840, yPermille: 840 },
];

export const VIDEO_OVERLAY_TEXT_COLORS: readonly VideoOverlayTextColor[] = [
  "red",
  "amber",
  "green",
  "blue",
  "white",
  "black",
];

export const VIDEO_OVERLAY_TEXT_WEIGHTS: readonly VideoOverlayTextWeight[] = ["normal", "bold"];

export const VIDEO_OVERLAY_TEXT_BACKDROPS: readonly VideoOverlayTextBackdrop[] = [
  "outline",
  "box",
  "none",
];

export interface VideoOverlayTextCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly items: readonly VideoOverlayTextItem[];
}

export const canOverlayTextVideoSource = canTrimVideoSource;

export function formatVideoOverlayTextQueuedNotice(name: string): string {
  return activeMessages().canvasVideoOverlayTextQueued(name);
}

export function formatVideoOverlayTextError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().videoOverlayTextSubmitFailed());
}
