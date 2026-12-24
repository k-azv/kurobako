import { IMAGE_ANNOTATE_TOOLS, type ImageAnnotateTool } from "@/lib/imageAnnotate";
import { exportDerivedImageCanvas, type DerivedImageExportErrorCode } from "./imageDerivedExport";
import type { ImageEditorPoint, ImageEditorSize } from "./imageEditorViewport";

export const IMAGE_ANNOTATE_EDITOR_TOOLS = [
  "select",
  "brush",
  "arrow",
  "rect",
  "ellipse",
  "text",
] as const;

export type ImageAnnotateEditorTool = (typeof IMAGE_ANNOTATE_EDITOR_TOOLS)[number];

export const IMAGE_ANNOTATE_COLORS = ["red", "amber", "green", "blue", "white", "black"] as const;

export type ImageAnnotateColor = (typeof IMAGE_ANNOTATE_COLORS)[number];

export const IMAGE_ANNOTATE_SIZES = ["sm", "md", "lg"] as const;

export type ImageAnnotateSize = (typeof IMAGE_ANNOTATE_SIZES)[number];

export const ANNOTATE_DEFAULT_COLOR: ImageAnnotateColor = "red";
export const ANNOTATE_DEFAULT_SIZE: ImageAnnotateSize = "md";
const FALLBACK_ANNOTATE_FONT_FAMILY = 'Inter, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';

function resolveAnnotateFontFamily(root?: Element | null): string {
  if (typeof document === "undefined") return FALLBACK_ANNOTATE_FONT_FAMILY;
  const target = root ?? document.documentElement;
  const value = getComputedStyle(target).getPropertyValue("--type-sans").trim();
  return value || FALLBACK_ANNOTATE_FONT_FAMILY;
}

export interface ImageAnnotatePalette {
  readonly inks: Readonly<Record<ImageAnnotateColor, string>>;
  readonly textBgDark: string;
  readonly textBgLight: string;
}

interface AnnotationBase {
  readonly id: string;
  readonly color: ImageAnnotateColor;
  readonly size: ImageAnnotateSize;
}

export interface BrushAnnotation extends AnnotationBase {
  readonly tool: "brush";
  readonly points: ReadonlyArray<ImageEditorPoint>;
}

export interface ArrowAnnotation extends AnnotationBase {
  readonly tool: "arrow";
  readonly start: ImageEditorPoint;
  readonly end: ImageEditorPoint;
}

