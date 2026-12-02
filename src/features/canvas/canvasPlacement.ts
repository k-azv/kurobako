import type { XYPosition } from "@xyflow/react";
import type { NodeKind } from "@/components/nodeKinds";
import { type FlowInstance } from "./canvasViewState";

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
  const legacy = defaultNodePosition(count);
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

function defaultNodePosition(count: number) {
  return {
    x: 100 + (count % 3) * 280,
    y: 100 + Math.floor(count / 3) * 190,
  };
}

export function isNodeKind(value: string): value is NodeKind {
  return value === "text" || value === "image" || value === "video" || value === "audio";
}
