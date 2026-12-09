import { Assets, Generation, Library, MediaFiles, Nodes, Projects } from "@/mygo";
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
} as const;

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