export interface RectAnnotation extends AnnotationBase {
  readonly tool: "rect";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EllipseAnnotation extends AnnotationBase {
  readonly tool: "ellipse";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TextAnnotation extends AnnotationBase {
  readonly tool: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

export type ImageAnnotation =
  | BrushAnnotation
  | ArrowAnnotation
  | RectAnnotation
  | EllipseAnnotation
  | TextAnnotation;

export interface AnnotationBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AnnotationMetrics {
  readonly strokeWidths: Readonly<Record<ImageAnnotateSize, number>>;
  readonly fontSizes: Readonly<Record<ImageAnnotateSize, number>>;
}

export interface ArrowGeometry {
  readonly shaftEnd: ImageEditorPoint;
  readonly leftWing: ImageEditorPoint;
  readonly rightWing: ImageEditorPoint;
  readonly headLength: number;
}

export interface TextBoxMetrics {
  readonly lines: ReadonlyArray<string>;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly padX: number;
  readonly padY: number;
  readonly radius: number;
  readonly contentWidth: number;
  readonly width: number;
  readonly height: number;
}

export type TextWidthMeasurer = (line: string, fontSize: number) => number;

export interface AnnotationHistoryState {
  readonly past: ReadonlyArray<ReadonlyArray<ImageAnnotation>>;
  readonly present: ReadonlyArray<ImageAnnotation>;
  readonly future: ReadonlyArray<ReadonlyArray<ImageAnnotation>>;
}

export type ExportAnnotatedImageErrorCode = DerivedImageExportErrorCode | "empty_annotations";

export type ExportAnnotatedImageResult =
  | {
      readonly ok: true;
      readonly blob: Blob;
      readonly fileName: string;
      readonly mimeType: "image/png" | "image/jpeg";
      readonly toolsUsed: ImageAnnotateTool[];
      readonly annotationCount: number;
    }
  | {
      readonly ok: false;
      readonly code: ExportAnnotatedImageErrorCode;
    };

const MIN_BRUSH_SAMPLE_DIST = 1.5;
const MIN_SHAPE_EXTENT = 4;
const SCREEN_HIT_TOLERANCE_PX = 8;
const MAX_ANNOTATE_HISTORY = 100;
const ARROW_HEAD_ANGLE = Math.PI / 6;
const MOVE_EPSILON = 1e-6;

const PALETTE_CSS_VARS: Readonly<Record<ImageAnnotateColor, string>> = {
  red: "--annotate-ink-red",
  amber: "--annotate-ink-amber",
  green: "--annotate-ink-green",
  blue: "--annotate-ink-blue",
  white: "--annotate-ink-white",
  black: "--annotate-ink-black",
};

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function normalizeImageSize(imageSize: ImageEditorSize): ImageEditorSize {
  return {
    width: Math.max(1, imageSize.width),
    height: Math.max(1, imageSize.height),
  };
}

function minShapeThreshold(imageSize: ImageEditorSize): number {
  const safe = normalizeImageSize(imageSize);
  return Math.min(MIN_SHAPE_EXTENT, Math.min(safe.width, safe.height));
}

export function isPointInsideImage(point: ImageEditorPoint, imageSize: ImageEditorSize): boolean {
  const safe = normalizeImageSize(imageSize);
  return point.x >= 0 && point.x <= safe.width && point.y >= 0 && point.y <= safe.height;
}

function clampPointToImage(point: ImageEditorPoint, imageSize: ImageEditorSize): ImageEditorPoint {
  const safe = normalizeImageSize(imageSize);
  return {
    x: clamp(point.x, 0, safe.width),
    y: clamp(point.y, 0, safe.height),
  };
}

export function resolveTextBackgroundKind(color: ImageAnnotateColor): "dark" | "light" {
  return color === "black" ? "light" : "dark";
}

export function computeAnnotationMetrics(imageSize: ImageEditorSize): AnnotationMetrics {
  const safe = normalizeImageSize(imageSize);
  const base = Math.max(Math.min(safe.width, safe.height), 1);
  return {
    strokeWidths: {
      sm: Math.max(2, roundTenth(base * 0.003)),
      md: Math.max(3, roundTenth(base * 0.0055)),
      lg: Math.max(5, roundTenth(base * 0.009)),
    },
    fontSizes: {
      sm: Math.max(12, Math.round(base * 0.028)),
      md: Math.max(16, Math.round(base * 0.04)),
      lg: Math.max(22, Math.round(base * 0.056)),
    },
  };
}

export function computeArrowGeometry(
  start: ImageEditorPoint,
  end: ImageEditorPoint,
  strokeWidth: number,
): ArrowGeometry {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  const desiredHead = Math.max(strokeWidth * 3.2, 12);
  const headLength = length > 0 ? Math.min(desiredHead, length * 0.65) : desiredHead;
  const shaftOffset = headLength * Math.cos(ARROW_HEAD_ANGLE);
  return {
    shaftEnd: {
      x: end.x - Math.cos(angle) * shaftOffset,
      y: end.y - Math.sin(angle) * shaftOffset,
    },
    leftWing: {
      x: end.x - headLength * Math.cos(angle - ARROW_HEAD_ANGLE),
      y: end.y - headLength * Math.sin(angle - ARROW_HEAD_ANGLE),
    },
    rightWing: {
      x: end.x - headLength * Math.cos(angle + ARROW_HEAD_ANGLE),
      y: end.y - headLength * Math.sin(angle + ARROW_HEAD_ANGLE),
    },
    headLength,
  };
}

export function buildSmoothBrushPath(points: ReadonlyArray<ImageEditorPoint>): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  if (points.length === 1) {
    return `M ${first.x} ${first.y} L ${first.x} ${first.y}`;
  }
  if (points.length === 2) {
    const second = points[1]!;
    return `M ${first.x} ${first.y} L ${second.x} ${second.y}`;
  }
  const commands: string[] = [`M ${first.x} ${first.y}`];
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const midX = (current.x + next.x) / 2;
    const midY = (current.y + next.y) / 2;
    commands.push(`Q ${current.x} ${current.y} ${midX} ${midY}`);
  }
  const last = points[points.length - 1]!;
  commands.push(`L ${last.x} ${last.y}`);
  return commands.join(" ");
}

function isWideGlyph(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6)
  );
}

function estimateTextLineWidth(line: string, fontSize: number): number {
  let width = 0;
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    if (isWideGlyph(code)) {
      width += fontSize;
    } else if (" ilI.,:;!|".includes(ch)) {
      width += fontSize * 0.35;
    } else if ("MWGOQ".includes(ch)) {
      width += fontSize * 0.78;
    } else {
      width += fontSize * 0.58;
    }
  }
  return width;
}

export function measureTextBox(
  text: string,
  fontSize: number,
  measureLine: TextWidthMeasurer = estimateTextLineWidth,
): TextBoxMetrics {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const lineHeight = Math.round(fontSize * 1.32);
  const padX = Math.max(4, Math.round(fontSize * 0.34));
  const padY = Math.max(2, Math.round(fontSize * 0.2));
  const radius = Math.max(3, Math.round(fontSize * 0.24));
  let contentWidth = 0;
  for (const line of lines) {
    contentWidth = Math.max(contentWidth, measureLine(line, fontSize));
  }
  return {
    lines,
    fontSize,
    lineHeight,
    padX,
    padY,
    radius,
    contentWidth,
    width: Math.ceil(contentWidth + padX * 2),
    height: Math.ceil(lines.length * lineHeight + padY * 2),
  };
}

export function clampTextAnchor(
  anchor: ImageEditorPoint,
  boxSize: ImageEditorSize,
  imageSize: ImageEditorSize,
): ImageEditorPoint {
  const safe = normalizeImageSize(imageSize);
  const clampedX = boxSize.width >= safe.width ? 0 : clamp(anchor.x, 0, safe.width - boxSize.width);
  const clampedY =
    boxSize.height >= safe.height ? 0 : clamp(anchor.y, 0, safe.height - boxSize.height);
  return { x: clampedX, y: clampedY };
}

function clipRayToImage(
  start: ImageEditorPoint,
  dirX: number,
  dirY: number,
  length: number,
  imageSize: ImageEditorSize,
): ImageEditorPoint {
  const safe = normalizeImageSize(imageSize);
  let maxDist = length;
  if (dirX > 0) maxDist = Math.min(maxDist, (safe.width - start.x) / dirX);
  else if (dirX < 0) maxDist = Math.min(maxDist, -start.x / dirX);
  if (dirY > 0) maxDist = Math.min(maxDist, (safe.height - start.y) / dirY);
  else if (dirY < 0) maxDist = Math.min(maxDist, -start.y / dirY);
  const clampedDist = Math.max(0, maxDist);
  return {
    x: clamp(start.x + dirX * clampedDist, 0, safe.width),
    y: clamp(start.y + dirY * clampedDist, 0, safe.height),
  };
}

