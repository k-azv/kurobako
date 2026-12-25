import type { MediaPreview } from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";

export type VideoSpeedMode = "normal" | "reverse" | "ping_pong";
export type VideoSpeedAudioMode = "sync" | "mute";

export const VIDEO_SPEED_MIN_PERCENT = 25;
export const VIDEO_SPEED_MAX_PERCENT = 400;
export const VIDEO_SPEED_DEFAULT_PERCENT = 100;
export const VIDEO_SPEED_SLIDER_STEP_PERCENT = 5;
export const VIDEO_SPEED_PRESET_PERCENTS = [25, 50, 75, 100, 150, 200, 400] as const;
export const VIDEO_SPEED_MAX_REVERSE_DURATION_MS = 60_000;
export const VIDEO_SPEED_MIN_OUTPUT_DURATION_MS = 100;
export const VIDEO_SPEED_NOTICE_DURATION_MS = 4000;

export interface VideoSpeedTarget {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly media: MediaPreview;
}

export interface VideoSpeedCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly mode: VideoSpeedMode;
  readonly speedPercent: number;
  readonly audioMode: VideoSpeedAudioMode;
}

export function isVideoSpeedMode(value: unknown): value is VideoSpeedMode {
  return value === "normal" || value === "reverse" || value === "ping_pong";
}

export function isVideoSpeedAudioMode(value: unknown): value is VideoSpeedAudioMode {
  return value === "sync" || value === "mute";
}

export function canSpeedVideoSource(input: {
  kind?: string | null;
  nodeID?: string | null;
  assetID?: string | null;
  mediaURL?: string | null;
}): boolean {
  return (
    input.kind === "video" &&
    Boolean(input.nodeID) &&
    Boolean(input.assetID) &&
    Boolean(input.mediaURL)
  );
}

export function formatSpeedMultiplier(speedPercent: number): string {
  if (!Number.isFinite(speedPercent) || speedPercent <= 0) return "";
  const whole = Math.floor(speedPercent / 100);
  const remainder = Math.round(speedPercent) % 100;
  if (remainder === 0) return `${whole}×`;
  const frac = String(remainder).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${frac}×`;
}

export function formatVideoSpeedQueuedNotice(name: string): string {
  return activeMessages().canvasVideoSpeedQueued(name);
}

export function formatVideoSpeedError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().videoSpeedSubmitFailed());
}
