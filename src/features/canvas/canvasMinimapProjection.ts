import type { Viewport } from "@xyflow/react";
import type { CanvasGroup, CanvasNode } from "@/api/client";
import { resolveCanvasGroupColor, type CanvasGroupColorKey } from "./canvasGroupColors";
import { projectCanvasGroups, type GroupLayoutOverlay } from "./canvasGroupGeometry";
import { resolveCanvasNodeBounds, type BoundsFlow } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export const MINIMAP_DEFAULT_WIDTH = 200;
export const MINIMAP_DEFAULT_HEIGHT = 128;
export const MINIMAP_CLICK_DRAG_THRESHOLD_PX = 3;

const MINIMAP_PADDING_RATIO = 0.1;
const MINIMAP_MIN_NODE_WIDTH = 3;
const MINIMAP_MIN_NODE_HEIGHT = 2;
const MINIMAP_MIN_GROUP_WIDTH = 5;
const MINIMAP_MIN_GROUP_HEIGHT = 4;
const MINIMAP_MIN_VIEWPORT_WIDTH = 12;
const MINIMAP_MIN_VIEWPORT_HEIGHT = 8;
// 对齐 @xyflow/system 的 SELECTED_NODE_Z（elevateNodesOnSelect 默认值），确保首帧未入 internal 表时选中置顶一致
const SELECTED_NODE_Z_OFFSET = 1000;
const MINIMAP_FRAME_SCALE_REL_EPS = 1e-3;
const MINIMAP_FRAME_ORIGIN_PX_EPS = 0.25;

export interface MinimapRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface MinimapProjectedNode extends MinimapRect {
  readonly id: string;
  readonly selected: boolean;
}

interface MinimapProjectedGroup extends MinimapRect {
  readonly id: string;
  readonly color: CanvasGroupColorKey;
  readonly selected: boolean;
}

export interface MinimapPoint {
  readonly x: number;
  readonly y: number;
}

export interface MinimapFrame {
  readonly scale: number;
  readonly worldOriginX: number;
  readonly worldOriginY: number;
}

export interface MinimapProjection extends MinimapFrame {
  readonly groups: readonly MinimapProjectedGroup[];
  readonly nodes: readonly MinimapProjectedNode[];
  readonly viewportRect: MinimapRect;
}

export interface MinimapProjectionInput {
  readonly nodes: readonly CanvasFlowNode[];
  readonly records: readonly CanvasNode[];
  readonly groups?: readonly CanvasGroup[];
  readonly overlays?: Readonly<Record<string, GroupLayoutOverlay>>;
  readonly groupZOverrides?: Readonly<Record<string, number>>;
  readonly selectedGroupID?: string | null;
  readonly flow: BoundsFlow | null;
  readonly transform: readonly [number, number, number];
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly minimapWidth: number;
  readonly minimapHeight: number;
  readonly frozenFrame?: MinimapFrame | null;
}

export interface ComputeMinimapDragViewportInput {
  readonly pointer: MinimapPoint;
  readonly grabOffsetWorld: MinimapPoint;
  readonly frame: MinimapFrame;
  readonly zoom: number;
  readonly containerWidth: number;
  readonly containerHeight: number;
}

function isValidMinimapFrame(frame: MinimapFrame | null | undefined): frame is MinimapFrame {
  return Boolean(
    frame &&
    Number.isFinite(frame.scale) &&
    frame.scale > 0 &&
    Number.isFinite(frame.worldOriginX) &&
    Number.isFinite(frame.worldOriginY),
  );
}

