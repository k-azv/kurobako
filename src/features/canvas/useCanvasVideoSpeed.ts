import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, type SourceBounds } from "@/api/client";
import {
  VIDEO_SPEED_NOTICE_DURATION_MS,
  canSpeedVideoSource,
  formatVideoSpeedQueuedNotice,
  type VideoSpeedCommitInput,
  type VideoSpeedTarget,
} from "@/components/shared/videoSpeed";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasVideoSpeedOptions {
  readonly projectID: string;
  readonly target: VideoSpeedTarget | null;
  readonly setTarget: Dispatch<SetStateAction<VideoSpeedTarget | null>>;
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

export interface CanvasVideoSpeedController {
  readonly openFromNode: (nodeID: string) => void;
  readonly openFromViewer: (target: VideoSpeedTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (input: VideoSpeedCommitInput) => Promise<void>;
}

export function useCanvasVideoSpeed(
  options: UseCanvasVideoSpeedOptions,
): CanvasVideoSpeedController {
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

  const targetRef = useRef<VideoSpeedTarget | null>(null);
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
        !canSpeedVideoSource({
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
      const nextTarget: VideoSpeedTarget = {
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
    (nextTarget: VideoSpeedTarget) => {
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
    async (input: VideoSpeedCommitInput): Promise<void> => {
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

      try {
        const job = await api.mediaJobs.submitVideoSpeed({
          project_id: projectID,
          source_node_id: input.sourceNodeID,
          source_asset_id: input.sourceAssetID,
          mode: input.mode,
          speed_percent: input.speedPercent,
          audio_mode: input.audioMode,
          source_bounds: sourceBounds,
        });
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        const label =
          job.source_node_name ||
          activeTarget.media.name ||
          activeMessages().viewerMediaFallbackName();
        showNotice(formatVideoSpeedQueuedNotice(label), undefined, {
          durationMs: VIDEO_SPEED_NOTICE_DURATION_MS,
          renderMessage: () => formatVideoSpeedQueuedNotice(label),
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
