import { useRef } from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { RotateCcw, XIcon } from "@/components/ui/icons";
import { formatMediaKindLabel, formatRoleLabel } from "./draftFormHelpers";
import type { DraftPreviewReference, DraftOverwritePreview } from "./draftOverwrite";

export interface DraftApplicationReceipt {
  nodeID: string;
  label: string;
}

interface DraftApplyNoticeProps {
  receipt: DraftApplicationReceipt;
  onUndo: () => void;
  onDismiss: () => void;
}

export function DraftApplyNotice({
  receipt,
  onUndo,
  onDismiss,
}: DraftApplyNoticeProps): React.JSX.Element {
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

interface DraftOverwriteDialogProps {
  preview: DraftOverwritePreview;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DraftOverwriteDialog({
  preview,
  onCancel,
  onConfirm,
}: DraftOverwriteDialogProps): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        className="draft-overwrite-dialog"
        viewportClassName="draft-overwrite-viewport"
        data-testid="draft-overwrite-dialog"
        initialFocus={cancelRef}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          onCancel();
        }}
      >
        <header className="draft-overwrite-header">
          <div>
            <DialogTitle className="draft-overwrite-title">覆盖当前草稿？</DialogTitle>
            <DialogDescription className="draft-overwrite-description">
              应用{preview.sourceLabel}会改写当前草稿内容
            </DialogDescription>
          </div>
          <button
            className="draft-overwrite-close"
            type="button"
            aria-label="关闭覆盖确认"
            onClick={onCancel}
          >
            <XIcon size={14} />
          </button>
        </header>
        <DraftOverwriteSummary preview={preview} />
        <footer className="draft-overwrite-actions">
          <button
            ref={cancelRef}
            className="version-dialog-secondary"
            type="button"
            data-testid="draft-overwrite-cancel"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            className="version-dialog-primary"
            type="button"
            data-testid="draft-overwrite-confirm"
            onClick={onConfirm}
          >
            覆盖并应用
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

export function DraftOverwriteSummary({
  preview,
}: {
  preview: DraftOverwritePreview;
}): React.JSX.Element {
  return (
    <section className="draft-overwrite-summary" aria-label="草稿变更摘要">
      <p className="draft-overwrite-source">{preview.sourceLabel}</p>
      {preview.modelChanged ? (
        <div className="draft-overwrite-section">
          <h3>模型与输入模式</h3>
          <p>
            {preview.beforeModel.modelLabel} · {preview.beforeModel.providerLabel}
            <span className="draft-overwrite-arrow" aria-hidden="true">
              →
            </span>
            {preview.afterModel.modelLabel} · {preview.afterModel.providerLabel}
          </p>
          {preview.beforeModel.inputMode !== preview.afterModel.inputMode ? (
            <p>
              输入模式：{preview.beforeModel.inputModeLabel}
              <span className="draft-overwrite-arrow" aria-hidden="true">
                →
              </span>
              {preview.afterModel.inputModeLabel}
            </p>
          ) : null}
        </div>
      ) : null}
      {preview.promptChanged ? (
        <div className="draft-overwrite-section">
          <h3>提示词</h3>
          <div className="draft-overwrite-prompt-pair">
            <p>
              <span>当前</span>
              {promptExcerpt(preview.promptBefore)}
            </p>
            <p>
              <span>应用后</span>
              {promptExcerpt(preview.promptAfter)}
            </p>
          </div>
        </div>
      ) : null}
      {preview.changedParameterKeys.length ? (
        <div className="draft-overwrite-section">
          <h3>参数</h3>
          <p>{preview.changedParameterKeys.length} 项参数将更新</p>
        </div>
      ) : null}
      {preview.replaced.length ? (
        <ReferenceChanges title="替换独立素材" items={preview.replaced} />
      ) : null}
      {preview.added.length ? (
        <ReferenceChanges title="新增独立素材" items={preview.added} />
      ) : null}
      {preview.skipped.length ? (
        <ReferenceChanges title="跳过输入" items={preview.skipped} showReason />
      ) : null}
      <p className="draft-overwrite-wires">
        保留当前画布连线
        {preview.preservedWireCount > 0 ? `（${preview.preservedWireCount} 条）` : ""}
      </p>
    </section>
  );
}

function ReferenceChanges({
  title,
  items,
  showReason = false,
}: {
  title: string;
  items: DraftPreviewReference[];
  showReason?: boolean;
}): React.JSX.Element {
  return (
    <div className="draft-overwrite-section">
      <h3>
        {title}
        <span>{items.length}</span>
      </h3>
      <ul className="draft-overwrite-references">
        {items.map((item) => (
          <li key={item.key}>
            <strong>{item.name}</strong>
            <span>
              {[
                formatMediaKindLabel(item.kind),
                formatRoleLabel(item.role),
                showReason ? skipText(item) : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function promptExcerpt(value: string): string {
  const compact = value.trim().replace(/\s+/g, " ");
  if (!compact) return "空提示词";
  return compact.length > 72 ? `${compact.slice(0, 72)}…` : compact;
}

function skipText(item: DraftPreviewReference): string {
  return item.reason === "unwired_text" ? "未连线文本" : "已删除";
}
