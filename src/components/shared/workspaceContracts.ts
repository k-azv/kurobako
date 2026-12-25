import type { Dispatch, SetStateAction } from "react";
import type {
  Asset,
  AssetItem,
  DesignSheet,
  MediaPreview,
  NodeVersion,
  SavedPrompt,
  TaskSummary,
} from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { ConfigPreviewPlan } from "@/lib/configOverwrite";
import type { ImageAnnotateCommitPayload } from "@/lib/imageAnnotate";
import type { ImageAngleCommitPayload } from "@/lib/imageAngle";
import type { ImageCropCommitPayload } from "@/lib/imageCrop";
import type { ImageInpaintCommitPayload } from "@/lib/imageInpaint";
import type {
  TaskAction,
  TaskActionController,
  TaskActionFailure,
  TaskActionNotice,
  TaskLevelAction,
} from "@/lib/taskState";
import type { MediaExportSnapshot } from "./mediaExport";
import type {
  PendingVideoFrameReload,
  ViewerVideoFrameExtractOutcome,
  ViewerVideoFrameExtractRequest,
} from "./videoFrameExtract";
import type { AudioFadeCommitInput, AudioFadeTarget } from "./audioFade";
import type { VideoSpeedCommitInput, VideoSpeedTarget } from "./videoSpeed";
import type { VideoMuxCommitInput, VideoMuxTarget } from "./videoMux";
import type { VideoOverlayTextCommitInput, VideoOverlayTextTarget } from "./videoOverlayText";
import type { VideoTrimCommitInput, VideoTrimTarget } from "./videoTrim";
import type { VideoWatermarkCommitInput, VideoWatermarkTarget } from "./videoWatermark";
import type { BranchVersionOptions, VersionBranchOutcome } from "./versionBranchFeedback";

export type CanvasReadState = "loading" | "ready" | "error";

export type VersionKind = Extract<NodeKind, "image" | "video" | "audio">;

export interface CanvasNodeProjection {
  name: string;
  kind: NodeKind;
  media: MediaPreview | null;
}

export type CanvasNodeProjectionMap = ReadonlyMap<string, CanvasNodeProjection>;

interface ProjectableCanvasNode {
  id: string;
  type?: NodeKind;
  data: {
    name: string;
    media?: MediaPreview | null;
  };
}

export function projectCanvasNodes(
  nodes: readonly ProjectableCanvasNode[],
): CanvasNodeProjectionMap {
  return new Map(
    nodes.map((node) => [
      node.id,
      {
        name: node.data.name,
        kind: node.type ?? "image",
        media: node.data.media ?? null,
      },
    ]),
  );
}

export function sameCanvasNodeProjections(
  left: CanvasNodeProjectionMap,
  right: CanvasNodeProjectionMap,
): boolean {
  if (left.size !== right.size) return false;
  for (const [nodeID, next] of right) {
    const previous = left.get(nodeID);
    if (
      !previous ||
      previous.name !== next.name ||
      previous.kind !== next.kind ||
      previous.media?.media_url !== next.media?.media_url
    ) {
      return false;
    }
  }
  return true;
}

export interface SelectedNodeAnchor {
  nodeID: string;
  type: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
  drawerBottom?: number;
  nameTop?: number;
  bottomHudInset?: number;
}

export type ProjectAssetCommit = (nodeID: string) => void;

export type ApplyPromptOutcome = "applied" | "cancelled";

export type SaveToLibrarySource =
  | {
      kind: "asset";
      assetID: string;
      name: string;
    }
  | {
      kind: "text";
      nodeID: string;
      name: string;
      body: string;
    };

type DesignSheetDraftItemSource =
  | { type: "project_asset"; projectAssetID: string }
  | { type: "library_item"; libraryItemID: string }
  | { type: "blob"; blobID: string }
  | { type: "file"; sourcePath: string };

export interface DesignSheetDraftItem {
  key: string;
  kind: "image" | "video" | "audio";
  name: string;
  media?: MediaPreview | null;
  source: DesignSheetDraftItemSource;
}

export interface SaveDesignSheetSource {
  sourceKey: string;
  items: DesignSheetDraftItem[];
}

export interface SavePromptSource {
  nodeID: string;
  assetID: string;
  nodeKind: string;
}

interface DerivedImageEditSource {
  sourceNodeID: string;
  sourceAssetID: string;
  media: MediaPreview;
}

export type DerivedImageEditMode = "crop" | "annotate" | "inpaint" | "angle";

export type DerivedImageEditTarget = DerivedImageEditSource & {
  mode: DerivedImageEditMode;
};

