import { useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { api } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { useLocale } from "@/lib/i18n";

export function ProviderRecoveryNotice(): JSX.Element | null {
  const { messages } = useLocale();
  const { openSettings } = useSettingsModalActions();
  const [dismissedEventID, setDismissedEventID] = useState<string | null>(null);
  const stateQuery = useQuery({
    queryKey: queryKeys.providers.state(),
    queryFn: () => fetchWithTopicFreshness("providers", () => api.generation.getProvidersState()),
  });
  const state = stateQuery.data;
  const notice = state?.status === "recovered_from_backup" ? state.recovery : undefined;
  if (!notice || notice.event_id === dismissedEventID) return null;

  return (
    <div
      className="fixed right-4 bottom-4 z-80 flex w-[min(380px,calc(100vw-32px))] items-start gap-2.5 rounded-lg border border-border-strong bg-elevated px-3.5 py-3 shadow-floating-composer"
      data-testid="providers-recovery-notice"
      role="status"
    >
      <span className="mt-0.5 grid size-5 flex-none place-items-center rounded-full bg-status-done-soft text-status-done">
        <Check size={12} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-ink-primary">
          {messages.providersRecoveryRestoredTitle()}
        </div>
        <div className="mt-0.5 text-xs leading-normal text-ink-secondary">
          {messages.providersRecoveryRestoredBody()}
        </div>
        <div className="mt-1 font-mono text-[11px] break-all text-ink-muted select-text">
          {notice.corrupt_backup_path}
        </div>
        <div className="mt-2.5 flex items-center gap-2">
          <Button
            data-testid="providers-recovery-open-settings"
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => openSettings({ section: "providers" })}
          >
            {messages.providersRecoveryOpenSettings()}
          </Button>
        </div>
      </div>
      <Button
        className="size-6! flex-none bg-transparent! p-0! text-ink-muted! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
        data-testid="providers-recovery-dismiss"
        type="button"
        variant="icon"
        size="sm"
        aria-label={messages.sharedActionClose()}
        title={messages.sharedActionClose()}
        onClick={() => setDismissedEventID(notice.event_id)}
      >
        <XIcon size={13} aria-hidden="true" />
      </Button>
    </div>
  );
}
