import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { AudioFadeTarget } from "@/components/shared/audioFade";
import type { VideoSpeedTarget } from "@/components/shared/videoSpeed";
import type { VideoMuxTarget } from "@/components/shared/videoMux";
import type { VideoOverlayTextTarget } from "@/components/shared/videoOverlayText";
import type { VideoTrimTarget } from "@/components/shared/videoTrim";
import type { VideoWatermarkTarget } from "@/components/shared/videoWatermark";
import type {
  CanvasOverlaySlotProps,
  DerivedImageEditTarget,
} from "@/components/shared/workspaceContracts";
import type { CanvasNoticeController } from "./CanvasBottomFeedback";
import type { FlowInstance } from "./projectAssetPlacement";
import { useCanvasAudioFade, type CanvasAudioFadeController } from "./useCanvasAudioFade";
import type { CanvasConnectionVisibilityController } from "./useCanvasConnectionVisibility";
import {
  useCanvasDerivedImageEditor,
  type CanvasDerivedImageEditorController,
} from "./useCanvasDerivedImageEditor";
import {
  useCanvasVideoFrameExtract,
  type CanvasVideoFrameExtractController,
} from "./useCanvasVideoFrameExtract";
import { useCanvasVideoSpeed, type CanvasVideoSpeedController } from "./useCanvasVideoSpeed";
import { useCanvasVideoMux, type CanvasVideoMuxController } from "./useCanvasVideoMux";
import {
  useCanvasVideoOverlayText,
  type CanvasVideoOverlayTextController,
} from "./useCanvasVideoOverlayText";
import { useCanvasVideoTrim, type CanvasVideoTrimController } from "./useCanvasVideoTrim";
import {
  useCanvasVideoWatermark,
  type CanvasVideoWatermarkController,
} from "./useCanvasVideoWatermark";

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
  | "videoTrimTarget"
  | "openVideoTrimFromViewer"
  | "closeVideoTrim"
  | "commitVideoTrim"
  | "videoSpeedTarget"
  | "openVideoSpeedFromViewer"
  | "closeVideoSpeed"
  | "commitVideoSpeed"
  | "audioFadeTarget"
  | "openAudioFadeFromViewer"
  | "closeAudioFade"
  | "commitAudioFade"
  | "videoMuxTarget"
  | "openVideoMuxFromViewer"
  | "closeVideoMux"
  | "commitVideoMux"
  | "videoOverlayTextTarget"
  | "openVideoOverlayTextFromViewer"
  | "closeVideoOverlayText"
  | "commitVideoOverlayText"
  | "videoWatermarkTarget"
  | "openVideoWatermarkFromViewer"
  | "closeVideoWatermark"
  | "commitVideoWatermark"
>;

export interface CanvasDerivedMediaToolsController {
  readonly imageEdit: CanvasDerivedImageEditorController;
  readonly videoFrameExtract: CanvasVideoFrameExtractController;
  readonly videoTrim: CanvasVideoTrimController;
  readonly videoSpeed: CanvasVideoSpeedController;
  readonly audioFade: CanvasAudioFadeController;
  readonly videoMux: CanvasVideoMuxController;
  readonly videoOverlayText: CanvasVideoOverlayTextController;
  readonly videoWatermark: CanvasVideoWatermarkController;
  readonly hasActiveEditor: boolean;
  readonly overlayProps: DerivedMediaOverlaySlotProps;
  readonly clearMatching: (shouldClose: (nodeID: string) => boolean) => void;
}

