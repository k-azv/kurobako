import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, type SourceBounds, type TaskSummary } from "@/api/client";
import {
  AUDIO_FADE_NOTICE_DURATION_MS,
  canFadeAudioSource,
  formatAudioFadeQueuedNotice,
} from "@/components/shared/audioFade";
import {
  VIDEO_MUX_NOTICE_DURATION_MS,
  canMuxVideoSource,
  formatVideoMuxQueuedNotice,
} from "@/components/shared/videoMux";
import {
  VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS,
  canOverlayTextVideoSource,
  formatVideoOverlayTextQueuedNotice,
} from "@/components/shared/videoOverlayText";
import {
  VIDEO_SPEED_NOTICE_DURATION_MS,
  canSpeedVideoSource,
  formatVideoSpeedQueuedNotice,
} from "@/components/shared/videoSpeed";
import {
  VIDEO_TRIM_NOTICE_DURATION_MS,
  canTrimVideoSource,
  formatVideoTrimQueuedNotice,
} from "@/components/shared/videoTrim";
import {
  VIDEO_WATERMARK_NOTICE_DURATION_MS,
  canWatermarkVideoSource,
  formatVideoWatermarkQueuedNotice,
} from "@/components/shared/videoWatermark";
import type {
  ActiveDerivedMediaTool,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  DerivedMediaSubmission,
  DerivedMediaToolKind,
  DerivedMediaToolTarget,
  ViewerMedia,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { resolveCanvasObstacleBox } from "./versionBranchPlacement";

export interface UseCanvasDerivedMediaSubmissionOptions {
  readonly projectID: string;
  readonly flow: RefObject<FlowInstance | null>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly closeEditing: () => void;
  readonly closeViewer: () => void;
  readonly recordViewerReturn?: (snapshot?: ViewerMedia) => void;
  readonly clearViewerReturn?: () => void;
  readonly consumeViewerReturn?: () => boolean;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
  readonly onTaskSubmitted?: (task: TaskSummary) => void;
}

export interface CanvasDerivedMediaSubmissionController {
  readonly active: ActiveDerivedMediaTool | null;
  readonly openFromNode: (kind: DerivedMediaToolKind, nodeID: string) => void;
  readonly openFromViewer: (kind: DerivedMediaToolKind, target: DerivedMediaToolTarget) => void;
  readonly close: () => void;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
  readonly commit: (submission: DerivedMediaSubmission) => Promise<void>;
}

function canOpenDerivedMediaTool(
  kind: DerivedMediaToolKind,
  input: {
    kind?: string | null;
    nodeID?: string | null;
    assetID?: string | null;
    mediaURL?: string | null;
  },
): boolean {
  switch (kind) {
    case "video_trim":
      return canTrimVideoSource(input);
    case "video_speed":
      return canSpeedVideoSource(input);
    case "audio_fade":
      return canFadeAudioSource(input);
    case "video_mux_audio":
      return canMuxVideoSource(input);
    case "video_overlay_text":
      return canOverlayTextVideoSource(input);
    case "video_overlay_watermark":
      return canWatermarkVideoSource(input);
  }
}

function isCompatibleDerivedSubmission(
  activeKind: DerivedMediaToolKind,
  submissionKind: DerivedMediaToolKind,
): boolean {
  if (activeKind === submissionKind) return true;
  return activeKind !== "audio_fade" && submissionKind !== "audio_fade";
}

function submitDerivedMediaJob(
  projectID: string,
  submission: DerivedMediaSubmission,
  sourceBounds: SourceBounds,
): Promise<TaskSummary> {
  switch (submission.kind) {
    case "video_trim":
      return api.tasks.submitVideoTrim({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        start_ms: submission.startMs,
        end_ms: submission.endMs,
        source_bounds: sourceBounds,
      });
    case "video_speed":
      return api.tasks.submitVideoSpeed({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        mode: submission.mode,
        speed_percent: submission.speedPercent,
        audio_mode: submission.audioMode,
        source_bounds: sourceBounds,
      });
    case "audio_fade":
      return api.tasks.submitAudioFade({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        fade_in_ms: submission.fadeInMs,
        fade_out_ms: submission.fadeOutMs,
        source_bounds: sourceBounds,
      });
    case "video_mux_audio":
      return api.tasks.submitVideoMuxAudio({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        ...(submission.audioSource.kind === "project_asset"
          ? { audio_asset_id: submission.audioSource.assetID }
          : { audio_library_item_id: submission.audioSource.libraryItemID }),
        mode: submission.mode,
        original_volume_pct: submission.originalVolumePct,
        audio_volume_pct: submission.audioVolumePct,
        audio_offset_ms: submission.audioOffsetMs,
        duration_policy: submission.durationPolicy,
        source_bounds: sourceBounds,
      });
    case "video_overlay_text":
      return api.tasks.submitVideoOverlayText({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        items: submission.items.slice(),
        source_bounds: sourceBounds,
      });
    case "video_overlay_watermark":
      return api.tasks.submitVideoOverlayWatermark({
        project_id: projectID,
        source_node_id: submission.sourceNodeID,
        source_asset_id: submission.sourceAssetID,
        ...(submission.imageSource.kind === "project_asset"
          ? { watermark_asset_id: submission.imageSource.assetID }
          : { watermark_library_item_id: submission.imageSource.libraryItemID }),
        scale_pct: submission.scalePct,
        opacity_pct: submission.opacityPct,
        position_x_permille: submission.positionXPermille,
        position_y_permille: submission.positionYPermille,
        source_bounds: sourceBounds,
      });
  }
}

function formatQueuedNotice(
  kind: DerivedMediaToolKind,
  label: string,
): { text: string; durationMs: number } {
  switch (kind) {
    case "video_trim":
      return {
        text: formatVideoTrimQueuedNotice(label),
        durationMs: VIDEO_TRIM_NOTICE_DURATION_MS,
      };
    case "video_speed":
      return {
        text: formatVideoSpeedQueuedNotice(label),
        durationMs: VIDEO_SPEED_NOTICE_DURATION_MS,
      };
    case "audio_fade":
      return {
        text: formatAudioFadeQueuedNotice(label),
        durationMs: AUDIO_FADE_NOTICE_DURATION_MS,
      };
    case "video_mux_audio":
      return {
        text: formatVideoMuxQueuedNotice(label),
        durationMs: VIDEO_MUX_NOTICE_DURATION_MS,
      };
    case "video_overlay_text":
      return {
        text: formatVideoOverlayTextQueuedNotice(label),
        durationMs: VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS,
      };
    case "video_overlay_watermark":
      return {
        text: formatVideoWatermarkQueuedNotice(label),
        durationMs: VIDEO_WATERMARK_NOTICE_DURATION_MS,
      };
  }
}

export function useCanvasDerivedMediaSubmission(
  options: UseCanvasDerivedMediaSubmissionOptions,
): CanvasDerivedMediaSubmissionController {
  const {
    projectID,
    flow,
    setConfigurationNode,
    closeEditing,
    closeViewer,
    recordViewerReturn,
    clearViewerReturn,
    consumeViewerReturn,
    showNotice,
    handoffFocusToNodeCard,
    onTaskSubmitted,
  } = options;

  const [active, setActive] = useState<ActiveDerivedMediaTool | null>(null);
  const activeRef = useRef<ActiveDerivedMediaTool | null>(null);
  activeRef.current = active;
  const projectIDRef = useRef(projectID);
  projectIDRef.current = projectID;
  const epochRef = useRef(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    epochRef.current += 1;
    submittingRef.current = false;
    activeRef.current = null;
    setActive(null);
    return () => {
      epochRef.current += 1;
      submittingRef.current = false;
      activeRef.current = null;
    };
  }, [projectID]);

  const openFromNode = useCallback(
    (kind: DerivedMediaToolKind, nodeID: string) => {
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === nodeID)?.node;
      if (
        !record ||
        !record.media ||
        !canOpenDerivedMediaTool(kind, {
          kind: record.type,
          nodeID: record.id,
          assetID: record.current_asset_id,
          mediaURL: record.media.media_url,
        })
      ) {
        return;
      }
      epochRef.current += 1;
      clearViewerReturn?.();
      submittingRef.current = false;
      const next: ActiveDerivedMediaTool = {
        kind,
        target: {
          sourceNodeID: nodeID,
          sourceAssetID: record.current_asset_id,
          media: record.media,
        },
      };
      activeRef.current = next;
      setConfigurationNode(null);
      closeEditing();
      setActive(next);
    },
    [clearViewerReturn, closeEditing, setConfigurationNode],
  );

  const openFromViewer = useCallback(
    (kind: DerivedMediaToolKind, target: DerivedMediaToolTarget) => {
      recordViewerReturn?.(target.returnViewer);
      closeViewer();
      epochRef.current += 1;
      submittingRef.current = false;
      const next: ActiveDerivedMediaTool = { kind, target };
      activeRef.current = next;
      setActive(next);
    },
    [closeViewer, recordViewerReturn],
  );

  const close = useCallback(() => {
    const sourceNodeID = activeRef.current?.target.sourceNodeID;
    epochRef.current += 1;
    submittingRef.current = false;
    activeRef.current = null;
    setActive(null);
    if (consumeViewerReturn?.()) return;
    if (sourceNodeID) handoffFocusToNodeCard(sourceNodeID);
  }, [consumeViewerReturn, handoffFocusToNodeCard]);

  const clearMatching = useCallback(
    (shouldClose: (nodeID: string) => boolean) => {
      if (activeRef.current && shouldClose(activeRef.current.target.sourceNodeID)) {
        epochRef.current += 1;
        clearViewerReturn?.();
        submittingRef.current = false;
        activeRef.current = null;
        setActive(null);
      }
    },
    [clearViewerReturn],
  );

  const commit = useCallback(
    async (submission: DerivedMediaSubmission): Promise<void> => {
      const current = activeRef.current;
      if (
        !current ||
        !isCompatibleDerivedSubmission(current.kind, submission.kind) ||
        current.target.sourceNodeID !== submission.sourceNodeID ||
        current.target.sourceAssetID !== submission.sourceAssetID ||
        submittingRef.current
      ) {
        return;
      }
      const requestEpoch = epochRef.current;
      submittingRef.current = true;
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === submission.sourceNodeID);
      const box = resolveCanvasObstacleBox(
        flow.current,
        flow.current?.getNode(submission.sourceNodeID),
        record,
      );
      const sourceBounds: SourceBounds = box
        ? { x: box.x, y: box.y, width: box.width, height: box.height, valid: true }
        : { x: 0, y: 0, width: 0, height: 0, valid: false };

      const requestProjectID = projectID;
      try {
        const task = await submitDerivedMediaJob(requestProjectID, submission, sourceBounds);
        if (projectIDRef.current === requestProjectID && task.project_id === requestProjectID) {
          onTaskSubmitted?.(task);
        }
        if (epochRef.current !== requestEpoch) return;
        clearViewerReturn?.();
        activeRef.current = null;
        setActive(null);
        const label =
          record?.node.name ||
          current.target.media.name ||
          activeMessages().viewerMediaFallbackName();
        const notice = formatQueuedNotice(submission.kind, label);
        showNotice(notice.text, undefined, {
          durationMs: notice.durationMs,
          renderMessage: () => formatQueuedNotice(submission.kind, label).text,
        });
        handoffFocusToNodeCard(submission.sourceNodeID);
      } finally {
        if (epochRef.current === requestEpoch) {
          submittingRef.current = false;
        }
      }
    },
    [clearViewerReturn, flow, handoffFocusToNodeCard, onTaskSubmitted, projectID, showNotice],
  );

  return { active, openFromNode, openFromViewer, close, clearMatching, commit };
}
