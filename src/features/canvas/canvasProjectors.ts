import type { NodeVersion } from "@/api/client";
import type {
  CanvasOverlaySlotProps,
  ConfigApplicationReceipt,
  VersionApplyError,
  ViewerMedia,
  ViewerReceiptActionResult,
} from "@/components/shared/workspaceContracts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export interface ViewerApplyFeedbackSource {
  readonly activeReceipt: ConfigApplicationReceipt | null;
  readonly undoingReceipt: boolean;
  readonly undoActiveReceipt: () => Promise<ViewerReceiptActionResult>;
  readonly versionApplyError: VersionApplyError | null;
  readonly reloadingVersionApplyError: boolean;
  readonly undoingVersionApplyError: boolean;
  readonly retryVersionApplyReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
  readonly undoVersionApplyError: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
}

export function projectViewerApplyFeedback(
  viewerNodeID: string | undefined,
  source: ViewerApplyFeedbackSource,
): CanvasOverlaySlotProps["versionApplyFeedback"] {
  return {
    activeReceipt:
      viewerNodeID && source.activeReceipt?.nodeID === viewerNodeID ? source.activeReceipt : null,
    undoingReceipt: source.undoingReceipt,
    onUndoReceipt: source.undoActiveReceipt,
    versionApplyError:
      viewerNodeID && source.versionApplyError?.nodeID === viewerNodeID
        ? source.versionApplyError
        : null,
    reloadingError: source.reloadingVersionApplyError,
    undoingError: source.undoingVersionApplyError,
    onRetryReload: source.retryVersionApplyReload,
    onUndoError: source.undoVersionApplyError,
  };
}

export function projectViewerMedia(
  viewer: ViewerMedia | null,
  nodes: readonly CanvasFlowNode[],
): ViewerMedia | null {
  if (!viewer?.nodeID) return viewer;
  const node = nodes.find((candidate) => candidate.id === viewer.nodeID);
  if (!node) return viewer;
  const selectedVersionID = node.data.selectedVersionID;
  const taskLocked = Boolean(node.data.taskLocked);
  if (viewer.selectedVersionID === selectedVersionID && Boolean(viewer.taskLocked) === taskLocked) {
    return viewer;
  }
  return { ...viewer, selectedVersionID, taskLocked };
}

export function projectViewerVersions(
  viewer: ViewerMedia | null,
  nodeID: string,
  versions: readonly NodeVersion[],
): ViewerMedia | null {
  if (!viewer || viewer.nodeID !== nodeID || viewer.versions === undefined) return viewer;
  if (
    viewer.versions.length === versions.length &&
    viewer.versions.every((version, index) => {
      const other = versions[index];
      return (
        version.id === other?.id &&
        version.task_id === other.task_id &&
        version.candidate_index === other.candidate_index &&
        version.version_number === other.version_number &&
        version.output_asset_id === other.output_asset_id &&
        version.media?.media_url === other.media?.media_url
      );
    })
  ) {
    return viewer;
  }
  return { ...viewer, versions: [...versions] };
}

const EMPTY_LIBRARY_NODES: CanvasOverlaySlotProps["libraryCanvasNodes"] = [];

export function projectSelectedLibraryNode(
  libraryOpen: boolean,
  nodes: readonly CanvasFlowNode[],
): CanvasOverlaySlotProps["selectedLibraryNode"] {
  if (!libraryOpen) return undefined;
  const selected = nodes.filter((node) => node.selected);
  if (selected.length !== 1) return undefined;
  const match = selected[0]!;
  return {
    nodeID: match.id,
    type: match.type ?? "image",
    taskLocked: Boolean(match.data.taskLocked),
  };
}

export function projectLibraryCanvasNodes(
  libraryOpen: boolean,
  nodes: readonly CanvasFlowNode[],
): CanvasOverlaySlotProps["libraryCanvasNodes"] {
  if (!libraryOpen) return EMPTY_LIBRARY_NODES;
  return nodes.map((candidate) => ({
    id: candidate.id,
    type: candidate.type ?? "image",
    hasContent: Boolean(candidate.data.currentAssetID || candidate.data.media),
    taskLocked: Boolean(candidate.data.taskLocked),
  }));
}
