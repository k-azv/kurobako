import type { VideoMuxAudioMode, VideoMuxDurationPolicy } from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canTrimVideoSource, type VideoTrimTarget } from "./videoTrim";

export const MIN_VIDEO_MUX_DURATION_MS = 100;
export const VIDEO_MUX_NOTICE_DURATION_MS = 4000;

export type VideoMuxTarget = VideoTrimTarget;

export type VideoMuxAudioSource =
  | { readonly kind: "project_asset"; readonly assetID: string }
  | { readonly kind: "library_item"; readonly libraryItemID: string };

export interface VideoMuxCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly audioSource: VideoMuxAudioSource;
  readonly mode: VideoMuxAudioMode;
  readonly originalVolumePct: number;
  readonly audioVolumePct: number;
  readonly audioOffsetMs: number;
  readonly durationPolicy: VideoMuxDurationPolicy;
}

export const canMuxVideoSource = canTrimVideoSource;

export function formatVideoMuxQueuedNotice(name: string): string {
  return activeMessages().canvasVideoMuxQueued(name);
}

export function formatVideoMuxError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().videoMuxSubmitFailed());
}
