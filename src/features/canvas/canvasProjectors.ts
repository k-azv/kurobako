import type { NodeVersion } from "@/api/client";
import type { ViewerMedia } from "@/components/shared/workspaceContracts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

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