interface MinimapLayout {
  readonly viewportWorld: MinimapRect;
  readonly groups: Array<{
    id: string;
    color: CanvasGroupColorKey;
    selected: boolean;
    bounds: MinimapRect;
  }>;
  readonly items: Array<{ id: string; selected: boolean; stackZ: number; bounds: MinimapRect }>;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function resolveMinimapLayout(
  input: Omit<MinimapProjectionInput, "frozenFrame">,
): MinimapLayout | null {
  const {
    nodes,
    records,
    groups = [],
    overlays = {},
    groupZOverrides = {},
    selectedGroupID = null,
    flow,
    transform,
    containerWidth,
    containerHeight,
    minimapWidth,
    minimapHeight,
  } = input;
  const [translateX, translateY, zoom] = transform;
  if (
    !Number.isFinite(zoom) ||
    zoom <= 0 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    !Number.isFinite(containerHeight) ||
    containerHeight <= 0 ||
    !Number.isFinite(minimapWidth) ||
    minimapWidth <= 0 ||
    !Number.isFinite(minimapHeight) ||
    minimapHeight <= 0
  ) {
    return null;
  }

  const viewportWorld: MinimapRect = {
    x: -translateX / zoom,
    y: -translateY / zoom,
    width: containerWidth / zoom,
    height: containerHeight / zoom,
  };

  let minX = viewportWorld.x;
  let minY = viewportWorld.y;
  let maxX = viewportWorld.x + viewportWorld.width;
  let maxY = viewportWorld.y + viewportWorld.height;

  const recordsByID = new Map(records.map((record) => [record.node.id, record]));
  const items: Array<{ id: string; selected: boolean; stackZ: number; bounds: MinimapRect }> = [];

  for (const node of nodes) {
    const bounds = resolveCanvasNodeBounds(node.id, flow, node, recordsByID.get(node.id));
    if (!bounds) continue;
    const internalZ = flow?.getInternalNode?.(node.id)?.internals?.z;
    const stackZ =
      typeof internalZ === "number" && Number.isFinite(internalZ)
        ? internalZ
        : (node.zIndex ?? 0) + (node.selected ? SELECTED_NODE_Z_OFFSET : 0);
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.width);
    maxY = Math.max(maxY, bounds.y + bounds.height);
    items.push({ id: node.id, selected: Boolean(node.selected), stackZ, bounds });
  }
  items.sort((left, right) => left.stackZ - right.stackZ);

  const projectedGroups = projectCanvasGroups({
    groups,
    records,
    nodes,
    overlays,
    groupZOverrides,
    flow,
  }).map((projection) => {
    const { bounds, group } = projection;
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.width);
    maxY = Math.max(maxY, bounds.y + bounds.height);
    return {
      id: group.id,
      color: resolveCanvasGroupColor(group.color),
      selected: selectedGroupID === group.id,
      bounds,
    };
  });

  return { viewportWorld, groups: projectedGroups, items, minX, minY, maxX, maxY };
}

function computeDynamicFrameFromLayout(
  layout: MinimapLayout,
  minimapWidth: number,
  minimapHeight: number,
): MinimapFrame {
  const { minX, minY, maxX, maxY, viewportWorld } = layout;
  const rawWidth = maxX - minX;
  const rawHeight = maxY - minY;
  const padX = rawWidth * MINIMAP_PADDING_RATIO;
  const padY = rawHeight * MINIMAP_PADDING_RATIO;
  const paddedMinX = minX - padX;
  const paddedMinY = minY - padY;
  const paddedWidth = Math.max(rawWidth + padX * 2, viewportWorld.width);
  const paddedHeight = Math.max(rawHeight + padY * 2, viewportWorld.height);

  const scale = Math.min(minimapWidth / paddedWidth, minimapHeight / paddedHeight);
  const worldSpanWidth = minimapWidth / scale;
  const worldSpanHeight = minimapHeight / scale;
  return {
    scale,
    worldOriginX: paddedMinX - (worldSpanWidth - paddedWidth) / 2,
    worldOriginY: paddedMinY - (worldSpanHeight - paddedHeight) / 2,
  };
}

export function computeMinimapDynamicFrame(
  input: Omit<MinimapProjectionInput, "frozenFrame">,
): MinimapFrame | null {
  const layout = resolveMinimapLayout(input);
  if (!layout) return null;
  return computeDynamicFrameFromLayout(layout, input.minimapWidth, input.minimapHeight);
}

export function minimapFramesClose(left: MinimapFrame, right: MinimapFrame): boolean {
  const maxScale = Math.max(left.scale, right.scale);
  if (maxScale <= 0) return true;
  return (
    Math.abs(left.scale - right.scale) <= maxScale * MINIMAP_FRAME_SCALE_REL_EPS &&
    Math.abs(left.worldOriginX - right.worldOriginX) * maxScale <= MINIMAP_FRAME_ORIGIN_PX_EPS &&
    Math.abs(left.worldOriginY - right.worldOriginY) * maxScale <= MINIMAP_FRAME_ORIGIN_PX_EPS
  );
}

