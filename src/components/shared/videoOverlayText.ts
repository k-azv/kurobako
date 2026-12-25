import type {
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextItem,
  VideoOverlayTextPosition,
  VideoOverlayTextWeight,
} from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canTrimVideoSource, type VideoTrimTarget } from "./videoTrim";

export const MIN_VIDEO_OVERLAY_TEXT_DURATION_MS = 100;
export const MAX_VIDEO_OVERLAY_TEXT_ITEMS = 50;
export const MAX_VIDEO_OVERLAY_TEXT_RUNES = 500;
export const MAX_VIDEO_OVERLAY_TEXT_FONT_RUNES = 200;
export const MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT = 2;
export const MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT = 15;
export const MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT = 20;
export const MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT = 100;
export const VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO = 0.06;
export const VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS = 4000;

export const VIDEO_OVERLAY_TEXT_POSITIONS: readonly VideoOverlayTextPosition[] = [
  "top_left",
  "top_center",
  "top_right",
  "middle_left",
  "middle_center",
  "middle_right",
  "bottom_left",
  "bottom_center",
  "bottom_right",
];

export const VIDEO_OVERLAY_TEXT_COLORS: readonly VideoOverlayTextColor[] = [
  "white",
  "amber",
  "black",
  "red",
  "green",
  "blue",
];

export const VIDEO_OVERLAY_TEXT_WEIGHTS: readonly VideoOverlayTextWeight[] = ["normal", "bold"];

export const VIDEO_OVERLAY_TEXT_BACKDROPS: readonly VideoOverlayTextBackdrop[] = [
  "outline",
  "box",
  "none",
];

export type VideoOverlayTextTarget = VideoTrimTarget;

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
