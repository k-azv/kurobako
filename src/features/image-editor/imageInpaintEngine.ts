import type { ImageInpaintMaskBounds, ImageInpaintResolution } from "@/lib/imageInpaint";

// 与 internal/asset/archive.go 中的单边及总像素硬上限保持一致
const MAX_INPAINT_IMAGE_SIDE = 16384;
const MAX_INPAINT_IMAGE_PIXELS = 100_000_000;
const MAX_INPAINT_UPLOAD_SIDE = 4096;
const RESOLUTION_1K_MAX_PIXELS = 1_500_000;
const RESOLUTION_2K_MAX_PIXELS = 4_500_000;
export const MIN_BRUSH_DIAMETER = 4;
export const MAX_BRUSH_DIAMETER = 512;
const MAX_INPAINT_STROKE_HISTORY = 50;

// 与 src/styles/tokens.css 的 --editor-mask-overlay 保持同步，确保导出红罩与舞台预览一致
const INPAINT_GUIDE_OVERLAY_RGBA = {
  red: 255,
  green: 40,
  blue: 40,
  alpha: 0.55,
} as const;

export type InpaintDimensionErrorCode =
  | "invalid_dimensions"
  | "exceeds_side_limit"
  | "exceeds_pixel_limit";

export type InpaintExportErrorCode =
  | InpaintDimensionErrorCode
  | "canvas_unavailable"
  | "encode_failed";

export type InpaintMaskTool = "brush" | "eraser";

interface InpaintMaskPoint {
  readonly x: number;
  readonly y: number;
}

interface InpaintMaskState {
  readonly width: number;
  readonly height: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly strokeCount: number;
  readonly stats: InpaintMaskStats;
}

export interface InpaintMaskEngineOptions {
  readonly width: number;
  readonly height: number;
  readonly maxHistory?: number;
}

export interface InpaintMaskEngine {
  beginStroke: (tool: InpaintMaskTool, point: InpaintMaskPoint, diameter: number) => void;
  appendStrokePoint: (point: InpaintMaskPoint) => void;
  endStroke: () => InpaintMaskStats;
  undo: () => InpaintMaskStats;
  redo: () => InpaintMaskStats;
  clear: () => InpaintMaskStats;
  getState: () => InpaintMaskState;
  getMaskCanvas: () => HTMLCanvasElement;
  dispose: () => void;
}

export type CreateInpaintMaskEngineResult =
  | { readonly ok: true; readonly engine: InpaintMaskEngine }
  | { readonly ok: false; readonly code: InpaintDimensionErrorCode | "canvas_unavailable" };

export interface ExportInpaintInputsOptions {
  readonly source: CanvasImageSource;
  readonly mask: HTMLCanvasElement;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

export type ExportInpaintInputsResult =
  | {
      readonly ok: true;
      readonly originalBlob: Blob;
      readonly guideBlob: Blob;
      readonly uploadWidth: number;
      readonly uploadHeight: number;
      readonly resolution: ImageInpaintResolution;
    }
  | { readonly ok: false; readonly code: InpaintExportErrorCode };

export interface CompositeInpaintImageOptions {
  readonly source: CanvasImageSource;
  readonly edited: CanvasImageSource;
  readonly mask: HTMLCanvasElement;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly sourceName?: string;
}

export type CompositeInpaintImageResult =
  | {
      readonly ok: true;
      readonly blob: Blob;
      readonly fileName: string;
      readonly mimeType: "image/png";
    }
  | { readonly ok: false; readonly code: InpaintExportErrorCode };

export interface InpaintBrushRange {
  readonly min: number;
  readonly max: number;
  readonly defaultDiameter: number;
}

export interface InpaintSize {
  readonly width: number;
  readonly height: number;
}

export interface InpaintMaskStats {
  readonly hasMask: boolean;
  readonly maskBounds: ImageInpaintMaskBounds | null;
  readonly maskCoverage: number;
}

export interface CompositeInpaintPixelsOptions {
  readonly origData: Uint8ClampedArray;
  readonly editData: Uint8ClampedArray;
  readonly maskData: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

const EMPTY_MASK_STATS: InpaintMaskStats = {
  hasMask: false,
  maskBounds: null,
  maskCoverage: 0,
};

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function normalizePositiveSide(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.max(1, Math.round(value));
}

export function validateInpaintDimensions(
  width: number,
  height: number,
): InpaintDimensionErrorCode | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return "invalid_dimensions";
  }
  if (width > MAX_INPAINT_IMAGE_SIDE || height > MAX_INPAINT_IMAGE_SIDE) {
    return "exceeds_side_limit";
  }
  if (width * height > MAX_INPAINT_IMAGE_PIXELS) {
    return "exceeds_pixel_limit";
  }
  return null;
}

