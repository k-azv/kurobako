import { useCallback, useEffect, useRef, useState } from "react";
import { api, type NodeConfig, type PromptToken } from "@/api/client";
import {
  clearEntityWriteFailure,
  enqueueEntityWrite,
  getFailedEntityWrite,
  nextEntityWriteSequence,
  recordEntityWriteFailure,
  registerEntityFlusher,
  type FailedEntityWrite,
} from "@/api/useEntityWriter";
import { parseAppError } from "@/lib/errorMessages";
import { promptTokensEqual } from "@/lib/promptTokens";

const PROMPT_DRAFT_DEBOUNCE_MS = 300;
const pendingDetachedSettles = new Map<string, Set<Promise<void>>>();

export function hasPendingPromptSessionSettle(nodeID: string): boolean {
  const entries = pendingDetachedSettles.get(nodeID);
  return entries !== undefined && entries.size > 0;
}

// 同节点快速 A -> B -> A 切回时先等待旧会话在途 @ 建连完成并把 CommitPromptEdit 排入实体队列，
// 之后交由 entityQueues FIFO 顺序保证旧会话提交先于新会话首载，避免在队列外多等导致重试插队
export async function waitForPendingPromptSessionSettle(nodeID: string): Promise<void> {
  while (true) {
    const entries = pendingDetachedSettles.get(nodeID);
    if (!entries || entries.size === 0) return;
    await Promise.allSettled(Array.from(entries));
  }
}

interface PromptInFlightSettle {
  targetVersion: number;
  promise: Promise<void>;
  enqueueBarrier?: Promise<void>;
}

interface MentionLinkSessionBinding {
  readonly acceptServerRevision: (config: NodeConfig) => void;
  readonly applyDetachedTokens: (nextTokens: PromptToken[]) => void;
}

interface PromptSession {
  readonly nodeID: string;
  value: PromptToken[];
  baselinePrompt: PromptToken[];
  lastConfirmedRevision: number;
  lastConfirmedPrompt: PromptToken[];
  editVersion: number;
  settledVersion: number;
  draftSavedVersion: number;
  error: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  inFlightDraft: number;
  inFlightSettle: PromptInFlightSettle | null;
  pendingMentionLinks: Set<Promise<boolean>>;
  adoptedFailureSeq: number | null;
  revisionConflict: boolean;
  disposed: boolean;
}

interface PromptSessionHooks {
  readonly applyConfig: (config: NodeConfig) => boolean;
  readonly formatError: (cause: unknown) => string;
  readonly waitForComposition: () => Promise<void>;
  readonly notify: () => void;
  readonly isActive: (session: PromptSession) => boolean;
}

interface PromptHooksRef {
  current: PromptSessionHooks;
}

export interface UsePromptEditingSessionOptions {
  nodeID: string;
  serverPrompt: PromptToken[];
  applyConfig: (config: NodeConfig) => boolean;
  formatError: (cause: unknown) => string;
  waitForComposition: () => Promise<void>;
}

export interface PromptEditingSessionResult {
  value: PromptToken[];
  isDirty: boolean;
  isSaving: boolean;
  error: string | null;
  onChange: (nextValue: PromptToken[]) => void;
  onBlur: () => void;
  flush: () => Promise<void>;
  retry: () => Promise<void>;
  flushPendingOnDispose: () => void;
  syncFromServer: (config: NodeConfig, refresh: boolean) => boolean;
  acceptServerRevision: (config: NodeConfig) => void;
  beginMentionLink: (
    run: (binding: MentionLinkSessionBinding) => Promise<boolean>,
  ) => Promise<boolean>;
  waitForPendingMentionLinks: () => Promise<boolean>;
}

function cloneTokens(tokens: readonly PromptToken[]): PromptToken[] {
  return tokens.map((token) => ({ ...token }));
}

function clearDraftTimer(session: PromptSession): void {
  if (session.timer === null) return;
  clearTimeout(session.timer);
  session.timer = null;
}

function isConfigRevisionConflict(cause: unknown): boolean {
  return parseAppError(cause)?.code === "config_revision_conflict";
}

function failedValueTokens(failed: FailedEntityWrite | undefined): PromptToken[] | undefined {
  return failed && Array.isArray(failed.value)
    ? cloneTokens(failed.value as PromptToken[])
    : undefined;
}

