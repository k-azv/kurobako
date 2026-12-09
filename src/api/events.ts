import { events, type Change } from "@/mygo";

export interface ResourceChange extends Change {
  readonly revision: number;
}

export type ResourceChangeListener = (change: ResourceChange) => void;
export type ResourceChangeSource = (listener: (change: Change) => void) => () => void;

export interface ResourceEventHub {
  subscribe: (listener: ResourceChangeListener) => () => void;
  getLastRevision: () => number;
}

// 兼容读取后端新增的 Change.revision，待前后端合并后统一为强类型必填字段
export function readChangeRevision(change: Change): number {
  const revision = (change as { revision?: number }).revision ?? 0;
  return Number.isFinite(revision) && revision > 0 ? revision : 0;
}

export function createResourceEventHub(source: ResourceChangeSource): ResourceEventHub {
  const listeners = new Set<ResourceChangeListener>();
  let unsubscribeSource: (() => void) | null = null;
  let lastRevision = 0;

  const dispatch = (rawChange: Change): void => {
    const revision = readChangeRevision(rawChange);
    if (revision > lastRevision) {
      lastRevision = revision;
    }
    const normalized: ResourceChange = { ...rawChange, revision };
    for (const listener of Array.from(listeners)) {
      listener(normalized);
    }
  };

  return {
    subscribe(listener: ResourceChangeListener): () => void {
      if (listeners.size === 0) {
        unsubscribeSource = source(dispatch);
      }
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribeSource) {
          const release = unsubscribeSource;
          unsubscribeSource = null;
          release();
        }
      };
    },
    getLastRevision(): number {
      return lastRevision;
    },
  };
}

const defaultResourceEventHub = createResourceEventHub((listener) =>
  events.resourceChanged.on(listener),
);

export function subscribeResourceChanges(listener: ResourceChangeListener): () => void {
  return defaultResourceEventHub.subscribe(listener);
}

export function getLastResourceRevision(): number {
  return defaultResourceEventHub.getLastRevision();
}
