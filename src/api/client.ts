import {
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
import {
  isMissingNode,
  translateConfigurationError,
  translateLibraryError,
  translateProviderError,
  translateSubmitError,
  translateTaskActionError,
} from "@/lib/errorMessages";

export type * from "@/mygo";

export const api = {
  assets: Assets,
  generation: Generation,
  library: Library,
  mediaFiles: MediaFiles,
  nodes: Nodes,
  projects: Projects,
  undo: Undo,
} as const;

async function postMediaUpload<Value>(
  pathname: string | undefined,
  params: Record<string, string>,
  file: File,
  fileName?: string,
): Promise<Value> {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  if (pathname) url.pathname = pathname;
  url.searchParams.set("name", fileName ?? (file.name || `media-${Date.now()}`));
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

export type ApiErrorDomain =
  | "general"
  | "library"
  | "task"
  | "submit"
  | "configuration"
  | "provider";

export function formatApiError(
  error: unknown,
  domain: ApiErrorDomain = "general",
  fallback?: string,
): string {
  if (isMissingNode(error)) {
    return "节点已不存在";
  }
  switch (domain) {
    case "library":
      return translateLibraryError(error, fallback);
    case "task":
      return translateTaskActionError(error);
    case "submit":
      return translateSubmitError(error);
    case "configuration":
      return translateConfigurationError(error, fallback);
    case "provider":
      return translateProviderError(error, fallback);
    case "general":
      return translateConfigurationError(error, fallback ?? "操作失败，请重试");
  }
}