export function resolveInpaintResolution(width: number, height: number): ImageInpaintResolution {
  const pixels = normalizePositiveSide(width) * normalizePositiveSide(height);
  if (pixels <= RESOLUTION_1K_MAX_PIXELS) return "1K";
  if (pixels <= RESOLUTION_2K_MAX_PIXELS) return "2K";
  return "4K";
}

export function resolveInpaintUploadDimensions(width: number, height: number): InpaintSize {
  const safeWidth = normalizePositiveSide(width);
  const safeHeight = normalizePositiveSide(height);
  const longest = Math.max(safeWidth, safeHeight);
  if (longest <= MAX_INPAINT_UPLOAD_SIDE) {
    return { width: safeWidth, height: safeHeight };
  }
  const scale = MAX_INPAINT_UPLOAD_SIDE / longest;
  if (safeWidth >= safeHeight) {
    return {
      width: MAX_INPAINT_UPLOAD_SIDE,
      height: clamp(Math.round(safeHeight * scale), 1, MAX_INPAINT_UPLOAD_SIDE),
    };
  }
  return {
    width: clamp(Math.round(safeWidth * scale), 1, MAX_INPAINT_UPLOAD_SIDE),
    height: MAX_INPAINT_UPLOAD_SIDE,
  };
}

export function resolveInpaintBrushRange(width: number, height: number): InpaintBrushRange {
  const safeWidth = normalizePositiveSide(width);
  const safeHeight = normalizePositiveSide(height);
  const shortSide = Math.min(safeWidth, safeHeight);
  const longSide = Math.max(safeWidth, safeHeight);
  const min = Math.min(MIN_BRUSH_DIAMETER, shortSide);
  const max = Math.max(min, Math.min(MAX_BRUSH_DIAMETER, Math.round(longSide * 0.25)));
  const defaultDiameter = clamp(Math.round(shortSide * 0.06), min, max);
  return { min, max, defaultDiameter };
}

export function clampInpaintBrushDiameter(diameter: number, width: number, height: number): number {
  const range = resolveInpaintBrushRange(width, height);
  if (!Number.isFinite(diameter)) return range.defaultDiameter;
  return clamp(Math.round(diameter), range.min, range.max);
}

export function resolveInpaintOutputFileName(sourceName = ""): string {
  const stem =
    sourceName
      .trim()
      .replace(/\.[^./\\]+$/, "")
      .trim() || "image";
  return `${stem}-inpaint.png`;
}

function assertRgbaBufferLength(
  buffer: Uint8ClampedArray,
  expectedLength: number,
  label: string,
): void {
  if (buffer.length !== expectedLength) {
    throw new RangeError(
      `${label} length ${buffer.length} does not match expected ${expectedLength}`,
    );
  }
}

function computeMaskStatsIndexed(
  maskBuffer: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  stride: 1 | 4,
  alphaOffset: 0 | 3,
): InpaintMaskStats {
  const pixelCount = width * height;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let paintedCount = 0;

  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * width * stride + alphaOffset;
    for (let col = 0; col < width; col += 1) {
      if ((maskBuffer[rowOffset + col * stride] ?? 0) === 0) continue;
      paintedCount += 1;
      if (col < minX) minX = col;
      if (col > maxX) maxX = col;
      if (row < minY) minY = row;
      if (row > maxY) maxY = row;
    }
  }

  if (paintedCount === 0) {
    return EMPTY_MASK_STATS;
  }

  return {
    hasMask: true,
    maskBounds: {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
    },
    maskCoverage: paintedCount / pixelCount,
  };
}

export function computeMaskStats(
  maskRgba: Uint8ClampedArray,
  width: number,
  height: number,
): InpaintMaskStats {
  const dimError = validateInpaintDimensions(width, height);
  if (dimError !== null) {
    throw new RangeError(`Invalid mask dimensions: ${dimError}`);
  }
  assertRgbaBufferLength(maskRgba, width * height * 4, "maskRgba");
  return computeMaskStatsIndexed(maskRgba, width, height, 4, 3);
}

