import type { ImageCropAspectRatio } from "@/lib/imageCrop";

export interface ImageCropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type CropHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move";

export interface ImageCropState {
  readonly rect: ImageCropRect;
  readonly aspectPreset: ImageCropAspectRatio;
}

export interface CropOutputFormat {
  readonly mimeType: "image/png" | "image/jpeg";
  readonly fileName: string;
  readonly quality: number | undefined;
}

export type ExportCroppedImageErrorCode =
  | "invalid_dimensions"
  | "exceeds_side_limit"
  | "exceeds_pixel_limit"
  | "canvas_unavailable"
  | "encode_failed";

export type ExportCroppedImageResult =
  | {
      readonly ok: true;
      readonly blob: Blob;
      readonly fileName: string;
      readonly mimeType: "image/png" | "image/jpeg";
    }
  | {
      readonly ok: false;
      readonly code: ExportCroppedImageErrorCode;
    };

export interface ExportCroppedImageInput {
  readonly source: CanvasImageSource;
  readonly rect: ImageCropRect;
  readonly sourceMimeType: string;
  readonly sourceName?: string;
}

const MIN_CROP_EDGE = 16;
// 与 internal/asset/archive.go 中的单边及总像素硬上限保持一致
const MAX_EXPORT_IMAGE_SIDE = 16384;
const MAX_EXPORT_IMAGE_PIXELS = 100_000_000;
const JPEG_EXPORT_QUALITY = 0.95;

const FIXED_ASPECT_RATIOS: Readonly<
  Partial<Record<ImageCropAspectRatio, readonly [number, number]>>
> = {
  "1:1": [1, 1],
  "16:9": [16, 9],
  "9:16": [9, 16],
  "4:3": [4, 3],
  "3:4": [3, 4],
  "3:2": [3, 2],
  "2:3": [2, 3],
  "21:9": [21, 9],
};

function clampInt(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, max);
  if (value < min) return min;
  if (value > safeMax) return safeMax;
  return value;
}

function normalizeSourceDimension(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.max(1, Math.round(value));
}

export function resolveAspectRatio(
  preset: ImageCropAspectRatio,
  sourceWidth: number,
  sourceHeight: number,
): number | null {
  if (preset === "free") return null;
  if (preset === "original") {
    return normalizeSourceDimension(sourceWidth) / normalizeSourceDimension(sourceHeight);
  }
  const pair = FIXED_ASPECT_RATIOS[preset];
  return pair ? pair[0] / pair[1] : null;
}

function computeMaxInscribedRectSize(
  maxWidth: number,
  maxHeight: number,
  ratio: number,
): { width: number; height: number } {
  const safeW = normalizeSourceDimension(maxWidth);
  const safeH = normalizeSourceDimension(maxHeight);
  if (safeW / safeH >= ratio) {
    return {
      width: clampInt(Math.round(safeH * ratio), 1, safeW),
      height: safeH,
    };
  }
  return {
    width: safeW,
    height: clampInt(Math.round(safeW / ratio), 1, safeH),
  };
}

function computeMinLockedSize(
  sourceWidth: number,
  sourceHeight: number,
  maxFitWidth: number,
  maxFitHeight: number,
  ratio: number,
): { width: number; height: number } {
  const minEdge = Math.min(MIN_CROP_EDGE, sourceWidth, sourceHeight);
  const effectiveMinMajor = Math.min(minEdge, Math.max(maxFitWidth, maxFitHeight));
  if (ratio >= 1) {
    const width = clampInt(effectiveMinMajor, 1, maxFitWidth);
    const height = clampInt(Math.round(width / ratio), 1, maxFitHeight);
    return { width, height };
  }
  const height = clampInt(effectiveMinMajor, 1, maxFitHeight);
  const width = clampInt(Math.round(height * ratio), 1, maxFitWidth);
  return { width, height };
}