export type DerivedImageCommit = DerivedImageEditSource &
  (
    | { mode: "crop"; payload: ImageCropCommitPayload }
    | { mode: "annotate"; payload: ImageAnnotateCommitPayload }
    | { mode: "inpaint"; payload: ImageInpaintCommitPayload }
    | { mode: "angle"; payload: ImageAngleCommitPayload; signal: AbortSignal }
  );

export function canEditDerivedImageSource(input: {
  kind?: string | null;
  nodeID?: string | null;
  assetID?: string | null;
  mediaURL?: string | null;
}): boolean {
  return (
    input.kind === "image" &&
    Boolean(input.nodeID) &&
    Boolean(input.assetID) &&
    Boolean(input.mediaURL)
  );
}

export type ConfigApplicationReceiptKind =
  | "switch-version-with-config"
  | "apply-config-only"
  | "apply-saved-prompt";

export interface ConfigApplicationReceiptSkipped {
  removedCount: number;
  removedNames: string[];
  unwiredTextCount: number;
  unwiredTextNames: string[];
}

export const DEFAULT_CANVAS_NOTICE_DURATION_MS = 3200;

export type CanvasNoticeTarget =
  | {
      nodeID: string;
      opensConfig: boolean;
      groupID?: undefined;
    }
  | {
      groupID: string;
      nodeID?: undefined;
      opensConfig?: false;
    };

export interface CanvasNoticeOptions {
  durationMs?: number;
  renderMessage?: () => string;
}

export interface CanvasActionNoticeOptions {
  renderMessage?: () => string;
}

export type CanvasNotice =
  | {
      kind: "notice";
      id: number;
      message: string;
      renderMessage?: () => string;
      target?: CanvasNoticeTarget;
    }
  | {
      kind: "action";
      id: number;
      message: string;
      renderMessage?: () => string;
      onAction: () => void | Promise<void>;
    };

export interface ConfigApplicationReceipt {
  id?: string;
  kind: ConfigApplicationReceiptKind;
  nodeID: string;
  versionID?: string;
  versionNumber?: number;
  promptName?: string;
  commitSeq?: number;
  skipped?: ConfigApplicationReceiptSkipped;
  undoCommandID?: string;
}

export type VersionApplyError =
  | {
      id?: string;
      kind: "write-failed";
      nodeID: string;
      versionID?: string;
      versionNumber?: number;
      message: string;
    }
  | {
      id?: string;
      kind: "reload-failed";
      nodeID: string;
      versionID?: string;
      versionNumber?: number;
      message: string;
      pendingReceipt: ConfigApplicationReceipt;
    };

export type VersionApplyOutcome =
  | { status: "applied"; message: string }
  | { status: "write-failed"; message: string }
  | { status: "reload-failed"; message: string }
  | { status: "preview-changed"; message: string }
  | { status: "cancelled"; message: string };

export interface VersionSwitchResult {
  apply: VersionApplyOutcome | null;
}

export interface VersionDeleteResult {
  remaining: NodeVersion[];
  collapsed: boolean;
}

export interface ViewerVersionSwitchFlow {
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
}

export interface ViewerMedia {
  nodeID?: string;
  source?: "project-asset" | "library-item";
  assetID?: string;
  blobID?: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
  metadataOpen?: boolean;
  versionID?: string;
  selectedVersionID?: string;
  versions?: NodeVersion[];
  versionTrigger?: HTMLElement | null;
  taskLocked?: boolean;
}

export interface ViewerVersionOpen {
  versionID: string;
  versions: NodeVersion[];
  selectedVersionID: string;
  returnFocus: HTMLElement | null;
}

export interface ViewerReceiptActionResult {
  ok: boolean;
  message: string;
}

export interface ViewerVersionApplyFeedback {
  activeReceipt: ConfigApplicationReceipt | null;
  undoingReceipt: boolean;
  onUndoReceipt: () => Promise<ViewerReceiptActionResult>;
  versionApplyError: VersionApplyError | null;
  reloadingError: boolean;
  undoingError: boolean;
  onRetryReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
  onUndoError: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
}

export interface HighlightedReferenceEdge {
  sourceNodeID: string;
  targetNodeID: string;
}