function adoptFailedSession(session: PromptSession, failed: FailedEntityWrite): void {
  if (session.adoptedFailureSeq === failed.writeSeq) return;
  const value = failedValueTokens(failed) ?? cloneTokens(session.value);
  const baseline = Array.isArray(failed.baseline)
    ? cloneTokens(failed.baseline as PromptToken[])
    : cloneTokens(value);
  const expectedRevision =
    typeof failed.expectedRevision === "number"
      ? failed.expectedRevision
      : session.lastConfirmedRevision;
  session.value = value;
  session.baselinePrompt = baseline;
  session.lastConfirmedRevision = expectedRevision;
  session.error = failed.error;
  session.editVersion = Math.max(session.editVersion, session.settledVersion + 1);
  session.adoptedFailureSeq = failed.writeSeq;
  session.revisionConflict = failed.revisionConflict ?? false;
}

function acceptSessionServerRevision(session: PromptSession, config: NodeConfig): void {
  if (session.revisionConflict || !promptTokensEqual(config.prompt, session.lastConfirmedPrompt)) {
    return;
  }
  session.lastConfirmedRevision = Math.max(session.lastConfirmedRevision, config.revision);
}

function applyDetachedMentionTokens(
  session: PromptSession,
  hooksRef: PromptHooksRef,
  nextTokens: PromptToken[],
): void {
  if (promptTokensEqual(session.value, nextTokens)) return;
  session.value = cloneTokens(nextTokens);
  session.editVersion += 1;
  session.error = null;
  clearDraftTimer(session);
  notifyIfActive(session, hooksRef);
}

function scheduleDraftAutoSave(session: PromptSession, hooksRef: PromptHooksRef): void {
  clearDraftTimer(session);
  if (session.disposed || session.pendingMentionLinks.size > 0 || session.inFlightSettle !== null) {
    return;
  }
  const targetVersion = session.editVersion;
  session.timer = setTimeout(() => {
    session.timer = null;
    if (
      session.disposed ||
      session.pendingMentionLinks.size > 0 ||
      session.inFlightSettle !== null ||
      session.editVersion !== targetVersion
    ) {
      return;
    }
    void runDraftAutoSave(session, hooksRef);
  }, PROMPT_DRAFT_DEBOUNCE_MS);
}

async function waitForSessionMentionLinks(session: PromptSession): Promise<boolean> {
  let allSucceeded = true;
  while (session.pendingMentionLinks.size > 0) {
    const batch = Array.from(session.pendingMentionLinks);
    const outcomes = await Promise.all(batch);
    if (outcomes.some((ok) => !ok)) {
      allSucceeded = false;
    }
  }
  return allSucceeded;
}

function createPromptSession(nodeID: string, serverPrompt: PromptToken[]): PromptSession {
  const session: PromptSession = {
    nodeID,
    value: cloneTokens(serverPrompt),
    baselinePrompt: cloneTokens(serverPrompt),
    lastConfirmedRevision: 0,
    lastConfirmedPrompt: cloneTokens(serverPrompt),
    editVersion: 0,
    settledVersion: 0,
    draftSavedVersion: 0,
    error: null,
    timer: null,
    inFlightDraft: 0,
    inFlightSettle: null,
    pendingMentionLinks: new Set(),
    adoptedFailureSeq: null,
    revisionConflict: false,
    disposed: false,
  };
  const failed = getFailedEntityWrite(nodeID);
  if (failed) adoptFailedSession(session, failed);
  return session;
}

function notifyIfActive(session: PromptSession, hooksRef: PromptHooksRef): void {
  if (hooksRef.current.isActive(session)) hooksRef.current.notify();
}