function resolveArrowEnd(
  start: ImageEditorPoint,
  rawEnd: ImageEditorPoint,
  imageSize: ImageEditorSize,
  shiftKey: boolean,
): ImageEditorPoint {
  if (!shiftKey) {
    return clampPointToImage(rawEnd, imageSize);
  }
  const dx = rawEnd.x - start.x;
  const dy = rawEnd.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return start;
  const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  return clipRayToImage(start, Math.cos(snappedAngle), Math.sin(snappedAngle), length, imageSize);
}

function resolveBoxRect(
  start: ImageEditorPoint,
  rawEnd: ImageEditorPoint,
  imageSize: ImageEditorSize,
  shiftKey: boolean,
): AnnotationBounds {
  const safe = normalizeImageSize(imageSize);
  const clampedEnd = clampPointToImage(rawEnd, safe);
  if (!shiftKey) {
    return {
      x: Math.min(start.x, clampedEnd.x),
      y: Math.min(start.y, clampedEnd.y),
      width: Math.abs(clampedEnd.x - start.x),
      height: Math.abs(clampedEnd.y - start.y),
    };
  }
  const dx = clampedEnd.x - start.x;
  const dy = clampedEnd.y - start.y;
  const signX = dx >= 0 ? 1 : -1;
  const signY = dy >= 0 ? 1 : -1;
  const maxAvailX = signX > 0 ? safe.width - start.x : start.x;
  const maxAvailY = signY > 0 ? safe.height - start.y : start.y;
  const side = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), maxAvailX, maxAvailY);
  const endX = start.x + signX * side;
  const endY = start.y + signY * side;
  return {
    x: Math.min(start.x, endX),
    y: Math.min(start.y, endY),
    width: side,
    height: side,
  };
}

export interface CreateBrushInput {
  readonly id: string;
  readonly start: ImageEditorPoint;
  readonly color: ImageAnnotateColor;
  readonly size: ImageAnnotateSize;
  readonly imageSize: ImageEditorSize;
}

export function createBrushAnnotation({
  id,
  start,
  color,
  size,
  imageSize,
}: CreateBrushInput): BrushAnnotation | null {
  if (!isPointInsideImage(start, imageSize)) return null;
  const safe = normalizeImageSize(imageSize);
  const dotEnd = {
    x: clamp(start.x + 0.5, 0, safe.width),
    y: start.y,
  };
  return {
    id,
    tool: "brush",
    color,
    size,
    points: [start, dotEnd],
  };
}

export function updateBrushPoints(
  annotation: BrushAnnotation,
  rawPoint: ImageEditorPoint,
  imageSize: ImageEditorSize,
): BrushAnnotation {
  const next = clampPointToImage(rawPoint, imageSize);
  const last = annotation.points[annotation.points.length - 1];
  if (last && Math.hypot(next.x - last.x, next.y - last.y) < MIN_BRUSH_SAMPLE_DIST) {
    return annotation;
  }
  return {
    ...annotation,
    points: [...annotation.points, next],
  };
}

export interface CreateVectorInput {
  readonly id: string;
  readonly start: ImageEditorPoint;
  readonly end: ImageEditorPoint;
  readonly color: ImageAnnotateColor;
  readonly size: ImageAnnotateSize;
  readonly imageSize: ImageEditorSize;
  readonly shiftKey: boolean;
}

export function createArrowAnnotation(input: CreateVectorInput): ArrowAnnotation | null {
  if (!isPointInsideImage(input.start, input.imageSize)) return null;
  const end = resolveArrowEnd(input.start, input.end, input.imageSize, input.shiftKey);
  if (
    Math.hypot(end.x - input.start.x, end.y - input.start.y) < minShapeThreshold(input.imageSize)
  ) {
    return null;
  }
  return {
    id: input.id,
    tool: "arrow",
    color: input.color,
    size: input.size,
    start: input.start,
    end,
  };
}

export function createRectAnnotation(input: CreateVectorInput): RectAnnotation | null {
  if (!isPointInsideImage(input.start, input.imageSize)) return null;
  const rect = resolveBoxRect(input.start, input.end, input.imageSize, input.shiftKey);
  const minSpan = minShapeThreshold(input.imageSize);
  if (rect.width < minSpan || rect.height < minSpan) return null;
  return {
    id: input.id,
    tool: "rect",
    color: input.color,
    size: input.size,
    ...rect,
  };
}

export function createEllipseAnnotation(input: CreateVectorInput): EllipseAnnotation | null {
  if (!isPointInsideImage(input.start, input.imageSize)) return null;
  const rect = resolveBoxRect(input.start, input.end, input.imageSize, input.shiftKey);
  const minSpan = minShapeThreshold(input.imageSize);
  if (rect.width < minSpan || rect.height < minSpan) return null;
  return {
    id: input.id,
    tool: "ellipse",
    color: input.color,
    size: input.size,
    ...rect,
  };
}

export interface CreateTextInput {
  readonly id: string;
  readonly anchor: ImageEditorPoint;
  readonly text: string;
  readonly color: ImageAnnotateColor;
  readonly size: ImageAnnotateSize;
  readonly imageSize: ImageEditorSize;
  readonly measureLine?: TextWidthMeasurer;
}