export interface CanvasOverlaySlotProps {
  projectID: string;
  viewer: ViewerMedia | null;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  exportViewerMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  versionSwitchFlow: ViewerVersionSwitchFlow;
  viewerTasksByID?: ReadonlyMap<string, TaskSummary>;
  viewerLatestTask?: TaskSummary;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  branchVersionToNode: (
    sourceNodeID: string,
    version: NodeVersion,
    options: BranchVersionOptions,
  ) => Promise<VersionBranchOutcome>;
  pendingViewerVideoFrameReload: PendingVideoFrameReload | null;
  extractVideoFrameFromViewer: (
    request: ViewerVideoFrameExtractRequest,
  ) => Promise<ViewerVideoFrameExtractOutcome>;
  retryViewerVideoFrameReload: () => Promise<void>;
  versionApplyFeedback: ViewerVersionApplyFeedback;
  configurationNode: string | null;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  selectedAnchor: SelectedNodeAnchor | null;
  dragging: boolean;
  configurationAnchorPending: boolean;
  configurationActiveTask: TaskSummary | undefined;
  configurationLatestTask?: TaskSummary;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  configurationTaskActionError: TaskActionFailure | undefined;
  configurationTaskActionErrorTask: TaskSummary | undefined;
  configurationTaskActionNotice: TaskActionNotice | undefined;
  taskControl?: TaskActionController;
  onTaskAction: (action: TaskLevelAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  enqueueConfigWork: (work: () => Promise<void>) => Promise<void>;
  flushPendingCanvasLayouts?: () => Promise<void>;
  undoProject: () => Promise<boolean>;
  redoProject: () => Promise<boolean>;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush: (flush: (() => void) | null) => void;
  onHighlightReferenceEdge?: (edge: HighlightedReferenceEdge | null) => void;
  onPromptMentionNodeLinked?: (sourceNodeID: string, targetNodeID: string) => Promise<void> | void;
  libraryOpen: boolean;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  selectedLibraryNode: { nodeID: string; type: NodeKind; taskLocked: boolean } | undefined;
  libraryCanvasNodes: {
    id: string;
    type: NodeKind;
    hasContent: boolean;
    taskLocked: boolean;
  }[];
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
  dropLibraryAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => Promise<void>;
  dropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  dropSavedPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<ApplyPromptOutcome>;
  dropDesignSheet: (
    sheet: DesignSheet,
    nodeID: string | undefined,
    options?: { showNotice?: boolean },
  ) => Promise<"attached" | "rejected_blank">;
  attachDesignSheet: (sheet: DesignSheet, nodeID: string) => Promise<void>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => Promise<ApplyPromptOutcome>;
  openLibraryViewer: (asset: Asset) => void;
  openLibraryItemViewer: (item: AssetItem) => void;
  openSaveAsset: (asset: Asset) => void;
  saveLibrarySource: SaveToLibrarySource | null;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  saveDesignSheetSource: SaveDesignSheetSource | null;
  setSaveDesignSheetSource: Dispatch<SetStateAction<SaveDesignSheetSource | null>>;
  savePromptSource: SavePromptSource | null;
  setSavePromptSource: Dispatch<SetStateAction<SavePromptSource | null>>;
  imageEditTarget: DerivedImageEditTarget | null;
  openImageEditFromViewer: (target: DerivedImageEditTarget) => void;
  closeImageEdit: () => void;
  commitImageEdit: (commit: DerivedImageCommit) => Promise<void>;
  videoTrimTarget: VideoTrimTarget | null;
  openVideoTrimFromViewer: (target: VideoTrimTarget) => void;
  closeVideoTrim: () => void;
  commitVideoTrim: (commit: VideoTrimCommitInput) => Promise<void>;
  videoSpeedTarget: VideoSpeedTarget | null;
  openVideoSpeedFromViewer: (target: VideoSpeedTarget) => void;
  closeVideoSpeed: () => void;
  commitVideoSpeed: (commit: VideoSpeedCommitInput) => Promise<void>;
  audioFadeTarget: AudioFadeTarget | null;
  openAudioFadeFromViewer: (target: AudioFadeTarget) => void;
  closeAudioFade: () => void;
  commitAudioFade: (commit: AudioFadeCommitInput) => Promise<void>;
  videoMuxTarget: VideoMuxTarget | null;
  openVideoMuxFromViewer: (target: VideoMuxTarget) => void;
  closeVideoMux: () => void;
  commitVideoMux: (commit: VideoMuxCommitInput) => Promise<void>;
  videoOverlayTextTarget: VideoOverlayTextTarget | null;
  openVideoOverlayTextFromViewer: (target: VideoOverlayTextTarget) => void;
  closeVideoOverlayText: () => void;
  commitVideoOverlayText: (commit: VideoOverlayTextCommitInput) => Promise<void>;
  videoWatermarkTarget: VideoWatermarkTarget | null;
  openVideoWatermarkFromViewer: (target: VideoWatermarkTarget) => void;
  closeVideoWatermark: () => void;
  commitVideoWatermark: (commit: VideoWatermarkCommitInput) => Promise<void>;
  showNotice: (text: string, target?: CanvasNoticeTarget, options?: CanvasNoticeOptions) => void;
}
