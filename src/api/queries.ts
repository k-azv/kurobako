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
import type { TaskSummary } from "@/api/client";
import {
  subscribeResourceChanges,
  type ResourceChange,
  type ResourceChangeListener,
} from "@/api/events";
import { isTerminalTaskStatus } from "@/lib/taskState";

// 以微任务合批代替默认 setTimeout(0)，避免跨帧延迟并让 React act() 同步收口查询状态
notifyManager.setScheduler(queueMicrotask);

export const queryKeys = {
  app: {
    all: ["app"] as const,
    localeSettings: () => ["app", "locale-settings"] as const,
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

function activeProviderLockSignature(tasks: readonly TaskSummary[]): string {
  const providerIDs = new Set<string>();
  for (const task of tasks) {
    if (!isTerminalTaskStatus(task.status) && task.provider_id) {
      providerIDs.add(task.provider_id);
    }
  }
  return Array.from(providerIDs).sort().join("|");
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
      return;
    case "node":
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      return;
    case "asset":
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      if (change.id) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.assets.metadata(change.id) });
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
      return;
    case "provider":
      bumpTopicEpoch("providers");
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      return;
    case "task":
      bumpTopicEpoch("tasks");
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      // 仅在非进度更新事件时直接失效服务商锁列表；task/updated 的终态解锁由下方任务缓存锁签名变化触发，且绝不失效模型目录
      if (change.kind !== "updated") {
        bumpTopicEpoch("providers");
        void queryClient.invalidateQueries({ queryKey: queryKeys.providers.list() });
      }
      return;
    default:
      return;
  }
}

export function bridgeResourceChangesToQueries(
  queryClient: QueryClient,
  subscribe: (listener: ResourceChangeListener) => () => void = subscribeResourceChanges,
): () => void {
  const lockedProviderSignatures = new Map<string, string>();
  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryKey;
    if (!Array.isArray(key) || key[0] !== "tasks" || key[1] !== "project") return;
    const data = event.query.state.data;
    if (!Array.isArray(data)) return;
    const nextSignature = activeProviderLockSignature(data as readonly TaskSummary[]);
    const previous = lockedProviderSignatures.get(event.query.queryHash);
    lockedProviderSignatures.set(event.query.queryHash, nextSignature);
    if (previous !== undefined && previous !== nextSignature) {
      bumpTopicEpoch("providers");
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.list() });
    }
  });

  const unsubscribeEvents = subscribe((change) => {
    invalidateQueriesForChange(queryClient, change);
  });

  return () => {
    unsubscribeEvents();
    unsubscribeCache();
  };
}