export function createTextAnnotation(input: CreateTextInput): TextAnnotation | null {
  const normalized = input.text.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) return null;
  const metrics = computeAnnotationMetrics(input.imageSize);
  const fontSize = metrics.fontSizes[input.size];
  const box = measureTextBox(normalized, fontSize, input.measureLine);
  const clamped = clampTextAnchor(input.anchor, box, input.imageSize);
  return {
    id: input.id,
    tool: "text",
    color: input.color,
    size: input.size,
    x: clamped.x,
    y: clamped.y,
    text: normalized,
  };
}

export function updateTextAnnotation(
  annotation: TextAnnotation,
  nextText: string,
  imageSize: ImageEditorSize,
  measureLine?: TextWidthMeasurer,
): TextAnnotation | null {
  const normalized = nextText.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) return null;
  const metrics = computeAnnotationMetrics(imageSize);
  const box = measureTextBox(normalized, metrics.fontSizes[annotation.size], measureLine);
  const clamped = clampTextAnchor({ x: annotation.x, y: annotation.y }, box, imageSize);
  return {
    ...annotation,
    x: clamped.x,
    y: clamped.y,
    text: normalized,
  };
}

function strokeWidthFor(annotation: ImageAnnotation, imageSize: ImageEditorSize): number {
  return computeAnnotationMetrics(imageSize).strokeWidths[annotation.size];
}

export function getAnnotationBounds(
  annotation: ImageAnnotation,
  imageSize: ImageEditorSize,
  measureLine?: TextWidthMeasurer,
): AnnotationBounds {
  const strokeWidth = strokeWidthFor(annotation, imageSize);
  const halfStroke = strokeWidth / 2;
  switch (annotation.tool) {
    case "brush": {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const point of annotation.points) {
        minX = Math.min(minX, point.x);
        minY = Math.min(minY, point.y);
        maxX = Math.max(maxX, point.x);
        maxY = Math.max(maxY, point.y);
      }
      return {
        x: minX - halfStroke,
        y: minY - halfStroke,
        width: Math.max(strokeWidth, maxX - minX + strokeWidth),
        height: Math.max(strokeWidth, maxY - minY + strokeWidth),
      };
    }
    case "arrow": {
      const geo = computeArrowGeometry(annotation.start, annotation.end, strokeWidth);
      const pts = [annotation.start, annotation.end, geo.leftWing, geo.rightWing];
      const minX = Math.min(...pts.map((pt) => pt.x)) - halfStroke;
      const minY = Math.min(...pts.map((pt) => pt.y)) - halfStroke;
      const maxX = Math.max(...pts.map((pt) => pt.x)) + halfStroke;
      const maxY = Math.max(...pts.map((pt) => pt.y)) + halfStroke;
      return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    }
    case "rect":
    case "ellipse":
      return {
        x: annotation.x - halfStroke,
        y: annotation.y - halfStroke,
        width: annotation.width + strokeWidth,
        height: annotation.height + strokeWidth,
      };
    case "text": {
      const fontSize = computeAnnotationMetrics(imageSize).fontSizes[annotation.size];
      const box = measureTextBox(annotation.text, fontSize, measureLine);
      return {
        x: annotation.x,
        y: annotation.y,
        width: box.width,
        height: box.height,
      };
    }
  }
}

function translateAnnotation(annotation: ImageAnnotation, dx: number, dy: number): ImageAnnotation {
  switch (annotation.tool) {
    case "brush":
      return {
        ...annotation,
        points: annotation.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
      };
    case "arrow":
      return {
        ...annotation,
        start: { x: annotation.start.x + dx, y: annotation.start.y + dy },
        end: { x: annotation.end.x + dx, y: annotation.end.y + dy },
      };
    case "rect":
    case "ellipse":
    case "text":
      return { ...annotation, x: annotation.x + dx, y: annotation.y + dy };
  }
}

const BRUSH_CURVE_MIN_SAMPLES = 4;
const BRUSH_CURVE_MAX_SAMPLES = 256;
const BRUSH_CURVE_FLATNESS_PX = 0.25;

interface PathSegment {
  readonly start: ImageEditorPoint;
  readonly end: ImageEditorPoint;
  readonly pointAt: (param: number) => ImageEditorPoint;
}

function createLineSegment(start: ImageEditorPoint, end: ImageEditorPoint): PathSegment {
  return {
    start,
    end,
    pointAt: (param) => ({
      x: start.x + (end.x - start.x) * param,
      y: start.y + (end.y - start.y) * param,
    }),
  };
}

function evaluateQuadraticBezier(
  start: ImageEditorPoint,
  control: ImageEditorPoint,
  end: ImageEditorPoint,
  param: number,
): ImageEditorPoint {
  const inv = 1 - param;
  return {
    x: inv * inv * start.x + 2 * inv * param * control.x + param * param * end.x,
    y: inv * inv * start.y + 2 * inv * param * control.y + param * param * end.y,
  };
}

// 二阶差分 |P0 - 2P1 + P2| 决定二次贝塞尔相对弦的弯曲程度，等 t 分成 n 段后单段弦高上界为 |Δ| / (4 n²)
function resolveQuadraticSampleCount(
  start: ImageEditorPoint,
  control: ImageEditorPoint,
  end: ImageEditorPoint,
): number {
  const chordDeviation = Math.hypot(
    start.x - 2 * control.x + end.x,
    start.y - 2 * control.y + end.y,
  );
  const count = Math.ceil(Math.sqrt(chordDeviation / (4 * BRUSH_CURVE_FLATNESS_PX)));
  return clamp(count, BRUSH_CURVE_MIN_SAMPLES, BRUSH_CURVE_MAX_SAMPLES);
}

