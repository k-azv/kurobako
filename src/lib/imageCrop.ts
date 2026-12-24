export const IMAGE_CROP_ASPECT_RATIOS = [
  "free",
  "original",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
] as const;

export type ImageCropAspectRatio = (typeof IMAGE_CROP_ASPECT_RATIOS)[number];

export interface ImageCropParams {
  x: number;
  y: number;
  width: number;
  height: number;
  source_width: number;
  source_height: number;
  aspect_ratio: ImageCropAspectRatio;
}

export interface ImageCropCommitPayload {
  blob: Blob;
  fileName: string;
  mimeType: "image/png" | "image/jpeg";
  params: ImageCropParams;
}