// 用 Porter-Duff source-over 将半透明纯红叠加到涂抹区，确保透明背景上的选区同样对远端模型可见
export function applyGuideOverlayPixels(
  origRgba: Uint8ClampedArray,
  maskRgba: Uint8ClampedArray,
): Uint8ClampedArray {
  if (origRgba.length % 4 !== 0) {
    throw new RangeError(`origRgba length ${origRgba.length} must be a multiple of 4`);
  }
  assertRgbaBufferLength(maskRgba, origRgba.length, "maskRgba");

  const output = new Uint8ClampedArray(origRgba.length);
  const srcAlpha = INPAINT_GUIDE_OVERLAY_RGBA.alpha;
  const invSrcAlpha = 1 - srcAlpha;

  for (let offset = 0; offset < origRgba.length; offset += 4) {
    const origRed = origRgba[offset] ?? 0;
    const origGreen = origRgba[offset + 1] ?? 0;
    const origBlue = origRgba[offset + 2] ?? 0;
    const origAlphaByte = origRgba[offset + 3] ?? 0;
    const maskAlpha = maskRgba[offset + 3] ?? 0;

    if (maskAlpha === 0) {
      output[offset] = origRed;
      output[offset + 1] = origGreen;
      output[offset + 2] = origBlue;
      output[offset + 3] = origAlphaByte;
      continue;
    }

    const dstAlpha = origAlphaByte / 255;
    const outAlpha = srcAlpha + dstAlpha * invSrcAlpha;
    const dstFactor = dstAlpha * invSrcAlpha;
    output[offset] = Math.round(
      (INPAINT_GUIDE_OVERLAY_RGBA.red * srcAlpha + origRed * dstFactor) / outAlpha,
    );
    output[offset + 1] = Math.round(
      (INPAINT_GUIDE_OVERLAY_RGBA.green * srcAlpha + origGreen * dstFactor) / outAlpha,
    );
    output[offset + 2] = Math.round(
      (INPAINT_GUIDE_OVERLAY_RGBA.blue * srcAlpha + origBlue * dstFactor) / outAlpha,
    );
    output[offset + 3] = Math.round(outAlpha * 255);
  }

  return output;
}

function resolveMaxFeatherRadius(width: number, height: number): number {
  const shortSide = Math.min(width, height);
  if (shortSide < 4) return 0;
  if (shortSide < 8) return 1;
  return clamp(Math.floor(shortSide * 0.02), 2, 4);
}

// 两遍曼哈顿距离变换仅在 painted (maskAlpha > 0) 集合内部计算到最近未涂抹像素的距离，
// 确保所有未涂抹像素严格保持 dist = 0（权重 0.0），图像四边不向原图错误回羽
function computeInwardFeatherDistances(
  maskData: Uint8ClampedArray,
  width: number,
  height: number,
  sentinel: number,
): { dist: Uint8Array; maxObservedDist: number } {
  const pixelCount = width * height;
  const dist = new Uint8Array(pixelCount);

  for (let index = 0; index < pixelCount; index += 1) {
    dist[index] = (maskData[index * 4 + 3] ?? 0) > 0 ? sentinel : 0;
  }

  for (let row = 0; row < height; row += 1) {
    const rowStart = row * width;
    for (let col = 0; col < width; col += 1) {
      const index = rowStart + col;
      let current = dist[index] ?? 0;
      if (current === 0) continue;
      if (row > 0) current = Math.min(current, (dist[index - width] ?? 0) + 1);
      if (col > 0) current = Math.min(current, (dist[index - 1] ?? 0) + 1);
      dist[index] = current;
    }
  }

  let maxObservedDist = 0;
  for (let row = height - 1; row >= 0; row -= 1) {
    const rowStart = row * width;
    for (let col = width - 1; col >= 0; col -= 1) {
      const index = rowStart + col;
      let current = dist[index] ?? 0;
      if (current === 0) continue;
      if (row + 1 < height) current = Math.min(current, (dist[index + width] ?? 0) + 1);
      if (col + 1 < width) current = Math.min(current, (dist[index + 1] ?? 0) + 1);
      dist[index] = current;
      if (current > maxObservedDist) maxObservedDist = current;
    }
  }

  return { dist, maxObservedDist };
}

interface PaintedRun {
  readonly start: number;
  readonly end: number;
  component: number;
}

