import { useEffect, useRef, useState, type JSX } from "react";
import { Check, CircleAlert, Copy, FileText, LoaderCircle, RefreshCw } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { ProviderConfigFileTarget, ProviderProtectionInfo } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import {
  buildProtectionAgentPrompt,
  futureCorruptBackupPaths,
  providerOpenConfigTarget,
} from "./providerDraft";

export interface ProviderProtectionBannerProps {
  protection: ProviderProtectionInfo;
  busy: boolean;
  error: string | null;
  onReload: () => void;
  onOpenConfig: (target: ProviderConfigFileTarget) => void;
  onReset: () => Promise<void>;
}

async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    // 剪贴板不可用时保持界面稳定
  }
}

export function ProviderProtectionBanner({
  protection,
  busy,
  error,
  onReload,
  onOpenConfig,
  onReset,
}: ProviderProtectionBannerProps): JSX.Element {
  const { messages } = useLocale();
  const [copied, setCopied] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [copiedBackupIndex, setCopiedBackupIndex] = useState<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const backupCopiedTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (backupCopiedTimerRef.current !== null) window.clearTimeout(backupCopiedTimerRef.current);
    },
    [],
  );

  const copyForAgent = (): void => {
    void writeClipboard(buildProtectionAgentPrompt(protection));
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  const copyBackupPath = (path: string, index: number): void => {
    void writeClipboard(path);
    setCopiedBackupIndex(index);
    if (backupCopiedTimerRef.current !== null) window.clearTimeout(backupCopiedTimerRef.current);
    backupCopiedTimerRef.current = window.setTimeout(() => {
      backupCopiedTimerRef.current = null;
      setCopiedBackupIndex(null);
    }, 1500);
  };

  const backupPaths = futureCorruptBackupPaths(protection);

  return (
    <>
      <div
        className="flex flex-none flex-wrap items-center justify-between gap-3 border-b border-status-failed-border bg-status-failed-soft py-3 pr-[56px] pl-[18px]"
        data-testid="providers-protection-banner"
        role="alert"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <CircleAlert
            className="mt-0.5 flex-none text-status-failed"
            size={17}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-ink-primary">
              {messages.providersReadOnlyBannerTitle()}
            </div>
            <div className="mt-0.5 text-xs leading-normal text-ink-secondary">
              {messages.providersReadOnlyBannerBody()}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid="providers-action-reload"
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onReload}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {messages.providersActionReload()}
          </Button>
          <Button
            data-testid="providers-action-open-config"
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => onOpenConfig(providerOpenConfigTarget(protection))}
          >
            <FileText size={13} aria-hidden="true" />
            {messages.providersActionOpenConfig()}
          </Button>
          <Button
            data-testid="providers-action-copy-agent"
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={copyForAgent}
          >
            {copied ? (
              <Check size={13} aria-hidden="true" />
            ) : (
              <Copy size={13} aria-hidden="true" />
            )}
            {copied ? messages.providersActionCopied() : messages.providersActionCopyForAgent()}
          </Button>
          <Button
            className="bg-status-danger-strong! text-ink-on-strong! hover:bg-status-danger-strong-hover! hover:text-ink-on-strong!"
            data-testid="providers-action-reset-config"
            type="button"
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => setResetConfirmOpen(true)}
          >
            {messages.providersActionResetConfig()}
          </Button>
        </div>
        {error ? (
          <p
            className="m-0 w-full text-xs leading-normal text-status-failed"
            data-testid="providers-protection-error"
          >
            {error}
          </p>
        ) : null}
      </div>

      <Dialog open={resetConfirmOpen} onOpenChange={(next) => !next && setResetConfirmOpen(false)}>
        <DialogContent
          className="w-[min(460px,100%)]! rounded-xl! p-5!"
          data-testid="providers-reset-confirm"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) setResetConfirmOpen(false);
          }}
        >
          <div className="flex items-start gap-3">
            <CircleAlert className="mt-0.5 flex-none text-status-failed" size={17} />
            <div className="min-w-0 flex-1">
              <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
                {messages.providersResetConfirmTitle()}
              </DialogTitle>
              <DialogDescription className="mt-1.5 mb-0 text-xs leading-normal text-ink-secondary">
                {messages.providersResetConfirmBody()}
              </DialogDescription>
            </div>
          </div>
          <div className="mt-3.5 flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-ink-secondary">
              {messages.providersResetCorruptBackupLabel()}
            </span>
            {backupPaths.map((path, index) => (
              <div
                key={path}
                className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-input px-2.5 py-1.5"
              >
                <span
                  className="min-w-0 flex-1 font-mono text-[11px] break-all text-ink-primary select-text"
                  data-testid={`providers-reset-backup-path-${index}`}
                >
                  {path}
                </span>
                <Button
                  className="size-6! flex-none p-0!"
                  data-testid={`providers-reset-backup-copy-${index}`}
                  type="button"
                  variant="icon"
                  size="sm"
                  aria-label={messages.libraryActionCopy()}
                  title={messages.libraryActionCopy()}
                  onClick={() => copyBackupPath(path, index)}
                >
                  {copiedBackupIndex === index ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                </Button>
              </div>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              data-testid="providers-reset-confirm-cancel"
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => setResetConfirmOpen(false)}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              className="bg-status-danger-strong! text-ink-on-strong! hover:bg-status-danger-strong-hover! hover:text-ink-on-strong!"
              data-testid="providers-reset-confirm-accept"
              type="button"
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => {
                void onReset().then(() => setResetConfirmOpen(false));
              }}
            >
              {busy ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : null}
              {messages.sharedActionConfirm()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
