export const IMAGE_INPAINT_MAX_PROMPT_RUNES = 4000;

export const IMAGE_INPAINT_RESOLUTIONS = ["1K", "2K", "4K"] as const;

export type ImageInpaintResolution = (typeof IMAGE_INPAINT_RESOLUTIONS)[number];

export interface ImageInpaintMaskBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageInpaintParams {
  prompt: string;
  provider_id: string;
  provider_name: string;
  model_id: string;
  model_display_name: string;
  resolution: ImageInpaintResolution;
  source_width: number;
  source_height: number;
  mask_bounds: ImageInpaintMaskBounds;
  mask_coverage: number;
}

export interface ImageInpaintCommitPayload {
  blob: Blob;
  fileName: string;
  mimeType: "image/png";
  params: ImageInpaintParams;
}

// 与后端 utf8.RuneCountInString 对齐：按 Unicode 码点而非 UTF-16 代码单元计数
export function countUnicodeCodePoints(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

export function formatInpaintModelLabel(
  modelDisplayName: unknown,
  modelID: string,
  providerName: unknown,
): string {
  const display =
    typeof modelDisplayName === "string" && modelDisplayName.trim()
      ? modelDisplayName.trim()
      : modelID.trim();
  const provider = typeof providerName === "string" ? providerName.trim() : "";
  if (display && provider) return `${display} · ${provider}`;
  return display || provider;
}