function buildBrushSegments(points: ReadonlyArray<ImageEditorPoint>): PathSegment[] {
  if (points.length === 0) return [];
  const first = points[0]!;
  if (points.length === 1) return [createLineSegment(first, first)];
  if (points.length === 2) return [createLineSegment(first, points[1]!)];

  const segments: PathSegment[] = [];
  let curveStart = first;
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const mid = { x: (current.x + next.x) / 2, y: (current.y + next.y) / 2 };
    const curveStartPoint = curveStart;
    const sampleCount = resolveQuadraticSampleCount(curveStartPoint, current, mid);
    let prev = curveStartPoint;
    for (let step = 1; step <= sampleCount; step += 1) {
      const from = (step - 1) / sampleCount;
      const to = step / sampleCount;
      const sample = evaluateQuadraticBezier(curveStartPoint, current, mid, to);
      segments.push({
        start: prev,
        end: sample,
        pointAt: (param) =>
          evaluateQuadraticBezier(curveStartPoint, current, mid, from + (to - from) * param),
      });
      prev = sample;
    }
    curveStart = mid;
  }
  segments.push(createLineSegment(curveStart, points[points.length - 1]!));
  return segments;
}

function closestPointOnSegment(
  point: ImageEditorPoint,
  segStart: ImageEditorPoint,
  segEnd: ImageEditorPoint,
): { point: ImageEditorPoint; param: number } {
  const dx = segEnd.x - segStart.x;
  const dy = segEnd.y - segStart.y;
  const lengthSq = dx * dx + dy * dy;
  const param =
    lengthSq === 0
      ? 0
      : clamp(((point.x - segStart.x) * dx + (point.y - segStart.y) * dy) / lengthSq, 0, 1);
  return { point: { x: segStart.x + param * dx, y: segStart.y + param * dy }, param };
}

function distancePointToSegment(
  point: ImageEditorPoint,
  segStart: ImageEditorPoint,
  segEnd: ImageEditorPoint,
): number {
  const closest = closestPointOnSegment(point, segStart, segEnd).point;
  return Math.hypot(point.x - closest.x, point.y - closest.y);
}

function segmentRectEntryParam(
  segStart: ImageEditorPoint,
  segEnd: ImageEditorPoint,
  width: number,
  height: number,
): number | null {
  let t0 = 0;
  let t1 = 1;
  const dx = segEnd.x - segStart.x;
  const dy = segEnd.y - segStart.y;
  const checks: Array<[number, number]> = [
    [-dx, segStart.x],
    [dx, width - segStart.x],
    [-dy, segStart.y],
    [dy, height - segStart.y],
  ];
  for (const [delta, dist] of checks) {
    if (delta === 0) {
      if (dist < 0) return null;
      continue;
    }
    const ratio = dist / delta;
    if (delta < 0) {
      if (ratio > t1) return null;
      if (ratio > t0) t0 = ratio;
    } else {
      if (ratio < t0) return null;
      if (ratio < t1) t1 = ratio;
    }
  }
  return t0 <= t1 ? t0 : null;
}

interface CurveImagePair {
  readonly dist: number;
  readonly curvePoint: ImageEditorPoint;
  readonly rectPoint: ImageEditorPoint;
}

function nearestCurvePointToImage(
  segment: PathSegment,
  dx: number,
  dy: number,
  imageSize: ImageEditorSize,
): CurveImagePair {
  const start = { x: segment.start.x + dx, y: segment.start.y + dy };
  const end = { x: segment.end.x + dx, y: segment.end.y + dy };
  const params = [0, 1];
  const entry = segmentRectEntryParam(start, end, imageSize.width, imageSize.height);
  if (entry !== null) params.push(entry);
  const corners: ReadonlyArray<[number, number]> = [
    [0, 0],
    [imageSize.width, 0],
    [0, imageSize.height],
    [imageSize.width, imageSize.height],
  ];
  for (const [cornerX, cornerY] of corners) {
    params.push(closestPointOnSegment({ x: cornerX, y: cornerY }, start, end).param);
  }
  let best: CurveImagePair | null = null;
  for (const param of params) {
    const raw = segment.pointAt(param);
    const curvePoint = { x: raw.x + dx, y: raw.y + dy };
    const rectPoint = clampPointToImage(curvePoint, imageSize);
    const dist = Math.hypot(curvePoint.x - rectPoint.x, curvePoint.y - rectPoint.y);
    if (!best || dist < best.dist) best = { dist, curvePoint, rectPoint };
  }
  return best!;
}

