import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, type SourceBounds, type SubmitVideoOverlayWatermarkRequest } from "@/api/client";
import {
  VIDEO_WATERMARK_NOTICE_DURATION_MS,
  canWatermarkVideoSource,
  formatVideoWatermarkQueuedNotice,
  type VideoWatermarkCommitInput,
  type VideoWatermarkTarget,
} from "@/components/shared/videoWatermark";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasVideoWatermarkOptions {
  readonly projectID: string;
  readonly target: VideoWatermarkTarget | null;
  readonly setTarget: Dispatch<SetStateAction<VideoWatermarkTarget | null>>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly closeEditing: () => void;
  readonly closeViewer: () => void;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
}

export interface CanvasVideoWatermarkController {
  readonly openFromNode: (nodeID: string) => void;
  readonly openFromViewer: (target: VideoWatermarkTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (input: VideoWatermarkCommitInput) => Promise<void>;
}

export function useCanvasVideoWatermark(
  options: UseCanvasVideoWatermarkOptions,
): CanvasVideoWatermarkController {
  const {
    projectID,
    target,
    setTarget,
    flow,
    setConfigurationNode,
    closeEditing,
    closeViewer,
    showNotice,
    handoffFocusToNodeCard,
  } = options;

  const targetRef = useRef<VideoWatermarkTarget | null>(null);
  targetRef.current = target;
  const setTargetRef = useRef(setTarget);
  setTargetRef.current = setTarget;
  const epochRef = useRef(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    epochRef.current += 1;
    submittingRef.current = false;
    targetRef.current = null;
    setTargetRef.current(null);
    return () => {
      epochRef.current += 1;
      submittingRef.current = false;
      targetRef.current = null;
    };
  }, [projectID]);

  const openFromNode = useCallback(
    (nodeID: string) => {
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === nodeID)?.node;
      if (
        !record ||
        !canWatermarkVideoSource({
          kind: record.type,
          nodeID: record.id,
          assetID: record.current_asset_id,
          mediaURL: record.media?.media_url,
        }) ||
        !record.media
      ) {
        return;
      }
      epochRef.current += 1;
      submittingRef.current = false;
      const nextTarget: VideoWatermarkTarget = {
        sourceNodeID: nodeID,
        sourceAssetID: record.current_asset_id,
        media: record.media,
      };
      targetRef.current = nextTarget;
      setConfigurationNode(null);
      closeEditing();
      setTarget(nextTarget);
    },
    [closeEditing, setConfigurationNode, setTarget],
  );

  const openFromViewer = useCallback(
    (nextTarget: VideoWatermarkTarget) => {
      closeViewer();
      epochRef.current += 1;
      submittingRef.current = false;
      targetRef.current = nextTarget;
      setTarget(nextTarget);
    },
    [closeViewer, setTarget],
  );

  const close = useCallback(() => {
    const sourceNodeID = targetRef.current?.sourceNodeID;
    epochRef.current += 1;
    submittingRef.current = false;
    targetRef.current = null;
    setTarget(null);
    if (sourceNodeID) handoffFocusToNodeCard(sourceNodeID);
  }, [handoffFocusToNodeCard, setTarget]);

  const clearMatching = useCallback(
    (shouldClose: (nodeID: string) => boolean) => {
      if (targetRef.current && shouldClose(targetRef.current.sourceNodeID)) {
        epochRef.current += 1;
        submittingRef.current = false;
        targetRef.current = null;
        setTarget(null);
      }
    },
    [setTarget],
  );

  const commit = useCallback(
    async (input: VideoWatermarkCommitInput): Promise<void> => {
      const activeTarget = targetRef.current;
      if (
        !activeTarget ||
        activeTarget.sourceNodeID !== input.sourceNodeID ||
        activeTarget.sourceAssetID !== input.sourceAssetID ||
        submittingRef.current
      ) {
        return;
      }
      const requestEpoch = epochRef.current;
      submittingRef.current = true;
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === input.sourceNodeID);
      const box = resolveCanvasObstacleBox(
        flow.current,
        flow.current?.getNode(input.sourceNodeID),
        record,
      );
      const sourceBounds: SourceBounds = box
        ? { x: box.x, y: box.y, width: box.width, height: box.height, valid: true }
        : { x: 0, y: 0, width: 0, height: 0, valid: false };

      const req: SubmitVideoOverlayWatermarkRequest = {
        project_id: projectID,
        source_node_id: input.sourceNodeID,
        source_asset_id: input.sourceAssetID,
        ...(input.imageSource.kind === "project_asset"
          ? { watermark_asset_id: input.imageSource.assetID }
          : { watermark_library_item_id: input.imageSource.libraryItemID }),
        scale_pct: input.scalePct,
        opacity_pct: input.opacityPct,
        position_x_permille: input.positionXPermille,
        position_y_permille: input.positionYPermille,
        source_bounds: sourceBounds,
      };

      try {
        const job = await api.mediaJobs.submitVideoOverlayWatermark(req);
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        const label =
          job.source_node_name ||
          activeTarget.media.name ||
          activeMessages().viewerMediaFallbackName();
        showNotice(formatVideoWatermarkQueuedNotice(label), undefined, {
          durationMs: VIDEO_WATERMARK_NOTICE_DURATION_MS,
          renderMessage: () => formatVideoWatermarkQueuedNotice(label),
        });
        handoffFocusToNodeCard(input.sourceNodeID);
      } finally {
        if (epochRef.current === requestEpoch) {
          submittingRef.current = false;
        }
      }
    },
    [flow, handoffFocusToNodeCard, projectID, setTarget, showNotice],
  );

  return { openFromNode, openFromViewer, close, clearMatching, commit };
}
