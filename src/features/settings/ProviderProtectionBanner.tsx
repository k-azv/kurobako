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
import { copyText } from "./settingsShared";

export interface ProviderProtectionBannerProps {
  protection: ProviderProtectionInfo;
  busy: boolean;
  error: string | null;
  onReload: () => void;
  onOpenConfig: (target: ProviderConfigFileTarget) => void;
  onReset: () => Promise<boolean>;
}

const COPIED_RESET_DELAY_MS = 2000;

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
  const [resetAttemptFailed, setResetAttemptFailed] = useState(false);
  const [copiedBackupIndex, setCopiedBackupIndex] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<number | null>(null);
  const backupCopiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (backupCopiedTimerRef.current !== null) window.clearTimeout(backupCopiedTimerRef.current);
    };
  }, []);

  const copyForAgent = (): void => {
    void copyText(buildProtectionAgentPrompt(protection)).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, COPIED_RESET_DELAY_MS);
    });
  };

  const copyBackupPath = (path: string, index: number): void => {
    void copyText(path).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopiedBackupIndex(index);
      if (backupCopiedTimerRef.current !== null) window.clearTimeout(backupCopiedTimerRef.current);
      backupCopiedTimerRef.current = window.setTimeout(() => {
        backupCopiedTimerRef.current = null;
        setCopiedBackupIndex(null);
      }, COPIED_RESET_DELAY_MS);
    });
  };

  const backupPaths = futureCorruptBackupPaths(protection);

  const openResetConfirm = (): void => {
    setResetAttemptFailed(false);
    setResetConfirmOpen(true);
  };

  const closeResetConfirm = (): void => {
    if (busy) return;
    setResetConfirmOpen(false);
    setResetAttemptFailed(false);
  };

  return (
    <>
      <div
        className="flex flex-none flex-wrap items-center justify-between gap-3 border-b border-status-failed-border bg-status-failed-soft px-[22px] py-3"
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
            data-testid="providers-action-reset-config"
            type="button"
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={openResetConfirm}
          >
            {messages.providersActionResetConfig()}
          </Button>
        </div>
        {error && !resetConfirmOpen ? (
          <p
            className="m-0 w-full text-xs leading-normal text-status-failed"
            data-testid="providers-protection-error"
          >
            {error}
          </p>
        ) : null}
      </div>

      <Dialog
        open={resetConfirmOpen}
        onOpenChange={(next) => {
          if (!next) closeResetConfirm();
        }}
      >
        <DialogContent
          className="w-[min(460px,100%)]! rounded-xl! p-5!"
          data-testid="providers-reset-confirm"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeResetConfirm();
          }}
        >
          <div className="flex items-start gap-3">
            <CircleAlert
              className="mt-0.5 flex-none text-status-failed"
              size={17}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
                {messages.providersResetConfirmTitle()}
              </DialogTitle>
              <DialogDescription className="mt-1.5 mb-0 text-xs leading-normal text-ink-secondary">
                {messages.providersResetConfirmBody()}
              </DialogDescription>
            </div>
          </div>
          {backupPaths.length > 0 ? (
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
          ) : null}
          {resetAttemptFailed && error ? (
            <p
              className="mt-3 mb-0 rounded-md border border-status-failed-border bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
              data-testid="providers-reset-confirm-error"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              data-testid="providers-reset-confirm-cancel"
              type="button"
              size="sm"
              disabled={busy}
              onClick={closeResetConfirm}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              data-testid="providers-reset-confirm-accept"
              type="button"
              variant="danger"
              size="sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => {
                setResetAttemptFailed(false);
                void onReset().then((ok) => {
                  if (!mountedRef.current) return;
                  if (ok) {
                    setResetConfirmOpen(false);
                    setResetAttemptFailed(false);
                  } else {
                    setResetAttemptFailed(true);
                  }
                });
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
