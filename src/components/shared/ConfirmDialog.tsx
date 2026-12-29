import { Fragment, type ReactElement, type ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CircleAlert, Info, Trash2 } from "@/components/ui/icons";
import { cn } from "@/lib/utils";

// 使用私用区哨兵切分本地化文案，保留各语言词序并确保渲染后的 textContent 与原格式化结果一致
const HIGHLIGHT_SENTINEL = "\uE000";

type ConfirmDialogTone = "danger" | "warning";

export interface ConfirmDialogProps {
  open: boolean;
  tone: ConfirmDialogTone;
  title: string;
  subtitle?: string;
  description?: ReactNode;
  closeLabel?: string;
  busy?: boolean;
  testID?: string;
  onClose: () => void;
  children?: ReactNode;
  footer: ReactNode;
}

export function renderHighlightedTarget(
  format: (placeholder: string) => string,
  target: string,
): ReactNode {
  if (!target) return format("");
  const parts = format(HIGHLIGHT_SENTINEL).split(HIGHLIGHT_SENTINEL);
  if (parts.length < 2) return format(target);
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 ? (
        <strong className="font-semibold text-ink-primary">{target}</strong>
      ) : null}
    </Fragment>
  ));
}

export function ConfirmDialog({
  open,
  tone,
  title,
  subtitle,
  description,
  closeLabel,
  busy = false,
  testID,
  onClose,
  children,
  footer,
}: ConfirmDialogProps): ReactElement {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        size="compact"
        className="ui-confirm-dialog flex flex-col gap-4"
        backdropClassName="ui-confirm-dialog-backdrop"
        data-testid={testID}
        disableEscapeDismiss={busy}
        onEscapeDismiss={onClose}
      >
        <DialogHeader closeLabel={closeLabel} closeDisabled={busy} onClose={onClose}>
          <div className="flex items-start gap-3">
            <span
              className={cn(
                "grid size-9 flex-none place-items-center rounded-md",
                tone === "danger"
                  ? "bg-status-failed-soft text-status-failed"
                  : "bg-status-warning-soft text-status-warning",
              )}
              aria-hidden="true"
            >
              {tone === "danger" ? <Trash2 size={17} /> : <Info size={17} />}
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="m-0 text-[15px] leading-[1.35] font-semibold tracking-[-0.01em] text-ink-primary">
                {title}
              </DialogTitle>
              {subtitle ? (
                <p className="mt-0.5 mb-0 text-xs leading-[1.4] text-ink-secondary">{subtitle}</p>
              ) : null}
            </div>
          </div>
        </DialogHeader>
        {description ? (
          <DialogDescription className="m-0 text-[13px] leading-[1.55] text-ink-secondary [overflow-wrap:anywhere]">
            {description}
          </DialogDescription>
        ) : null}
        {children}
        {footer}
      </DialogContent>
    </Dialog>
  );
}

export interface ConfirmDialogAlertProps {
  tone: ConfirmDialogTone;
  children: ReactNode;
  testID?: string;
}

export function ConfirmDialogAlert({
  tone,
  children,
  testID,
}: ConfirmDialogAlertProps): ReactElement {
  return (
    <p
      className={cn(
        "m-0 flex items-start gap-2 rounded-sm border px-3 py-2 text-xs leading-[1.5] [overflow-wrap:anywhere]",
        tone === "warning"
          ? "border-status-warning-border bg-status-warning-soft text-status-warning"
          : "border-status-failed-border bg-status-failed-soft text-status-failed",
      )}
      role="alert"
      data-testid={testID}
    >
      {tone === "warning" ? (
        <CircleAlert className="mt-0.5 flex-none" size={14} aria-hidden="true" />
      ) : null}
      <span>{children}</span>
    </p>
  );
}
