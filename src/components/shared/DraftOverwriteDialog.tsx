import { useRef } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { RotateCcw, XIcon } from "@/components/ui/icons";
import { Surface } from "@/components/ui/surface";
import { mediaKindLabel, roleLabel } from "@/lib/mediaAssets";
import type { DraftPreviewReference, DraftOverwritePreview } from "@/lib/draftOverwrite";
import type { DraftApplicationReceipt } from "./workspaceContracts";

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
    <Surface
      variant="hud"
      radius="pill"
      className="fixed bottom-[72px] left-1/2 z-[92] flex max-w-[min(560px,calc(100%-48px))] -translate-x-1/2 items-center gap-2 border border-status-done/28 bg-glass-popover py-[7px] pr-[9px] pl-[13px] text-xs"
      role="status"
      data-testid="draft-apply-notice"
    >
      <span className="min-w-0 truncate">{receipt.label}</span>
      {receipt.undoCommandID ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-[26px] gap-1 bg-status-done-soft px-2.5 text-[11px] font-semibold text-status-done hover:bg-status-done/22 hover:text-status-done"
          data-testid="undo-draft-apply"
          aria-label="撤销草稿覆盖"
          title="撤销草稿覆盖"
          onClick={onUndo}
        >
          <RotateCcw size={11} aria-hidden="true" />
        </Button>
      ) : null}
      <Button
        variant="icon"
        className="size-[22px] flex-none p-0 text-ink-muted hover:bg-interactive-hover hover:text-ink-primary"
        aria-label="关闭应用提示"
        onClick={onDismiss}
      >
        <XIcon size={10} />
      </Button>
    </Surface>,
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
        className="draft-overwrite-dialog grid max-h-[min(640px,calc(100vh-24px))] w-[min(390px,calc(100vw-24px))] gap-3 overflow-auto rounded-lg border border-border-subtle bg-glass-popover p-3.5 text-ink-primary shadow-floating-composer ring-1 ring-inset ring-rim-resting"
        viewportClassName="z-[130]"
        data-testid="draft-overwrite-dialog"
        initialFocus={cancelRef}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          onCancel();
        }}
      >
        <header className="flex items-start justify-between gap-3">
          <div>
            <DialogTitle className="draft-overwrite-title m-0 text-sm font-semibold leading-[1.4]">
              覆盖当前草稿？
            </DialogTitle>
            <DialogDescription className="draft-overwrite-description mt-[3px] mb-0 text-xs leading-[1.45] text-ink-secondary">
              应用{preview.sourceLabel}会改写当前草稿内容
            </DialogDescription>
          </div>
          <Button
            variant="icon"
            className="size-6 flex-none rounded-xs p-0 text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary"
            aria-label="关闭覆盖确认"
            onClick={onCancel}
          >
            <XIcon size={14} />
          </Button>
        </header>
        <DraftOverwriteSummary preview={preview} />
        <footer className="flex justify-end gap-1.5">
          <Button
            ref={cancelRef}
            variant="secondary"
            className="h-[30px] gap-[5px] bg-interactive-hover px-3.5 text-xs font-semibold text-ink-secondary shadow-none ring-0 hover:not-disabled:bg-interactive-strong hover:not-disabled:text-ink-primary"
            data-testid="draft-overwrite-cancel"
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="h-[30px] gap-[5px] px-3.5 text-xs font-semibold hover:not-disabled:transform-none!"
            data-testid="draft-overwrite-confirm"
            onClick={onConfirm}
          >
            覆盖并应用
          </Button>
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
    <section className="draft-overwrite-summary grid min-w-0 gap-2.5" aria-label="草稿变更摘要">
      <p className="draft-overwrite-source m-0 font-mono text-[11px] tabular-nums text-ink-secondary">
        {preview.sourceLabel}
      </p>
      {preview.modelChanged ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            模型与输入模式
          </h3>
          <p className="m-0 text-xs leading-[1.5] text-ink-primary [overflow-wrap:anywhere]">
            {preview.beforeModel.modelLabel} · {preview.beforeModel.providerLabel}
            <span className="mx-1.5 text-ink-muted" aria-hidden="true">
              →
            </span>
            {preview.afterModel.modelLabel} · {preview.afterModel.providerLabel}
          </p>
          {preview.beforeModel.inputMode !== preview.afterModel.inputMode ? (
            <p className="m-0 text-xs leading-[1.5] text-ink-primary [overflow-wrap:anywhere]">
              输入模式：{preview.beforeModel.inputModeLabel}
              <span className="mx-1.5 text-ink-muted" aria-hidden="true">
                →
              </span>
              {preview.afterModel.inputModeLabel}
            </p>
          ) : null}
        </div>
      ) : null}
      {preview.promptChanged ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            提示词
          </h3>
          <div className="grid gap-1">
            <p className="m-0 grid grid-cols-[50px_minmax(0,1fr)] gap-2 text-xs leading-[1.45] text-ink-primary">
              <span className="text-[11px] text-ink-muted">当前</span>
              {promptExcerpt(preview.promptBefore)}
            </p>
            <p className="m-0 grid grid-cols-[50px_minmax(0,1fr)] gap-2 text-xs leading-[1.45] text-ink-primary">
              <span className="text-[11px] text-ink-muted">应用后</span>
              {promptExcerpt(preview.promptAfter)}
            </p>
          </div>
        </div>
      ) : null}
      {preview.changedParameterKeys.length ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            参数
          </h3>
          <p className="m-0 text-xs leading-[1.5] text-ink-primary [overflow-wrap:anywhere]">
            {preview.changedParameterKeys.length} 项参数将更新
          </p>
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
      <p className="draft-overwrite-wires m-0 border-t border-border-subtle pt-2 text-[11px] leading-[1.45] text-ink-secondary">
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
    <div className="grid min-w-0 gap-[5px]">
      <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
        {title}
        <span className="font-mono tabular-nums text-ink-muted">{items.length}</span>
      </h3>
      <ul className="m-0 grid list-none gap-1 p-0">
        {items.map((item) => (
          <li
            key={item.key}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2.5 rounded-xs bg-interactive-subtle px-[7px] py-[5px]"
          >
            <strong className="min-w-0 truncate text-[11px] font-medium text-ink-primary">
              {item.name}
            </strong>
            <span className="text-[11px] whitespace-nowrap text-ink-muted">
              {[mediaKindLabel(item.kind), roleLabel(item.role), showReason ? skipText(item) : ""]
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
