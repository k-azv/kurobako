import type { ImageAnnotateTool } from "@/lib/imageAnnotate";
import type { ImagePoint } from "@/components/shared/imageViewport";
import { exportDerivedImageCanvas, type DerivedImageExportErrorCode } from "./imageDerivedExport";
import {
  collectToolsUsed,
  computeAnnotationMetrics,
  computeArrowGeometry,
  estimateTextLineWidth,
  measureTextBox,
  resolveTextBackgroundKind,
  type AnnotationBounds,
  type AnnotationMetrics,
  type ImageAnnotateColor,
  type ImageAnnotation,
  type TextWidthMeasurer,
} from "./imageAnnotateEngine";

const FALLBACK_ANNOTATE_FONT_FAMILY = 'Inter, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';

const PALETTE_CSS_VARS: Readonly<Record<ImageAnnotateColor, string>> = {
  red: "--annotate-ink-red",
  amber: "--annotate-ink-amber",
  green: "--annotate-ink-green",
  blue: "--annotate-ink-blue",
  white: "--annotate-ink-white",
  black: "--annotate-ink-black",
};

export interface ImageAnnotatePalette {
  readonly inks: Readonly<Record<ImageAnnotateColor, string>>;
  readonly textBgDark: string;
  readonly textBgLight: string;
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

function resolveAnnotateFontFamily(root?: Element | null): string {
  if (typeof document === "undefined") return FALLBACK_ANNOTATE_FONT_FAMILY;
  const target = root ?? document.documentElement;
  const value = getComputedStyle(target).getPropertyValue("--type-sans").trim();
  return value || FALLBACK_ANNOTATE_FONT_FAMILY;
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
  points: ReadonlyArray<ImagePoint>,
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
