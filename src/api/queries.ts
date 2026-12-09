import {
  createElement,
  Fragment,
  useContext,
  useEffect,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  notifyManager,
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
} from "@tanstack/react-query";

// 以微任务合批代替默认 setTimeout(0)，避免跨帧延迟并让 React act() 同步收口查询状态
notifyManager.setScheduler(queueMicrotask);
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
    projectAssets: (projectID: string) => ["library", "project-assets", projectID] as const,
    mediaItems: (projectID: string) => ["library", "media", projectID] as const,
    prompt: (savedPromptID: string) => ["library", "prompt", savedPromptID] as const,
  },
  assets: {
    all: ["assets"] as const,
    metadata: (assetID: string) => ["assets", "metadata", assetID] as const,
    previews: (assetIDs: readonly string[]) => ["assets", "previews", ...assetIDs] as const,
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

function FallbackQueryClientProvider({ children }: { children: ReactNode }): ReactElement {
  const [client] = useState(createAppQueryClient);
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = bridgeResourceChangesToQueries(client);
    } catch {
      // 无 MyGo 运行时的纯组件单测跳过全局事件桥接
    }
    return () => {
      unsubscribe?.();
      client.clear();
    };
  }, [client]);
  return createElement(QueryClientProvider, { client }, children);
}

// 生产入口由 main.tsx 统一挂载 QueryClientProvider；此包装仅为未包裹 Provider 的组件单测提供隔离实例与事件桥接
export function EnsureQueryClientProvider({ children }: { children: ReactNode }): ReactElement {
  const existing = useContext(QueryClientContext);
  if (existing) {
    return createElement(Fragment, null, children);
  }
  return createElement(FallbackQueryClientProvider, null, children);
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      return;
    case "node":
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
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