// 逐行游程 Union-Find 标记 4-连通分量：仅相邻行游程横向重叠时合并根并同步最大内距，
// 避免分配全图 labels 与高内存 DFS 栈；每个分量独立统计最大内距供按分量缩放柔边半径
function labelConnectedComponents(
  dist: Uint8Array,
  width: number,
  height: number,
): { runs: PaintedRun[]; componentMaxDist: number[] } {
  const parent: number[] = [];
  const componentMaxDist: number[] = [];
  const runs: PaintedRun[] = [];
  let previousRuns: { start: number; end: number; component: number }[] = [];

  const findRoot = (node: number): number => {
    let root = node;
    while ((parent[root] ?? root) !== root) {
      root = parent[root] ?? root;
    }
    let current = node;
    while (current !== root) {
      const next = parent[current] ?? root;
      parent[current] = root;
      current = next;
    }
    return root;
  };

  const unionComponents = (first: number, second: number): void => {
    let rootA = findRoot(first);
    let rootB = findRoot(second);
    if (rootA === rootB) return;
    if (rootA > rootB) {
      [rootA, rootB] = [rootB, rootA];
    }
    parent[rootB] = rootA;
    componentMaxDist[rootA] = Math.max(componentMaxDist[rootA] ?? 0, componentMaxDist[rootB] ?? 0);
  };

  for (let row = 0; row < height; row += 1) {
    const rowStart = row * width;
    const currentRuns: { start: number; end: number; component: number }[] = [];
    let col = 0;
    while (col < width) {
      const index = rowStart + col;
      const runStartDist = dist[index] ?? 0;
      if (runStartDist === 0) {
        col += 1;
        continue;
      }
      const runStart = col;
      let runMaxDist = runStartDist;
      col += 1;
      while (col < width) {
        const value = dist[rowStart + col] ?? 0;
        if (value === 0) break;
        if (value > runMaxDist) runMaxDist = value;
        col += 1;
      }
      const component = componentMaxDist.length;
      parent.push(component);
      componentMaxDist.push(runMaxDist);
      currentRuns.push({ start: runStart, end: col, component });
      runs.push({ start: rowStart + runStart, end: rowStart + col, component });
    }

    let previousIndex = 0;
    for (const run of currentRuns) {
      while (previousIndex < previousRuns.length && previousRuns[previousIndex]!.end <= run.start) {
        previousIndex += 1;
      }
      for (let candidate = previousIndex; candidate < previousRuns.length; candidate += 1) {
        const previous = previousRuns[candidate]!;
        if (previous.start >= run.end) break;
        unionComponents(previous.component, run.component);
      }
    }
    previousRuns = currentRuns;
  }

  for (const run of runs) {
    run.component = findRoot(run.component);
  }

  return { runs, componentMaxDist };
}

function buildFeatherWeightLut(effectiveFeather: number, sentinel: number): number[] {
  const lut = Array.from({ length: sentinel + 1 }, () => 1);
  lut[0] = 0;
  if (effectiveFeather === 0) return lut;
  for (let step = 1; step <= effectiveFeather; step += 1) {
    const ratio = step / (effectiveFeather + 1);
    lut[step] = ratio * ratio * (3 - 2 * ratio);
  }
  return lut;
}

function copyPixelRgba(target: Uint8ClampedArray, source: Uint8ClampedArray, offset: number): void {
  target[offset] = source[offset] ?? 0;
  target[offset + 1] = source[offset + 1] ?? 0;
  target[offset + 2] = source[offset + 2] ?? 0;
  target[offset + 3] = source[offset + 3] ?? 0;
}

function blendPremultipliedPixel(
  target: Uint8ClampedArray,
  origData: Uint8ClampedArray,
  editData: Uint8ClampedArray,
  offset: number,
  weight: number,
): void {
  const invWeight = 1 - weight;
  const origAlpha = (origData[offset + 3] ?? 0) / 255;
  const editAlpha = (editData[offset + 3] ?? 0) / 255;
  const origFactor = origAlpha * invWeight;
  const editFactor = editAlpha * weight;
  const outAlpha = origFactor + editFactor;
  if (outAlpha <= 0) {
    target[offset] = 0;
    target[offset + 1] = 0;
    target[offset + 2] = 0;
    target[offset + 3] = 0;
    return;
  }
  target[offset] = Math.round(
    ((origData[offset] ?? 0) * origFactor + (editData[offset] ?? 0) * editFactor) / outAlpha,
  );
  target[offset + 1] = Math.round(
    ((origData[offset + 1] ?? 0) * origFactor + (editData[offset + 1] ?? 0) * editFactor) /
      outAlpha,
  );
  target[offset + 2] = Math.round(
    ((origData[offset + 2] ?? 0) * origFactor + (editData[offset + 2] ?? 0) * editFactor) /
      outAlpha,
  );
  target[offset + 3] = Math.round(outAlpha * 255);
}