function resolveLockedSizeFromMajor(
  desiredMajor: number,
  availableWidth: number,
  availableHeight: number,
  minSize: { width: number; height: number },
  ratio: number,
): { width: number; height: number } {
  const safeW = normalizeSourceDimension(availableWidth);
  const safeH = normalizeSourceDimension(availableHeight);
  // 按前向取整映射反推精确最大整数主边，避免外拖时因舍入差异低于起拖选区
  if (ratio >= 1) {
    let maxW = Math.min(safeW, Math.floor((safeH + 0.5) * ratio));
    while (maxW > 1 && Math.round(maxW / ratio) > safeH) {
      maxW -= 1;
    }
    const maxH = clampInt(Math.round(maxW / ratio), 1, safeH);
    const minW = Math.min(minSize.width, maxW);
    const minH = Math.min(minSize.height, maxH);
    const width = clampInt(Math.round(desiredMajor), minW, maxW);
    const height = clampInt(Math.round(width / ratio), minH, maxH);
    return { width, height };
  }
  let maxH = Math.min(safeH, Math.floor((safeW + 0.5) / ratio));
  while (maxH > 1 && Math.round(maxH * ratio) > safeW) {
    maxH -= 1;
  }
  const maxW = clampInt(Math.round(maxH * ratio), 1, safeW);
  const minH = Math.min(minSize.height, maxH);
  const minW = Math.min(minSize.width, maxW);
  const height = clampInt(Math.round(desiredMajor), minH, maxH);
  const width = clampInt(Math.round(height * ratio), minW, maxW);
  return { width, height };
}

export function createInitialCropState(sourceWidth: number, sourceHeight: number): ImageCropState {
  const width = normalizeSourceDimension(sourceWidth);
  const height = normalizeSourceDimension(sourceHeight);
  return {
    aspectPreset: "free",
    rect: { x: 0, y: 0, width, height },
  };
}

export function applyAspectPreset(
  state: ImageCropState,
  nextPreset: ImageCropAspectRatio,
  sourceWidth: number,
  sourceHeight: number,
): ImageCropState {
  const width = normalizeSourceDimension(sourceWidth);
  const height = normalizeSourceDimension(sourceHeight);
  const ratio = resolveAspectRatio(nextPreset, width, height);
  if (ratio === null) {
    const minW = Math.min(MIN_CROP_EDGE, width);
    const minH = Math.min(MIN_CROP_EDGE, height);
    const [left, right] = clampAxisSpan(state.rect.x, state.rect.x + state.rect.width, minW, width);
    const [top, bottom] = clampAxisSpan(
      state.rect.y,
      state.rect.y + state.rect.height,
      minH,
      height,
    );
    return {
      aspectPreset: "free",
      rect: { x: left, y: top, width: right - left, height: bottom - top },
    };
  }
  const maxFit = computeMaxInscribedRectSize(width, height, ratio);
  const centerX = state.rect.x + state.rect.width / 2;
  const centerY = state.rect.y + state.rect.height / 2;
  const nextX = clampInt(Math.round(centerX - maxFit.width / 2), 0, width - maxFit.width);
  const nextY = clampInt(Math.round(centerY - maxFit.height / 2), 0, height - maxFit.height);
  return {
    aspectPreset: nextPreset,
    rect: { x: nextX, y: nextY, width: maxFit.width, height: maxFit.height },
  };
}

interface CropSize {
  readonly width: number;
  readonly height: number;
}

