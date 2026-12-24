export const IMAGE_ANNOTATE_TOOLS = ["brush", "arrow", "rect", "ellipse", "text"] as const;

export type ImageAnnotateTool = (typeof IMAGE_ANNOTATE_TOOLS)[number];

export interface ImageAnnotateParams {
  source_width: number;
  source_height: number;
  annotation_count: number;
  tools_used: ImageAnnotateTool[];
}

export interface ImageAnnotateCommitPayload {
  blob: Blob;
  fileName: string;
  mimeType: "image/png" | "image/jpeg";
  params: ImageAnnotateParams;
}
