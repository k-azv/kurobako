export interface ImageAnnotateParams {
  source_width: number;
  source_height: number;
}

export interface ImageAnnotateCommitPayload {
  blob: Blob;
  fileName: string;
  mimeType: "image/png" | "image/jpeg";
  params: ImageAnnotateParams;
}