export interface ApplyCropDragInput {
  readonly startRect: ImageCropRect;
  readonly handle: CropHandle;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly aspectPreset: ImageCropAspectRatio;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

interface NormalizedDrag {
  readonly start: ImageCropRect;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

function dragMinEdge(
  desired: number,
  opposite: number,
  minSpan: number,
  limit: number,
): readonly [number, number] {
  const nextEnd = clampInt(opposite, minSpan, limit);
  const nextStart = clampInt(Math.round(desired), 0, nextEnd - minSpan);
  return [nextStart, nextEnd];
}

function dragMaxEdge(
  desired: number,
  opposite: number,
  minSpan: number,
  limit: number,
): readonly [number, number] {
  const nextStart = clampInt(opposite, 0, limit - minSpan);
  const nextEnd = clampInt(Math.round(desired), nextStart + minSpan, limit);
  return [nextStart, nextEnd];
}

function clampAxisSpan(
  start: number,
  end: number,
  minSpan: number,
  limit: number,
): readonly [number, number] {
  const nextStart = clampInt(start, 0, limit - minSpan);
  const nextEnd = clampInt(end, nextStart + minSpan, limit);
  return [nextStart, nextEnd];
}

function applyFreeDrag(drag: NormalizedDrag, handle: Exclude<CropHandle, "move">): ImageCropRect {
  const { start, deltaX, deltaY, sourceWidth, sourceHeight } = drag;
  const minW = Math.min(MIN_CROP_EDGE, sourceWidth);
  const minH = Math.min(MIN_CROP_EDGE, sourceHeight);
  let left = start.x;
  let right = start.x + start.width;
  let top = start.y;
  let bottom = start.y + start.height;

  // 定比例切回自由模式时某边可能短于 minW/minH 且贴边，先保拖动边在图片内再向内推移对边
  if (handle.includes("w")) {
    [left, right] = dragMinEdge(start.x + deltaX, right, minW, sourceWidth);
  } else if (handle.includes("e")) {
    [left, right] = dragMaxEdge(start.x + start.width + deltaX, left, minW, sourceWidth);
  } else {
    [left, right] = clampAxisSpan(left, right, minW, sourceWidth);
  }

  if (handle.includes("n")) {
    [top, bottom] = dragMinEdge(start.y + deltaY, bottom, minH, sourceHeight);
  } else if (handle.includes("s")) {
    [top, bottom] = dragMaxEdge(start.y + start.height + deltaY, top, minH, sourceHeight);
  } else {
    [top, bottom] = clampAxisSpan(top, bottom, minH, sourceHeight);
  }

  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
}

function applyLockedCornerDrag(
  drag: NormalizedDrag,
  handle: "nw" | "ne" | "sw" | "se",
  ratio: number,
  minSize: CropSize,
): ImageCropRect {
  const { start, deltaX, deltaY, sourceWidth, sourceHeight } = drag;
  const dirX = handle.includes("e") ? 1 : -1;
  const dirY = handle.includes("s") ? 1 : -1;
  const anchorX = dirX > 0 ? start.x : start.x + start.width;
  const anchorY = dirY > 0 ? start.y : start.y + start.height;
  const availableWidth = dirX > 0 ? sourceWidth - anchorX : anchorX;
  const availableHeight = dirY > 0 ? sourceHeight - anchorY : anchorY;

  const rawW = start.width + dirX * deltaX;
  const rawH = start.height + dirY * deltaY;
  // 正交投影到目标比例方向 (ratio, 1)，兼顾横拉/竖拉/斜拉手感
  const projectedH = (rawW * ratio + rawH) / (ratio * ratio + 1);
  const desiredMajor = ratio >= 1 ? projectedH * ratio : projectedH;

  const size = resolveLockedSizeFromMajor(
    desiredMajor,
    availableWidth,
    availableHeight,
    minSize,
    ratio,
  );
  return {
    x: dirX > 0 ? anchorX : anchorX - size.width,
    y: dirY > 0 ? anchorY : anchorY - size.height,
    width: size.width,
    height: size.height,
  };
}

function applyLockedEdgeDrag(
  drag: NormalizedDrag,
  handle: "n" | "s" | "w" | "e",
  ratio: number,
  minSize: CropSize,
): ImageCropRect {
  const { start, deltaX, deltaY, sourceWidth, sourceHeight } = drag;
  if (handle === "e" || handle === "w") {
    const anchorX = handle === "e" ? start.x : start.x + start.width;
    const centerY = start.y + start.height / 2;
    const availableWidth = handle === "e" ? sourceWidth - anchorX : anchorX;
    const maxSymH = Math.max(1, Math.floor(Math.min(centerY, sourceHeight - centerY) * 2));
    const desiredWidth = handle === "e" ? start.width + deltaX : start.width - deltaX;
    const desiredMajor = ratio >= 1 ? desiredWidth : desiredWidth / ratio;
    const size = resolveLockedSizeFromMajor(desiredMajor, availableWidth, maxSymH, minSize, ratio);
    return {
      x: handle === "e" ? anchorX : anchorX - size.width,
      y: clampInt(Math.round(centerY - size.height / 2), 0, sourceHeight - size.height),
      width: size.width,
      height: size.height,
    };
  }

  const anchorY = handle === "s" ? start.y : start.y + start.height;
  const centerX = start.x + start.width / 2;
  const availableHeight = handle === "s" ? sourceHeight - anchorY : anchorY;
  const maxSymW = Math.max(1, Math.floor(Math.min(centerX, sourceWidth - centerX) * 2));
  const desiredHeight = handle === "s" ? start.height + deltaY : start.height - deltaY;
  const desiredMajor = ratio >= 1 ? desiredHeight * ratio : desiredHeight;
  const size = resolveLockedSizeFromMajor(desiredMajor, maxSymW, availableHeight, minSize, ratio);
  return {
    x: clampInt(Math.round(centerX - size.width / 2), 0, sourceWidth - size.width),
    y: handle === "s" ? anchorY : anchorY - size.height,
    width: size.width,
    height: size.height,
  };
}

export function applyCropDrag({
  startRect,
  handle,
  deltaX,
  deltaY,
  aspectPreset,
  sourceWidth,
  sourceHeight,
}: ApplyCropDragInput): ImageCropRect {
  const width = normalizeSourceDimension(sourceWidth);
  const height = normalizeSourceDimension(sourceHeight);
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;

  if (handle === "move") {
    const safeW = clampInt(Math.round(startRect.width), 1, width);
    const safeH = clampInt(Math.round(startRect.height), 1, height);
    return {
      x: clampInt(Math.round(startRect.x + dx), 0, width - safeW),
      y: clampInt(Math.round(startRect.y + dy), 0, height - safeH),
      width: safeW,
      height: safeH,
    };
  }

  const drag: NormalizedDrag = {
    start: startRect,
    deltaX: dx,
    deltaY: dy,
    sourceWidth: width,
    sourceHeight: height,
  };

  const ratio = resolveAspectRatio(aspectPreset, width, height);
  if (ratio === null) {
    return applyFreeDrag(drag, handle);
  }

  const maxFit = computeMaxInscribedRectSize(width, height, ratio);
  const minSize = computeMinLockedSize(width, height, maxFit.width, maxFit.height, ratio);
  if (handle === "nw" || handle === "ne" || handle === "sw" || handle === "se") {
    return applyLockedCornerDrag(drag, handle, ratio, minSize);
  }
  return applyLockedEdgeDrag(drag, handle, ratio, minSize);
}

export function resolveCropOutputFormat(sourceMimeType: string, sourceName = ""): CropOutputFormat {
  const normalized = sourceMimeType.trim().toLowerCase();
  const isJpeg = normalized === "image/jpeg" || normalized === "image/jpg";
  const mimeType = isJpeg ? "image/jpeg" : "image/png";
  const extension = isJpeg ? ".jpg" : ".png";
  const trimmed = sourceName.trim();
  const stem = trimmed.replace(/\.[^./\\]+$/, "").trim() || "image";
  return {
    mimeType,
    fileName: `${stem}-crop${extension}`,
    quality: isJpeg ? JPEG_EXPORT_QUALITY : undefined,
  };
}

export async function exportCroppedImage({
  source,
  rect,
  sourceMimeType,
  sourceName,
}: ExportCroppedImageInput): Promise<ExportCroppedImageResult> {
  const { x: rectX, y: rectY, width, height } = rect;
  if (
    !Number.isInteger(rectX) ||
    !Number.isInteger(rectY) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    rectX < 0 ||
    rectY < 0 ||
    width < 1 ||
    height < 1
  ) {
    return { ok: false, code: "invalid_dimensions" };
  }
  if (width > MAX_EXPORT_IMAGE_SIDE || height > MAX_EXPORT_IMAGE_SIDE) {
    return { ok: false, code: "exceeds_side_limit" };
  }
  if (width * height > MAX_EXPORT_IMAGE_PIXELS) {
    return { ok: false, code: "exceeds_pixel_limit" };
  }

  const format = resolveCropOutputFormat(sourceMimeType, sourceName);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) {
      return { ok: false, code: "canvas_unavailable" };
    }
    context.drawImage(source, rectX, rectY, width, height, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((next) => resolve(next), format.mimeType, format.quality);
    });
    if (!blob || blob.size === 0) {
      return { ok: false, code: "encode_failed" };
    }
    return {
      ok: true,
      blob,
      fileName: format.fileName,
      mimeType: format.mimeType,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
