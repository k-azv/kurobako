import type { Dispatch, RefObject, SetStateAction } from "react";
import type { VideoTrimTarget } from "@/components/shared/videoTrim";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import type { CanvasNoticeController } from "./CanvasBottomFeedback";
import type { FlowInstance } from "./projectAssetPlacement";
import type { CanvasConnectionVisibilityController } from "./useCanvasConnectionVisibility";
import {
  useCanvasDerivedImageEditor,
  type CanvasDerivedImageEditorController,
} from "./useCanvasDerivedImageEditor";
import {
  useCanvasVideoFrameExtract,
  type CanvasVideoFrameExtractController,
} from "./useCanvasVideoFrameExtract";
import { useCanvasVideoTrim, type CanvasVideoTrimController } from "./useCanvasVideoTrim";

export interface UseCanvasDerivedMediaToolsOptions {
  readonly projectID: string;
  readonly hasOpenViewer: boolean;
  readonly imageEditTarget: DerivedImageEditTarget | null;
  readonly setImageEditTarget: Dispatch<SetStateAction<DerivedImageEditTarget | null>>;
  readonly videoTrimTarget: VideoTrimTarget | null;
  readonly setVideoTrimTarget: Dispatch<SetStateAction<VideoTrimTarget | null>>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly flushPendingCanvasLayouts: () => Promise<void>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly connectionVisibility: Pick<
    CanvasConnectionVisibilityController,
    "context" | "revealEdges" | "revealCreatedEdges"
  >;
  readonly focusNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  readonly notices: Pick<
    CanvasNoticeController,
    "showNotice" | "showActionNotice" | "dismissNotice"
  >;
  readonly setError: Dispatch<SetStateAction<string>>;
  readonly closeEditing: () => void;
  readonly closeViewer: () => void;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
  readonly pauseAndReadVideoPosition: (nodeID: string) => number;
}

export interface CanvasDerivedMediaToolsController {
  readonly imageEdit: CanvasDerivedImageEditorController;
  readonly videoFrameExtract: CanvasVideoFrameExtractController;
  readonly videoTrim: CanvasVideoTrimController;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
}

export function useCanvasDerivedMediaTools(
  options: UseCanvasDerivedMediaToolsOptions,
): CanvasDerivedMediaToolsController {
  const imageEdit = useCanvasDerivedImageEditor({
    projectID: options.projectID,
    target: options.imageEditTarget,
    setTarget: options.setImageEditTarget,
    flow: options.flow,
    flushPendingCanvasLayouts: options.flushPendingCanvasLayouts,
    run: options.run,
    reloadCanvas: options.reloadCanvas,
    setConfigurationNode: options.setConfigurationNode,
    setExpandedVersionNodeID: options.setExpandedVersionNodeID,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    revealCreatedEdges: options.connectionVisibility.revealCreatedEdges,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const videoFrameExtract = useCanvasVideoFrameExtract({
    projectID: options.projectID,
    hasOpenViewer: options.hasOpenViewer,
    flow: options.flow,
    flushPendingCanvasLayouts: options.flushPendingCanvasLayouts,
    run: options.run,
    reloadCanvas: options.reloadCanvas,
    setConfigurationNode: options.setConfigurationNode,
    setExpandedVersionNodeID: options.setExpandedVersionNodeID,
    connectionVisibility: options.connectionVisibility,
    focusNode: options.focusNode,
    notices: options.notices,
    setError: options.setError,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
    pauseAndReadVideoPosition: options.pauseAndReadVideoPosition,
  });

  const videoTrim = useCanvasVideoTrim({
    projectID: options.projectID,
    target: options.videoTrimTarget,
    setTarget: options.setVideoTrimTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const clearMatching = (shouldClose: (nodeID: string) => boolean) => {
    imageEdit.clearMatching(shouldClose);
    videoTrim.clearMatching(shouldClose);
  };

  return { imageEdit, videoFrameExtract, videoTrim, clearMatching };
}
