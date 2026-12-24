import {
  App,
  Assets,
  Generation,
  Library,
  MediaFiles,
  Nodes,
  Projects,
  Undo,
  type Asset,
  type CanvasNode,
  type ImportNodeMediaResult,
  type Node,
} from "@/mygo";
import type { ImageAnnotateParams } from "@/lib/imageAnnotate";
import type { ImageCropParams } from "@/lib/imageCrop";
export type * from "@/mygo";
export { formatApiError } from "@/lib/errorMessages";

export const api = {
  app: App,
  assets: Assets,
  generation: Generation,
  library: Library,
  mediaFiles: MediaFiles,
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
  | { operation: "image_annotate"; params: ImageAnnotateParams };

export type UploadDerivedImageNodeInput = {
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  file: Blob | File;
  positionX: number;
  positionY: number;
  fileName?: string;
} & DerivedImageUploadOperation;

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
