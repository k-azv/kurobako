import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import {
  DraftApplyNotice,
  type DraftApplicationReceipt,
} from "@/features/configuration/DraftApplyNotice";
import { DraftOverwriteDialog } from "@/features/configuration/DraftOverwriteDialog";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";

interface UseDraftOverwriteUiOptions {
  draftControllerFor: (nodeID: string) => NodeDraftController;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}

interface DraftOverwriteUi {
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (receipt: DraftApplicationReceipt) => void;
  overlay: ReactNode;
}

export function useDraftOverwriteUi({
  draftControllerFor,
  reloadCanvas,
  showNotice,
  setError,
}: UseDraftOverwriteUiOptions): DraftOverwriteUi {
  const [preview, setPreview] = useState<DraftOverwritePreview | null>(null);
  const [receipt, setReceipt] = useState<DraftApplicationReceipt | null>(null);
  const resolver = useRef<((accepted: boolean) => void) | null>(null);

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

  const onDraftApplied = useCallback((next: DraftApplicationReceipt) => {
    setReceipt(next);
  }, []);

  const undo = useCallback(async () => {
    if (!receipt) return;
    const controller = draftControllerFor(receipt.nodeID);
    try {
      const result = await controller.tryUndoCoupledApply(receipt.token);
      await reloadCanvas(receipt.nodeID);
      if (result.error) {
        setError(result.error);
        return;
      }
      setReceipt(null);
      showNotice(result.reverted ? "已撤销本次应用" : "草稿已有后续修改，未撤销本次应用");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销应用失败");
    }
  }, [draftControllerFor, receipt, reloadCanvas, setError, showNotice]);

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
          controller={draftControllerFor(receipt.nodeID)}
          receipt={receipt}
          onUndo={() => void undo()}
          onDismiss={() => setReceipt(null)}
        />
      ) : null}
    </>
  );
  return { confirmDraftOverwrite, onDraftApplied, overlay };
}
