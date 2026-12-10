import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, formatApiError } from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import { DraftApplyNotice, DraftOverwriteDialog } from "@/components/shared/DraftOverwriteDialog";
import type {
  DraftApplicationReceipt,
  VersionApplyError,
  ViewerReceiptActionResult,
} from "@/components/shared/workspaceContracts";
import type { SerialQueue } from "@/lib/asyncQueue";
import type { DraftOverwritePreview } from "@/lib/draftOverwrite";
import { errorMessage, isMissingUndoAssetError } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";

const RECEIPT_UNDO_TTL_MS = 6000;
const RECEIPT_NOOP_TTL_MS = 3200;
const RECEIPT_RESOURCE_GRACE_MS = 300;

interface ActiveDraftReceipt {
  receipt: DraftApplicationReceipt & { id: string };
  ttlMs: number;
  remainingMs: number;
  startedAt: number | null;
  graceDeadline: number;
}

export interface DraftOverwriteUiState {
  confirmDraftOverwrite: (next: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (next: DraftApplicationReceipt) => void;
  onVersionApplyError: (next: VersionApplyError | null) => void;
  discardNodeFeedback: (nodeID: string) => void;
  overlay: ReactNode;
  draftApplyNotice: ReactNode;
  hasActiveReceipt: boolean;
  activeReceipt: DraftApplicationReceipt | null;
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

export function useDraftOverwriteUi(options: {
  projectID: string;
  queue: SerialQueue;
  hasOpenViewer: boolean;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}): DraftOverwriteUiState {
  const { projectID, queue, hasOpenViewer, reloadCanvas, showNotice, setError } = options;
  const [preview, setPreview] = useState<DraftOverwritePreview | null>(null);
  const [receiptState, setReceiptState] = useState<ActiveDraftReceipt | null>(null);
  const [receiptPaused, setReceiptPaused] = useState(false);
  const [undoingReceiptID, setUndoingReceiptID] = useState<string | null>(null);
  const [versionApplyError, setVersionApplyErrorState] = useState<VersionApplyError | null>(null);
  const [reloadingErrorID, setReloadingErrorID] = useState<string | null>(null);
  const [undoingErrorID, setUndoingErrorID] = useState<string | null>(null);

  const resolver = useRef<((accepted: boolean) => void) | null>(null);
  const receiptSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const receiptPausedRef = useRef(false);
  const undoingReceiptIDRef = useRef<string | null>(null);
  const reloadingErrorIDRef = useRef<string | null>(null);
  const undoingErrorIDRef = useRef<string | null>(null);
  const versionApplyErrorRef = useRef<VersionApplyError | null>(null);
  versionApplyErrorRef.current = versionApplyError;

  const settle = useCallback((accepted: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    setPreview(null);
    resolve?.(accepted);
  }, []);

  const confirmDraftOverwrite = useCallback((next: DraftOverwritePreview) => {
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

  const activeReceiptID = receiptState?.receipt.id ?? null;
  const activeReceiptNodeID = receiptState?.receipt.nodeID ?? null;
  const activeGraceDeadline = receiptState?.graceDeadline ?? 0;

  useEffect(() => {
    if (!activeReceiptID || !activeReceiptNodeID) return;
    return subscribeResourceChanges((change) => {
      if (Date.now() < activeGraceDeadline) return;
      if (change.resource === "node" && change.id === activeReceiptNodeID) {
        setReceiptState((current) => (current?.receipt.id === activeReceiptID ? null : current));
      }
    });
  }, [activeGraceDeadline, activeReceiptID, activeReceiptNodeID]);

  const handleReceiptPauseChange = useCallback((paused: boolean) => {
    if (receiptPausedRef.current === paused) return;
    receiptPausedRef.current = paused;
    setReceiptPaused(paused);
    const now = Date.now();
    setReceiptState((current) => {
      if (!current) return current;
      if (paused) {
        const elapsed = current.startedAt !== null ? Math.max(0, now - current.startedAt) : 0;
        return {
          ...current,
          remainingMs: Math.max(0, current.remainingMs - elapsed),
          startedAt: null,
        };
      }
      return {
        ...current,
        startedAt: now,
      };
    });
  }, []);

  useEffect(() => {
    if (hasOpenViewer && receiptPausedRef.current) {
      handleReceiptPauseChange(false);
    }
  }, [handleReceiptPauseChange, hasOpenViewer]);

  const remainingMs = receiptState?.remainingMs ?? 0;
  const isTimerRunning = Boolean(activeReceiptID && !receiptPaused);

  useEffect(() => {
    if (!activeReceiptID || !isTimerRunning) return;
    if (remainingMs <= 0) {
      setReceiptState((current) => (current?.receipt.id === activeReceiptID ? null : current));
      return;
    }
    const timer = window.setTimeout(() => {
      setReceiptState((current) => (current?.receipt.id === activeReceiptID ? null : current));
    }, remainingMs);
    return () => window.clearTimeout(timer);
  }, [activeReceiptID, isTimerRunning, remainingMs]);

  const onDraftApplied = useCallback((next: DraftApplicationReceipt) => {
    const id = `receipt-${++receiptSeqRef.current}`;
    const ttlMs = next.undoCommandID ? RECEIPT_UNDO_TTL_MS : RECEIPT_NOOP_TTL_MS;
    const now = Date.now();
    receiptPausedRef.current = false;
    setReceiptPaused(false);
    setReceiptState({
      receipt: { ...next, id },
      ttlMs,
      remainingMs: ttlMs,
      startedAt: now,
      graceDeadline: now + RECEIPT_RESOURCE_GRACE_MS,
    });
  }, []);

  const onVersionApplyError = useCallback((next: VersionApplyError | null) => {
    if (!next) {
      setVersionApplyErrorState(null);
      return;
    }
    const id = next.id ?? `apply-err-${++errorSeqRef.current}`;
    setVersionApplyErrorState({ ...next, id });
  }, []);

  const dismissVersionApplyError = useCallback((errorID?: string) => {
    setVersionApplyErrorState((current) => {
      if (!current) return null;
      if (errorID && current.id !== errorID) return current;
      return null;
    });
  }, []);

  const clearMatchingTarget = useCallback((source: { kind: "receipt" | "error"; id: string }) => {
    if (source.kind === "receipt") {
      setReceiptState((current) => (current?.receipt.id === source.id ? null : current));
      return;
    }
    setVersionApplyErrorState((current) => (current?.id === source.id ? null : current));
  }, []);

  const executeReceiptUndo = useCallback(
    async (
      targetReceipt: DraftApplicationReceipt,
      source: { kind: "receipt" | "error"; id: string },
    ): Promise<ViewerReceiptActionResult> => {
      const { nodeID, undoCommandID } = targetReceipt;
      const scope = targetReceipt.undoScope ?? "config";
      if (!undoCommandID) {
        clearMatchingTarget(source);
        const message = "该操作已撤销或已失效";
        showNotice(message);
        return { ok: true, message };
      }
      if (source.kind === "receipt") {
        if (undoingReceiptIDRef.current === source.id) return { ok: false, message: "" };
        undoingReceiptIDRef.current = source.id;
        setUndoingReceiptID(source.id);
      } else {
        if (undoingErrorIDRef.current === source.id || reloadingErrorIDRef.current === source.id) {
          return { ok: false, message: "" };
        }
        undoingErrorIDRef.current = source.id;
        setUndoingErrorID(source.id);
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
          const undone = await api.undo.undoCommand(projectID, scope, nodeID, undoCommandID);
          clearMatchingTarget(source);
          if (undone.applied) {
            await reloadCanvas(scope === "config" ? nodeID : undefined);
          }
          return undone;
        }, false);
        if (!result.applied) {
          const message = result.notice || "该操作已撤销或已失效";
          showNotice(message);
          return { ok: true, message };
        }
        const message = result.notice || "已撤销本次应用";
        showNotice(message);
        return { ok: true, message };
      } catch (cause) {
        if (isMissingUndoAssetError(cause)) {
          clearMatchingTarget(source);
          const message = "素材已删除，无法撤销";
          showNotice(message);
          return { ok: true, message };
        }
        const message = formatApiError(cause, "library", "撤销应用失败");
        setError(message);
        return { ok: false, message };
      } finally {
        if (source.kind === "receipt") {
          if (undoingReceiptIDRef.current === source.id) {
            undoingReceiptIDRef.current = null;
            setUndoingReceiptID(null);
          }
        } else if (undoingErrorIDRef.current === source.id) {
          undoingErrorIDRef.current = null;
          setUndoingErrorID(null);
        }
      }
    },
    [clearMatchingTarget, projectID, queue, reloadCanvas, setError, showNotice],
  );

  const handleUndoReceipt = useCallback(async (): Promise<ViewerReceiptActionResult> => {
    if (!receiptState) return { ok: false, message: "" };
    return executeReceiptUndo(receiptState.receipt, {
      kind: "receipt",
      id: receiptState.receipt.id,
    });
  }, [executeReceiptUndo, receiptState]);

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
      if (reloadingErrorIDRef.current === errorID || undoingErrorIDRef.current === errorID) {
        return { ok: false, message: "" };
      }
      reloadingErrorIDRef.current = errorID;
      setReloadingErrorID(errorID);
      try {
        await reloadCanvas(target.nodeID);
        // 仅在原错误实例仍处于激活态时清除错误并补发回执，避免迟到重读覆盖新状态
        if (versionApplyErrorRef.current?.id !== errorID) return { ok: false, message: "" };
        setVersionApplyErrorState((current) => (current?.id === errorID ? null : current));
        onDraftApplied(target.pendingReceipt);
        return { ok: true, message: target.pendingReceipt.label };
      } catch (cause) {
        if (versionApplyErrorRef.current?.id !== errorID) return { ok: false, message: "" };
        const message = `配置已写入，但画布重读失败：${errorMessage(cause)}`;
        setVersionApplyErrorState((current) =>
          current?.id === errorID ? { ...current, message } : current,
        );
        return { ok: false, message };
      } finally {
        if (reloadingErrorIDRef.current === errorID) {
          reloadingErrorIDRef.current = null;
          setReloadingErrorID(null);
        }
      }
    },
    [onDraftApplied, reloadCanvas],
  );

