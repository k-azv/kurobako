import type { Edge, ReactFlowInstance, XYPosition } from "@xyflow/react";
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

interface PlacementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function isSlotOccupied(candidate: XYPosition, existing: readonly PlacementBox[]): boolean {
  const right = candidate.x + defaultNodeSize.width;
  const bottom = candidate.y + defaultNodeSize.height;
  return existing.some(
    (box) =>
      candidate.x < box.x + box.width &&
      right > box.x &&
      candidate.y < box.y + box.height &&
      bottom > box.y,
  );
}

function hasNearbyNode(candidate: XYPosition, existing: readonly PlacementBox[]): boolean {
  return existing.some(
    (box) => Math.abs(candidate.x - box.x) < 24 && Math.abs(candidate.y - box.y) < 24,
  );
}

export function defaultNodePlacement(
  flow: FlowInstance,
  canvas: HTMLElement | null,
  existingNodes: readonly { x: number; y: number; width?: number; height?: number }[] = [],
): XYPosition {
  const existing: PlacementBox[] = existingNodes.map((node) => ({
    x: node.x,
    y: node.y,
    width: node.width && node.width > 0 ? node.width : defaultNodeSize.width,
    height: node.height && node.height > 0 ? node.height : defaultNodeSize.height,
  }));
  const count = existing.length;
  const canvasBounds = canvas?.getBoundingClientRect();
  if (canvasBounds) {
    for (let index = count; index < count + existing.length + 1; index += 1) {
      const legacy = {
        x: 100 + (index % 3) * 280,
        y: 100 + Math.floor(index / 3) * 190,
      };
      const topLeft = flow.flowToScreenPosition(legacy);
      const bottomRight = flow.flowToScreenPosition({
        x: legacy.x + defaultNodeSize.width,
        y: legacy.y + defaultNodeSize.height,
      });
      if (
        topLeft.x < canvasBounds.left + 16 ||
        topLeft.y < canvasBounds.top + 16 ||
        bottomRight.x > canvasBounds.right - 16 ||
        bottomRight.y > canvasBounds.bottom - 16
      ) {
        break;
      }
      if (!isSlotOccupied(legacy, existing)) {
        return legacy;
      }
    }
  }

  const screenCenter = visibleCanvasCenter(canvas);
  const placementOffsets = window.innerWidth >= 760 ? widePlacementOffsets : narrowPlacementOffsets;
  const zoom = flow.getZoom();
  const nodeScreenWidth = defaultNodeSize.width * zoom;
  const nodeScreenHeight = defaultNodeSize.height * zoom;
  const clampToCanvas = (screenX: number, screenY: number) => {
    if (!canvasBounds) return { x: screenX, y: screenY };
    const minScreenX = canvasBounds.left + 16;
    const maxScreenX = Math.max(minScreenX, canvasBounds.right - 16 - nodeScreenWidth);
    const minScreenY = canvasBounds.top + 16;
    const maxScreenY = Math.max(minScreenY, canvasBounds.bottom - 16 - nodeScreenHeight);
    return {
      x: Math.min(Math.max(screenX, minScreenX), maxScreenX),
      y: Math.min(Math.max(screenY, minScreenY), maxScreenY),
    };
  };

  for (let offsetIndex = 0; offsetIndex < placementOffsets.length; offsetIndex += 1) {
    const slot = placementOffsets[(count + offsetIndex) % placementOffsets.length]!;
    const targetScreen = clampToCanvas(
      screenCenter.x + slot.x - nodeScreenWidth / 2,
      screenCenter.y + slot.y - nodeScreenHeight / 2,
    );
    const candidate = flow.screenToFlowPosition(targetScreen);
    if (!isSlotOccupied(candidate, existing)) {
      return candidate;
    }
  }

  const baseFlow = flow.screenToFlowPosition(
    clampToCanvas(screenCenter.x - nodeScreenWidth / 2, screenCenter.y - nodeScreenHeight / 2),
  );
  // 固定偏移耗尽或窄窗 clamp 重叠时继续扩展：窄窗沿可视区阶梯错位，宽窗向外扩展无重叠网格
  if (window.innerWidth < 760) {
    for (let step = 1; step <= existing.length + placementOffsets.length + 1; step += 1) {
      const candidate = { x: baseFlow.x + step * 36, y: baseFlow.y + step * 32 };
      if (!hasNearbyNode(candidate, existing)) {
        return candidate;
      }
    }
  }
  const safeZoom = Math.max(zoom, 0.25);
  const stepX = Math.max(260 / safeZoom, defaultNodeSize.width + 36);
  const stepY = Math.max(150 / safeZoom, defaultNodeSize.height + 24);
  for (let ring = 2; ring <= existing.length + 3; ring += 1) {
    for (let gy = -ring; gy <= ring; gy += 1) {
      for (let gx = -ring; gx <= ring; gx += 1) {
        if (Math.abs(gx) !== ring && Math.abs(gy) !== ring) continue;
        const candidate = { x: baseFlow.x + gx * stepX, y: baseFlow.y + gy * stepY };
        if (!isSlotOccupied(candidate, existing)) {
          return candidate;
        }
      }
    }
  }
  return baseFlow;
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
