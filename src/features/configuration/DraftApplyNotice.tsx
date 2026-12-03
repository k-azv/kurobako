import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, XIcon } from "@/components/ui/icons";
import type { NodeDraftController } from "./nodeDraftController";

export interface DraftApplicationReceipt {
  nodeID: string;
  token: string;
  label: string;
}

interface DraftApplyNoticeProps {
  controller: NodeDraftController;
  receipt: DraftApplicationReceipt;
  onUndo: () => void;
  onDismiss: () => void;
}

export function DraftApplyNotice({
  controller,
  receipt,
  onUndo,
  onDismiss,
}: DraftApplyNoticeProps): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  if (snapshot.undoableApplicationToken !== receipt.token) return null;
  return createPortal(
    <div className="draft-apply-notice" role="status" data-testid="draft-apply-notice">
      <span>{receipt.label}</span>
      <button
        type="button"
        data-testid="undo-draft-apply"
        aria-label="撤销草稿覆盖"
        title="撤销草稿覆盖"
        onClick={onUndo}
      >
        <RotateCcw size={11} aria-hidden="true" />
      </button>
      <button
        className="draft-apply-notice-close"
        type="button"
        aria-label="关闭应用提示"
        onClick={onDismiss}
      >
        <XIcon size={10} />
      </button>
    </div>,
    document.body,
  );
}
