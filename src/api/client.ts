import type { ImageAnnotateParams } from "@/lib/imageAnnotate";
import type { ImageAngleParams } from "@/lib/imageAngle";
import type { ImageCropParams } from "@/lib/imageCrop";
import type { ImageInpaintParams, ImageInpaintResolution } from "@/lib/imageInpaint";
import { encodeAppError } from "@/lib/errorMessages";
import {
  App,
  Assets,
  Generation,
  Library,
  MediaFiles,
  MediaJobs,
  Nodes,
  Projects,
  Undo,
  type Asset,
  type CanvasNode,
  type ImportNodeMediaResult,
  type Node,
} from "@/mygo";
export type * from "@/mygo";
export { formatApiError } from "@/lib/errorMessages";

export const api = {
  app: App,
  assets: Assets,
  generation: Generation,
  library: Library,
  mediaFiles: MediaFiles,
  mediaJobs: MediaJobs,
  nodes: Nodes,
  projects: Projects,
  undo: Undo,
} as const;

export interface CreateDerivedImageNodeResult {
  node: CanvasNode;
  source_node_id: string;
}

export type DerivedImageUploadOperation =
  | { operation: "image_crop"; params: ImageCropParams }
  | { operation: "image_annotate"; params: ImageAnnotateParams }
  | { operation: "image_inpaint"; params: ImageInpaintParams };

export type UploadDerivedImageNodeInput = {
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  file: Blob | File;
  positionX: number;
  positionY: number;
  fileName?: string;
} & DerivedImageUploadOperation;

export interface ImageInpaintGenerateInput {
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  providerID: string;
  modelID: string;
  prompt: string;
  resolution: ImageInpaintResolution;
  original: Blob;
  guide: Blob;
  signal?: AbortSignal;
}

async function postMediaUpload<Value>(
  pathname: string | undefined,
  params: Record<string, string>,
  media: Blob | File,
  fileName?: string,
): Promise<Value> {
  const resolvedName =
    fileName ?? (media instanceof File && media.name ? media.name : `media-${Date.now()}`);
  const file =
    media instanceof File ? media : new File([media], resolvedName, { type: media.type });
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  if (pathname) url.pathname = pathname;
  url.searchParams.set("name", resolvedName);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, { method: "POST", body: file });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as Value;
}

export async function uploadPendingMedia(
  assetID: string,
  file: File,
  fileName?: string,
): Promise<Asset> {
  return postMediaUpload<Asset>(undefined, { asset_id: assetID }, file, fileName);
}

export async function uploadCanvasNodeMedia(
  projectID: string,
  file: File,
  positionX: number,
  positionY: number,
  fileName?: string,
): Promise<CanvasNode> {
  return postMediaUpload<CanvasNode>(
    "/upload/canvas-node",
    { project_id: projectID, x: String(positionX), y: String(positionY) },
    file,
    fileName,
  );
}

export async function uploadDerivedImageNode(
  input: UploadDerivedImageNodeInput,
): Promise<CreateDerivedImageNodeResult> {
  return postMediaUpload<CreateDerivedImageNodeResult>(
    "/upload/derived-image-node",
    {
      project_id: input.projectID,
      source_node_id: input.sourceNodeID,
      source_asset_id: input.sourceAssetID,
      operation: input.operation,
      params: JSON.stringify(input.params),
      x: String(input.positionX),
      y: String(input.positionY),
    },
    input.file,
    input.fileName,
  );
}

export interface CreateImageAngleNodeInput {
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  providerID: string;
  modelID: string;
  params: ImageAngleParams;
  positionX: number;
  positionY: number;
}

export async function createImageAngleNode(
  input: CreateImageAngleNodeInput,
  signal: AbortSignal,
): Promise<CreateDerivedImageNodeResult> {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  url.pathname = "/upload/image-angle-node";
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project_id: input.projectID,
      source_node_id: input.sourceNodeID,
      source_asset_id: input.sourceAssetID,
      provider_id: input.providerID,
      model_id: input.modelID,
      azimuth: input.params.azimuth,
      elevation: input.params.elevation,
      distance: input.params.distance,
      extra_prompt: input.params.extra_prompt,
      x: input.positionX,
      y: input.positionY,
    }),
    signal,
  });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as CreateDerivedImageNodeResult;
}

export async function generateImageInpaint(input: ImageInpaintGenerateInput): Promise<Blob> {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  if (input.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  url.pathname = "/upload/image-inpaint-generate";
  const form = new FormData();
  form.set("project_id", input.projectID);
  form.set("source_node_id", input.sourceNodeID);
  form.set("source_asset_id", input.sourceAssetID);
  form.set("provider_id", input.providerID);
  form.set("model_id", input.modelID);
  form.set("prompt", input.prompt);
  form.set("resolution", input.resolution);
  form.set(
    "original",
    new File([input.original], "original.png", { type: input.original.type || "image/png" }),
  );
  form.set(
    "guide",
    new File([input.guide], "guide.png", { type: input.guide.type || "image/png" }),
  );
  const response = await fetch(url, {
    method: "POST",
    body: form,
    signal: input.signal,
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error(encodeAppError("empty_image_output"));
  }
  return blob;
}

export async function uploadEmptyNodeMedia(
  nodeID: string,
  file: File,
  fileName?: string,
): Promise<Node> {
  return postMediaUpload<Node>("/upload/node-fill-empty", { node_id: nodeID }, file, fileName);
}

export async function uploadNodeMedia(
  nodeID: string,
  file: File,
  fileName?: string,
): Promise<ImportNodeMediaResult> {
  return postMediaUpload<ImportNodeMediaResult>(
    "/upload/node-replace",
    { node_id: nodeID },
    file,
    fileName,
  );
}
