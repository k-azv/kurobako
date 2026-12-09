import { QueryClient } from "@tanstack/react-query";
import {
  subscribeResourceChanges,
  type ResourceChange,
  type ResourceChangeListener,
} from "@/api/events";

export const queryKeys = {
  projects: {
    all: ["projects"] as const,
    list: () => ["projects", "list"] as const,
    detail: (projectID: string) => ["projects", "detail", projectID] as const,
    summary: (projectID: string) => ["projects", "summary", projectID] as const,
  },
  library: {
    all: ["library"] as const,
    list: (scope: string, projectID: string) => ["library", "list", scope, projectID] as const,
    mediaItems: (projectID: string) => ["library", "media", projectID] as const,
    prompt: (savedPromptID: string) => ["library", "prompt", savedPromptID] as const,
  },
  providers: {
    all: ["providers"] as const,
    list: () => ["providers", "list"] as const,
    detail: (providerID: string) => ["providers", "detail", providerID] as const,
    models: (nodeKind: string) => ["providers", "models", nodeKind] as const,
    options: (providerID: string, paramKey: string) =>
      ["providers", "options", providerID, paramKey] as const,
  },
  tasks: {
    all: ["tasks"] as const,
    project: (projectID: string) => ["tasks", "project", projectID] as const,
    detail: (taskID: string) => ["tasks", "detail", taskID] as const,
  },
} as const;

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

function invalidateQueriesForChange(queryClient: QueryClient, change: ResourceChange): void {
  switch (change.resource) {
    case "project":
      if (change.kind === "viewport-updated") {
        if (change.id) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(change.id) });
        }
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      return;
    case "node":
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      return;
    case "asset":
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      return;
    case "library":
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      return;
    case "provider":
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      return;
    case "task":
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      return;
    default:
      return;
  }
}

export function bridgeResourceChangesToQueries(
  queryClient: QueryClient,
  subscribe: (listener: ResourceChangeListener) => () => void = subscribeResourceChanges,
): () => void {
  return subscribe((change) => {
    invalidateQueriesForChange(queryClient, change);
  });
}
