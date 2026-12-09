import type { Edge, ReactFlowInstance, XYPosition } from "@xyflow/react";
import type { Asset } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { ProjectAssetCommit } from "@/components/shared/workspaceContracts";
import { isMediaKind } from "@/lib/mediaAssets";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;

type CanvasPoint = { x: number; y: number };
export type { ProjectAssetCommit };

export const mediaNodeOffset = { x: -112, y: -63 };
const defaultNodeSize = { width: 224, height: 126 };
const widePlacementOffsets = [
  { x: 0, y: 0 },
  { x: 260, y: 0 },
  { x: -260, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 260, y: 150 },
  { x: -260, y: -150 },
  { x: 260, y: -150 },
  { x: -260, y: 150 },
] as const;
const narrowPlacementOffsets = [
  { x: 0, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 0, y: 300 },
  { x: 0, y: -300 },
  { x: 0, y: 450 },
  { x: 0, y: -450 },
] as const;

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

export function defaultNodePlacement(
  flow: FlowInstance,
  canvas: HTMLElement | null,
  count: number,
): XYPosition {
  const canvasBounds = canvas?.getBoundingClientRect();
  const legacy = {
    x: 100 + (count % 3) * 280,
    y: 100 + Math.floor(count / 3) * 190,
  };
  if (canvasBounds) {
    const topLeft = flow.flowToScreenPosition(legacy);
    const bottomRight = flow.flowToScreenPosition({
      x: legacy.x + defaultNodeSize.width,
      y: legacy.y + defaultNodeSize.height,
    });
    if (
      topLeft.x >= canvasBounds.left + 16 &&
      topLeft.y >= canvasBounds.top + 16 &&
      bottomRight.x <= canvasBounds.right - 16 &&
      bottomRight.y <= canvasBounds.bottom - 16
    ) {
      return legacy;
    }
  }
  const screenCenter = visibleCanvasCenter(canvas);
  const placementOffsets = window.innerWidth >= 760 ? widePlacementOffsets : narrowPlacementOffsets;
  const slot = placementOffsets[count % placementOffsets.length]!;
  const zoom = flow.getZoom();
  const nodeScreenWidth = defaultNodeSize.width * zoom;
  const nodeScreenHeight = defaultNodeSize.height * zoom;
  let targetScreenX = screenCenter.x + slot.x - nodeScreenWidth / 2;
  let targetScreenY = screenCenter.y + slot.y - nodeScreenHeight / 2;
  if (canvasBounds) {
    const minScreenX = canvasBounds.left + 16;
    const maxScreenX = Math.max(minScreenX, canvasBounds.right - 16 - nodeScreenWidth);
    const minScreenY = canvasBounds.top + 16;
    const maxScreenY = Math.max(minScreenY, canvasBounds.bottom - 16 - nodeScreenHeight);
    targetScreenX = Math.min(Math.max(targetScreenX, minScreenX), maxScreenX);
    targetScreenY = Math.min(Math.max(targetScreenY, minScreenY), maxScreenY);
  }
  return flow.screenToFlowPosition({
    x: targetScreenX,
    y: targetScreenY,
  });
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
