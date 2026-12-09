import { useCallback, useEffect, useRef, useState } from "react";
import { SerialQueue } from "@/lib/asyncQueue";
import { formatApiError } from "@/api/client";

export interface UseEntityWriterOptions<Value> {
  entityID: string;
  serverValue: Value;
  write: (entityID: string, value: Value) => Promise<Value | void>;
  debounceMs?: number;
  formatError?: (error: unknown) => string;
  registerExitFlush?: (flush: () => Promise<void>) => (() => void) | void;
}

export interface EntityWriterResult<Value> {
  value: Value;
  isDirty: boolean;
  isSaving: boolean;
  error: string | null;
  onChange: (nextValue: Value) => void;
  onBlur: () => void;
  flush: () => Promise<void>;
  retry: () => Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 300;
const entityQueues = new Map<
  string,
  { queue: SerialQueue; pending: number; pendingTasks: Set<Promise<unknown>> }
>();
const activeExitFlushers = new Set<() => Promise<void>>();

export function enqueueEntityWrite<Result>(
  entityID: string,
  task: () => Promise<Result>,
): Promise<Result> {
  let entry = entityQueues.get(entityID);
  if (!entry) {
    entry = { queue: new SerialQueue(), pending: 0, pendingTasks: new Set() };
    entityQueues.set(entityID, entry);
  }
  entry.pending += 1;
  const promise = entry.queue.enqueue(task);
  entry.pendingTasks.add(promise);
  void promise.catch(() => {});
  return promise.finally(() => {
    entry.pendingTasks.delete(promise);
    entry.pending -= 1;
    if (entry.pending === 0 && entityQueues.get(entityID) === entry) entityQueues.delete(entityID);
  });
}

export async function flushAllEntityWriters(): Promise<void> {
  let firstFailure: { reason: unknown } | null = null;
  const activeResults = await Promise.allSettled(
    Array.from(activeExitFlushers, (flush) => flush()),
  );
  for (const result of activeResults) {
    if (result.status === "rejected" && !firstFailure) {
      firstFailure = { reason: result.reason };
    }
  }
  const awaited = new Set<Promise<unknown>>();
  while (true) {
    const batch: Promise<unknown>[] = [];
    for (const entry of entityQueues.values()) {
      for (const taskPromise of entry.pendingTasks) {
        if (!awaited.has(taskPromise)) {
          awaited.add(taskPromise);
          batch.push(taskPromise);
        }
      }
    }
    if (batch.length === 0) break;
    const settled = await Promise.allSettled(batch);
    for (const result of settled) {
      if (result.status === "rejected" && !firstFailure) {
        firstFailure = { reason: result.reason };
      }
    }
  }
  if (firstFailure) throw firstFailure.reason;
}

export function useEntityWriter<Value>({
  entityID,
  serverValue,
  write,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  formatError = formatApiError,
  registerExitFlush,
}: UseEntityWriterOptions<Value>): EntityWriterResult<Value> {
  const [, setRenderTick] = useState(0);
  const mountedRef = useRef(true);
  const optionsRef = useRef({ write, formatError, debounceMs });
  optionsRef.current = { write, formatError, debounceMs };

  const stateRef = useRef({
    entityID,
    value: serverValue,
    editVersion: 0,
    submittedVersion: 0,
    confirmedVersion: 0,
    inFlightCount: 0,
    error: null as string | null,
    lastPromise: Promise.resolve() as Promise<void>,
    timer: null as ReturnType<typeof setTimeout> | null,
  });

  const notify = useCallback((): void => {
    if (mountedRef.current) setRenderTick((tick) => tick + 1);
  }, []);

  const clearDebounce = useCallback((): void => {
    if (stateRef.current.timer !== null) {
      clearTimeout(stateRef.current.timer);
      stateRef.current.timer = null;
    }
  }, []);

  const submitCurrent = useCallback((): Promise<void> => {
    const state = stateRef.current;
    const targetEntityID = state.entityID;
    const targetValue = state.value;
    const targetVersion = state.editVersion;
    state.submittedVersion = Math.max(state.submittedVersion, targetVersion);
    state.inFlightCount += 1;
    state.error = null;
    notify();

    const isActive = (): boolean =>
      mountedRef.current && stateRef.current.entityID === targetEntityID;

    // 按实体 ID 串行落盘，并通过版本号丢弃过期或切换实体后的迟到响应
    const tracked = enqueueEntityWrite(targetEntityID, () =>
      optionsRef.current.write(targetEntityID, targetValue),
    )
      .then(
        (persisted) => {
          if (!isActive()) return;
          const live = stateRef.current;
          live.confirmedVersion = Math.max(live.confirmedVersion, targetVersion);
          if (live.editVersion === targetVersion) {
            if (persisted !== undefined) live.value = persisted;
            live.error = null;
          }
        },
        (cause: unknown) => {
          if (isActive() && stateRef.current.editVersion === targetVersion) {
            stateRef.current.error = optionsRef.current.formatError(cause);
          }
          throw cause;
        },
      )
      .finally(() => {
        if (!isActive()) return;
        stateRef.current.inFlightCount = Math.max(0, stateRef.current.inFlightCount - 1);
        notify();
      });

    // 挂接空 catch 避免无人等待时触发未处理拒绝，同时保留 tracked 供 flush 感知失败
    void tracked.catch(() => {});
    state.lastPromise = tracked;
    return tracked;
  }, [notify]);

  const flush = useCallback((): Promise<void> => {
    clearDebounce();
    const state = stateRef.current;
    if (state.editVersion > state.submittedVersion) return submitCurrent();
    if (state.inFlightCount > 0) return state.lastPromise;
    if (state.editVersion > state.confirmedVersion) return submitCurrent();
    return Promise.resolve();
  }, [clearDebounce, submitCurrent]);

  const retry = useCallback((): Promise<void> => {
    clearDebounce();
    const state = stateRef.current;
    return state.editVersion === state.confirmedVersion ? Promise.resolve() : submitCurrent();
  }, [clearDebounce, submitCurrent]);

  const onChange = useCallback(
    (nextValue: Value): void => {
      const state = stateRef.current;
      state.value = nextValue;
      state.editVersion += 1;
      state.error = null;
      const version = state.editVersion;
      const targetEntityID = state.entityID;
      clearDebounce();
      // 卸载期间（例如 PromptEditor 清理阶段冲刷 IME 组合确认文本）直接落盘，避免悬空防抖定时器
      if (!mountedRef.current) {
        state.submittedVersion = Math.max(state.submittedVersion, version);
        void enqueueEntityWrite(targetEntityID, () =>
          optionsRef.current.write(targetEntityID, nextValue),
        ).catch(() => {});
        return;
      }
      state.timer = setTimeout(() => {
        if (stateRef.current.entityID !== targetEntityID) return;
        stateRef.current.timer = null;
        if (stateRef.current.editVersion === version) void submitCurrent();
      }, optionsRef.current.debounceMs);
      notify();
    },
    [clearDebounce, notify, submitCurrent],
  );

  const onBlur = useCallback((): void => {
    void flush().catch(() => {});
  }, [flush]);

  useEffect(() => {
    mountedRef.current = true;
    const state = stateRef.current;
    if (state.entityID !== entityID) {
      Object.assign(state, {
        entityID,
        value: serverValue,
        editVersion: 0,
        submittedVersion: 0,
        confirmedVersion: 0,
        inFlightCount: 0,
        error: null,
        lastPromise: Promise.resolve(),
      });
      notify();
    }
    return () => {
      clearDebounce();
      const snapshot = stateRef.current;
      if (snapshot.entityID === entityID && snapshot.editVersion > snapshot.submittedVersion) {
        snapshot.submittedVersion = snapshot.editVersion;
        void enqueueEntityWrite(entityID, () =>
          optionsRef.current.write(entityID, snapshot.value),
        ).catch(() => {});
      }
    };
  }, [clearDebounce, entityID, notify]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const state = stateRef.current;
    if (
      state.entityID !== entityID ||
      state.editVersion !== state.confirmedVersion ||
      state.inFlightCount > 0 ||
      Object.is(state.value, serverValue)
    ) {
      return;
    }
    state.value = serverValue;
    notify();
  }, [entityID, notify, serverValue]);

  useEffect(() => {
    activeExitFlushers.add(flush);
    const unregisterExternal = registerExitFlush?.(flush);
    return () => {
      activeExitFlushers.delete(flush);
      unregisterExternal?.();
    };
  }, [flush, registerExitFlush]);

  const current = stateRef.current;
  const switchingEntity = current.entityID !== entityID;
  return {
    value: switchingEntity ? serverValue : current.value,
    isDirty: switchingEntity ? false : current.editVersion !== current.confirmedVersion,
    isSaving: switchingEntity ? false : current.inFlightCount > 0,
    error: switchingEntity ? null : current.error,
    onChange,
    onBlur,
    flush,
    retry,
  };
}