function pullEllipseIntoImage(
  annotation: EllipseAnnotation,
  dx: number,
  dy: number,
  strokeWidth: number,
  imageSize: ImageEditorSize,
): { dx: number; dy: number } {
  const halfStroke = strokeWidth / 2;
  const outerRx = annotation.width / 2 + halfStroke;
  const outerRy = annotation.height / 2 + halfStroke;
  const visibleRx = Math.max(1, outerRx - Math.min(halfStroke, outerRx * 0.5));
  const visibleRy = Math.max(1, outerRy - Math.min(halfStroke, outerRy * 0.5));
  const shiftedCx = annotation.x + annotation.width / 2 + dx;
  const shiftedCy = annotation.y + annotation.height / 2 + dy;
  const nearest = clampPointToImage({ x: shiftedCx, y: shiftedCy }, imageSize);
  const vx = shiftedCx - nearest.x;
  const vy = shiftedCy - nearest.y;
  const normDist = Math.hypot(vx / visibleRx, vy / visibleRy);
  if (normDist <= 1) {
    return { dx, dy };
  }
  const factor = 1 / normDist;
  const pulledCx = nearest.x + vx * factor;
  const pulledCy = nearest.y + vy * factor;
  return {
    dx: dx + (pulledCx - shiftedCx),
    dy: dy + (pulledCy - shiftedCy),
  };
}

function pullSegmentsIntoImage(
  segments: ReadonlyArray<PathSegment>,
  dx: number,
  dy: number,
  imageSize: ImageEditorSize,
  allowedDistance = 0,
): { dx: number; dy: number } {
  let best: CurveImagePair | null = null;
  for (const segment of segments) {
    const candidate = nearestCurvePointToImage(segment, dx, dy, imageSize);
    if (candidate.dist <= allowedDistance) return { dx, dy };
    if (!best || candidate.dist < best.dist) {
      best = candidate;
    }
  }
  if (!best) return { dx, dy };
  return {
    dx: dx + (best.rectPoint.x - best.curvePoint.x),
    dy: dy + (best.rectPoint.y - best.curvePoint.y),
  };
}

export function moveAnnotation(
  annotation: ImageAnnotation,
  deltaX: number,
  deltaY: number,
  imageSize: ImageEditorSize,
  measureLine?: TextWidthMeasurer,
): ImageAnnotation {
  if (Math.abs(deltaX) <= MOVE_EPSILON && Math.abs(deltaY) <= MOVE_EPSILON) {
    return annotation;
  }
  const safe = normalizeImageSize(imageSize);
  if (annotation.tool === "text") {
    const fontSize = computeAnnotationMetrics(safe).fontSizes[annotation.size];
    const box = measureTextBox(annotation.text, fontSize, measureLine);
    const clamped = clampTextAnchor(
      { x: annotation.x + deltaX, y: annotation.y + deltaY },
      box,
      safe,
    );
    if (clamped.x === annotation.x && clamped.y === annotation.y) return annotation;
    return { ...annotation, x: clamped.x, y: clamped.y };
  }
  const strokeWidth = strokeWidthFor(annotation, safe);
  const bounds = getAnnotationBounds(annotation, safe, measureLine);
  const minVisibleX = Math.min(bounds.width, safe.width, Math.max(strokeWidth, 8));
  const minVisibleY = Math.min(bounds.height, safe.height, Math.max(strokeWidth, 8));
  const minDx = minVisibleX - (bounds.x + bounds.width);
  const maxDx = safe.width - minVisibleX - bounds.x;
  const minDy = minVisibleY - (bounds.y + bounds.height);
  const maxDy = safe.height - minVisibleY - bounds.y;
  let clampedDx = clamp(deltaX, minDx, maxDx);
  let clampedDy = clamp(deltaY, minDy, maxDy);
  if (annotation.tool === "ellipse") {
    ({ dx: clampedDx, dy: clampedDy } = pullEllipseIntoImage(
      annotation,
      clampedDx,
      clampedDy,
      strokeWidth,
      safe,
    ));
  } else if (annotation.tool === "brush") {
    // 曲线点需落入距画幅不超过半个线宽减 0.5px 的范围，保证真实描边至少烧录进 0.5px 画幅内像素
    const allowedDistance = Math.max(0, strokeWidth / 2 - 0.5);
    ({ dx: clampedDx, dy: clampedDy } = pullSegmentsIntoImage(
      buildBrushSegments(annotation.points),
      clampedDx,
      clampedDy,
      safe,
      allowedDistance,
    ));
  } else if (annotation.tool === "arrow") {
    const geo = computeArrowGeometry(annotation.start, annotation.end, strokeWidth);
    ({ dx: clampedDx, dy: clampedDy } = pullSegmentsIntoImage(
      [
        createLineSegment(annotation.start, annotation.end),
        createLineSegment(annotation.end, geo.leftWing),
        createLineSegment(annotation.end, geo.rightWing),
      ],
      clampedDx,
      clampedDy,
      safe,
    ));
  }
  if (Math.abs(clampedDx) <= MOVE_EPSILON && Math.abs(clampedDy) <= MOVE_EPSILON) {
    return annotation;
  }
  return translateAnnotation(annotation, clampedDx, clampedDy);
}

export function updateAnnotationStyle(
  annotation: ImageAnnotation,
  patch: Partial<Pick<ImageAnnotation, "color" | "size">>,
): ImageAnnotation {
  return { ...annotation, ...patch };
}

