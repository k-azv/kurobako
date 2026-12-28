import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { TaskSummary } from "@/api/client";
import type {
  CanvasOverlaySlotProps,
  DerivedImageEditTarget,
} from "@/components/shared/workspaceContracts";
import type { CanvasNoticeController } from "./CanvasBottomFeedback";
import type { FlowInstance } from "./projectAssetPlacement";
import type { CanvasConnectionVisibilityController } from "./useCanvasConnectionVisibility";
import {
  useCanvasDerivedImageEditor,
  type CanvasDerivedImageEditorController,
} from "./useCanvasDerivedImageEditor";
import {
  useCanvasDerivedMediaSubmission,
  type CanvasDerivedMediaSubmissionController,
} from "./useCanvasDerivedMediaSubmission";
import {
  useCanvasVideoFrameExtract,
  type CanvasVideoFrameExtractController,
} from "./useCanvasVideoFrameExtract";

export interface UseCanvasDerivedMediaToolsOptions {
  readonly projectID: string;
  readonly hasOpenViewer: boolean;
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
  readonly onDerivedTaskSubmitted?: (task: TaskSummary) => void;
}

type DerivedMediaOverlaySlotProps = Pick<
  CanvasOverlaySlotProps,
  | "pendingViewerVideoFrameReload"
  | "extractVideoFrameFromViewer"
  | "retryViewerVideoFrameReload"
  | "imageEditTarget"
  | "openImageEditFromViewer"
  | "closeImageEdit"
  | "commitImageEdit"
  | "derivedMediaTool"
  | "openDerivedMediaFromViewer"
  | "closeDerivedMedia"
  | "commitDerivedMedia"
>;

export interface CanvasDerivedMediaToolsController {
  readonly imageEdit: CanvasDerivedImageEditorController;
  readonly videoFrameExtract: CanvasVideoFrameExtractController;
  readonly submission: CanvasDerivedMediaSubmissionController;
  readonly hasActiveEditor: boolean;
  readonly overlayProps: DerivedMediaOverlaySlotProps;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
}

export function useCanvasDerivedMediaTools(
  options: UseCanvasDerivedMediaToolsOptions,
): CanvasDerivedMediaToolsController {
  const [imageEditTarget, setImageEditTarget] = useState<DerivedImageEditTarget | null>(null);

  const imageEdit = useCanvasDerivedImageEditor({
    projectID: options.projectID,
    target: imageEditTarget,
    setTarget: setImageEditTarget,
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

  const submission = useCanvasDerivedMediaSubmission({
    projectID: options.projectID,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
    onTaskSubmitted: options.onDerivedTaskSubmitted,
  });

  const clearMatching = (shouldClose: (nodeID: string) => boolean) => {
    imageEdit.clearMatching(shouldClose);
    submission.clearMatching(shouldClose);
  };

  const hasActiveEditor = Boolean(imageEditTarget || submission.active);
  const overlayProps: DerivedMediaOverlaySlotProps = {
    pendingViewerVideoFrameReload: videoFrameExtract.pendingViewerReload,
    extractVideoFrameFromViewer: videoFrameExtract.extractFromViewer,
    retryViewerVideoFrameReload: videoFrameExtract.retryViewerReload,
    imageEditTarget,
    openImageEditFromViewer: imageEdit.openFromViewer,
    closeImageEdit: imageEdit.close,
    commitImageEdit: imageEdit.commit,
    derivedMediaTool: submission.active,
    openDerivedMediaFromViewer: submission.openFromViewer,
    closeDerivedMedia: submission.close,
    commitDerivedMedia: submission.commit,
  };

  return {
    imageEdit,
    videoFrameExtract,
    submission,
    hasActiveEditor,
    overlayProps,
    clearMatching,
  };
}
