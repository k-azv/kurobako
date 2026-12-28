export const IMAGE_INPAINT_MAX_PROMPT_RUNES = 4000;

export interface ImageInpaintMaskBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageInpaintCommitPayload {
  providerID: string;
  modelID: string;
  prompt: string;
  guideBlob: Blob;
}