function recordSessionFailure(
  session: PromptSession,
  hooksRef: PromptHooksRef,
  failure: {
    writeSeq: number;
    targetVersion: number;
    baseline: PromptToken[];
    expectedRevision: number;
    error: string;
    revisionConflict: boolean;
  },
): void {
  const failureValue = cloneTokens(session.value);
  const entry: FailedEntityWrite = {
    entityID: session.nodeID,
    value: failureValue,
    error: failure.error,
    write: async (_entityID, value, options) => {
      const finalTokens = Array.isArray(value)
        ? cloneTokens(value as PromptToken[])
        : cloneTokens(failureValue);
      let saved: NodeConfig;
      try {
        if (options?.explicitRetry && entry.revisionConflict) {
          const latest = await api.nodes.getNodeConfig(session.nodeID);
          saved = await api.nodes.commitPromptEdit(
            session.nodeID,
            latest.revision,
            latest.prompt,
            finalTokens,
          );
        } else {
          saved = await api.nodes.commitPromptEdit(
            session.nodeID,
            failure.expectedRevision,
            failure.baseline,
            finalTokens,
          );
        }
      } catch (cause) {
        if (isConfigRevisionConflict(cause)) {
          entry.revisionConflict = true;
          const stored = getFailedEntityWrite(session.nodeID);
          if (stored) stored.revisionConflict = true;
        }
        throw cause;
      }
      if (hooksRef.current.isActive(session)) {
        session.lastConfirmedRevision = Math.max(session.lastConfirmedRevision, saved.revision);
        session.lastConfirmedPrompt = cloneTokens(saved.prompt);
        session.baselinePrompt = cloneTokens(saved.prompt);
        session.draftSavedVersion = Math.max(session.draftSavedVersion, failure.targetVersion);
        session.settledVersion = Math.max(session.settledVersion, failure.targetVersion);
        session.adoptedFailureSeq = null;
        session.revisionConflict = false;
        if (session.editVersion === failure.targetVersion) {
          session.value = cloneTokens(saved.prompt);
          session.error = null;
        }
        hooksRef.current.applyConfig(saved);
        hooksRef.current.notify();
      }
      return saved;
    },
    formatError: hooksRef.current.formatError,
    writeSeq: failure.writeSeq,
    baseline: failure.baseline,
    expectedRevision: failure.expectedRevision,
    revisionConflict: failure.revisionConflict,
  };
  recordEntityWriteFailure(entry);
}

function runDraftAutoSave(session: PromptSession, hooksRef: PromptHooksRef): Promise<void> {
  clearDraftTimer(session);
  const targetVersion = session.editVersion;
  const targetValue = cloneTokens(session.value);
  const writeSeq = nextEntityWriteSequence(session.nodeID);
  session.inFlightDraft += 1;
  notifyIfActive(session, hooksRef);
  const task = enqueueEntityWrite(session.nodeID, async () => {
    if (targetVersion <= session.draftSavedVersion || targetVersion <= session.settledVersion) {
      return;
    }
    const expectedRevision = session.lastConfirmedRevision;
    try {
      const saved = await api.nodes.updateNodeConfig(session.nodeID, {
        prompt: targetValue,
        expected_revision: expectedRevision,
      });
      clearEntityWriteFailure(session.nodeID, writeSeq);
      session.lastConfirmedRevision = Math.max(session.lastConfirmedRevision, saved.revision);
      session.lastConfirmedPrompt = cloneTokens(saved.prompt);
      session.draftSavedVersion = Math.max(session.draftSavedVersion, targetVersion);
      session.error = null;
      session.revisionConflict = false;
      if (session.editVersion === targetVersion) {
        session.value = cloneTokens(saved.prompt);
      }
      if (hooksRef.current.isActive(session)) {
        hooksRef.current.applyConfig(saved);
        hooksRef.current.notify();
      }
    } catch (cause) {
      const formatted = hooksRef.current.formatError(cause);
      session.error = formatted;
      session.revisionConflict = isConfigRevisionConflict(cause);
      recordSessionFailure(session, hooksRef, {
        writeSeq,
        targetVersion,
        baseline: cloneTokens(session.baselinePrompt),
        expectedRevision,
        error: formatted,
        revisionConflict: session.revisionConflict,
      });
      notifyIfActive(session, hooksRef);
      throw cause;
    }
  }).catch(() => {});
  return task.finally(() => {
    session.inFlightDraft = Math.max(0, session.inFlightDraft - 1);
    notifyIfActive(session, hooksRef);
  });
}

