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