function hitsAnnotation(
  annotation: ImageAnnotation,
  point: ImageEditorPoint,
  tolerance: number,
  imageSize: ImageEditorSize,
  measureLine?: TextWidthMeasurer,
): boolean {
  const strokeWidth = strokeWidthFor(annotation, imageSize);
  const pad = strokeWidth / 2 + tolerance;
  switch (annotation.tool) {
    case "brush":
      for (const segment of buildBrushSegments(annotation.points)) {
        if (distancePointToSegment(point, segment.start, segment.end) <= pad) {
          return true;
        }
      }
      return false;
    case "arrow": {
      const geo = computeArrowGeometry(annotation.start, annotation.end, strokeWidth);
      return (
        distancePointToSegment(point, annotation.start, annotation.end) <= pad ||
        distancePointToSegment(point, annotation.end, geo.leftWing) <= pad ||
        distancePointToSegment(point, annotation.end, geo.rightWing) <= pad
      );
    }
    case "rect":
      return (
        point.x >= annotation.x - pad &&
        point.x <= annotation.x + annotation.width + pad &&
        point.y >= annotation.y - pad &&
        point.y <= annotation.y + annotation.height + pad
      );
    case "ellipse": {
      const rx = annotation.width / 2 + pad;
      const ry = annotation.height / 2 + pad;
      if (rx <= 0 || ry <= 0) return false;
      const cx = annotation.x + annotation.width / 2;
      const cy = annotation.y + annotation.height / 2;
      const nx = (point.x - cx) / rx;
      const ny = (point.y - cy) / ry;
      return nx * nx + ny * ny <= 1;
    }
    case "text": {
      const fontSize = computeAnnotationMetrics(imageSize).fontSizes[annotation.size];
      const box = measureTextBox(annotation.text, fontSize, measureLine);
      return (
        point.x >= annotation.x - tolerance &&
        point.x <= annotation.x + box.width + tolerance &&
        point.y >= annotation.y - tolerance &&
        point.y <= annotation.y + box.height + tolerance
      );
    }
  }
}

export function hitTestAnnotations(
  annotations: ReadonlyArray<ImageAnnotation>,
  point: ImageEditorPoint,
  scale: number,
  imageSize: ImageEditorSize,
  measureLine?: TextWidthMeasurer,
): ImageAnnotation | null {
  const tolerance = SCREEN_HIT_TOLERANCE_PX / Math.max(scale, 0.01);
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const item = annotations[index]!;
    if (hitsAnnotation(item, point, tolerance, imageSize, measureLine)) {
      return item;
    }
  }
  return null;
}

export function createAnnotationHistoryState(): AnnotationHistoryState {
  return { past: [], present: [], future: [] };
}

export function pushAnnotationSnapshot(
  history: AnnotationHistoryState,
  nextPresent: ReadonlyArray<ImageAnnotation>,
): AnnotationHistoryState {
  if (nextPresent === history.present) return history;
  const nextPast = [...history.past, history.present].slice(-MAX_ANNOTATE_HISTORY);
  return { past: nextPast, present: nextPresent, future: [] };
}

export function undoAnnotationHistory(history: AnnotationHistoryState): AnnotationHistoryState {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1]!;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future].slice(0, MAX_ANNOTATE_HISTORY),
  };
}

export function redoAnnotationHistory(history: AnnotationHistoryState): AnnotationHistoryState {
  if (history.future.length === 0) return history;
  const next = history.future[0]!;
  return {
    past: [...history.past, history.present].slice(-MAX_ANNOTATE_HISTORY),
    present: next,
    future: history.future.slice(1),
  };
}

export function clearAnnotations(history: AnnotationHistoryState): AnnotationHistoryState {
  if (history.present.length === 0) return history;
  return pushAnnotationSnapshot(history, []);
}

export function collectToolsUsed(annotations: ReadonlyArray<ImageAnnotation>): ImageAnnotateTool[] {
  const present = new Set<ImageAnnotateTool>();
  for (const item of annotations) {
    present.add(item.tool);
  }
  return IMAGE_ANNOTATE_TOOLS.filter((tool) => present.has(tool));
}

function readRequiredCssVar(style: CSSStyleDeclaration, name: string): string {
  const value = style.getPropertyValue(name).trim();
  if (!value) {
    throw new Error(`Missing CSS token: ${name}`);
  }
  return value;
}

export function readAnnotatePaletteFromDocument(root?: Element | null): ImageAnnotatePalette {
  const target = root ?? document.documentElement;
  const style = getComputedStyle(target);
  return {
    inks: {
      red: readRequiredCssVar(style, PALETTE_CSS_VARS.red),
      amber: readRequiredCssVar(style, PALETTE_CSS_VARS.amber),
      green: readRequiredCssVar(style, PALETTE_CSS_VARS.green),
      blue: readRequiredCssVar(style, PALETTE_CSS_VARS.blue),
      white: readRequiredCssVar(style, PALETTE_CSS_VARS.white),
      black: readRequiredCssVar(style, PALETTE_CSS_VARS.black),
    },
    textBgDark: readRequiredCssVar(style, "--annotate-text-bg-dark"),
    textBgLight: readRequiredCssVar(style, "--annotate-text-bg-light"),
  };
}

export function createCanvasTextMeasurer(): TextWidthMeasurer {
  if (typeof document === "undefined") return estimateTextLineWidth;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context || typeof context.measureText !== "function") {
    return estimateTextLineWidth;
  }
  return (line: string, fontSize: number): number => {
    context.font = `600 ${fontSize}px ${resolveAnnotateFontFamily()}`;
    return context.measureText(line).width;
  };
}

function drawRoundedRectPath(
  context: CanvasRenderingContext2D,
  bounds: AnnotationBounds,
  radius: number,
): void {
  const { x: rectX, y: rectY, width, height } = bounds;
  const rad = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(rectX + rad, rectY);
  context.lineTo(rectX + width - rad, rectY);
  context.quadraticCurveTo(rectX + width, rectY, rectX + width, rectY + rad);
  context.lineTo(rectX + width, rectY + height - rad);
  context.quadraticCurveTo(rectX + width, rectY + height, rectX + width - rad, rectY + height);
  context.lineTo(rectX + rad, rectY + height);
  context.quadraticCurveTo(rectX, rectY + height, rectX, rectY + height - rad);
  context.lineTo(rectX, rectY + rad);
  context.quadraticCurveTo(rectX, rectY, rectX + rad, rectY);
  context.closePath();
}