// 像素锁死合成核心：maskAlpha === 0 像素直接原样拷贝 origData 四通道（零改动、零外溢），
// 柔边严格向 painted 内部窄带收缩，并按 Canvas 2D 预乘 Alpha 语义混合透明背景新增前景
export function compositeInpaintPixels({
  origData,
  editData,
  maskData,
  width,
  height,
}: CompositeInpaintPixelsOptions): Uint8ClampedArray {
  const dimError = validateInpaintDimensions(width, height);
  if (dimError !== null) {
    throw new RangeError(`Invalid composite dimensions: ${dimError}`);
  }
  const pixelCount = width * height;
  const expectedLength = pixelCount * 4;
  assertRgbaBufferLength(origData, expectedLength, "origData");
  assertRgbaBufferLength(editData, expectedLength, "editData");
  assertRgbaBufferLength(maskData, expectedLength, "maskData");

  const baseFeatherRadius = resolveMaxFeatherRadius(width, height);
  const sentinel = baseFeatherRadius + 1;
  const { dist, maxObservedDist } = computeInwardFeatherDistances(
    maskData,
    width,
    height,
    sentinel,
  );
  const output = new Uint8ClampedArray(expectedLength);
  if (maxObservedDist === 0) {
    output.set(origData);
    return output;
  }

  const { runs, componentMaxDist } = labelConnectedComponents(dist, width, height);
  const featherLuts = Array.from<number[] | undefined>({ length: baseFeatherRadius + 1 });
  const lutForRadius = (radius: number): number[] => {
    let lut = featherLuts[radius];
    if (!lut) {
      lut = buildFeatherWeightLut(radius, sentinel);
      featherLuts[radius] = lut;
    }
    return lut;
  };
  output.set(origData);
  for (const run of runs) {
    const maxComponentDist = componentMaxDist[run.component] ?? 0;
    const effectiveFeather = Math.min(baseFeatherRadius, Math.max(0, maxComponentDist - 1));
    const lut = lutForRadius(effectiveFeather);
    for (let index = run.start; index < run.end; index += 1) {
      const distance = dist[index] ?? 0;
      const weight = lut[distance] ?? 1;
      const offset = index * 4;
      if (weight === 1) {
        copyPixelRgba(output, editData, offset);
        continue;
      }
      blendPremultipliedPixel(output, origData, editData, offset, weight);
    }
  }

  return output;
}

interface MaskStroke {
  readonly tool: InpaintMaskTool;
  readonly diameter: number;
  readonly points: InpaintMaskPoint[];
}

interface MaskRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function releaseCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function isFinitePoint(point: InpaintMaskPoint): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

interface BinaryMaskTarget {
  buffer: Uint8Array;
  readonly width: number;
  readonly height: number;
}

interface MaskBrush {
  readonly diameter: number;
  readonly value: 0 | 255;
}

function computeStrokeBounds(
  from: InpaintMaskPoint,
  to: InpaintMaskPoint,
  radius: number,
  target: BinaryMaskTarget,
): MaskRect | null {
  const minX = Math.min(from.x, to.x);
  const maxX = Math.max(from.x, to.x);
  const minY = Math.min(from.y, to.y);
  const maxY = Math.max(from.y, to.y);
  const minCol = Math.max(0, Math.floor(minX - radius - 0.5));
  const maxCol = Math.min(target.width - 1, Math.ceil(maxX + radius - 0.5));
  const minRow = Math.max(0, Math.floor(minY - radius - 0.5));
  const maxRow = Math.min(target.height - 1, Math.ceil(maxY + radius - 0.5));
  if (minCol > maxCol || minRow > maxRow) return null;
  return {
    x: minCol,
    y: minRow,
    width: maxCol - minCol + 1,
    height: maxRow - minRow + 1,
  };
}

// 直接向二值 Uint8Array 写入 0/255，避免 Canvas 2D destination-out 抗锯齿圆在原位擦除后残留半透明边环
function rasterizeDot(
  target: BinaryMaskTarget,
  center: InpaintMaskPoint,
  brush: MaskBrush,
): MaskRect | null {
  const radius = brush.diameter / 2;
  const bounds = computeStrokeBounds(center, center, radius, target);
  if (!bounds) return null;
  const radiusSq = radius * radius;
  const endRow = bounds.y + bounds.height;
  const endCol = bounds.x + bounds.width;
  for (let row = bounds.y; row < endRow; row += 1) {
    const dy = row + 0.5 - center.y;
    const dySq = dy * dy;
    const rowOffset = row * target.width;
    for (let col = bounds.x; col < endCol; col += 1) {
      const dx = col + 0.5 - center.x;
      if (dx * dx + dySq <= radiusSq) {
        target.buffer[rowOffset + col] = brush.value;
      }
    }
  }
  return bounds;
}

