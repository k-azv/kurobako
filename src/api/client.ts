import { Assets, Generation, Library, MediaFiles, Nodes, Projects, Undo, type Asset } from "@/mygo";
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

export async function uploadPendingMedia(
  assetID: string,
  file: File,
  fileName?: string,
): Promise<Asset> {
  const url = new URL(await Assets.imageUploadURL(window.location.origin));
  url.pathname = "/upload/pending";
  url.searchParams.set("asset_id", assetID);
  url.searchParams.set("name", fileName ?? (file.name || `media-${Date.now()}`));
  const response = await fetch(url, { method: "POST", body: file });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as Asset;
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
