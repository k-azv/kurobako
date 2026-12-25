import {
  events,
  type BatchExportProgress,
  type Change,
  type JobSummary,
  type TextStreamEvent,
} from "@/mygo";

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

export type LocalMediaJobEventListener = (event: JobSummary) => void;
export type LocalMediaJobEventSource = (listener: LocalMediaJobEventListener) => () => void;

export interface LocalMediaJobEventHub {
  subscribe: (listener: LocalMediaJobEventListener) => () => void;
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
          // 宿主运行时切换（如测试替换 globalThis.mygo）时旧桥接可能已卸载，放任异常向上抛出会导致 subscribe 在注册新监听前中断
          // 守卫测试：tests/canvasStore.test.ts、tests/queries.test.ts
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

function createSimpleEventHub<Event>(
  label: string,
  source: (listener: (event: Event) => void) => () => void,
  getSourceKey?: () => unknown,
): { subscribe: (listener: (event: Event) => void) => () => void } {
  const listeners = new Map<symbol, (event: Event) => void>();
  let unsubscribeSource: (() => void) | null = null;
  let sourceKey: unknown;

  const dispatch = (event: Event): void => {
    for (const listener of Array.from(listeners.values())) {
      listener(event);
    }
  };

  return {
    subscribe(listener: (event: Event) => void): () => void {
      const nextSourceKey = getSourceKey?.();
      if (unsubscribeSource && getSourceKey && !Object.is(sourceKey, nextSourceKey)) {
        const release = unsubscribeSource;
        unsubscribeSource = null;
        try {
          release();
        } catch {
          // 宿主运行时切换（如测试替换 globalThis.mygo）时旧桥接可能已卸载，放任异常向上抛出会导致 subscribe 在注册新监听前中断
          // 守卫测试：tests/textStream.test.tsx、tests/batchExportEvents.test.ts、tests/localMediaJobEvents.test.ts
        }
      }
      if (!unsubscribeSource) {
        sourceKey = nextSourceKey;
        unsubscribeSource = source(dispatch);
      }
      const token = Symbol(label);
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

export function createTextStreamEventHub(
  source: TextStreamSource,
  getSourceKey?: () => unknown,
): TextStreamEventHub {
  return createSimpleEventHub("text-stream-listener", source, getSourceKey);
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
  return createSimpleEventHub("batch-export-progress-listener", source, getSourceKey);
}

const defaultBatchExportProgressHub = createBatchExportProgressHub(
  (listener) => events.batchExportProgress.on(listener),
  () => (globalThis as { mygo?: unknown }).mygo,
);

export function subscribeBatchExportProgress(listener: BatchExportProgressListener): () => void {
  return defaultBatchExportProgressHub.subscribe(listener);
}

export function createLocalMediaJobEventHub(
  source: LocalMediaJobEventSource,
  getSourceKey?: () => unknown,
): LocalMediaJobEventHub {
  return createSimpleEventHub("local-media-job-event-listener", source, getSourceKey);
}

const defaultLocalMediaJobEventHub = createLocalMediaJobEventHub(
  (listener) => events.localMediaJobEvent.on(listener),
  () => (globalThis as { mygo?: unknown }).mygo,
);

export function subscribeLocalMediaJobEvents(listener: LocalMediaJobEventListener): () => void {
  return defaultLocalMediaJobEventHub.subscribe(listener);
}
