import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { subscribeResourceChanges } from "@/api/events";
import {
  DraftApplyNotice,
  DraftOverwriteDialog,
  type DraftApplicationReceipt,
} from "@/features/configuration/DraftOverwriteDialog";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";

interface UseDraftOverwriteUiOptions {
  undo: () => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}

interface DraftOverwriteUi {
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (receipt: DraftApplicationReceipt) => void;
  overlay: ReactNode;
}

export function useDraftOverwriteUi({
  undo,
  showNotice,
  setError,
}: UseDraftOverwriteUiOptions): DraftOverwriteUi {
  const [preview, setPreview] = useState<DraftOverwritePreview | null>(null);
  const [receipt, setReceipt] = useState<DraftApplicationReceipt | null>(null);
  const resolver = useRef<((accepted: boolean) => void) | null>(null);
  const appliedAtRef = useRef(0);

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

  useEffect(() => {
    return () => {
      resolver.current?.(false);
      resolver.current = null;
    };
  }, []);

  useEffect(() => {
    if (!receipt) return;
    const nodeID = receipt.nodeID;
    const graceDeadline = appliedAtRef.current + 300;
    return subscribeResourceChanges((change) => {
      if (Date.now() < graceDeadline) return;
      if (change.resource === "node" && change.id === nodeID) {
        setReceipt(null);
      }
    });
  }, [receipt]);

  const onDraftApplied = useCallback((next: DraftApplicationReceipt) => {
    appliedAtRef.current = Date.now();
    setReceipt(next);
  }, []);

  const handleUndo = useCallback(async () => {
    if (!receipt) return;
    try {
      await undo();
      setReceipt(null);
      showNotice("已撤销本次应用");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销应用失败");
    }
  }, [receipt, setError, showNotice, undo]);

  const overlay = (
    <>
      {preview ? (
        <DraftOverwriteDialog
          preview={preview}
          onCancel={() => settle(false)}
          onConfirm={() => settle(true)}
        />
      ) : null}
      {receipt ? (
        <DraftApplyNotice
          receipt={receipt}
          onUndo={() => void handleUndo()}
          onDismiss={() => setReceipt(null)}
        />
      ) : null}
    </>
  );
  return { confirmDraftOverwrite, onDraftApplied, overlay };
}
