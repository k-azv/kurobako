import type { MediaPreview } from "@/api/client";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";

export const MIN_AUDIO_FADE_DURATION_MS = 100;
export const AUDIO_FADE_NOTICE_DURATION_MS = 4000;

export interface AudioFadeTarget {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly media: MediaPreview;
}

export interface AudioFadeCommitInput {
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly fadeInMs: number;
  readonly fadeOutMs: number;
}

export function canFadeAudioSource(input: {
  kind?: string | null;
  nodeID?: string | null;
  assetID?: string | null;
  mediaURL?: string | null;
}): boolean {
  return (
    input.kind === "audio" &&
    Boolean(input.nodeID) &&
    Boolean(input.assetID) &&
    Boolean(input.mediaURL)
  );
}

export function formatAudioFadeQueuedNotice(name: string): string {
  return activeMessages().canvasAudioFadeQueued(name);
}

export function formatAudioFadeError(cause: unknown): string {
  return translateLibraryError(cause, activeMessages().audioFadeSubmitFailed());
}