function drawSmoothBrush(
  context: CanvasRenderingContext2D,
  points: ReadonlyArray<ImageEditorPoint>,
): void {
  if (points.length === 0) return;
  const first = points[0]!;
  context.beginPath();
  context.moveTo(first.x, first.y);
  if (points.length === 1) {
    context.lineTo(first.x, first.y);
    context.stroke();
    return;
  }
  if (points.length === 2) {
    const second = points[1]!;
    context.lineTo(second.x, second.y);
    context.stroke();
    return;
  }
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    context.quadraticCurveTo(
      current.x,
      current.y,
      (current.x + next.x) / 2,
      (current.y + next.y) / 2,
    );
  }
  const last = points[points.length - 1]!;
  context.lineTo(last.x, last.y);
  context.stroke();
}

interface AnnotationDrawContext {
  readonly metrics: AnnotationMetrics;
  readonly palette: ImageAnnotatePalette;
  readonly fontFamily: string;
  readonly measureLine: TextWidthMeasurer;
}

function drawSingleAnnotation(
  context: CanvasRenderingContext2D,
  annotation: ImageAnnotation,
  drawCtx: AnnotationDrawContext,
): void {
  const { metrics, palette, fontFamily, measureLine } = drawCtx;
  const ink = palette.inks[annotation.color];
  const strokeWidth = metrics.strokeWidths[annotation.size];
  context.save();
  context.strokeStyle = ink;
  context.fillStyle = ink;
  context.lineWidth = strokeWidth;
  context.lineCap = "round";
  context.lineJoin = "round";

  switch (annotation.tool) {
    case "brush":
      drawSmoothBrush(context, annotation.points);
      break;
    case "arrow": {
      const geo = computeArrowGeometry(annotation.start, annotation.end, strokeWidth);
      context.beginPath();
      context.moveTo(annotation.start.x, annotation.start.y);
      context.lineTo(geo.shaftEnd.x, geo.shaftEnd.y);
      context.stroke();
      context.beginPath();
      context.moveTo(annotation.end.x, annotation.end.y);
      context.lineTo(geo.leftWing.x, geo.leftWing.y);
      context.lineTo(geo.rightWing.x, geo.rightWing.y);
      context.closePath();
      context.fill();
      break;
    }
    case "rect":
      context.strokeRect(annotation.x, annotation.y, annotation.width, annotation.height);
      break;
    case "ellipse":
      context.beginPath();
      context.ellipse(
        annotation.x + annotation.width / 2,
        annotation.y + annotation.height / 2,
        annotation.width / 2,
        annotation.height / 2,
        0,
        0,
        Math.PI * 2,
      );
      context.stroke();
      break;
    case "text": {
      const fontSize = metrics.fontSizes[annotation.size];
      const box = measureTextBox(annotation.text, fontSize, measureLine);
      const bg =
        resolveTextBackgroundKind(annotation.color) === "light"
          ? palette.textBgLight
          : palette.textBgDark;
      context.fillStyle = bg;
      drawRoundedRectPath(
        context,
        { x: annotation.x, y: annotation.y, width: box.width, height: box.height },
        box.radius,
      );
      context.fill();
      context.fillStyle = ink;
      context.font = `600 ${box.fontSize}px ${fontFamily}`;
      context.textBaseline = "top";
      for (let index = 0; index < box.lines.length; index += 1) {
        context.fillText(
          box.lines[index]!,
          annotation.x + box.padX,
          annotation.y + box.padY + index * box.lineHeight,
        );
      }
      break;
    }
  }
  context.restore();
}

export interface ExportAnnotatedImageInput {
  readonly source: CanvasImageSource;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly annotations: ReadonlyArray<ImageAnnotation>;
  readonly sourceMimeType: string;
  readonly sourceName?: string;
  readonly palette: ImageAnnotatePalette;
  readonly measureLine?: TextWidthMeasurer;
}

export async function exportAnnotatedImage({
  source,
  naturalWidth,
  naturalHeight,
  annotations,
  sourceMimeType,
  sourceName,
  palette,
  measureLine = estimateTextLineWidth,
}: ExportAnnotatedImageInput): Promise<ExportAnnotatedImageResult> {
  if (annotations.length === 0) {
    return { ok: false, code: "empty_annotations" };
  }
  const metrics = computeAnnotationMetrics({ width: naturalWidth, height: naturalHeight });
  const fontFamily = resolveAnnotateFontFamily();
  const result = await exportDerivedImageCanvas({
    width: naturalWidth,
    height: naturalHeight,
    sourceMimeType,
    sourceName,
    suffix: "-annotate",
    draw: (context) => {
      context.drawImage(source, 0, 0, naturalWidth, naturalHeight);
      context.save();
      context.beginPath();
      context.rect(0, 0, naturalWidth, naturalHeight);
      context.clip();
      for (const annotation of annotations) {
        drawSingleAnnotation(context, annotation, {
          metrics,
          palette,
          fontFamily,
          measureLine,
        });
      }
      context.restore();
    },
  });
  if (!result.ok) {
    return result;
  }
  return {
    ...result,
    toolsUsed: collectToolsUsed(annotations),
    annotationCount: annotations.length,
  };
}
