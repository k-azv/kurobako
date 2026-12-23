import type { Edge, ReactFlowInstance, XYPosition } from "@xyflow/react";
import type { Asset } from "@/api/client";
import { activeMessages } from "@/lib/i18n";
import type { NodeKind } from "@/components/nodeKinds";
import type { ProjectAssetCommit } from "@/components/shared/workspaceContracts";
import { isMediaKind } from "@/lib/mediaAssets";
import { resolveNodeDisplaySize } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;

type CanvasPoint = { x: number; y: number };
export type { ProjectAssetCommit };

export const mediaNodeOffset = { x: -112, y: -63 };
const fallbackNodeSize = resolveNodeDisplaySize({ kind: "image" });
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

interface PlacementSize {
  readonly width: number;
  readonly height: number;
}

function isSlotOccupied(
  candidate: XYPosition,
  targetSize: PlacementSize,
  existing: readonly PlacementBox[],
): boolean {
  const right = candidate.x + targetSize.width;
  const bottom = candidate.y + targetSize.height;
  return existing.some(
    (box) =>
      candidate.x < box.x + box.width &&
      right > box.x &&
      candidate.y < box.y + box.height &&
      bottom > box.y,
  );
}

export function defaultNodePlacement(
  flow: FlowInstance,
  canvas: HTMLElement | null,
  existingNodes: readonly { x: number; y: number; width?: number; height?: number }[] = [],
  targetSize: PlacementSize = fallbackNodeSize,
): XYPosition {
  const candidateSize: PlacementSize = {
    width:
      Number.isFinite(targetSize.width) && targetSize.width > 0
        ? targetSize.width
        : fallbackNodeSize.width,
    height:
      Number.isFinite(targetSize.height) && targetSize.height > 0
        ? targetSize.height
        : fallbackNodeSize.height,
  };
  const existing: PlacementBox[] = existingNodes.map((node) => ({
    x: node.x,
    y: node.y,
    width: node.width && node.width > 0 ? node.width : fallbackNodeSize.width,
    height: node.height && node.height > 0 ? node.height : fallbackNodeSize.height,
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
        x: legacy.x + candidateSize.width,
        y: legacy.y + candidateSize.height,
      });
      if (
        topLeft.x < canvasBounds.left + 16 ||
        topLeft.y < canvasBounds.top + 16 ||
        bottomRight.x > canvasBounds.right - 16 ||
        bottomRight.y > canvasBounds.bottom - 16
      ) {
        break;
      }
      if (!isSlotOccupied(legacy, candidateSize, existing)) {
        return legacy;
      }
    }
  }

  const screenCenter = visibleCanvasCenter(canvas);
  const placementOffsets = window.innerWidth >= 760 ? widePlacementOffsets : narrowPlacementOffsets;
  const zoom = flow.getZoom();
  const nodeScreenWidth = candidateSize.width * zoom;
  const nodeScreenHeight = candidateSize.height * zoom;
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
    if (!isSlotOccupied(candidate, candidateSize, existing)) {
      return candidate;
    }
  }

  const baseFlow = flow.screenToFlowPosition(
    clampToCanvas(screenCenter.x - nodeScreenWidth / 2, screenCenter.y - nodeScreenHeight / 2),
  );
  // 窄视口候选偏移耗尽后同样执行完整矩形重叠检测，被放大节点盖满时自然回落至下方外圈网格扩展
  if (window.innerWidth < 760) {
    for (let step = 1; step <= existing.length + placementOffsets.length + 1; step += 1) {
      const candidate = { x: baseFlow.x + step * 36, y: baseFlow.y + step * 32 };
      if (!isSlotOccupied(candidate, candidateSize, existing)) {
        return candidate;
      }
    }
  }
  const safeZoom = Math.max(zoom, 0.25);
  const stepX = Math.max(260 / safeZoom, candidateSize.width + 36);
  const stepY = Math.max(150 / safeZoom, candidateSize.height + 24);
  for (let ring = 2; ring <= existing.length + 3; ring += 1) {
    for (let gy = -ring; gy <= ring; gy += 1) {
      for (let gx = -ring; gx <= ring; gx += 1) {
        if (Math.abs(gx) !== ring && Math.abs(gy) !== ring) continue;
        const candidate = { x: baseFlow.x + gx * stepX, y: baseFlow.y + gy * stepY };
        if (!isSlotOccupied(candidate, candidateSize, existing)) {
          return candidate;
        }
      }
    }
  }
  const maxRight = existing.reduce(
    (right, box) => Math.max(right, box.x + box.width),
    baseFlow.x + candidateSize.width,
  );
  return { x: maxRight + 36, y: baseFlow.y };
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
