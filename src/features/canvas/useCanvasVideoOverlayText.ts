import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, type SourceBounds, type SubmitVideoOverlayTextRequest } from "@/api/client";
import {
  VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS,
  canOverlayTextVideoSource,
  formatVideoOverlayTextQueuedNotice,
  type VideoOverlayTextCommitInput,
  type VideoOverlayTextTarget,
} from "@/components/shared/videoOverlayText";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasVideoOverlayTextOptions {
  readonly projectID: string;
  readonly target: VideoOverlayTextTarget | null;
  readonly setTarget: Dispatch<SetStateAction<VideoOverlayTextTarget | null>>;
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

export interface CanvasVideoOverlayTextController {
  readonly openFromNode: (nodeID: string) => void;
  readonly openFromViewer: (target: VideoOverlayTextTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (input: VideoOverlayTextCommitInput) => Promise<void>;
}

export function useCanvasVideoOverlayText(
  options: UseCanvasVideoOverlayTextOptions,
): CanvasVideoOverlayTextController {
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

  const targetRef = useRef<VideoOverlayTextTarget | null>(null);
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
        !canOverlayTextVideoSource({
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
      const nextTarget: VideoOverlayTextTarget = {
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
    (nextTarget: VideoOverlayTextTarget) => {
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
    async (input: VideoOverlayTextCommitInput): Promise<void> => {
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

      const req: SubmitVideoOverlayTextRequest = {
        project_id: projectID,
        source_node_id: input.sourceNodeID,
        source_asset_id: input.sourceAssetID,
        items: input.items.slice(),
        source_bounds: sourceBounds,
      };

      try {
        const job = await api.mediaJobs.submitVideoOverlayText(req);
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        const label =
          job.source_node_name ||
          activeTarget.media.name ||
          activeMessages().viewerMediaFallbackName();
        showNotice(formatVideoOverlayTextQueuedNotice(label), undefined, {
          durationMs: VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS,
          renderMessage: () => formatVideoOverlayTextQueuedNotice(label),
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
