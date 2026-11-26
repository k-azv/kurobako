import { useSyncExternalStore } from "react";

const consumers = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) listener();
}

// Each registration belongs to one active viewer and must be released on close.
export function registerMediaConsumer(url: string): () => void {
  const identity = Symbol();
  const entries = consumers.get(url) ?? new Set<symbol>();
  entries.add(identity);
  consumers.set(url, entries);
  notify();
  return () => {
    entries.delete(identity);
    if (!entries.size) consumers.delete(url);
    notify();
  };
}

export function useMediaConsumers(url: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => (consumers.get(url)?.size ?? 0) > 0,
  );
}
