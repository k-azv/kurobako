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
import {
  subscribeResourceChanges,
  type ResourceChange,
  type ResourceChangeListener,
} from "@/api/events";

// 以微任务合批代替默认 setTimeout(0)，避免跨帧延迟并让 React act() 同步收口查询状态
notifyManager.setScheduler(queueMicrotask);

export const queryKeys = {
  app: {
    all: ["app"] as const,
    localeSettings: () => ["app", "locale-settings"] as const,
    cliToolStatus: () => ["app", "cli-tool-status"] as const,
  },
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
    designSheets: (projectID: string) => ["library", "design-sheets", projectID] as const,
    prompt: (savedPromptID: string) => ["library", "prompt", savedPromptID] as const,
  },
  assets: {
    all: ["assets"] as const,
    detail: (assetID: string) => ["assets", "detail", assetID] as const,
    metadata: (assetID: string) => ["assets", "metadata", assetID] as const,
    derivation: (assetID: string) => ["assets", "derivation", assetID] as const,
    previews: (assetIDs: readonly string[]) => ["assets", "previews", ...assetIDs] as const,
  },
  providers: {
    all: ["providers"] as const,
    state: () => ["providers", "state"] as const,
    catalog: () => ["providers", "catalog"] as const,
    imageEditModels: (minReferenceImages: number) =>
      ["providers", "image-edit-models", minReferenceImages] as const,
    textModelReferences: () => ["providers", "text-model-references"] as const,
    models: (nodeKind: string) => ["providers", "models", nodeKind] as const,
    options: (providerID: string, modelID: string, paramKey: string) =>
      ["providers", "options", providerID, modelID, paramKey] as const,
  },
  tasks: {
    all: ["tasks"] as const,
    project: (projectID: string) => ["tasks", "project", projectID] as const,
    batch: (batchID: string) => ["tasks", "batch", batchID] as const,
    detail: (taskID: string) => ["tasks", "detail", taskID] as const,
  },
  nodes: {
    all: ["nodes"] as const,
    config: (nodeID: string) => ["nodes", "config", nodeID] as const,
    versions: (nodeID: string) => ["nodes", "versions", nodeID] as const,
  },
} as const;

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        networkMode: "always",
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        networkMode: "always",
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

type FreshnessTopic = "tasks" | "providers";

const topicEpochs: Record<FreshnessTopic, number> = {
  tasks: 0,
  providers: 0,
};

function bumpTopicEpoch(topic: FreshnessTopic): void {
  topicEpochs[topic] += 1;
}

// 首次无缓存期间事件失效会复用 in-flight Promise，完成时若事件代次已前进则立即重取最新快照
export async function fetchWithTopicFreshness<Result>(
  topic: FreshnessTopic,
  fetcher: () => Promise<Result>,
  maxRetries = 2,
): Promise<Result> {
  let attempt = 0;
  while (true) {
    const before = topicEpochs[topic];
    const result = await fetcher();
    if (topicEpochs[topic] === before || attempt >= maxRetries) {
      return result;
    }
    attempt += 1;
  }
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
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes.all });
      return;
    case "node":
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      if (change.id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.nodes.versions(change.id) });
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.nodes.all });
      }
      return;
    case "asset":
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      if (change.id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.assets.metadata(change.id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.assets.derivation(change.id) });
        void queryClient.invalidateQueries({
          queryKey: ["assets", "previews"],
          predicate: (query) =>
            Array.isArray(query.queryKey) && query.queryKey.slice(2).includes(change.id),
        });
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.assets.all });
      }
      return;
    case "library":
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      return;
    case "canvas-layout":
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() });
      return;
    case "provider":
      bumpTopicEpoch("providers");
      if (change.kind === "tasks_changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.providers.state() });
        return;
      }
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      return;
    case "task":
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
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