export function interpolateMinimapFrame(
  from: MinimapFrame,
  to: MinimapFrame,
  progress: number,
): MinimapFrame {
  if (!isValidMinimapFrame(from) || !isValidMinimapFrame(to)) return to;
  const clamped = Math.min(Math.max(progress, 0), 1);
  if (clamped === 0) return from;
  if (clamped === 1) return to;
  // 按世界跨度（1 / scale）线性插值，避免大跨度边界恢复时缩放集中在动画尾段突跳
  const fromInvScale = 1 / from.scale;
  const toInvScale = 1 / to.scale;
  return {
    scale: 1 / (fromInvScale + (toInvScale - fromInvScale) * clamped),
    worldOriginX: from.worldOriginX + (to.worldOriginX - from.worldOriginX) * clamped,
    worldOriginY: from.worldOriginY + (to.worldOriginY - from.worldOriginY) * clamped,
  };
}

export function projectCanvasMinimap(input: MinimapProjectionInput): MinimapProjection | null {
  const layout = resolveMinimapLayout(input);
  if (!layout) return null;
  const { viewportWorld, groups, items } = layout;
  const { scale, worldOriginX, worldOriginY } = isValidMinimapFrame(input.frozenFrame)
    ? input.frozenFrame
    : computeDynamicFrameFromLayout(layout, input.minimapWidth, input.minimapHeight);

  const projectRectWithMinSize = (
    rect: MinimapRect,
    minWidth: number,
    minHeight: number,
  ): MinimapRect => {
    const centerX = (rect.x + rect.width / 2 - worldOriginX) * scale;
    const centerY = (rect.y + rect.height / 2 - worldOriginY) * scale;
    const width = Math.max(rect.width * scale, minWidth);
    const height = Math.max(rect.height * scale, minHeight);
    return {
      x: centerX - width / 2,
      y: centerY - height / 2,
      width,
      height,
    };
  };

  return {
    groups: groups.map((group) => ({
      id: group.id,
      color: group.color,
      selected: group.selected,
      ...projectRectWithMinSize(group.bounds, MINIMAP_MIN_GROUP_WIDTH, MINIMAP_MIN_GROUP_HEIGHT),
    })),
    nodes: items.map((item) => ({
      id: item.id,
      selected: item.selected,
      ...projectRectWithMinSize(item.bounds, MINIMAP_MIN_NODE_WIDTH, MINIMAP_MIN_NODE_HEIGHT),
    })),
    viewportRect: projectRectWithMinSize(
      viewportWorld,
      MINIMAP_MIN_VIEWPORT_WIDTH,
      MINIMAP_MIN_VIEWPORT_HEIGHT,
    ),
    scale,
    worldOriginX,
    worldOriginY,
  };
}

export function buildMinimapMaskPath(
  minimapWidth: number,
  minimapHeight: number,
  viewportRect: MinimapRect,
): string {
  const { x: left, y: top, width, height } = viewportRect;
  return `M0 0H${minimapWidth}V${minimapHeight}H0Z M${left} ${top}H${left + width}V${top + height}H${left}Z`;
}

export function isPointInMinimapRect(point: MinimapPoint, rect: MinimapRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

export function minimapPointToWorld(point: MinimapPoint, frame: MinimapFrame): MinimapPoint {
  return {
    x: frame.worldOriginX + point.x / frame.scale,
    y: frame.worldOriginY + point.y / frame.scale,
  };
}

export function minimapViewportCenterWorld(
  transform: readonly [number, number, number],
  containerWidth: number,
  containerHeight: number,
): MinimapPoint {
  const [translateX, translateY, zoom] = transform;
  return {
    x: (-translateX + containerWidth / 2) / zoom,
    y: (-translateY + containerHeight / 2) / zoom,
  };
}

export function viewportCenteredOnWorld(
  worldCenter: MinimapPoint,
  zoom: number,
  containerWidth: number,
  containerHeight: number,
): Viewport {
  return {
    x: containerWidth / 2 - worldCenter.x * zoom,
    y: containerHeight / 2 - worldCenter.y * zoom,
    zoom,
  };
}

export function computeMinimapDragViewport(input: ComputeMinimapDragViewportInput): Viewport {
  const pointerWorld = minimapPointToWorld(input.pointer, input.frame);
  return viewportCenteredOnWorld(
    {
      x: pointerWorld.x - input.grabOffsetWorld.x,
      y: pointerWorld.y - input.grabOffsetWorld.y,
    },
    input.zoom,
    input.containerWidth,
    input.containerHeight,
  );
}
