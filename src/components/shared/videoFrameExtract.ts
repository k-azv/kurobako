import type { MediaPreview } from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";

export type VideoExtractFrameMode = "current" | "first" | "last";

export const VIDEO_FRAME_NOTICE_DURATION_MS = 5000;

export interface VideoFrameExtractEdgeRef {
  readonly sourceID: string;
  readonly targetID: string;
}

export interface VideoFrameExtractFeedback {
  readonly createdNodeID: string;
  readonly createdNodeName: string;
  readonly expiresAt: number;
}

export interface PendingVideoFrameReload {
  readonly createdNodeID: string;
  readonly createdNodeName: string;
  readonly reason: string;
  readonly renderReason: () => string;
  readonly edges: readonly VideoFrameExtractEdgeRef[];
  readonly retrying: boolean;
}

export interface ViewerVideoFrameExtractRequest {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly mode: VideoExtractFrameMode;
  readonly timestampMS: number;
  readonly targetMedia?: Pick<MediaPreview, "width" | "height"> | null;
}

export type ViewerVideoFrameExtractOutcome =
  | { readonly status: "extracted"; readonly feedback: VideoFrameExtractFeedback }
  | { readonly status: "blocked"; readonly message: string }
  | { readonly status: "extract-failed"; readonly message: string }
  | { readonly status: "reload-failed"; readonly pending: PendingVideoFrameReload }
  | { readonly status: "stale" };

export function normalizeFrameTimestampMs(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
}

export function canExtractVideoFrameSource(input: {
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

export function formatVideoExtractFrameCreatedNotice(name: string): string {
  return activeMessages().canvasVideoExtractFrameCreated(name);
}

export function formatVideoExtractFrameReloadFailedNotice(name: string, reason: string): string {
  return activeMessages().canvasVideoExtractFrameReloadFailed(name, reason);
}

export function formatVideoExtractFrameError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().canvasVideoExtractFrameFailed());
}