export function useCanvasDerivedMediaTools(
  options: UseCanvasDerivedMediaToolsOptions,
): CanvasDerivedMediaToolsController {
  const [imageEditTarget, setImageEditTarget] = useState<DerivedImageEditTarget | null>(null);
  const [videoTrimTarget, setVideoTrimTarget] = useState<VideoTrimTarget | null>(null);
  const [videoSpeedTarget, setVideoSpeedTarget] = useState<VideoSpeedTarget | null>(null);
  const [audioFadeTarget, setAudioFadeTarget] = useState<AudioFadeTarget | null>(null);
  const [videoMuxTarget, setVideoMuxTarget] = useState<VideoMuxTarget | null>(null);
  const [videoOverlayTextTarget, setVideoOverlayTextTarget] =
    useState<VideoOverlayTextTarget | null>(null);
  const [videoWatermarkTarget, setVideoWatermarkTarget] = useState<VideoWatermarkTarget | null>(
    null,
  );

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

  const videoTrim = useCanvasVideoTrim({
    projectID: options.projectID,
    target: videoTrimTarget,
    setTarget: setVideoTrimTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const videoSpeed = useCanvasVideoSpeed({
    projectID: options.projectID,
    target: videoSpeedTarget,
    setTarget: setVideoSpeedTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const audioFade = useCanvasAudioFade({
    projectID: options.projectID,
    target: audioFadeTarget,
    setTarget: setAudioFadeTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const videoMux = useCanvasVideoMux({
    projectID: options.projectID,
    target: videoMuxTarget,
    setTarget: setVideoMuxTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const videoOverlayText = useCanvasVideoOverlayText({
    projectID: options.projectID,
    target: videoOverlayTextTarget,
    setTarget: setVideoOverlayTextTarget,
    flow: options.flow,
    setConfigurationNode: options.setConfigurationNode,
    closeEditing: options.closeEditing,
    closeViewer: options.closeViewer,
    showNotice: options.notices.showNotice,
    handoffFocusToNodeCard: options.handoffFocusToNodeCard,
  });

  const videoWatermark = useCanvasVideoWatermark({
    projectID: options.projectID,
    target: videoWatermarkTarget,
    setTarget: setVideoWatermarkTarget,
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
    videoSpeed.clearMatching(shouldClose);
    audioFade.clearMatching(shouldClose);
    videoMux.clearMatching(shouldClose);
    videoOverlayText.clearMatching(shouldClose);
    videoWatermark.clearMatching(shouldClose);
  };

  const hasActiveEditor = Boolean(
    imageEditTarget ||
    videoTrimTarget ||
    videoSpeedTarget ||
    audioFadeTarget ||
    videoMuxTarget ||
    videoOverlayTextTarget ||
    videoWatermarkTarget,
  );
  const overlayProps: DerivedMediaOverlaySlotProps = {
    pendingViewerVideoFrameReload: videoFrameExtract.pendingViewerReload,
    extractVideoFrameFromViewer: videoFrameExtract.extractFromViewer,
    retryViewerVideoFrameReload: videoFrameExtract.retryViewerReload,
    imageEditTarget,
    openImageEditFromViewer: imageEdit.openFromViewer,
    closeImageEdit: imageEdit.close,
    commitImageEdit: imageEdit.commit,
    videoTrimTarget,
    openVideoTrimFromViewer: videoTrim.openFromViewer,
    closeVideoTrim: videoTrim.close,
    commitVideoTrim: videoTrim.commit,
    videoSpeedTarget,
    openVideoSpeedFromViewer: videoSpeed.openFromViewer,
    closeVideoSpeed: videoSpeed.close,
    commitVideoSpeed: videoSpeed.commit,
    audioFadeTarget,
    openAudioFadeFromViewer: audioFade.openFromViewer,
    closeAudioFade: audioFade.close,
    commitAudioFade: audioFade.commit,
    videoMuxTarget,
    openVideoMuxFromViewer: videoMux.openFromViewer,
    closeVideoMux: videoMux.close,
    commitVideoMux: videoMux.commit,
    videoOverlayTextTarget,
    openVideoOverlayTextFromViewer: videoOverlayText.openFromViewer,
    closeVideoOverlayText: videoOverlayText.close,
    commitVideoOverlayText: videoOverlayText.commit,
    videoWatermarkTarget,
    openVideoWatermarkFromViewer: videoWatermark.openFromViewer,
    closeVideoWatermark: videoWatermark.close,
    commitVideoWatermark: videoWatermark.commit,
  };

  return {
    imageEdit,
    videoFrameExtract,
    videoTrim,
    videoSpeed,
    audioFade,
    videoMux,
    videoOverlayText,
    videoWatermark,
    hasActiveEditor,
    overlayProps,
    clearMatching,
  };
}
