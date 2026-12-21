import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, formatApiError, type StackState } from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import { formatReceiptLabel, formatReceiptUndoneNotice } from "@/components/shared/configReceipt";
import {
  ConfigApplyNotice,
  ConfigOverwriteDialog,
} from "@/components/shared/ConfigOverwriteDialog";
import type {
  ConfigApplicationReceipt,
  VersionApplyError,
  ViewerReceiptActionResult,
} from "@/components/shared/workspaceContracts";
import type { SerialQueue } from "@/lib/asyncQueue";
import {
  APPLY_FEEDBACK_SHORT_TTL_MS,
  formatCanvasReloadFailedMessage,
  type ConfigOverwritePreview,
} from "@/lib/configOverwrite";
import { isMissingUndoAssetError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import { readPrefersReducedMotion, usePrefersReducedMotion } from "@/lib/reducedMotion";
import { undoNoticeMessage } from "@/lib/undoMessages";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";

const RECEIPT_UNDO_TTL_MS = 6000;
const RECEIPT_EXIT_FADE_MS = 200;

interface ActiveConfigReceipt {
  receipt: ConfigApplicationReceipt & { id: string };
  ttlMs: number;
  remainingMs: number;
  startedAt: number | null;
  exiting: boolean;
}

interface PendingConfigReceipt {
  receipt: ConfigApplicationReceipt & { id: string };
  ttlMs: number;
}

interface ConfigOverwriteFeedbackState {
  receiptState: ActiveConfigReceipt | null;
  receiptPaused: boolean;
  undoingReceiptID: string | null;
  versionApplyError: VersionApplyError | null;
  reloadingErrorID: string | null;
  undoingErrorID: string | null;
}

const INITIAL_FEEDBACK_STATE: ConfigOverwriteFeedbackState = {
  receiptState: null,
  receiptPaused: false,
  undoingReceiptID: null,
  versionApplyError: null,
  reloadingErrorID: null,
  undoingErrorID: null,
};

export interface ConfigOverwriteUiState {
  confirmConfigOverwrite: (next: ConfigOverwritePreview) => Promise<boolean>;
  allocateCommitSeq: () => number;
  onConfigApplied: (next: ConfigApplicationReceipt) => void;
  onVersionApplyError: (next: VersionApplyError) => void;
  clearNodeVersionApplyError: (nodeID: string) => void;
  discardNodeFeedback: (nodeID: string) => void;
  overlay: ReactNode;
  configApplyNotice: ReactNode;
  hasActiveReceipt: boolean;
  activeReceipt: ConfigApplicationReceipt | null;
  undoingReceipt: boolean;
  undoActiveReceipt: () => Promise<ViewerReceiptActionResult>;
  versionApplyError: VersionApplyError | null;
  reloadingVersionApplyError: boolean;
  undoingVersionApplyError: boolean;
  retryVersionApplyReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
  undoVersionApplyError: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => Promise<ViewerReceiptActionResult>;
  dismissVersionApplyError: (errorID?: string) => void;
}

export function useConfigOverwriteUi(options: {
  projectID: string;
  queue: SerialQueue;
  hasOpenViewer: boolean;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}): ConfigOverwriteUiState {
  const { projectID, queue, hasOpenViewer, reloadCanvas, showNotice, setError } = options;
  const [preview, setPreview] = useState<ConfigOverwritePreview | null>(null);
  const stateRef = useRef<ConfigOverwriteFeedbackState>(INITIAL_FEEDBACK_STATE);
  const [ui, setUi] = useState<ConfigOverwriteFeedbackState>(INITIAL_FEEDBACK_STATE);

  const resolver = useRef<((accepted: boolean) => void) | null>(null);
  const receiptSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const commitSeqRef = useRef(0);
  const maxCommitSeqRef = useRef(0);
  const maxCommitSeqByNodeRef = useRef<Map<string, number>>(new Map());
  const pendingReceiptRef = useRef<PendingConfigReceipt | null>(null);
  const undoEventEpochRef = useRef(0);
  const freshnessSeqRef = useRef(0);
  const projectIDRef = useRef(projectID);
  const mountedRef = useRef(true);
  const delayLockRef = useRef<{
    receiptID: string;
    hasOpenViewer: boolean;
    elapsedMs: number;
  } | null>(null);
  projectIDRef.current = projectID;

  const updateState = useCallback(
    (updater: (current: ConfigOverwriteFeedbackState) => ConfigOverwriteFeedbackState) => {
      const next = updater(stateRef.current);
      if (next === stateRef.current) return next;
      stateRef.current = next;
      setUi(next);
      return next;
    },
    [],
  );

  const allocateCommitSeq = useCallback(() => {
    const next = ++commitSeqRef.current;
    maxCommitSeqRef.current = Math.max(maxCommitSeqRef.current, next);
    return next;
  }, []);

  const settle = useCallback((accepted: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    setPreview(null);
    resolve?.(accepted);
  }, []);

  const confirmConfigOverwrite = useCallback((next: ConfigOverwritePreview) => {
    resolver.current?.(false);
    setPreview(next);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  useEffect(
    () => () => {
      resolver.current?.(false);
      resolver.current = null;
    },
    [],
  );

  const activeReceiptID = ui.receiptState?.receipt.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const installReceipt = useCallback(
    (candidate: PendingConfigReceipt) => {
      const now = Date.now();
      updateState((current) => ({
        ...current,
        receiptPaused: false,
        receiptState: {
          receipt: candidate.receipt,
          ttlMs: candidate.ttlMs,
          remainingMs: candidate.ttlMs,
          startedAt: now,
          exiting: false,
        },
      }));
    },
    [updateState],
  );

  const clearReceiptByID = useCallback(
    (receiptID: string) => {
      updateState((current) =>
        current.receiptState?.receipt.id === receiptID
          ? { ...current, receiptState: null }
          : current,
      );
    },
    [updateState],
  );

  const verifyReceiptFreshness = useCallback(async (): Promise<{
    installedReceiptID?: string;
  }> => {
    const seq = ++freshnessSeqRef.current;
    const targetProjectID = projectIDRef.current;
    while (true) {
      const epochBefore = undoEventEpochRef.current;
      let state: StackState;
      try {
        state = await api.undo.state(targetProjectID);
      } catch {
        if (
          mountedRef.current &&
          projectIDRef.current === targetProjectID &&
          freshnessSeqRef.current === seq
        ) {
          pendingReceiptRef.current = null;
          const active = stateRef.current.receiptState;
          if (active?.receipt.undoCommandID) {
            clearReceiptByID(active.receipt.id);
          }
        }
        return {};
      }
      if (
        !mountedRef.current ||
        projectIDRef.current !== targetProjectID ||
        freshnessSeqRef.current !== seq
      ) {
        return {};
      }
      if (undoEventEpochRef.current !== epochBefore) continue;
      const headCommandID = state.head_command_id ?? "";
      let installedReceiptID: string | undefined;
      const pending = pendingReceiptRef.current;
      if (pending) {
        pendingReceiptRef.current = null;
        if (pending.receipt.undoCommandID && headCommandID === pending.receipt.undoCommandID) {
          installReceipt(pending);
          installedReceiptID = pending.receipt.id;
        }
      }
      const active = stateRef.current.receiptState;
      if (active && (active.receipt.undoCommandID ?? "") !== headCommandID) {
        clearReceiptByID(active.receipt.id);
      }
      return { installedReceiptID };
    }
  }, [clearReceiptByID, installReceipt]);

  useEffect(() => {
    const unsubscribe = subscribeResourceChanges((change) => {
      if (change.resource !== "undo" || change.id !== projectID) return;
      undoEventEpochRef.current += 1;
      if (pendingReceiptRef.current || stateRef.current.receiptState) {
        void verifyReceiptFreshness();
      }
    });
    return () => {
      unsubscribe();
      freshnessSeqRef.current += 1;
      pendingReceiptRef.current = null;
    };
  }, [projectID, verifyReceiptFreshness]);

  const handleReceiptPauseChange = useCallback(
    (paused: boolean) => {
      updateState((current) => {
        if (current.receiptState?.exiting) return current;
        if (current.receiptPaused === paused) return current;
        if (!current.receiptState) {
          return { ...current, receiptPaused: paused };
        }
        const now = Date.now();
        if (paused) {
          const elapsed =
            current.receiptState.startedAt !== null
              ? Math.max(0, now - current.receiptState.startedAt)
              : 0;
          return {
            ...current,
            receiptPaused: true,
            receiptState: {
              ...current.receiptState,
              remainingMs: Math.max(0, current.receiptState.remainingMs - elapsed),
              startedAt: null,
            },
          };
        }
        return {
          ...current,
          receiptPaused: false,
          receiptState: {
            ...current.receiptState,
            startedAt: now,
          },
        };
      });
    },
    [updateState],
  );

  useEffect(() => {
    if (hasOpenViewer && stateRef.current.receiptPaused) {
      handleReceiptPauseChange(false);
    }
  }, [handleReceiptPauseChange, hasOpenViewer]);

  const remainingMs = ui.receiptState?.remainingMs ?? 0;
  const isReceiptExiting = Boolean(ui.receiptState?.exiting);
  const isTimerRunning = Boolean(activeReceiptID && !ui.receiptPaused && !isReceiptExiting);

  const reducedMotion = usePrefersReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  useEffect(() => {
    if (!activeReceiptID || !isTimerRunning) return;
    const expireReceipt = () => {
      const immediate = reducedMotionRef.current || readPrefersReducedMotion();
      updateState((current) => {
        if (current.receiptState?.receipt.id !== activeReceiptID) return current;
        if (immediate) return { ...current, receiptState: null };
        return {
          ...current,
          receiptPaused: false,
          receiptState: {
            ...current.receiptState,
            remainingMs: 0,
            startedAt: null,
            exiting: true,
          },
        };
      });
    };
    if (remainingMs <= 0) {
      expireReceipt();
      return;
    }
    const timer = window.setTimeout(expireReceipt, remainingMs);
    return () => window.clearTimeout(timer);
  }, [activeReceiptID, isTimerRunning, remainingMs, updateState]);

  useEffect(() => {
    if (!activeReceiptID || !isReceiptExiting) return;
    const timer = window.setTimeout(() => {
      updateState((current) =>
        current.receiptState?.receipt.id === activeReceiptID
          ? { ...current, receiptState: null }
          : current,
      );
    }, RECEIPT_EXIT_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [activeReceiptID, isReceiptExiting, updateState]);

  const requestConfigApplied = useCallback(
    async (next: ConfigApplicationReceipt): Promise<boolean> => {
      if (next.commitSeq !== undefined) {
        const prevNodeSeq = maxCommitSeqByNodeRef.current.get(next.nodeID) ?? 0;
        if (next.commitSeq > prevNodeSeq) {
          maxCommitSeqByNodeRef.current.set(next.nodeID, next.commitSeq);
        }
        if (next.commitSeq < maxCommitSeqRef.current) return false;
        maxCommitSeqRef.current = next.commitSeq;
      }
      const id = `receipt-${++receiptSeqRef.current}`;
      const ttlMs = next.undoCommandID ? RECEIPT_UNDO_TTL_MS : APPLY_FEEDBACK_SHORT_TTL_MS;
      const candidate: PendingConfigReceipt = { receipt: { ...next, id }, ttlMs };
      if (!next.undoCommandID) {
        pendingReceiptRef.current = null;
        freshnessSeqRef.current += 1;
        installReceipt(candidate);
        return true;
      }
      pendingReceiptRef.current = candidate;
      const { installedReceiptID } = await verifyReceiptFreshness();
      return installedReceiptID === candidate.receipt.id;
    },
    [installReceipt, verifyReceiptFreshness],
  );

  const onConfigApplied = useCallback(
    (next: ConfigApplicationReceipt) => {
      void requestConfigApplied(next);
    },
    [requestConfigApplied],
  );

  const onVersionApplyError = useCallback(
    (next: VersionApplyError) => {
      if (next.kind === "reload-failed" && next.pendingReceipt.commitSeq !== undefined) {
        const seq = next.pendingReceipt.commitSeq;
        const prevNodeSeq = maxCommitSeqByNodeRef.current.get(next.nodeID) ?? 0;
        if (seq < prevNodeSeq) return;
        maxCommitSeqByNodeRef.current.set(next.nodeID, seq);
      }
      const id = next.id ?? `apply-err-${++errorSeqRef.current}`;
      updateState((current) => ({
        ...current,
        versionApplyError: { ...next, id },
      }));
    },
    [updateState],
  );

  const clearNodeVersionApplyError = useCallback(
    (nodeID: string) => {
      updateState((current) =>
        current.versionApplyError?.nodeID === nodeID
          ? { ...current, versionApplyError: null }
          : current,
      );
    },
    [updateState],
  );

  const dismissVersionApplyError = useCallback(
    (errorID?: string) => {
      updateState((current) => {
        if (!current.versionApplyError) return current;
        if (errorID && current.versionApplyError.id !== errorID) return current;
        return { ...current, versionApplyError: null };
      });
    },
    [updateState],
  );

  const clearMatchingTarget = useCallback(
    (source: { kind: "receipt" | "error"; id: string }) => {
      updateState((current) => {
        if (source.kind === "receipt") {
          return current.receiptState?.receipt.id === source.id
            ? { ...current, receiptState: null }
            : current;
        }
        return current.versionApplyError?.id === source.id
          ? { ...current, versionApplyError: null }
          : current;
      });
    },
    [updateState],
  );

  const executeReceiptUndo = useCallback(
    async (
      targetReceipt: ConfigApplicationReceipt,
      source: { kind: "receipt" | "error"; id: string },
    ): Promise<ViewerReceiptActionResult> => {
      const { nodeID, undoCommandID } = targetReceipt;
      if (!undoCommandID) {
        clearMatchingTarget(source);
        const message = undoNoticeMessage("already_undone_or_expired");
        showNotice(message);
        return { ok: true, message };
      }
      const snapshot = stateRef.current;
      if (source.kind === "receipt") {
        if (snapshot.undoingReceiptID === source.id) return { ok: false, message: "" };
        // 点击合并回执的「撤销」后立即从 UI 清除该回执，防止重复触发并满足即时收起约定
        updateState((current) => ({
          ...current,
          undoingReceiptID: source.id,
          receiptState:
            current.receiptState?.receipt.id === source.id ? null : current.receiptState,
        }));
      } else {
        if (snapshot.undoingErrorID === source.id || snapshot.reloadingErrorID === source.id) {
          return { ok: false, message: "" };
        }
        updateState((current) => ({ ...current, undoingErrorID: source.id }));
      }
      try {
        try {
          await canvasStore.getState().flushBeforeUndo();
        } catch (cause) {
          const message = errorMessage(cause);
          setError(message);
          return { ok: false, message };
        }
        const result = await queue.enqueue(async () => {
          const undone = await api.undo.undoCommand(projectID, undoCommandID);
          clearMatchingTarget(source);
          if (undone.applied) {
            await reloadCanvas(undone.target_node_id || nodeID);
          }
          return undone;
        }, false);
        if (!result.applied) {
          const message =
            undoNoticeMessage(result.notice_code, result.notice_params) ||
            undoNoticeMessage("already_undone_or_expired");
          showNotice(message);
          return { ok: true, message };
        }
        const message =
          undoNoticeMessage(result.notice_code, result.notice_params) ||
          formatReceiptUndoneNotice(targetReceipt);
        showNotice(message);
        return { ok: true, message };
      } catch (cause) {
        if (isMissingUndoAssetError(cause)) {
          clearMatchingTarget(source);
          const message = activeMessages().canvasUndoAssetDeleted();
          showNotice(message);
          return { ok: true, message };
        }
        const message = formatApiError(cause, "library", activeMessages().canvasUndoApplyFailed());
        setError(message);
        return { ok: false, message };
      } finally {
        updateState((current) => {
          if (source.kind === "receipt") {
            return current.undoingReceiptID === source.id
              ? { ...current, undoingReceiptID: null }
              : current;
          }
          return current.undoingErrorID === source.id
            ? { ...current, undoingErrorID: null }
            : current;
        });
      }
    },
    [clearMatchingTarget, projectID, queue, reloadCanvas, setError, showNotice, updateState],
  );

  const handleUndoReceipt = useCallback(async (): Promise<ViewerReceiptActionResult> => {
    const active = stateRef.current.receiptState;
    if (!active || active.exiting) return { ok: false, message: "" };
    return executeReceiptUndo(active.receipt, {
      kind: "receipt",
      id: active.receipt.id,
    });
  }, [executeReceiptUndo]);

  const handleUndoError = useCallback(
    async (
      target: Extract<VersionApplyError, { kind: "reload-failed" }>,
    ): Promise<ViewerReceiptActionResult> => {
      if (!target.id) return { ok: false, message: "" };
      return executeReceiptUndo(target.pendingReceipt, { kind: "error", id: target.id });
    },
    [executeReceiptUndo],
  );

  const handleRetryReload = useCallback(
    async (
      target: Extract<VersionApplyError, { kind: "reload-failed" }>,
    ): Promise<ViewerReceiptActionResult> => {
      const errorID = target.id;
      if (!errorID) return { ok: false, message: "" };
      const snapshot = stateRef.current;
      if (snapshot.reloadingErrorID === errorID || snapshot.undoingErrorID === errorID) {
        return { ok: false, message: "" };
      }
      updateState((current) => ({ ...current, reloadingErrorID: errorID }));
      try {
        await reloadCanvas(target.nodeID);
        // 仅在原错误实例仍处于激活态时清除错误并补发回执，避免迟到重读覆盖新状态
        if (stateRef.current.versionApplyError?.id !== errorID) return { ok: false, message: "" };
        updateState((current) =>
          current.versionApplyError?.id === errorID
            ? { ...current, versionApplyError: null }
            : current,
        );
        const installed = await requestConfigApplied(target.pendingReceipt);
        return {
          ok: true,
          message: installed
            ? formatReceiptLabel(target.pendingReceipt)
            : activeMessages().canvasReloadedNotice(),
        };
      } catch (cause) {
        if (stateRef.current.versionApplyError?.id !== errorID) return { ok: false, message: "" };
        const message = formatCanvasReloadFailedMessage(errorMessage(cause));
        updateState((current) =>
          current.versionApplyError?.id === errorID
            ? { ...current, versionApplyError: { ...current.versionApplyError, message } }
            : current,
        );
        return { ok: false, message };
      } finally {
        updateState((current) =>
          current.reloadingErrorID === errorID ? { ...current, reloadingErrorID: null } : current,
        );
      }
    },
    [reloadCanvas, requestConfigApplied, updateState],
  );

  const discardNodeFeedback = useCallback(
    (nodeID: string) => {
      updateState((current) => {
        const nextReceipt =
          current.receiptState?.receipt.nodeID === nodeID ? null : current.receiptState;
        const nextError =
          current.versionApplyError?.nodeID === nodeID ? null : current.versionApplyError;
        if (nextReceipt === current.receiptState && nextError === current.versionApplyError) {
          return current;
        }
        return {
          ...current,
          receiptState: nextReceipt,
          versionApplyError: nextError,
        };
      });
    },
    [updateState],
  );

  const activeReceipt = ui.receiptState;
  let initialElapsedMs = 0;
  if (activeReceipt && !hasOpenViewer) {
    if (
      delayLockRef.current?.receiptID === activeReceipt.receipt.id &&
      delayLockRef.current.hasOpenViewer === false
    ) {
      initialElapsedMs = delayLockRef.current.elapsedMs;
    } else {
      const liveElapsed =
        activeReceipt.startedAt !== null ? Math.max(0, Date.now() - activeReceipt.startedAt) : 0;
      initialElapsedMs = Math.min(
        activeReceipt.ttlMs,
        activeReceipt.ttlMs - activeReceipt.remainingMs + liveElapsed,
      );
      delayLockRef.current = {
        receiptID: activeReceipt.receipt.id,
        hasOpenViewer: false,
        elapsedMs: initialElapsedMs,
      };
    }
  } else {
    delayLockRef.current = activeReceipt
      ? { receiptID: activeReceipt.receipt.id, hasOpenViewer: true, elapsedMs: 0 }
      : null;
  }

  const overlay = preview ? (
    <ConfigOverwriteDialog
      preview={preview}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;

  const configApplyNotice = activeReceipt ? (
    <ConfigApplyNotice
      key={activeReceipt.receipt.id}
      receipt={activeReceipt.receipt}
      ttlMs={activeReceipt.ttlMs}
      initialElapsedMs={initialElapsedMs}
      paused={ui.receiptPaused}
      exiting={activeReceipt.exiting}
      undoBusy={ui.undoingReceiptID === activeReceipt.receipt.id}
      onPauseChange={handleReceiptPauseChange}
      onUndo={() => void handleUndoReceipt()}
      onDismiss={() =>
        updateState((current) =>
          current.receiptState?.receipt.id === activeReceipt.receipt.id
            ? { ...current, receiptState: null }
            : current,
        )
      }
    />
  ) : null;

  return {
    confirmConfigOverwrite,
    allocateCommitSeq,
    onConfigApplied,
    onVersionApplyError,
    clearNodeVersionApplyError,
    discardNodeFeedback,
    overlay,
    configApplyNotice,
    hasActiveReceipt: Boolean(activeReceipt),
    activeReceipt: activeReceipt?.receipt ?? null,
    undoingReceipt: Boolean(activeReceipt && ui.undoingReceiptID === activeReceipt.receipt.id),
    undoActiveReceipt: handleUndoReceipt,
    versionApplyError: ui.versionApplyError,
    reloadingVersionApplyError: Boolean(
      ui.versionApplyError?.id && ui.reloadingErrorID === ui.versionApplyError.id,
    ),
    undoingVersionApplyError: Boolean(
      ui.versionApplyError?.id && ui.undoingErrorID === ui.versionApplyError.id,
    ),
    retryVersionApplyReload: handleRetryReload,
    undoVersionApplyError: handleUndoError,
    dismissVersionApplyError,
  };
}