function startOrJoinSettle(
  session: PromptSession,
  hooksRef: PromptHooksRef,
  refreshLatestConfig = false,
): Promise<void> {
  clearDraftTimer(session);
  if (session.pendingMentionLinks.size > 0) {
    const existing = session.inFlightSettle;
    if (existing) {
      return existing.promise.then(() => startOrJoinSettle(session, hooksRef, refreshLatestConfig));
    }
    // 占位等待在途 @ 建连与胶囊替换，确保 blur/dispose/flush 不会提前捕获原始 @query；
    // enqueueBarrier 在内层 startOrJoinSettle 同步完成 CommitPromptEdit 入队后立即放行新会话首载
    let notifyEnqueued: (() => void) | undefined;
    const enqueueBarrier = new Promise<void>((resolve) => {
      notifyEnqueued = resolve;
    });
    let waitPromise: Promise<void> | null = null;
    waitPromise = (async () => {
      try {
        await waitForSessionMentionLinks(session);
      } finally {
        if (session.inFlightSettle?.promise === waitPromise) session.inFlightSettle = null;
      }
      let settlePromise: Promise<void>;
      try {
        settlePromise = startOrJoinSettle(session, hooksRef, refreshLatestConfig);
      } finally {
        notifyEnqueued?.();
      }
      return settlePromise;
    })();
    session.inFlightSettle = {
      targetVersion: session.editVersion,
      promise: waitPromise,
      enqueueBarrier,
    };
    return waitPromise;
  }
  const targetVersion = session.editVersion;
  const failed = getFailedEntityWrite(session.nodeID);
  if (targetVersion === session.settledVersion && !session.error && !failed) {
    return Promise.resolve();
  }
  const existing = session.inFlightSettle;
  if (existing) {
    if (existing.targetVersion >= targetVersion) return existing.promise;
    return existing.promise.then(() => startOrJoinSettle(session, hooksRef, refreshLatestConfig));
  }
  const baseline = cloneTokens(session.baselinePrompt);
  const finalValue = cloneTokens(session.value);
  const writeSeq = nextEntityWriteSequence(session.nodeID);
  const task = enqueueEntityWrite(session.nodeID, async () => {
    // 排队等待前置草稿自动保存完成后读取最新 revision，避免乐观锁冲突
    let expectedRevision = session.lastConfirmedRevision;
    let commitBaseline = baseline;
    try {
      if (refreshLatestConfig) {
        const latest = await api.nodes.getNodeConfig(session.nodeID);
        expectedRevision = latest.revision;
        commitBaseline = cloneTokens(latest.prompt);
      }
      const saved = await api.nodes.commitPromptEdit(
        session.nodeID,
        expectedRevision,
        commitBaseline,
        finalValue,
      );
      clearEntityWriteFailure(session.nodeID, writeSeq);
      session.lastConfirmedRevision = Math.max(session.lastConfirmedRevision, saved.revision);
      session.lastConfirmedPrompt = cloneTokens(saved.prompt);
      session.baselinePrompt = cloneTokens(saved.prompt);
      session.draftSavedVersion = Math.max(session.draftSavedVersion, targetVersion);
      session.settledVersion = Math.max(session.settledVersion, targetVersion);
      session.error = null;
      session.adoptedFailureSeq = null;
      session.revisionConflict = false;
      if (session.editVersion === targetVersion) {
        session.value = cloneTokens(saved.prompt);
      }
      if (hooksRef.current.isActive(session)) {
        hooksRef.current.applyConfig(saved);
        hooksRef.current.notify();
      }
    } catch (cause) {
      const formatted = hooksRef.current.formatError(cause);
      session.error = formatted;
      session.revisionConflict = refreshLatestConfig || isConfigRevisionConflict(cause);
      recordSessionFailure(session, hooksRef, {
        writeSeq,
        targetVersion,
        baseline: commitBaseline,
        expectedRevision,
        error: formatted,
        revisionConflict: session.revisionConflict,
      });
      notifyIfActive(session, hooksRef);
      throw cause;
    }
  });
  const settlePromise = task.finally(() => {
    if (session.inFlightSettle?.promise === settlePromise) session.inFlightSettle = null;
  });
  session.inFlightSettle = { targetVersion, promise: settlePromise };
  return settlePromise;
}

function settleSession(
  session: PromptSession,
  hooksRef: PromptHooksRef,
  refreshLatestConfig = false,
): Promise<void> {
  return hooksRef.current
    .waitForComposition()
    .then(() => startOrJoinSettle(session, hooksRef, refreshLatestConfig));
}

async function flushSession(session: PromptSession, hooksRef: PromptHooksRef): Promise<void> {
  await settleSession(session, hooksRef);
  while (
    session.pendingMentionLinks.size > 0 ||
    session.editVersion > session.settledVersion ||
    session.error !== null ||
    getFailedEntityWrite(session.nodeID) !== undefined
  ) {
    await startOrJoinSettle(session, hooksRef);
  }
}

