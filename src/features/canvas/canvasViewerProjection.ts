import type { ViewerMedia } from "@/features/media/MediaViewer";
import type { NodeVersion } from "@/mygo";
import type { CanvasFlowNode } from "./nodes/CanvasFlowNode";

/** Applies the live canvas node projection without replacing the viewer's preview version */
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

/** Publishes the version strip's single read into an open node history viewer */
export function projectViewerVersions(
  viewer: ViewerMedia | null,
  nodeID: string,
  versions: readonly NodeVersion[],
): ViewerMedia | null {
  if (!viewer || viewer.nodeID !== nodeID || viewer.versions === undefined) return viewer;
  if (sameVersions(viewer.versions, versions)) return viewer;
  return { ...viewer, versions: [...versions] };
}

function sameVersions(left: readonly NodeVersion[], right: readonly NodeVersion[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((version, index) => {
    const other = right[index];
    return (
      version.id === other?.id &&
      version.version_number === other.version_number &&
      version.output_asset_id === other.output_asset_id &&
      version.media?.media_url === other.media?.media_url
    );
  });
}
