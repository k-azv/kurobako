import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoaderCircle, RotateCcw, XIcon } from "@/components/ui/icons";
import { Surface } from "@/components/ui/surface";
import { TooltipHint } from "@/components/ui/tooltip";
import { mediaKindLabel, roleLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { ConfigPreviewReference, ConfigOverwritePreview } from "@/lib/configOverwrite";
import {
  formatReceiptLabel,
  formatReceiptSkippedSummary,
  formatReceiptUndoActionLabel,
} from "./configReceipt";
import type { ConfigApplicationReceipt } from "./workspaceContracts";

interface VersionApplyReloadActionsProps {
  canUndo: boolean;
  reloading: boolean;
  undoing: boolean;
  retryTestID: string;
  undoTestID: string;
  buttonClassName: string;
  iconSize?: number;
  onRetry: () => void;
  onUndo?: () => void;
}

export function VersionApplyReloadActions({
  canUndo,
  reloading,
  undoing,
  retryTestID,
  undoTestID,
  buttonClassName,
  iconSize = 11,
  onRetry,
  onUndo,
}: VersionApplyReloadActionsProps): React.JSX.Element {
  const { messages } = useLocale();
  const busy = reloading || undoing;
  return (
    <span className="inline-flex flex-none items-center gap-1.5">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className={buttonClassName}
        data-testid={retryTestID}
        disabled={busy}
        aria-busy={reloading || undefined}
        onClick={onRetry}
      >
        {reloading ? <LoaderCircle className="spin" size={iconSize} aria-hidden="true" /> : null}
        <span>{messages.sharedReloadCanvas()}</span>
      </Button>
      {canUndo && onUndo ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className={buttonClassName}
          data-testid={undoTestID}
          disabled={busy}
          aria-busy={undoing || undefined}
          onClick={onUndo}
        >
          {undoing ? <LoaderCircle className="spin" size={iconSize} aria-hidden="true" /> : null}
          <span>{messages.sharedActionUndo()}</span>
        </Button>
      ) : null}
    </span>
  );
}

interface ConfigApplyNoticeProps {
  receipt: ConfigApplicationReceipt;
  ttlMs?: number;
  initialElapsedMs?: number;
  paused?: boolean;
  exiting?: boolean;
  undoBusy?: boolean;
  onPauseChange?: (paused: boolean) => void;
  onUndo: () => void;
  onDismiss: () => void;
}

