import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaPreview } from "@/api/client";
import {
  formatVideoExtractFrameError,
  normalizeFrameTimestampMs,
  type PendingVideoFrameReload,
  type VideoExtractFrameMode,
  type VideoFrameExtractFeedback,
  type ViewerVideoFrameExtractOutcome,
  type ViewerVideoFrameExtractRequest,
} from "@/components/shared/videoFrameExtract";

export type ViewerExtractFrameInlineFeedback =
  | { readonly kind: "success"; readonly assetID: string; readonly data: VideoFrameExtractFeedback }
  | { readonly kind: "error"; readonly assetID: string; readonly message: string };

export interface UseViewerVideoFrameExtractInput {
  readonly nodeID: string | undefined;
  readonly assetID: string | undefined;
  readonly media?: Pick<MediaPreview, "width" | "height"> | null;
  readonly pendingReload: PendingVideoFrameReload | null;
  readonly onExtract?: (
    request: ViewerVideoFrameExtractRequest,
  ) => Promise<ViewerVideoFrameExtractOutcome>;
}

export interface ViewerVideoFrameExtractState {
  readonly extracting: boolean;
  readonly disabled: boolean;
  readonly feedback: ViewerExtractFrameInlineFeedback | null;
  readonly extractFrame: (mode: VideoExtractFrameMode, timestampMS: number) => Promise<void>;
}

export function useViewerVideoFrameExtract(
  input: UseViewerVideoFrameExtractInput,
): ViewerVideoFrameExtractState {
  const { nodeID, assetID, media, pendingReload, onExtract } = input;
  const [extracting, setExtracting] = useState(false);
  const [inlineFeedback, setInlineFeedback] = useState<ViewerExtractFrameInlineFeedback | null>(
    null,
  );
  const extractingRef = useRef(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const currentNodeID = nodeID ?? "";
  const currentAssetID = assetID ?? "";
  const nodeIDRef = useRef(currentNodeID);
  const assetIDRef = useRef(currentAssetID);
  const mediaRef = useRef(media);
  const pendingReloadRef = useRef(pendingReload);
  nodeIDRef.current = currentNodeID;
  assetIDRef.current = currentAssetID;
  mediaRef.current = media;
  pendingReloadRef.current = pendingReload;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setInlineFeedback(null);
  }, [currentNodeID, currentAssetID]);

  const extractFrame = useCallback(
    async (mode: VideoExtractFrameMode, timestampMS: number): Promise<void> => {
      const capturedNodeID = nodeIDRef.current;
      const capturedAssetID = assetIDRef.current;
      const rawMedia = mediaRef.current;
      const targetMedia =
        rawMedia &&
        Number.isFinite(rawMedia.width) &&
        rawMedia.width > 0 &&
        Number.isFinite(rawMedia.height) &&
        rawMedia.height > 0
          ? { width: rawMedia.width, height: rawMedia.height }
          : null;
      if (
        !onExtract ||
        !capturedNodeID ||
        !capturedAssetID ||
        extractingRef.current ||
        pendingReloadRef.current
      ) {
        return;
      }
      const seq = ++seqRef.current;
      extractingRef.current = true;
      setExtracting(true);
      setInlineFeedback(null);

      let nextFeedback: ViewerExtractFrameInlineFeedback | null = null;
      try {
        const outcome = await onExtract({
          sourceNodeID: capturedNodeID,
          sourceAssetID: capturedAssetID,
          mode,
          timestampMS: mode === "current" ? normalizeFrameTimestampMs(timestampMS) : 0,
          targetMedia,
        });
        if (outcome.status === "extracted") {
          nextFeedback = { kind: "success", assetID: capturedAssetID, data: outcome.feedback };
        } else if (outcome.status === "extract-failed") {
          nextFeedback = { kind: "error", assetID: capturedAssetID, message: outcome.message };
        }
        // reload-failed 与 blocked 由 Canvas 独占的 pendingReload 单一真相源驱动告警条，不在此重复写入
      } catch (cause) {
        nextFeedback = {
          kind: "error",
          assetID: capturedAssetID,
          message: formatVideoExtractFrameError(cause),
        };
      } finally {
        if (seq === seqRef.current) {
          extractingRef.current = false;
          if (mountedRef.current) setExtracting(false);
        }
      }

      if (
        nextFeedback &&
        mountedRef.current &&
        seq === seqRef.current &&
        assetIDRef.current === capturedAssetID
      ) {
        setInlineFeedback(nextFeedback);
      }
    },
    [onExtract],
  );

  const blocked = Boolean(pendingReload);
  const feedback =
    inlineFeedback && inlineFeedback.assetID === currentAssetID ? inlineFeedback : null;

  return {
    extracting,
    disabled: extracting || blocked,
    feedback,
    extractFrame,
  };
}
