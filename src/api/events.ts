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

export function readChangeRevision(change: Change): number {
  const revision = change.revision ?? 0;
  return Number.isFinite(revision) && revision > 0 ? revision : 0;
}

export function createResourceEventHub(source: ResourceChangeSource): ResourceEventHub {
  const listeners = new Map<symbol, ResourceChangeListener>();
  let unsubscribeSource: (() => void) | null = null;
  let lastRevision = 0;

  const dispatch = (rawChange: Change): void => {
    const revision = readChangeRevision(rawChange);
    if (revision > lastRevision) {
      lastRevision = revision;
    }
    const normalized: ResourceChange = { ...rawChange, revision };
    for (const listener of Array.from(listeners.values())) {
      listener(normalized);
    }
  };

  return {
    subscribe(listener: ResourceChangeListener): () => void {
      if (listeners.size === 0) {
        unsubscribeSource = source(dispatch);
      }
      const token = Symbol("resource-change-listener");
      listeners.set(token, listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(token);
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