export function ConfigApplyNotice({
  receipt,
  ttlMs,
  initialElapsedMs = 0,
  paused = false,
  exiting = false,
  undoBusy = false,
  onPauseChange,
  onUndo,
  onDismiss,
}: ConfigApplyNoticeProps): React.JSX.Element {
  const { messages } = useLocale();
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const pauseChangeRef = useRef(onPauseChange);
  pauseChangeRef.current = onPauseChange;
  const receiptKey =
    receipt.id ??
    `${receipt.kind}:${receipt.nodeID}:${receipt.versionID ?? ""}:${receipt.promptName ?? ""}:${receipt.commitSeq ?? ""}`;
  // 仅在挂载或切换回执实例时锁定初始 animationDelay，悬停暂停只切换 animationPlayState
  const delayInitRef = useRef<{ key: string; delayMs: number } | null>(null);
  if (!delayInitRef.current || delayInitRef.current.key !== receiptKey) {
    delayInitRef.current = { key: receiptKey, delayMs: initialElapsedMs };
  }
  const lockedInitialElapsedMs = delayInitRef.current.delayMs;
  const label = formatReceiptLabel(receipt);
  const skippedSummary = formatReceiptSkippedSummary(receipt.skipped);
  const undoActionLabel = formatReceiptUndoActionLabel(receipt);

  const publishPaused = () => {
    if (exiting) return;
    pauseChangeRef.current?.(hoveredRef.current || focusedRef.current);
  };

  useEffect(
    () => () => {
      hoveredRef.current = false;
      focusedRef.current = false;
      pauseChangeRef.current?.(false);
    },
    [],
  );

  const labelNode = skippedSummary ? (
    <TooltipHint
      label={label}
      delay={0}
      contentClassName="max-w-[min(420px,calc(100vw-32px))] [overflow-wrap:anywhere]"
    >
      <span
        tabIndex={0}
        data-testid="config-apply-summary"
        className="config-apply-summary min-w-0 truncate rounded-xs"
      >
        {label}
      </span>
    </TooltipHint>
  ) : (
    <span className="min-w-0 truncate">{label}</span>
  );

  return (
    <Surface
      variant="elevated"
      radius="md"
      className={cn(
        "config-apply-notice relative flex min-h-[42px] max-w-[min(560px,100%)] items-center gap-2 overflow-hidden border border-status-done/28 px-3 py-1.5 text-xs shadow-hud-pill",
        exiting ? "pointer-events-none" : "pointer-events-auto",
      )}
      role="status"
      aria-live="polite"
      data-testid="config-apply-notice"
      data-exiting={exiting ? "true" : undefined}
      onPointerEnter={() => {
        if (exiting) return;
        hoveredRef.current = true;
        publishPaused();
      }}
      onPointerLeave={() => {
        if (exiting) return;
        hoveredRef.current = false;
        publishPaused();
      }}
      onFocus={() => {
        if (exiting) return;
        focusedRef.current = true;
        publishPaused();
      }}
      onBlur={(event) => {
        if (exiting) return;
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        focusedRef.current = false;
        publishPaused();
      }}
    >
      {labelNode}
      {receipt.undoCommandID ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-[26px] flex-none gap-1 bg-status-done-soft px-2.5 text-[11px] font-semibold text-status-done hover:bg-status-done/22 hover:text-status-done"
          data-testid="undo-config-apply"
          aria-label={undoActionLabel}
          title={undoActionLabel}
          disabled={undoBusy || exiting}
          aria-busy={undoBusy || undefined}
          onClick={onUndo}
        >
          <RotateCcw size={11} aria-hidden="true" />
        </Button>
      ) : null}
      <Button
        variant="icon"
        className="size-[22px] flex-none p-0 text-ink-muted hover:bg-interactive-hover hover:text-ink-primary"
        aria-label={messages.sharedConfigCloseApplyNotice()}
        disabled={exiting}
        onClick={onDismiss}
      >
        <XIcon size={10} />
      </Button>
      {ttlMs && ttlMs > 0 ? (
        <span
          className="config-apply-ttl-track pointer-events-none absolute right-0 bottom-0 left-0 h-0.5 overflow-hidden bg-status-done/16"
          aria-hidden="true"
          data-testid="config-apply-ttl"
        >
          <span
            key={receiptKey}
            className="config-apply-ttl-fill block h-full w-full origin-left bg-status-done/70"
            style={{
              animationDuration: `${ttlMs}ms`,
              animationDelay:
                lockedInitialElapsedMs > 0 ? `-${lockedInitialElapsedMs}ms` : undefined,
              animationPlayState: paused || exiting ? "paused" : "running",
            }}
          />
        </span>
      ) : null}
    </Surface>
  );
}

