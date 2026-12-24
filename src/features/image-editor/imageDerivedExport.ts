export interface DerivedImageOutputFormat {
  readonly mimeType: "image/png" | "image/jpeg";
  readonly fileName: string;
  readonly quality: number | undefined;
}

export type DerivedImageExportErrorCode =
  | "invalid_dimensions"
  | "exceeds_side_limit"
  | "exceeds_pixel_limit"
  | "canvas_unavailable"
  | "encode_failed";

export type DerivedImageExportResult =
  | {
      readonly ok: true;
      readonly blob: Blob;
      readonly fileName: string;
      readonly mimeType: "image/png" | "image/jpeg";
    }
  | {
      readonly ok: false;
      readonly code: DerivedImageExportErrorCode;
    };

export interface ExportDerivedImageCanvasInput {
  readonly width: number;
  readonly height: number;
  readonly sourceMimeType: string;
  readonly sourceName?: string;
  readonly suffix: string;
  readonly draw: (context: CanvasRenderingContext2D) => void;
}

// 与 internal/asset/archive.go 中的单边及总像素硬上限保持一致
const MAX_EXPORT_IMAGE_SIDE = 16384;
const MAX_EXPORT_IMAGE_PIXELS = 100_000_000;
const JPEG_EXPORT_QUALITY = 0.95;

export function resolveDerivedOutputFormat(
  sourceMimeType: string,
  sourceName = "",
  suffix: string,
): DerivedImageOutputFormat {
  const normalized = sourceMimeType.trim().toLowerCase();
  const isJpeg = normalized === "image/jpeg" || normalized === "image/jpg";
  const mimeType = isJpeg ? "image/jpeg" : "image/png";
  const extension = isJpeg ? ".jpg" : ".png";
  const trimmed = sourceName.trim();
  const stem = trimmed.replace(/\.[^./\\]+$/, "").trim() || "image";
  return {
    mimeType,
    fileName: `${stem}${suffix}${extension}`,
    quality: isJpeg ? JPEG_EXPORT_QUALITY : undefined,
  };
}

export async function exportDerivedImageCanvas({
  width,
  height,
  sourceMimeType,
  sourceName,
  suffix,
  draw,
}: ExportDerivedImageCanvasInput): Promise<DerivedImageExportResult> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return { ok: false, code: "invalid_dimensions" };
  }
  if (width > MAX_EXPORT_IMAGE_SIDE || height > MAX_EXPORT_IMAGE_SIDE) {
    return { ok: false, code: "exceeds_side_limit" };
  }
  if (width * height > MAX_EXPORT_IMAGE_PIXELS) {
    return { ok: false, code: "exceeds_pixel_limit" };
  }

  const format = resolveDerivedOutputFormat(sourceMimeType, sourceName, suffix);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) {
      return { ok: false, code: "canvas_unavailable" };
    }
    draw(context);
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
