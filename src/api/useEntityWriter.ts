import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { KeyedBarrier, SerialQueue, createDeferred, type Deferred } from "@/lib/asyncQueue";
import { formatApiError } from "@/api/client";

export interface UseEntityWriterOptions<Value> {
  entityID: string;
  serverValue: Value;
  write: (entityID: string, value: Value) => Promise<Value | void>;
  debounceMs?: number;
  formatError?: (error: unknown) => string;
  isEqual?: (left: Value, right: Value) => boolean;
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

export interface FailedEntityWrite {
  readonly entityID: string;
  readonly value: unknown;
  readonly error: string;
  readonly write: (
    entityID: string,
    value: unknown,
    options?: { explicitRetry?: boolean },
  ) => Promise<unknown>;
  readonly formatError: (error: unknown) => string;
  readonly writeSeq: number;
  readonly baseline?: unknown;
  readonly expectedRevision?: number;
  revisionConflict?: boolean;
}

interface FailedEntityWritesState {
  readonly byEntity: Readonly<Record<string, FailedEntityWrite>>;
}

interface ActiveExitFlusherEntry {
  readonly getEntityID: () => string;
  readonly flush: () => Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 300;
const entityQueues = new Map<
  string,
  { queue: SerialQueue; pending: number; pendingTasks: Set<Promise<unknown>> }
>();
const activeExitFlushers = new Map<symbol, ActiveExitFlusherEntry>();
const entityWriteSequences = new Map<string, number>();
const entitySettleBarrier = new KeyedBarrier();

export function createEntityBarrier<Value>(): Deferred<Value> {
  return createDeferred<Value>();
}

export function hasPendingEntitySettle(entityID: string): boolean {
  return entitySettleBarrier.has(entityID);
}

export function trackEntitySettle(entityID: string, promise: Promise<unknown>): void {
  entitySettleBarrier.track(entityID, promise);
}

// 同实体快速切回时先等待旧会话在途变更完成入队，再交由 entityQueues FIFO 保证先后顺序
export function waitForEntitySettle(entityID: string): Promise<void> {
  return entitySettleBarrier.wait(entityID);
}

const failedWritesStore = createStore<FailedEntityWritesState>(() => ({
  byEntity: {},
}));

export function nextEntityWriteSequence(entityID: string): number {
  const next = (entityWriteSequences.get(entityID) ?? 0) + 1;
  entityWriteSequences.set(entityID, next);
  return next;
}

export function recordEntityWriteFailure(entry: FailedEntityWrite): void {
  // 丢弃已被同一实体更新写序覆盖的迟到失败，避免覆盖新一次成功写入
  if ((entityWriteSequences.get(entry.entityID) ?? 0) > entry.writeSeq) return;
  const current = failedWritesStore.getState().byEntity;
  failedWritesStore.setState({
    byEntity: { ...current, [entry.entityID]: entry },
  });
}

export function clearEntityWriteFailure(entityID: string, writeSeq: number): void {
  const current = failedWritesStore.getState().byEntity;
  const existing = current[entityID];
  if (!existing || existing.writeSeq > writeSeq) return;
  const next = { ...current };
  delete next[entityID];
  failedWritesStore.setState({ byEntity: next });
}

export function getFailedEntityWrite(entityID: string): FailedEntityWrite | undefined {
  return failedWritesStore.getState().byEntity[entityID];
}

export function registerEntityFlusher(
  getEntityID: () => string,
  flush: () => Promise<void>,
): () => void {
  const token = Symbol("entity-exit-flusher");
  activeExitFlushers.set(token, { getEntityID, flush });
  return () => {
    activeExitFlushers.delete(token);
  };
}

export function discardFailedEntityWrite(entityID: string): void {
  const current = failedWritesStore.getState().byEntity;
  if (!(entityID in current)) return;
  const next = { ...current };
  delete next[entityID];
  failedWritesStore.setState({ byEntity: next });
}

export function discardFailedEntityWritesNotIn(liveEntityIDs: ReadonlySet<string>): void {
  const current = failedWritesStore.getState().byEntity;
  let changed = false;
  const next: Record<string, FailedEntityWrite> = {};
  for (const [entityID, entry] of Object.entries(current)) {
    if (liveEntityIDs.has(entityID)) {
      next[entityID] = entry;
    } else {
      changed = true;
    }
  }
  if (changed) failedWritesStore.setState({ byEntity: next });
}

export function resetFailedEntityWrites(): void {
  if (Object.keys(failedWritesStore.getState().byEntity).length === 0) return;
  failedWritesStore.setState({ byEntity: {} });
}

export function useFailedEntityWrites(): Readonly<Record<string, FailedEntityWrite>> {
  return useStore(failedWritesStore, (state) => state.byEntity);
}

async function retryFailedEntityWrite(entityID: string, explicitRetry: boolean): Promise<void> {
  const failed = failedWritesStore.getState().byEntity[entityID];
  if (!failed) return;
  const writeSeq = nextEntityWriteSequence(entityID);
  await enqueueEntityWrite(entityID, async () => {
    try {
      await failed.write(entityID, failed.value, { explicitRetry });
      clearEntityWriteFailure(entityID, writeSeq);
    } catch (cause) {
      recordEntityWriteFailure({
        ...failed,
        error: failed.formatError(cause),
        writeSeq,
      });
      throw cause;
    }
  });
}

export async function retryFailedEntityWrites(entityIDs?: readonly string[]): Promise<void> {
  const byEntity = failedWritesStore.getState().byEntity;
  const targetIDs = entityIDs ? entityIDs.filter((id) => id in byEntity) : Object.keys(byEntity);
  if (targetIDs.length === 0) return;
  const results = await Promise.allSettled(targetIDs.map((id) => retryFailedEntityWrite(id, true)));
  const firstFailure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (firstFailure) throw firstFailure.reason;
}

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

export async function enqueueEntityWrites<Result>(
  entityIDs: Iterable<string>,
  task: () => Promise<Result>,
): Promise<Result> {
  // 同一同步回合按去重升序占齐全部实体队列槽位，确保与单实体写入严格 FIFO 且无反向锁序死锁
  const ordered = Array.from(new Set(entityIDs)).sort();
  if (ordered.length === 0) return task();
  const gates = ordered.map(() => createDeferred<void>());
  const readyList = ordered.map((entityID, index) => {
    const acquired = createDeferred<void>();
    void enqueueEntityWrite(entityID, async () => {
      acquired.resolve(undefined);
      await gates[index]!.promise;
    }).catch(() => {});
    return acquired.promise;
  });
  try {
    await Promise.all(readyList);
    return await task();
  } finally {
    for (const gate of gates) gate.resolve(undefined);
  }
}

async function flushEntityWritersByTarget(targetEntityID?: string): Promise<void> {
  const matchesEntity = (entityID: string): boolean =>
    targetEntityID === undefined || entityID === targetEntityID;
  const failureRef: { reason: unknown }[] = [];
  const recordFailure = (reason: unknown): void => {
    if (failureRef.length === 0) failureRef.push({ reason });
  };

  // 先快照已在途的全部目标队列任务，避免已脱离面板的写入在等待期间失败并移出集合
  const awaited = new Set<Promise<unknown>>();
  const preExistingTasks: Promise<unknown>[] = [];
  for (const [id, entry] of entityQueues) {
    if (!matchesEntity(id)) continue;
    for (const taskPromise of entry.pendingTasks) {
      awaited.add(taskPromise);
      preExistingTasks.push(taskPromise);
    }
  }

  const activeEntries = Array.from(activeExitFlushers.values()).filter((entry) =>
    matchesEntity(entry.getEntityID()),
  );
  const mountedEntityIDs = new Set(activeEntries.map((entry) => entry.getEntityID()));

  const initialResults = await Promise.allSettled([
    ...activeEntries.map((entry) => entry.flush()),
    ...preExistingTasks,
  ]);
  for (const result of initialResults) {
    if (result.status === "rejected") recordFailure(result.reason);
  }

  while (true) {
    const batch: Promise<unknown>[] = [];
    for (const [id, entry] of entityQueues) {
      if (!matchesEntity(id)) continue;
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
      if (result.status === "rejected") recordFailure(result.reason);
    }
  }

  // 对已脱离面板但仍处于失败态的未落盘写入执行重试，仍失败则阻止退出、撤销或后续依赖操作
  const detachedFailedIDs = Object.keys(failedWritesStore.getState().byEntity).filter(
    (id) => matchesEntity(id) && !mountedEntityIDs.has(id),
  );
  if (detachedFailedIDs.length > 0) {
    const retryResults = await Promise.allSettled(
      detachedFailedIDs.map((id) => retryFailedEntityWrite(id, false)),
    );
    for (const result of retryResults) {
      if (result.status === "rejected") recordFailure(result.reason);
    }
  }

  if (failureRef.length > 0) throw failureRef[0]!.reason;
}

export function flushEntityWriter(entityID: string): Promise<void> {
  return flushEntityWritersByTarget(entityID);
}

export function flushAllEntityWriters(): Promise<void> {
  return flushEntityWritersByTarget();
}

interface WriterSession<Value> {
  readonly entityID: string;
  value: Value;
  editVersion: number;
  submittedVersion: number;
  confirmedVersion: number;
  inFlightCount: number;
  error: string | null;
  lastPromise: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  latestServerValue: Value;
  serverValueVersion: number;
  hasPendingServerSync: boolean;
  write: (entityID: string, value: Value) => Promise<Value | void>;
  formatError: (error: unknown) => string;
}

function createWriterSession<Value>(
  entityID: string,
  serverValue: Value,
  write: (entityID: string, value: Value) => Promise<Value | void>,
  formatError: (error: unknown) => string,
): WriterSession<Value> {
  const existingFailure = failedWritesStore.getState().byEntity[entityID];
  if (existingFailure) {
    return {
      entityID,
      value: existingFailure.value as Value,
      editVersion: 1,
      submittedVersion: 1,
      confirmedVersion: 0,
      inFlightCount: 0,
      error: existingFailure.error,
      lastPromise: Promise.resolve(),
      timer: null,
      latestServerValue: serverValue,
      serverValueVersion: 0,
      hasPendingServerSync: false,
      write,
      formatError,
    };
  }
  return {
    entityID,
    value: serverValue,
    editVersion: 0,
    submittedVersion: 0,
    confirmedVersion: 0,
    inFlightCount: 0,
    error: null,
    lastPromise: Promise.resolve(),
    timer: null,
    latestServerValue: serverValue,
    serverValueVersion: 0,
    hasPendingServerSync: false,
    write,
    formatError,
  };
}

function clearSessionDebounce<Value>(session: WriterSession<Value>): void {
  if (session.timer !== null) {
    clearTimeout(session.timer);
    session.timer = null;
  }
}

export function useEntityWriter<Value>({
  entityID,
  serverValue,
  write,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  formatError = formatApiError,
  isEqual,
  registerExitFlush,
}: UseEntityWriterOptions<Value>): EntityWriterResult<Value> {
  const [, setRenderTick] = useState(0);
  const mountedRef = useRef(true);
  const optionsRef = useRef({ write, formatError, debounceMs, isEqual });
  optionsRef.current = { write, formatError, debounceMs, isEqual };
  const valuesEqual = useCallback(
    (left: Value, right: Value): boolean =>
      optionsRef.current.isEqual ? optionsRef.current.isEqual(left, right) : Object.is(left, right),
    [],
  );

  const sessionRef = useRef<WriterSession<Value> | null>(null);
  if (sessionRef.current === null) {
    sessionRef.current = createWriterSession(entityID, serverValue, write, formatError);
  }

  // 仅当会话仍属于当前 entityID 时刷新回调与 serverValue，避免切实体渲染期污染即将清理的旧会话
  if (sessionRef.current.entityID === entityID) {
    sessionRef.current.write = write;
    sessionRef.current.formatError = formatError;
    if (!valuesEqual(sessionRef.current.latestServerValue, serverValue)) {
      sessionRef.current.latestServerValue = serverValue;
      sessionRef.current.serverValueVersion += 1;
      sessionRef.current.hasPendingServerSync = true;
    }
  }

  const notify = useCallback((): void => {
    if (mountedRef.current) setRenderTick((tick) => tick + 1);
  }, []);

  const submitCurrent = useCallback((): Promise<void> => {
    const session = sessionRef.current!;
    const targetEntityID = session.entityID;
    const targetValue = session.value;
    const targetVersion = session.editVersion;
    const writeFn = session.write;
    const formatErrorFn = session.formatError;
    const serverVersionAtSubmit = session.serverValueVersion;
    const writeSeq = nextEntityWriteSequence(targetEntityID);

    session.submittedVersion = Math.max(session.submittedVersion, targetVersion);
    session.inFlightCount += 1;
    session.error = null;
    notify();

    // 按独立会话对象引用校验归属，防止 A -> B -> A 切回后旧响应覆盖新会话同版本号输入
    const isActive = (): boolean => mountedRef.current && sessionRef.current === session;

    const tracked = enqueueEntityWrite(targetEntityID, () => writeFn(targetEntityID, targetValue))
      .then(
        (persisted) => {
          clearEntityWriteFailure(targetEntityID, writeSeq);
          if (!isActive()) return;
          session.confirmedVersion = Math.max(session.confirmedVersion, targetVersion);
          if (session.editVersion === targetVersion) {
            if (persisted !== undefined) {
              session.value = persisted;
              session.hasPendingServerSync = false;
            } else if (session.serverValueVersion > serverVersionAtSubmit) {
              session.value = session.latestServerValue;
              session.hasPendingServerSync = false;
            }
            session.error = null;
          }
        },
        (cause: unknown) => {
          const formatted = formatErrorFn(cause);
          recordEntityWriteFailure({
            entityID: targetEntityID,
            value: targetValue,
            error: formatted,
            write: writeFn as (id: string, value: unknown) => Promise<unknown>,
            formatError: formatErrorFn,
            writeSeq,
          });
          if (isActive() && session.editVersion === targetVersion) {
            session.error = formatted;
          }
          throw cause;
        },
      )
      .finally(() => {
        if (!isActive()) return;
        session.inFlightCount = Math.max(0, session.inFlightCount - 1);
        if (
          session.inFlightCount === 0 &&
          session.editVersion === session.confirmedVersion &&
          session.hasPendingServerSync &&
          session.serverValueVersion > serverVersionAtSubmit &&
          !valuesEqual(session.value, session.latestServerValue)
        ) {
          session.value = session.latestServerValue;
          session.hasPendingServerSync = false;
        }
        notify();
      });

    // 挂接空 catch 避免无人等待时触发未处理拒绝，同时保留 tracked 供 flush 感知失败
    void tracked.catch(() => {});
    session.lastPromise = tracked;
    return tracked;
  }, [notify]);

  const flush = useCallback((): Promise<void> => {
    const session = sessionRef.current!;
    clearSessionDebounce(session);
    if (session.editVersion > session.submittedVersion) return submitCurrent();
    if (session.inFlightCount > 0) return session.lastPromise;
    if (session.editVersion > session.confirmedVersion) return submitCurrent();
    return Promise.resolve();
  }, [submitCurrent]);

  const retry = useCallback((): Promise<void> => {
    const session = sessionRef.current!;
    clearSessionDebounce(session);
    return session.editVersion === session.confirmedVersion ? Promise.resolve() : submitCurrent();
  }, [submitCurrent]);

  const onChange = useCallback(
    (nextValue: Value): void => {
      const session = sessionRef.current!;
      session.value = nextValue;
      session.editVersion += 1;
      session.error = null;
      const version = session.editVersion;
      const targetEntityID = session.entityID;
      clearSessionDebounce(session);
      // 卸载期间（例如 PromptEditor 清理阶段冲刷 IME 组合确认文本）直接落盘，避免悬空防抖定时器
      if (!mountedRef.current) {
        session.submittedVersion = Math.max(session.submittedVersion, version);
        const writeFn = session.write;
        const formatErrorFn = session.formatError;
        const writeSeq = nextEntityWriteSequence(targetEntityID);
        void enqueueEntityWrite(targetEntityID, async () => {
          try {
            await writeFn(targetEntityID, nextValue);
            clearEntityWriteFailure(targetEntityID, writeSeq);
          } catch (cause) {
            recordEntityWriteFailure({
              entityID: targetEntityID,
              value: nextValue,
              error: formatErrorFn(cause),
              write: writeFn as (id: string, value: unknown) => Promise<unknown>,
              formatError: formatErrorFn,
              writeSeq,
            });
            throw cause;
          }
        }).catch(() => {});
        return;
      }
      session.timer = setTimeout(() => {
        if (!mountedRef.current || sessionRef.current !== session) return;
        session.timer = null;
        if (session.editVersion === version) void submitCurrent();
      }, optionsRef.current.debounceMs);
      notify();
    },
    [notify, submitCurrent],
  );

  const onBlur = useCallback((): void => {
    void flush().catch(() => {});
  }, [flush]);

  useEffect(() => {
    mountedRef.current = true;
    if (sessionRef.current!.entityID !== entityID) {
      sessionRef.current = createWriterSession(
        entityID,
        serverValue,
        optionsRef.current.write,
        optionsRef.current.formatError,
      );
      notify();
    }
    const activeSession = sessionRef.current!;
    return () => {
      clearSessionDebounce(activeSession);
      if (
        activeSession.entityID === entityID &&
        activeSession.editVersion > activeSession.submittedVersion
      ) {
        activeSession.submittedVersion = activeSession.editVersion;
        // 在切实体/卸载入队前捕获旧会话值与回调，防止新实体初始化覆盖待提交内容
        const pendingValue = activeSession.value;
        const writeFn = activeSession.write;
        const formatErrorFn = activeSession.formatError;
        const writeSeq = nextEntityWriteSequence(entityID);
        void enqueueEntityWrite(entityID, async () => {
          try {
            await writeFn(entityID, pendingValue);
            clearEntityWriteFailure(entityID, writeSeq);
          } catch (cause) {
            recordEntityWriteFailure({
              entityID,
              value: pendingValue,
              error: formatErrorFn(cause),
              write: writeFn as (id: string, value: unknown) => Promise<unknown>,
              formatError: formatErrorFn,
              writeSeq,
            });
            throw cause;
          }
        }).catch(() => {});
      }
    };
  }, [entityID, notify]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const session = sessionRef.current!;
    if (
      session.entityID !== entityID ||
      session.editVersion !== session.confirmedVersion ||
      session.inFlightCount > 0 ||
      valuesEqual(session.value, serverValue)
    ) {
      return;
    }
    session.value = serverValue;
    session.hasPendingServerSync = false;
    notify();
  }, [entityID, notify, serverValue, valuesEqual]);

  useEffect(() => {
    const unregisterInternal = registerEntityFlusher(() => sessionRef.current!.entityID, flush);
    const unregisterExternal = registerExitFlush?.(flush);
    return () => {
      unregisterInternal();
      unregisterExternal?.();
    };
  }, [flush, registerExitFlush]);

  const current = sessionRef.current!;
  const switchingEntity = current.entityID !== entityID;
  const preservedFailure = switchingEntity
    ? failedWritesStore.getState().byEntity[entityID]
    : undefined;
  return {
    value: switchingEntity
      ? ((preservedFailure?.value as Value | undefined) ?? serverValue)
      : current.value,
    isDirty: switchingEntity
      ? Boolean(preservedFailure)
      : current.editVersion !== current.confirmedVersion,
    isSaving: switchingEntity ? false : current.inFlightCount > 0,
    error: switchingEntity ? (preservedFailure?.error ?? null) : current.error,
    onChange,
    onBlur,
    flush,
    retry,
  };
}