  const discardNodeFeedback = useCallback((nodeID: string) => {
    setReceiptState((current) => (current?.receipt.nodeID === nodeID ? null : current));
    setVersionApplyErrorState((current) => (current?.nodeID === nodeID ? null : current));
  }, []);

  const initialElapsedMs = useMemo(() => {
    if (!receiptState || hasOpenViewer) return 0;
    const liveElapsed =
      receiptState.startedAt !== null ? Math.max(0, Date.now() - receiptState.startedAt) : 0;
    return Math.min(
      receiptState.ttlMs,
      receiptState.ttlMs - receiptState.remainingMs + liveElapsed,
    );
  }, [hasOpenViewer, receiptState]);

  const overlay = preview ? (
    <DraftOverwriteDialog
      preview={preview}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;

  const draftApplyNotice = receiptState ? (
    <DraftApplyNotice
      key={receiptState.receipt.id}
      receipt={receiptState.receipt}
      ttlMs={receiptState.ttlMs}
      initialElapsedMs={initialElapsedMs}
      paused={receiptPaused}
      undoBusy={undoingReceiptID === receiptState.receipt.id}
      onPauseChange={handleReceiptPauseChange}
      onUndo={() => void handleUndoReceipt()}
      onDismiss={() =>
        setReceiptState((current) =>
          current?.receipt.id === receiptState.receipt.id ? null : current,
        )
      }
    />
  ) : null;

  return {
    confirmDraftOverwrite,
    onDraftApplied,
    onVersionApplyError,
    discardNodeFeedback,
    overlay,
    draftApplyNotice,
    hasActiveReceipt: Boolean(receiptState),
    activeReceipt: receiptState?.receipt ?? null,
    undoingReceipt: Boolean(receiptState && undoingReceiptID === receiptState.receipt.id),
    undoActiveReceipt: handleUndoReceipt,
    versionApplyError,
    reloadingVersionApplyError: Boolean(
      versionApplyError?.id && reloadingErrorID === versionApplyError.id,
    ),
    undoingVersionApplyError: Boolean(
      versionApplyError?.id && undoingErrorID === versionApplyError.id,
    ),
    retryVersionApplyReload: handleRetryReload,
    undoVersionApplyError: handleUndoError,
    dismissVersionApplyError,
  };
}
