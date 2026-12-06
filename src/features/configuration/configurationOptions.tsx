import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ReactElement, ReactNode } from "react";
import { events, Generation, type ModelCapabilities, type ParameterOption } from "@/mygo";

export interface OptionList {
  providerID: string;
  options?: ParameterOption[];
  loading: boolean;
  error?: unknown;
  refreshError?: string;
}

const optionLists = new Map<string, OptionList>();
const optionRequests = new Map<string, { providerID: string }>();
const optionListeners = new Set<() => void>();

const modelCache = new Map<string, ModelCapabilities[]>();
const modelInFlight = new Map<string, Promise<ModelCapabilities[]>>();
let modelCacheEpoch = 0;

let unsubscribeProviderEvents: (() => void) | null = null;

function optionKey(providerID: string, parameterKey: string): string {
  return JSON.stringify([providerID, parameterKey]);
}

function notifyOptionListeners(): void {
  for (const listener of optionListeners) listener();
}

function subscribeOptionStore(listener: () => void): () => void {
  optionListeners.add(listener);
  return () => {
    optionListeners.delete(listener);
  };
}

function invalidateProviderCaches(providerID?: string): void {
  modelCacheEpoch += 1;
  modelCache.clear();
  modelInFlight.clear();

  for (const [key, request] of optionRequests) {
    if (!providerID || request.providerID === providerID) {
      optionRequests.delete(key);
    }
  }
  let changed = false;
  for (const [key, list] of optionLists) {
    if (!providerID || list.providerID === providerID) {
      optionLists.delete(key);
      changed = true;
    }
  }
  if (changed) notifyOptionListeners();
}

function ensureProviderSubscription(): void {
  if (unsubscribeProviderEvents) return;
  unsubscribeProviderEvents = events.resourceChanged.on(({ resource, id }) => {
    if (resource !== "provider") return;
    invalidateProviderCaches(id);
  });
}

async function loadOptionList(
  providerID: string,
  parameterKey: string,
  refresh: boolean,
): Promise<void> {
  ensureProviderSubscription();
  const key = optionKey(providerID, parameterKey);
  if (!refresh && optionRequests.has(key)) return;

  // 每个选项列表只接受最后发起的请求，服务商变更时使对应的在途结果失效
  const request = { providerID };
  optionRequests.set(key, request);
  const existing = optionLists.get(key);
  optionLists.set(key, { providerID, options: existing?.options, loading: true });
  notifyOptionListeners();

  let result: OptionList;
  try {
    const response = await Generation.listOptions(providerID, parameterKey, refresh);
    result = {
      providerID,
      loading: false,
      options: response.options,
      refreshError: response.refresh_error,
    };
  } catch (error) {
    result = { providerID, loading: false, error };
  }
  if (optionRequests.get(key) !== request) return;
  optionRequests.delete(key);
  optionLists.set(key, {
    ...result,
    options: result.options ?? optionLists.get(key)?.options,
  });
  notifyOptionListeners();
}

export function getCachedModels(nodeKind: string): ModelCapabilities[] | undefined {
  return modelCache.get(nodeKind);
}

export function loadModelsCached(
  nodeKind: string,
  forceRefresh = false,
): Promise<ModelCapabilities[]> {
  ensureProviderSubscription();
  if (!forceRefresh) {
    const cached = modelCache.get(nodeKind);
    if (cached) return Promise.resolve(cached);
    const pending = modelInFlight.get(nodeKind);
    if (pending) return pending;
  }
  const epoch = modelCacheEpoch;
  const request = Generation.listModels(nodeKind).then((models) => {
    if (modelInFlight.get(nodeKind) === request) {
      modelInFlight.delete(nodeKind);
    }
    if (epoch === modelCacheEpoch) {
      modelCache.set(nodeKind, models);
    }
    return models;
  });
  request.catch(() => {
    if (modelInFlight.get(nodeKind) === request) {
      modelInFlight.delete(nodeKind);
    }
  });
  modelInFlight.set(nodeKind, request);
  return request;
}

export function resetConfigurationCaches(): void {
  unsubscribeProviderEvents?.();
  unsubscribeProviderEvents = null;
  modelCacheEpoch += 1;
  modelCache.clear();
  modelInFlight.clear();
  optionRequests.clear();
  optionLists.clear();
  notifyOptionListeners();
}

export function ConfigurationOptionsProvider({ children }: { children: ReactNode }): ReactElement {
  useEffect(() => {
    ensureProviderSubscription();
  }, []);
  return <>{children}</>;
}

export function useConfigurationOptions(
  providerID: string,
  parameterKey: string,
): {
  list: OptionList | undefined;
  refresh: () => void;
} {
  const key = optionKey(providerID, parameterKey);
  const list = useSyncExternalStore(
    subscribeOptionStore,
    () => optionLists.get(key),
    () => optionLists.get(key),
  );
  const needsLoad = !list;
  useEffect(() => {
    if (providerID && needsLoad) void loadOptionList(providerID, parameterKey, false);
  }, [needsLoad, parameterKey, providerID]);
  const refresh = useCallback(() => {
    if (providerID) void loadOptionList(providerID, parameterKey, true);
  }, [parameterKey, providerID]);
  return { list, refresh };
}
