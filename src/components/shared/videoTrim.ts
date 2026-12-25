import type { MediaPreview } from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";

export const MIN_VIDEO_TRIM_DURATION_MS = 100;
export const VIDEO_TRIM_NOTICE_DURATION_MS = 4000;

export interface VideoTrimTarget {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly media: MediaPreview;
}

export interface VideoTrimCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly startMs: number;
  readonly endMs: number;
}

export function canTrimVideoSource(input: {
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

export function formatVideoTrimQueuedNotice(name: string): string {
  return activeMessages().canvasVideoTrimQueued(name);
}

export function formatVideoTrimError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().videoTrimSubmitFailed());
}
