export interface ImageEditorSize {
  readonly width: number;
  readonly height: number;
}

export interface ImageEditorPoint {
  readonly x: number;
  readonly y: number;
}

export interface ImageEditorViewportState {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

export interface ImageEditorViewportGeometry {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly fitScale: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly scale: number;
  readonly panX: number;
  readonly panY: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly renderedWidth: number;
  readonly renderedHeight: number;
}

export const IMAGE_EDITOR_STAGE_PADDING = 32;
const MIN_RELATIVE_ZOOM = 0.5;
const MAX_RELATIVE_ZOOM = 8;
const ZOOM_STEP_FACTOR = 1.25;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function positiveFinite(value: number, fallback = 1): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function computeFitScale(
  stage: ImageEditorSize,
  image: ImageEditorSize,
  padding = IMAGE_EDITOR_STAGE_PADDING,
): number {
  const imageWidth = positiveFinite(image.width, 0);
  const imageHeight = positiveFinite(image.height, 0);
  if (imageWidth === 0 || imageHeight === 0) return 1;

  const safePadding = Number.isFinite(padding) && padding > 0 ? padding : 0;
  const stageWidth = positiveFinite(stage.width, 0);
  const stageHeight = positiveFinite(stage.height, 0);
  if (stageWidth === 0 || stageHeight === 0) return 1;

  const availableWidth = Math.max(1, stageWidth - safePadding * 2);
  const availableHeight = Math.max(1, stageHeight - safePadding * 2);
  return Math.min(availableWidth / imageWidth, availableHeight / imageHeight);
}

// 保证 100% 实际像素视图（zoom = 1）在任意原图尺寸下始终落在合法缩放区间内
function computeZoomBounds(fitScale: number): { minZoom: number; maxZoom: number } {
  const safeFit = positiveFinite(fitScale, 1);
  return {
    minZoom: Math.min(1, safeFit * MIN_RELATIVE_ZOOM),
    maxZoom: Math.max(1, safeFit * MAX_RELATIVE_ZOOM),
  };
}

function clampZoom(zoom: number, fitScale: number): number {
  const { minZoom, maxZoom } = computeZoomBounds(fitScale);
  return clamp(positiveFinite(zoom, fitScale), minZoom, maxZoom);
}

export function createFitViewportState(
  stage: ImageEditorSize,
  image: ImageEditorSize,
  padding = IMAGE_EDITOR_STAGE_PADDING,
): ImageEditorViewportState {
  return {
    zoom: computeFitScale(stage, image, padding),
    panX: 0,
    panY: 0,
  };
}

export function createActualSizeViewportState(): ImageEditorViewportState {
  return {
    zoom: 1,
    panX: 0,
    panY: 0,
  };
}

export function computeViewportGeometry(
  stage: ImageEditorSize,
  image: ImageEditorSize,
  state: ImageEditorViewportState,
  padding = IMAGE_EDITOR_STAGE_PADDING,
): ImageEditorViewportGeometry {
  const stageWidth = positiveFinite(stage.width, 0);
  const stageHeight = positiveFinite(stage.height, 0);
  const imageWidth = positiveFinite(image.width, 0);
  const imageHeight = positiveFinite(image.height, 0);
  const fitScale = computeFitScale(stage, image, padding);
  const { minZoom, maxZoom } = computeZoomBounds(fitScale);
  const scale = clamp(positiveFinite(state.zoom, fitScale), minZoom, maxZoom);
  const panX = Number.isFinite(state.panX) ? state.panX : 0;
  const panY = Number.isFinite(state.panY) ? state.panY : 0;
  const renderedWidth = imageWidth * scale;
  const renderedHeight = imageHeight * scale;
  const offsetX = (stageWidth - renderedWidth) / 2 + panX;
  const offsetY = (stageHeight - renderedHeight) / 2 + panY;

  return {
    stageWidth,
    stageHeight,
    imageWidth,
    imageHeight,
    fitScale,
    minZoom,
    maxZoom,
    scale,
    panX,
    panY,
    offsetX,
    offsetY,
    renderedWidth,
    renderedHeight,
  };
}

export function imageToStage(
  geometry: ImageEditorViewportGeometry,
  point: ImageEditorPoint,
): ImageEditorPoint {
  return {
    x: geometry.offsetX + point.x * geometry.scale,
    y: geometry.offsetY + point.y * geometry.scale,
  };
}

export function stageToImage(
  geometry: ImageEditorViewportGeometry,
  point: ImageEditorPoint,
): ImageEditorPoint {
  const scale = positiveFinite(geometry.scale, 1);
  return {
    x: (point.x - geometry.offsetX) / scale,
    y: (point.y - geometry.offsetY) / scale,
  };
}

export interface ZoomViewportAtPointInput {
  readonly stage: ImageEditorSize;
  readonly image: ImageEditorSize;
  readonly state: ImageEditorViewportState;
  readonly nextZoom: number;
  readonly anchor: ImageEditorPoint;
  readonly padding?: number;
}

export function zoomViewportAtPoint({
  stage,
  image,
  state,
  nextZoom,
  anchor,
  padding = IMAGE_EDITOR_STAGE_PADDING,
}: ZoomViewportAtPointInput): ImageEditorViewportState {
  const before = computeViewportGeometry(stage, image, state, padding);
  const imagePoint = stageToImage(before, anchor);
  const scale = clamp(positiveFinite(nextZoom, before.scale), before.minZoom, before.maxZoom);
  const baseOffsetX = (before.stageWidth - before.imageWidth * scale) / 2;
  const baseOffsetY = (before.stageHeight - before.imageHeight * scale) / 2;
  return {
    zoom: scale,
    panX: anchor.x - imagePoint.x * scale - baseOffsetX,
    panY: anchor.y - imagePoint.y * scale - baseOffsetY,
  };
}

export function panViewportBy(
  state: ImageEditorViewportState,
  deltaX: number,
  deltaY: number,
): ImageEditorViewportState {
  return {
    zoom: state.zoom,
    panX: state.panX + (Number.isFinite(deltaX) ? deltaX : 0),
    panY: state.panY + (Number.isFinite(deltaY) ? deltaY : 0),
  };
}

export function stepZoom(currentZoom: number, fitScale: number, direction: "in" | "out"): number {
  const factor = direction === "in" ? ZOOM_STEP_FACTOR : 1 / ZOOM_STEP_FACTOR;
  return clampZoom(currentZoom * factor, fitScale);
}

// 触发条件：合成 PointerEvent 或已被取消/释放的 pointerId；
// 移除后故障：setPointerCapture 抛出未捕获 NotFoundError 中断拖拽/平移启动；
// 守卫测试：tests/imageEditorModal.test.tsx
export function tryCapturePointer(element: HTMLElement, pointerId: number): void {
  if (typeof element.setPointerCapture !== "function") return;
  try {
    element.setPointerCapture(pointerId);
  } catch {
    // 合成事件或无效 pointerId 不阻断同节点指针事件回退
  }
}

// 触发条件：pointerup/cancel/lostpointercapture 重复触发或合成事件未捕获过该指针；
// 移除后故障：releasePointerCapture 抛出未捕获 NotFoundError 中断状态复位；
// 守卫测试：tests/imageEditorModal.test.tsx
export function tryReleasePointer(element: HTMLElement, pointerId: number): void {
  if (typeof element.releasePointerCapture !== "function") return;
  try {
    element.releasePointerCapture(pointerId);
  } catch {
    // 仅在指针仍处于捕获态时释放
  }
}
