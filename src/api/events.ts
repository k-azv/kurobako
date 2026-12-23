import { events, type BatchExportProgress, type Change, type TextStreamEvent } from "@/mygo";

export interface ResourceChange extends Change {
  readonly revision: number;
}

export type ResourceChangeListener = (change: ResourceChange) => void;
export type ResourceChangeSource = (listener: (change: Change) => void) => () => void;

export type TextStreamListener = (event: TextStreamEvent) => void;
export type TextStreamSource = (listener: TextStreamListener) => () => void;

export interface TextStreamEventHub {
  subscribe: (listener: TextStreamListener) => () => void;
}

export type BatchExportProgressListener = (progress: BatchExportProgress) => void;
export type BatchExportProgressSource = (listener: BatchExportProgressListener) => () => void;

export interface BatchExportProgressEventHub {
  subscribe: (listener: BatchExportProgressListener) => () => void;
}

export interface ResourceEventHub {
  subscribe: (listener: ResourceChangeListener) => () => void;
  getLastRevision: () => number;
}

export function readChangeRevision(change: Change): number {
  const revision = change.revision ?? 0;
  return Number.isFinite(revision) && revision > 0 ? revision : 0;
}

export function createResourceEventHub(
  source: ResourceChangeSource,
  getSourceKey?: () => unknown,
): ResourceEventHub {
  const listeners = new Map<symbol, ResourceChangeListener>();
  let unsubscribeSource: (() => void) | null = null;
  let sourceKey: unknown;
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
      const nextSourceKey = getSourceKey?.();
      if (unsubscribeSource && getSourceKey && !Object.is(sourceKey, nextSourceKey)) {
        const release = unsubscribeSource;
        unsubscribeSource = null;
        try {
          release();
        } catch {
          // 旧测试运行时可能已卸载
        }
      }
      if (!unsubscribeSource) {
        sourceKey = nextSourceKey;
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
          sourceKey = undefined;
          release();
        }
      };
    },
    getLastRevision(): number {
      return lastRevision;
    },
  };
}

const defaultResourceEventHub = createResourceEventHub(
  (listener) => events.resourceChanged.on(listener),
  () => (globalThis as { mygo?: unknown }).mygo,
);

export function subscribeResourceChanges(listener: ResourceChangeListener): () => void {
  return defaultResourceEventHub.subscribe(listener);
}

export function createTextStreamEventHub(
  source: TextStreamSource,
  getSourceKey?: () => unknown,
): TextStreamEventHub {
  const listeners = new Map<symbol, TextStreamListener>();
  let unsubscribeSource: (() => void) | null = null;
  let sourceKey: unknown;

  const dispatch = (event: TextStreamEvent): void => {
    for (const listener of Array.from(listeners.values())) {
      listener(event);
    }
  };

  return {
    subscribe(listener: TextStreamListener): () => void {
      const nextSourceKey = getSourceKey?.();
      if (unsubscribeSource && getSourceKey && !Object.is(sourceKey, nextSourceKey)) {
        const release = unsubscribeSource;
        unsubscribeSource = null;
        try {
          release();
        } catch {
          // 旧测试运行时可能已卸载
        }
      }
      if (!unsubscribeSource) {
        sourceKey = nextSourceKey;
        unsubscribeSource = source(dispatch);
      }
      const token = Symbol("text-stream-listener");
      listeners.set(token, listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(token);
        if (listeners.size === 0 && unsubscribeSource) {
          const release = unsubscribeSource;
          unsubscribeSource = null;
          sourceKey = undefined;
          release();
        }
      };
    },
  };
}

const defaultTextStreamEventHub = createTextStreamEventHub(
  (listener) => events.textStream.on(listener),
  () => (globalThis as { mygo?: unknown }).mygo,
);

export function subscribeTextStream(listener: TextStreamListener): () => void {
  return defaultTextStreamEventHub.subscribe(listener);
}

export function createBatchExportProgressHub(
  source: BatchExportProgressSource,
  getSourceKey?: () => unknown,
): BatchExportProgressEventHub {
  const listeners = new Map<symbol, BatchExportProgressListener>();
  let unsubscribeSource: (() => void) | null = null;
  let sourceKey: unknown;

  const dispatch = (progress: BatchExportProgress): void => {
    for (const listener of Array.from(listeners.values())) {
      listener(progress);
    }
  };

  return {
    subscribe(listener: BatchExportProgressListener): () => void {
      const nextSourceKey = getSourceKey?.();
      if (unsubscribeSource && getSourceKey && !Object.is(sourceKey, nextSourceKey)) {
        const release = unsubscribeSource;
        unsubscribeSource = null;
        try {
          release();
        } catch {
          // 旧测试运行时可能已卸载
        }
      }
      if (!unsubscribeSource) {
        sourceKey = nextSourceKey;
        unsubscribeSource = source(dispatch);
      }
      const token = Symbol("batch-export-progress-listener");
      listeners.set(token, listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(token);
        if (listeners.size === 0 && unsubscribeSource) {
          const release = unsubscribeSource;
          unsubscribeSource = null;
          sourceKey = undefined;
          release();
        }
      };
    },
  };
}

const defaultBatchExportProgressHub = createBatchExportProgressHub(
  (listener) => events.batchExportProgress.on(listener),
  () => (globalThis as { mygo?: unknown }).mygo,
);

export function subscribeBatchExportProgress(listener: BatchExportProgressListener): () => void {
  return defaultBatchExportProgressHub.subscribe(listener);
}
