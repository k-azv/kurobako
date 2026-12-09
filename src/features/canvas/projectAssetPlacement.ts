import type { Asset } from "@/api/client";
import { isMediaKind } from "@/features/media/mediaAssets";

type CanvasPoint = { x: number; y: number };
export type ProjectAssetCommit = (nodeID: string) => void;

export interface ProjectAssetPlacementDependencies {
  screenToFlowPosition: (point: CanvasPoint) => CanvasPoint;
  createCanvasNodeFromAsset: (
    assetID: string,
    flowX: number,
    flowY: number,
  ) => Promise<{ node: { id: string } }>;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  onCommitted: ProjectAssetCommit;
}

export interface ProjectAssetPlacementResult {
  nodeID: string;
  refreshError: unknown | null;
}

export async function createCanvasNodeFromProjectAsset(
  asset: Asset,
  screenPoint: CanvasPoint,
  nodeOffset: CanvasPoint,
  dependencies: ProjectAssetPlacementDependencies,
): Promise<ProjectAssetPlacementResult> {
  if (!isMediaKind(asset.kind)) throw new Error("该素材不能放入画布");
  const position = dependencies.screenToFlowPosition(screenPoint);
  const created = await dependencies.createCanvasNodeFromAsset(
    asset.id,
    position.x + nodeOffset.x,
    position.y + nodeOffset.y,
  );
  const nodeID = created.node.id;

  dependencies.onCommitted(nodeID);
  try {
    await dependencies.reloadCanvas(nodeID);
    return { nodeID, refreshError: null };
  } catch (cause) {
    return { nodeID, refreshError: cause };
  }
}