interface ConfigOverwriteDialogProps {
  preview: ConfigOverwritePreview;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfigOverwriteDialog({
  preview,
  onCancel,
  onConfirm,
}: ConfigOverwriteDialogProps): React.JSX.Element {
  const { messages } = useLocale();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        size="compact"
        className="config-overwrite-dialog grid max-h-[min(640px,calc(100vh-24px))] w-[min(390px,calc(100vw-24px))] gap-3 overflow-auto bg-elevated text-ink-primary"
        viewportClassName="z-[130]"
        data-testid="config-overwrite-dialog"
        initialFocus={cancelRef}
        onEscapeDismiss={onCancel}
      >
        <DialogHeader closeLabel={messages.sharedConfigOverwriteClose()} onClose={onCancel}>
          <DialogTitle className="config-overwrite-title m-0 text-sm font-semibold leading-[1.4]">
            {messages.sharedConfigOverwriteTitle()}
          </DialogTitle>
          <DialogDescription className="config-overwrite-description mt-[3px] mb-0 text-xs leading-[1.45] text-ink-secondary">
            {messages.sharedConfigOverwriteDescription(preview.sourceLabel)}
          </DialogDescription>
        </DialogHeader>
        <ConfigOverwriteSummary preview={preview} />
        <footer className="flex justify-end gap-1.5">
          <Button
            ref={cancelRef}
            variant="secondary"
            className="h-[30px] gap-[5px] bg-interactive-hover px-3.5 text-xs font-semibold text-ink-secondary shadow-none ring-0 hover:not-disabled:bg-interactive-strong hover:not-disabled:text-ink-primary"
            data-testid="config-overwrite-cancel"
            onClick={onCancel}
          >
            {messages.sharedActionCancel()}
          </Button>
          <Button
            variant="primary"
            className="h-[30px] gap-[5px] px-3.5 text-xs font-semibold hover:not-disabled:transform-none!"
            data-testid="config-overwrite-confirm"
            onClick={onConfirm}
          >
            {messages.sharedConfigOverwriteConfirm()}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

export function ConfigOverwriteSummary({
  preview,
}: {
  preview: ConfigOverwritePreview;
}): React.JSX.Element {
  const { messages } = useLocale();
  const abnormalModelStatus =
    preview.afterModel.modelStatus === "disabled" ||
    preview.afterModel.modelStatus === "unavailable"
      ? preview.afterModel.modelStatus
      : null;
  return (
    <section
      className="config-overwrite-summary grid min-w-0 gap-2.5"
      aria-label={messages.sharedConfigSummaryAriaLabel()}
    >
      <p className="config-overwrite-source m-0 font-mono text-[11px] tabular-nums text-ink-secondary">
        {preview.sourceLabel}
      </p>
      {preview.modelChanged ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            {messages.sharedConfigSectionModelAndMode()}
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
              {messages.sharedConfigInputModeValue(preview.beforeModel.inputModeLabel)}
              <span className="mx-1.5 text-ink-muted" aria-hidden="true">
                →
              </span>
              {preview.afterModel.inputModeLabel}
            </p>
          ) : null}
        </div>
      ) : null}
      {abnormalModelStatus ? (
        <p className="m-0">
          <span
            data-testid="config-overwrite-model-status"
            className={cn(
              "inline-flex rounded-xs px-1.5 py-px text-[11px] font-medium",
              abnormalModelStatus === "disabled"
                ? "bg-status-warning-soft text-status-warning"
                : "bg-status-failed-soft text-status-failed",
            )}
          >
            {abnormalModelStatus === "disabled"
              ? messages.sharedConfigModelStatusDisabled()
              : messages.sharedConfigModelStatusUnavailable()}
          </span>
        </p>
      ) : null}
      {preview.promptChanged ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            {messages.sharedConfigSectionPrompt()}
          </h3>
          <div className="grid gap-1">
            <p className="m-0 grid grid-cols-[minmax(50px,auto)_minmax(0,1fr)] gap-2 text-xs leading-[1.45] text-ink-primary">
              <span className="text-[11px] text-ink-muted">
                {messages.sharedConfigPromptCurrent()}
              </span>
              {promptExcerpt(preview.promptBefore)}
            </p>
            <p className="m-0 grid grid-cols-[minmax(50px,auto)_minmax(0,1fr)] gap-2 text-xs leading-[1.45] text-ink-primary">
              <span className="text-[11px] text-ink-muted">
                {messages.sharedConfigPromptAfter()}
              </span>
              {promptExcerpt(preview.promptAfter)}
            </p>
          </div>
        </div>
      ) : null}
      {preview.changedParameterKeys.length ? (
        <div className="grid min-w-0 gap-[5px]">
          <h3 className="m-0 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.04em] text-ink-secondary">
            {messages.sharedConfigSectionParameters()}
          </h3>
          <p className="m-0 text-xs leading-[1.5] text-ink-primary [overflow-wrap:anywhere]">
            {messages.sharedConfigParametersChangedCount(preview.changedParameterKeys.length)}
          </p>
        </div>
      ) : null}
      {preview.replaced.length ? (
        <ReferenceChanges
          title={messages.sharedConfigRefReplacedTitle()}
          items={preview.replaced}
        />
      ) : null}
      {preview.added.length ? (
        <ReferenceChanges title={messages.sharedConfigRefAddedTitle()} items={preview.added} />
      ) : null}
      {preview.skipped.length ? (
        <ReferenceChanges
          title={messages.sharedConfigRefSkippedTitle()}
          items={preview.skipped}
          showReason
        />
      ) : null}
      <p className="config-overwrite-wires m-0 border-t border-border-subtle pt-2 text-[11px] leading-[1.45] text-ink-secondary">
        {preview.preservedWireCount > 0
          ? messages.sharedConfigPreserveWiresWithCount(preview.preservedWireCount)
          : messages.sharedConfigPreserveWires()}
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
  items: ConfigPreviewReference[];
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
            <span
              className={cn(
                "text-[11px] whitespace-nowrap",
                item.reason === "missing_design_sheet" ? "text-status-failed" : "text-ink-muted",
              )}
            >
              {item.kind === "design_sheet"
                ? [
                    mediaKindLabel(item.kind),
                    item.reason === "missing_design_sheet" ? skipText(item) : "",
                  ]
                    .filter(Boolean)
                    .join(" ")
                : [
                    mediaKindLabel(item.kind),
                    roleLabel(item.role),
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
  if (!compact) return activeMessages().sharedConfigEmptyPrompt();
  return compact.length > 72 ? `${compact.slice(0, 72)}…` : compact;
}

function skipText(item: ConfigPreviewReference): string {
  const messages = activeMessages();
  if (item.reason === "missing_design_sheet") {
    return messages.sharedConfigSkipMissingDesignSheet();
  }
  return item.reason === "unwired_text"
    ? messages.sharedConfigSkipUnwiredText()
    : messages.sharedConfigSkipRemoved();
}
