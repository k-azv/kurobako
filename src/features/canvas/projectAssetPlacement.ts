import type { Edge, ReactFlowInstance } from "@xyflow/react";
import type { Asset } from "@/api/client";
import { activeMessages } from "@/lib/i18n";
import type { NodeKind } from "@/components/nodeKinds";
import type { ProjectAssetCommit } from "@/components/shared/workspaceContracts";
import { isMediaKind } from "@/lib/mediaAssets";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;

type CanvasPoint = { x: number; y: number };
export type { ProjectAssetCommit };

export const mediaNodeOffset = { x: -112, y: -63 };

export function visibleCanvasCenter(canvas: HTMLElement | null): { x: number; y: number } {
  const bounds = canvas?.getBoundingClientRect();
  if (!bounds) {
    return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }
  return {
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
  };
}

export function isNodeKind(value: string): value is NodeKind {
  return value === "text" || value === "image" || value === "video" || value === "audio";
}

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
  if (!isMediaKind(asset.kind)) throw new Error(activeMessages().canvasAssetCannotPlace());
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