function rasterizeCapsuleSegment(
  target: BinaryMaskTarget,
  from: InpaintMaskPoint,
  to: InpaintMaskPoint,
  brush: MaskBrush,
): MaskRect | null {
  const abx = to.x - from.x;
  const aby = to.y - from.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) {
    return rasterizeDot(target, to, brush);
  }
  const radius = brush.diameter / 2;
  const bounds = computeStrokeBounds(from, to, radius, target);
  if (!bounds) return null;
  const radiusSq = radius * radius;
  const invLenSq = 1 / lenSq;
  const endRow = bounds.y + bounds.height;
  const endCol = bounds.x + bounds.width;
  for (let row = bounds.y; row < endRow; row += 1) {
    const py = row + 0.5;
    const apy = py - from.y;
    const rowOffset = row * target.width;
    for (let col = bounds.x; col < endCol; col += 1) {
      const px = col + 0.5;
      const apx = px - from.x;
      const ratio = clamp((apx * abx + apy * aby) * invLenSq, 0, 1);
      const dx = px - (from.x + ratio * abx);
      const dy = py - (from.y + ratio * aby);
      if (dx * dx + dy * dy <= radiusSq) {
        target.buffer[rowOffset + col] = brush.value;
      }
    }
  }
  return bounds;
}

// 实时绘制、撤销/重做回放与超限烘焙共用同一确定性光栅化路径，保证选区逐字节一致
function rasterizeStroke(target: BinaryMaskTarget, stroke: MaskStroke): void {
  const first = stroke.points[0];
  if (!first) return;
  const brush: MaskBrush = {
    diameter: stroke.diameter,
    value: stroke.tool === "brush" ? 255 : 0,
  };
  rasterizeDot(target, first, brush);
  for (let index = 1; index < stroke.points.length; index += 1) {
    const previous = stroke.points[index - 1];
    const next = stroke.points[index];
    if (previous && next) {
      rasterizeCapsuleSegment(target, previous, next, brush);
    }
  }
}

function syncMaskCanvasRect(
  context: CanvasRenderingContext2D,
  buffer: Uint8Array,
  width: number,
  rect: MaskRect | null,
): void {
  if (!rect) return;
  const rgba = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let row = 0; row < rect.height; row += 1) {
    const srcRowOffset = (rect.y + row) * width + rect.x;
    const dstRowOffset = row * rect.width * 4;
    for (let col = 0; col < rect.width; col += 1) {
      if ((buffer[srcRowOffset + col] ?? 0) === 0) continue;
      const dstOffset = dstRowOffset + col * 4;
      rgba[dstOffset] = 255;
      rgba[dstOffset + 1] = 255;
      rgba[dstOffset + 2] = 255;
      rgba[dstOffset + 3] = 255;
    }
  }
  context.putImageData(new ImageData(rgba, rect.width, rect.height), rect.x, rect.y);
}

function encodeCanvasPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((next) => resolve(next), "image/png");
  });
}

function readMaskPixelsForSize(
  mask: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
): { data: Uint8ClampedArray; tempCanvas: HTMLCanvasElement | null } | null {
  if (mask.width === targetWidth && mask.height === targetHeight) {
    const maskCtx = mask.getContext("2d");
    if (!maskCtx) return null;
    return {
      data: maskCtx.getImageData(0, 0, targetWidth, targetHeight).data,
      tempCanvas: null,
    };
  }
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = targetWidth;
  tempCanvas.height = targetHeight;
  const tempCtx = tempCanvas.getContext("2d");
  if (!tempCtx) {
    releaseCanvas(tempCanvas);
    return null;
  }
  tempCtx.drawImage(mask, 0, 0, targetWidth, targetHeight);
  return {
    data: tempCtx.getImageData(0, 0, targetWidth, targetHeight).data,
    tempCanvas,
  };
}