function disposePromptSession(session: PromptSession, hooksRef: PromptHooksRef): void {
  if (session.disposed) return;
  session.disposed = true;
  clearDraftTimer(session);
  const needsDetachedSettle =
    session.pendingMentionLinks.size > 0 ||
    session.inFlightSettle !== null ||
    session.editVersion > session.settledVersion ||
    session.error !== null ||
    getFailedEntityWrite(session.nodeID) !== undefined;
  if (!needsDetachedSettle) return;
  const detachedPromise = startOrJoinSettle(session, hooksRef);
  const enqueueBarrier = session.inFlightSettle?.enqueueBarrier;
  if (enqueueBarrier) {
    let nodeSettles = pendingDetachedSettles.get(session.nodeID);
    if (!nodeSettles) {
      nodeSettles = new Set();
      pendingDetachedSettles.set(session.nodeID, nodeSettles);
    }
    nodeSettles.add(enqueueBarrier);
    void enqueueBarrier.finally(() => {
      nodeSettles.delete(enqueueBarrier);
      if (nodeSettles.size === 0 && pendingDetachedSettles.get(session.nodeID) === nodeSettles) {
        pendingDetachedSettles.delete(session.nodeID);
      }
    });
  }
  // 离场会话仍有在途建连或结算时保留临时实体冲刷器，确保项目级 Undo/Redo 与退出先排空旧会话
  const unregister = registerEntityFlusher(
    () => session.nodeID,
    () => detachedPromise,
  );
  void detachedPromise
    .catch(() => {})
    .finally(() => {
      unregister();
    });
}

