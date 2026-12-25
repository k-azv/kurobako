import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api } from "@/api/client";
import {
  AUDIO_FADE_NOTICE_DURATION_MS,
  canFadeAudioSource,
  formatAudioFadeQueuedNotice,
  type AudioFadeCommitInput,
  type AudioFadeTarget,
} from "@/components/shared/audioFade";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasAudioFadeOptions {
  readonly projectID: string;
  readonly target: AudioFadeTarget | null;
  readonly setTarget: Dispatch<SetStateAction<AudioFadeTarget | null>>;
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

export interface CanvasAudioFadeController {
  readonly openFromNode: (nodeID: string) => void;
  readonly openFromViewer: (target: AudioFadeTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (input: AudioFadeCommitInput) => Promise<void>;
}

export function useCanvasAudioFade(options: UseCanvasAudioFadeOptions): CanvasAudioFadeController {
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

  const targetRef = useRef<AudioFadeTarget | null>(null);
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
        !canFadeAudioSource({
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
      const nextTarget: AudioFadeTarget = {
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
    (nextTarget: AudioFadeTarget) => {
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
    async (input: AudioFadeCommitInput): Promise<void> => {
      const activeTarget = targetRef.current;
      if (
        !activeTarget ||
        activeTarget.sourceNodeID !== input.sourceNodeID ||
        activeTarget.sourceAssetID !== input.sourceAssetID ||
        submittingRef.current
      ) {
        return;
      }
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === input.sourceNodeID);
      const box = resolveCanvasObstacleBox(
        flow.current,
        flow.current?.getNode(input.sourceNodeID),
        record,
      );
      if (!box) {
        throw new Error(encodeAppError("source_node_not_found"));
      }
      const requestEpoch = epochRef.current;
      submittingRef.current = true;
      try {
        const job = await api.mediaJobs.submitAudioFade({
          project_id: projectID,
          source_node_id: input.sourceNodeID,
          source_asset_id: input.sourceAssetID,
          fade_in_ms: input.fadeInMs,
          fade_out_ms: input.fadeOutMs,
          source_bounds: {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            valid: true,
          },
        });
        if (epochRef.current !== requestEpoch) return;
        targetRef.current = null;
        setTarget(null);
        const label =
          job.source_node_name ||
          activeTarget.media.name ||
          activeMessages().viewerMediaFallbackName();
        showNotice(formatAudioFadeQueuedNotice(label), undefined, {
          durationMs: AUDIO_FADE_NOTICE_DURATION_MS,
          renderMessage: () => formatAudioFadeQueuedNotice(label),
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