// 真相源为原图自然尺寸严格二值 Uint8Array（0/255），超 maxHistory 时烘焙进唯一惰性分配的 baseBuffer；
// maskCanvas 仅作展示与导出投影，按脏矩形或重放全量同步
export function createInpaintMaskEngine({
  width,
  height,
  maxHistory = MAX_INPAINT_STROKE_HISTORY,
}: InpaintMaskEngineOptions): CreateInpaintMaskEngineResult {
  const dimError = validateInpaintDimensions(width, height);
  if (dimError !== null) {
    return { ok: false, code: dimError };
  }
  const historyLimit = Math.max(1, Math.floor(maxHistory));
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = width;
  maskCanvas.height = height;
  const maskCtx = maskCanvas.getContext("2d");
  if (!maskCtx) {
    releaseCanvas(maskCanvas);
    return { ok: false, code: "canvas_unavailable" };
  }

  const maskTarget: BinaryMaskTarget = { buffer: new Uint8Array(width * height), width, height };
  let baseBuffer: Uint8Array | null = null;
  let undoStack: MaskStroke[] = [];
  let redoStack: MaskStroke[] = [];
  let activeStroke: MaskStroke | null = null;
  let stats: InpaintMaskStats = EMPTY_MASK_STATS;
  let disposed = false;

  const refreshStats = (): InpaintMaskStats => {
    if (disposed) return EMPTY_MASK_STATS;
    stats = computeMaskStatsIndexed(maskTarget.buffer, width, height, 1, 0);
    return stats;
  };

  const replayHistory = (): void => {
    if (baseBuffer) {
      maskTarget.buffer.set(baseBuffer);
    } else {
      maskTarget.buffer.fill(0);
    }
    for (const stroke of undoStack) {
      rasterizeStroke(maskTarget, stroke);
    }
    syncMaskCanvasRect(maskCtx, maskTarget.buffer, width, { x: 0, y: 0, width, height });
  };

  const bakeOldestStroke = (stroke: MaskStroke): void => {
    if (!baseBuffer) {
      baseBuffer = new Uint8Array(width * height);
    }
    rasterizeStroke({ buffer: baseBuffer, width, height }, stroke);
  };

  const endStroke = (): InpaintMaskStats => {
    if (disposed || !activeStroke) return stats;
    const finished = activeStroke;
    activeStroke = null;
    undoStack.push(finished);
    redoStack = [];
    if (undoStack.length > historyLimit) {
      const oldest = undoStack.shift();
      if (oldest) bakeOldestStroke(oldest);
    }
    return refreshStats();
  };

  const beginStroke = (tool: InpaintMaskTool, point: InpaintMaskPoint, diameter: number): void => {
    if (disposed || !isFinitePoint(point)) return;
    if (activeStroke) endStroke();
    const clampedDiameter = clampInpaintBrushDiameter(diameter, width, height);
    activeStroke = {
      tool,
      diameter: clampedDiameter,
      points: [point],
    };
    const brush: MaskBrush = {
      diameter: clampedDiameter,
      value: tool === "brush" ? 255 : 0,
    };
    const dirty = rasterizeDot(maskTarget, point, brush);
    syncMaskCanvasRect(maskCtx, maskTarget.buffer, width, dirty);
  };

  const appendStrokePoint = (point: InpaintMaskPoint): void => {
    if (disposed || !activeStroke || !isFinitePoint(point)) return;
    const previous = activeStroke.points[activeStroke.points.length - 1];
    if (!previous || (previous.x === point.x && previous.y === point.y)) return;
    activeStroke.points.push(point);
    const brush: MaskBrush = {
      diameter: activeStroke.diameter,
      value: activeStroke.tool === "brush" ? 255 : 0,
    };
    const dirty = rasterizeCapsuleSegment(maskTarget, previous, point, brush);
    syncMaskCanvasRect(maskCtx, maskTarget.buffer, width, dirty);
  };

  const undo = (): InpaintMaskStats => {
    if (disposed) return EMPTY_MASK_STATS;
    activeStroke = null;
    const popped = undoStack.pop();
    if (!popped) return stats;
    redoStack.push(popped);
    replayHistory();
    return refreshStats();
  };

  const redo = (): InpaintMaskStats => {
    if (disposed) return EMPTY_MASK_STATS;
    activeStroke = null;
    const restored = redoStack.pop();
    if (!restored) return stats;
    undoStack.push(restored);
    replayHistory();
    return refreshStats();
  };

  const clear = (): InpaintMaskStats => {
    if (disposed) return EMPTY_MASK_STATS;
    activeStroke = null;
    undoStack = [];
    redoStack = [];
    baseBuffer = null;
    maskTarget.buffer.fill(0);
    maskCtx.clearRect(0, 0, width, height);
    stats = EMPTY_MASK_STATS;
    return stats;
  };

  const getState = (): InpaintMaskState => ({
    width,
    height,
    canUndo: !disposed && undoStack.length > 0,
    canRedo: !disposed && redoStack.length > 0,
    strokeCount: disposed ? 0 : undoStack.length,
    stats,
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeStroke = null;
    undoStack = [];
    redoStack = [];
    stats = EMPTY_MASK_STATS;
    baseBuffer = null;
    maskTarget.buffer = new Uint8Array(0);
    releaseCanvas(maskCanvas);
  };

  return {
    ok: true,
    engine: {
      beginStroke,
      appendStrokePoint,
      endStroke,
      undo,
      redo,
      clear,
      getState,
      getMaskCanvas: () => maskCanvas,
      dispose,
    },
  };
}

export async function exportInpaintInputs({
  source,
  mask,
  naturalWidth,
  naturalHeight,
}: ExportInpaintInputsOptions): Promise<ExportInpaintInputsResult> {
  const dimError = validateInpaintDimensions(naturalWidth, naturalHeight);
  if (dimError !== null) {
    return { ok: false, code: dimError };
  }

  const { width: uploadWidth, height: uploadHeight } = resolveInpaintUploadDimensions(
    naturalWidth,
    naturalHeight,
  );
  const resolution = resolveInpaintResolution(naturalWidth, naturalHeight);

  const workCanvas = document.createElement("canvas");
  workCanvas.width = uploadWidth;
  workCanvas.height = uploadHeight;
  let maskTempCanvas: HTMLCanvasElement | null = null;

  try {
    const workCtx = workCanvas.getContext("2d");
    if (!workCtx) {
      return { ok: false, code: "canvas_unavailable" };
    }
    workCtx.imageSmoothingEnabled = true;
    workCtx.imageSmoothingQuality = "high";
    workCtx.drawImage(source, 0, 0, uploadWidth, uploadHeight);

    const originalBlob = await encodeCanvasPng(workCanvas);
    if (!originalBlob || originalBlob.size === 0) {
      return { ok: false, code: "encode_failed" };
    }

    const maskRead = readMaskPixelsForSize(mask, uploadWidth, uploadHeight);
    if (!maskRead) {
      return { ok: false, code: "canvas_unavailable" };
    }
    maskTempCanvas = maskRead.tempCanvas;

    const imageData = workCtx.getImageData(0, 0, uploadWidth, uploadHeight);
    const guidePixels = applyGuideOverlayPixels(imageData.data, maskRead.data);
    releaseCanvas(maskTempCanvas);
    maskTempCanvas = null;

    imageData.data.set(guidePixels);
    workCtx.putImageData(imageData, 0, 0);

    const guideBlob = await encodeCanvasPng(workCanvas);
    if (!guideBlob || guideBlob.size === 0) {
      return { ok: false, code: "encode_failed" };
    }

    return {
      ok: true,
      originalBlob,
      guideBlob,
      uploadWidth,
      uploadHeight,
      resolution,
    };
  } finally {
    releaseCanvas(maskTempCanvas);
    releaseCanvas(workCanvas);
  }
}

export async function compositeInpaintImage({
  source,
  edited,
  mask,
  naturalWidth,
  naturalHeight,
  sourceName,
}: CompositeInpaintImageOptions): Promise<CompositeInpaintImageResult> {
  const dimError = validateInpaintDimensions(naturalWidth, naturalHeight);
  if (dimError !== null) {
    return { ok: false, code: dimError };
  }

  const origCanvas = document.createElement("canvas");
  origCanvas.width = naturalWidth;
  origCanvas.height = naturalHeight;
  const editCanvas = document.createElement("canvas");
  editCanvas.width = naturalWidth;
  editCanvas.height = naturalHeight;
  let maskTempCanvas: HTMLCanvasElement | null = null;

  try {
    const origCtx = origCanvas.getContext("2d");
    const editCtx = editCanvas.getContext("2d");
    if (!origCtx || !editCtx) {
      return { ok: false, code: "canvas_unavailable" };
    }

    origCtx.drawImage(source, 0, 0, naturalWidth, naturalHeight);
    editCtx.imageSmoothingEnabled = true;
    editCtx.imageSmoothingQuality = "high";
    editCtx.drawImage(edited, 0, 0, naturalWidth, naturalHeight);

    const maskRead = readMaskPixelsForSize(mask, naturalWidth, naturalHeight);
    if (!maskRead) {
      return { ok: false, code: "canvas_unavailable" };
    }
    maskTempCanvas = maskRead.tempCanvas;

    const origImageData = origCtx.getImageData(0, 0, naturalWidth, naturalHeight);
    const editData = editCtx.getImageData(0, 0, naturalWidth, naturalHeight).data;
    const composited = compositeInpaintPixels({
      origData: origImageData.data,
      editData,
      maskData: maskRead.data,
      width: naturalWidth,
      height: naturalHeight,
    });

    releaseCanvas(maskTempCanvas);
    maskTempCanvas = null;
    releaseCanvas(editCanvas);

    origImageData.data.set(composited);
    origCtx.putImageData(origImageData, 0, 0);

    const blob = await encodeCanvasPng(origCanvas);
    if (!blob || blob.size === 0) {
      return { ok: false, code: "encode_failed" };
    }

    return {
      ok: true,
      blob,
      fileName: resolveInpaintOutputFileName(sourceName),
      mimeType: "image/png",
    };
  } finally {
    releaseCanvas(maskTempCanvas);
    releaseCanvas(editCanvas);
    releaseCanvas(origCanvas);
  }
}