export function usePromptEditingSession({
  nodeID,
  serverPrompt,
  applyConfig,
  formatError,
  waitForComposition,
}: UsePromptEditingSessionOptions): PromptEditingSessionResult {
  const [, setTick] = useState(0);
  const mountedRef = useRef(true);
  const activeNodeIDRef = useRef(nodeID);
  activeNodeIDRef.current = nodeID;
  const sessionRef = useRef<PromptSession | null>(null);
  if (sessionRef.current === null) {
    sessionRef.current = createPromptSession(nodeID, serverPrompt);
  }
  const notify = useCallback((): void => {
    if (mountedRef.current) setTick((tick) => tick + 1);
  }, []);
  const isActiveSession = useCallback((session: PromptSession): boolean => {
    return (
      mountedRef.current &&
      !session.disposed &&
      sessionRef.current === session &&
      session.nodeID === activeNodeIDRef.current
    );
  }, []);
  const hooksRef = useRef<PromptSessionHooks>({
    applyConfig,
    formatError,
    waitForComposition,
    notify,
    isActive: isActiveSession,
  });
  hooksRef.current = {
    applyConfig,
    formatError,
    waitForComposition,
    notify,
    isActive: isActiveSession,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const previous = sessionRef.current;
    if (previous && previous.nodeID !== nodeID) {
      disposePromptSession(previous, hooksRef);
    }
    if (!previous || previous.nodeID !== nodeID || previous.disposed) {
      sessionRef.current = createPromptSession(nodeID, serverPrompt);
      notify();
    }
    return () => {
      const active = sessionRef.current;
      if (active && active.nodeID === nodeID) {
        disposePromptSession(active, hooksRef);
      }
    };
  }, [nodeID, notify]);

  useEffect(() => {
    return registerEntityFlusher(
      () => sessionRef.current?.nodeID ?? nodeID,
      () => {
        const session = sessionRef.current;
        return session ? flushSession(session, hooksRef) : Promise.resolve();
      },
    );
  }, [nodeID]);

  const onChange = useCallback(
    (nextValue: PromptToken[]): void => {
      const session = sessionRef.current;
      if (!session || session.disposed) return;
      if (promptTokensEqual(session.value, nextValue)) return;
      session.value = cloneTokens(nextValue);
      session.editVersion += 1;
      session.error = null;
      scheduleDraftAutoSave(session, hooksRef);
      notify();
    },
    [notify],
  );

  const onBlur = useCallback((): void => {
    const session = sessionRef.current;
    if (!session) return;
    void settleSession(session, hooksRef).catch(() => {});
  }, []);

  const flush = useCallback((): Promise<void> => {
    const session = sessionRef.current;
    return session ? flushSession(session, hooksRef) : Promise.resolve();
  }, []);

  const retry = useCallback((): Promise<void> => {
    const session = sessionRef.current;
    if (!session) return Promise.resolve();
    return session.revisionConflict
      ? settleSession(session, hooksRef, true)
      : flushSession(session, hooksRef);
  }, []);

  const flushPendingOnDispose = useCallback((): void => {
    const session = sessionRef.current;
    if (!session) return;
    void startOrJoinSettle(session, hooksRef).catch(() => {});
  }, []);

  const syncFromServer = useCallback((config: NodeConfig, refresh: boolean): boolean => {
    const session = sessionRef.current;
    if (!session || session.nodeID !== activeNodeIDRef.current) return false;
    const failed = getFailedEntityWrite(session.nodeID);
    if (!refresh && failed) {
      adoptFailedSession(session, failed);
      notifyIfActive(session, hooksRef);
      return false;
    }
    if (
      session.inFlightSettle !== null ||
      session.editVersion > session.settledVersion ||
      session.error !== null ||
      failed
    ) {
      return false;
    }
    const nextPrompt = cloneTokens(config.prompt);
    const changed =
      !promptTokensEqual(session.value, nextPrompt) ||
      !promptTokensEqual(session.baselinePrompt, nextPrompt);
    session.value = cloneTokens(nextPrompt);
    session.baselinePrompt = cloneTokens(nextPrompt);
    session.lastConfirmedRevision = config.revision;
    session.lastConfirmedPrompt = cloneTokens(nextPrompt);
    session.adoptedFailureSeq = null;
    session.revisionConflict = false;
    notifyIfActive(session, hooksRef);
    return refresh && changed;
  }, []);

  const acceptServerRevision = useCallback((config: NodeConfig): void => {
    const session = sessionRef.current;
    if (!session || session.nodeID !== activeNodeIDRef.current) return;
    acceptSessionServerRevision(session, config);
  }, []);

  const beginMentionLink = useCallback(
    (run: (binding: MentionLinkSessionBinding) => Promise<boolean>): Promise<boolean> => {
      const originSession = sessionRef.current;
      if (!originSession || originSession.disposed) return Promise.resolve(false);
      clearDraftTimer(originSession);
      const binding: MentionLinkSessionBinding = {
        acceptServerRevision: (config) => acceptSessionServerRevision(originSession, config),
        applyDetachedTokens: (nextTokens) =>
          applyDetachedMentionTokens(originSession, hooksRef, nextTokens),
      };
      let tracked: Promise<boolean>;
      try {
        tracked = Promise.resolve(run(binding)).catch(() => false);
      } catch {
        tracked = Promise.resolve(false);
      }
      originSession.pendingMentionLinks.add(tracked);
      return tracked.finally(() => {
        originSession.pendingMentionLinks.delete(tracked);
        if (
          originSession.pendingMentionLinks.size === 0 &&
          !originSession.disposed &&
          originSession.inFlightSettle === null &&
          originSession.editVersion >
            Math.max(originSession.draftSavedVersion, originSession.settledVersion) &&
          !originSession.revisionConflict
        ) {
          scheduleDraftAutoSave(originSession, hooksRef);
        }
      });
    },
    [],
  );

  const waitForPendingMentionLinks = useCallback((): Promise<boolean> => {
    const session = sessionRef.current;
    return session ? waitForSessionMentionLinks(session) : Promise.resolve(true);
  }, []);

  const current = sessionRef.current;
  const switching = current.nodeID !== nodeID;
  const preservedFailure = switching ? getFailedEntityWrite(nodeID) : undefined;
  const switchingValue = failedValueTokens(preservedFailure);
  return {
    value: switching ? (switchingValue ?? serverPrompt) : current.value,
    isDirty: switching
      ? Boolean(preservedFailure)
      : current.editVersion > current.settledVersion || current.error !== null,
    isSaving: switching ? false : current.inFlightDraft > 0 || current.inFlightSettle !== null,
    error: switching ? (preservedFailure?.error ?? null) : current.error,
    onChange,
    onBlur,
    flush,
    retry,
    flushPendingOnDispose,
    syncFromServer,
    acceptServerRevision,
    beginMentionLink,
    waitForPendingMentionLinks,
  };
}
