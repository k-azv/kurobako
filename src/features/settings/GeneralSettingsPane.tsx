import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Globe, Terminal } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
} from "@/components/ui/select";
import {
  api,
  formatApiError,
  type LocaleSettings,
  type Status as CLIToolStatus,
} from "@/api/client";
import { queryKeys } from "@/api/queries";
import { syncEffectiveLocale, useLocale } from "@/lib/i18n";

const SYSTEM_LOCALE_VALUE = "__system__";

export function GeneralSettingsPane(): React.JSX.Element {
  const { messages, locale } = useLocale();
  const queryClient = useQueryClient();
  const languageLabelId = useId();
  const cliLabelId = useId();
  const previousLocaleRef = useRef(locale);
  const latestSeqRef = useRef(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [cliErrorMessage, setCliErrorMessage] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: queryKeys.app.localeSettings(),
    queryFn: () => api.app.getLocaleSettings(),
  });

  const cliStatusQuery = useQuery({
    queryKey: queryKeys.app.cliToolStatus(),
    queryFn: () => api.app.getCLIToolStatus(),
  });

  useEffect(() => {
    if (previousLocaleRef.current === locale) return;
    previousLocaleRef.current = locale;
    void queryClient.invalidateQueries({ queryKey: queryKeys.app.localeSettings() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
  }, [locale, queryClient]);

  const mutation = useMutation({
    mutationFn: async (targetTag: string) => {
      const seq = ++latestSeqRef.current;
      const updated = await api.app.setLocale(targetTag);
      return { seq, updated };
    },
    onSuccess: async ({ seq, updated }) => {
      if (seq !== latestSeqRef.current) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.app.localeSettings() });
      if (seq !== latestSeqRef.current) return;
      queryClient.setQueryData<LocaleSettings>(queryKeys.app.localeSettings(), updated);
      syncEffectiveLocale(updated.effective_locale);
      setErrorMessage(null);
    },
    onError: (error) => {
      setErrorMessage(formatApiError(error, "general"));
    },
  });

  const cliMutation = useMutation({
    mutationFn: () => api.app.installCLITool(),
    onSuccess: (updated) => {
      queryClient.setQueryData<CLIToolStatus>(queryKeys.app.cliToolStatus(), updated);
      setCliErrorMessage(null);
    },
    onError: (error) => {
      setCliErrorMessage(formatApiError(error, "general"));
    },
  });

  const settings = settingsQuery.data;
  let selectValue: string | null = null;
  let currentLabel = messages.sharedStateLoading();
  if (settings) {
    if (settings.chosen_locale === "") {
      selectValue = SYSTEM_LOCALE_VALUE;
      currentLabel = messages.settingsLanguageSystem();
    } else {
      const chosenOption = settings.supported_locales.find(
        (option) => option.tag === settings.chosen_locale,
      );
      selectValue = chosenOption ? settings.chosen_locale : null;
      currentLabel = chosenOption ? chosenOption.autonym : settings.chosen_locale;
    }
  }

  const handleValueChange = (nextValue: string | null): void => {
    if (nextValue === null || nextValue === selectValue || mutation.isPending) return;
    const targetTag = nextValue === SYSTEM_LOCALE_VALUE ? "" : nextValue;
    setErrorMessage(null);
    mutation.mutate(targetTag);
  };

  const cliStatus = cliStatusQuery.data;
  let cliStatusText = messages.sharedStateLoading();
  if (cliStatus) {
    cliStatusText =
      cliStatus.installed && cliStatus.path ? cliStatus.path : messages.settingsCliNotInstalled();
  }

  let cliDisabledTitle: string | undefined;
  if (cliStatus?.disabled) {
    switch (cliStatus.disabled_reason) {
      case "readonly_volume":
        cliDisabledTitle = messages.settingsCliDisabledReadOnly();
        break;
      case "translocated":
        cliDisabledTitle = messages.settingsCliDisabledTranslocated();
        break;
      default:
        cliDisabledTitle = messages.settingsCliDisabledDev();
        break;
    }
  }

  const handleCliInstall = (): void => {
    if (!cliStatus || cliStatus.disabled || cliMutation.isPending) return;
    setCliErrorMessage(null);
    cliMutation.mutate();
  };

  const queryErrorText = settingsQuery.isError
    ? formatApiError(settingsQuery.error, "general")
    : null;
  const cliQueryErrorText = cliStatusQuery.isError
    ? formatApiError(cliStatusQuery.error, "general")
    : null;
  const errorText = errorMessage ?? queryErrorText ?? cliErrorMessage ?? cliQueryErrorText;

  return (
    <div className="flex w-full flex-col gap-3">
      <div
        className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-rim-resting bg-panel shadow-rim-highlight"
        role="group"
        aria-label={messages.settingsNavGeneral()}
      >
        <div className="flex min-h-[58px] items-center justify-between gap-6 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-8 flex-none place-items-center rounded-sm border border-border-subtle bg-interactive-subtle text-ink-secondary"
              aria-hidden="true"
            >
              <Globe size={15} />
            </span>
            <span
              id={languageLabelId}
              className="truncate text-[13px] leading-[1.35] font-semibold text-ink-primary"
            >
              {messages.settingsLanguageLabel()}
            </span>
          </div>
          <Select<string | null> value={selectValue} onValueChange={handleValueChange}>
            <SelectTrigger
              className="h-8.5 min-w-[196px] rounded-sm border-border-strong bg-input px-3 text-[13px] font-medium text-ink-primary hover:border-border-emphasis hover:bg-input-hover"
              data-testid="settings-language-trigger"
              aria-labelledby={languageLabelId}
              disabled={!settings || mutation.isPending}
            >
              <span className="truncate">{currentLabel}</span>
            </SelectTrigger>
            <SelectContent
              align="end"
              side="bottom"
              sideOffset={6}
              className="max-h-[240px] w-[212px]"
              data-testid="settings-language-popup"
            >
              <SelectItem value={SYSTEM_LOCALE_VALUE} data-testid="settings-language-option-system">
                {messages.settingsLanguageSystem()}
              </SelectItem>
              <SelectSeparator />
              {settings?.supported_locales.map((option) => (
                <SelectItem
                  key={option.tag}
                  value={option.tag}
                  data-testid={`settings-language-option-${option.tag}`}
                >
                  {option.autonym}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-h-[58px] items-center justify-between gap-6 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-8 flex-none place-items-center rounded-sm border border-border-subtle bg-interactive-subtle text-ink-secondary"
              aria-hidden="true"
            >
              <Terminal size={15} />
            </span>
            <div className="min-w-0">
              <span
                id={cliLabelId}
                className="block truncate text-[13px] leading-[1.35] font-semibold text-ink-primary"
              >
                {messages.settingsCliLabel()}
              </span>
              <span
                className={
                  cliStatus?.installed
                    ? "block truncate font-mono text-[11px] leading-[1.35] text-ink-muted select-text"
                    : "block truncate text-[12px] leading-[1.35] text-ink-muted"
                }
                data-testid="settings-cli-status"
              >
                {cliStatusText}
              </span>
            </div>
          </div>
          <Button
            variant={cliStatus?.installed ? "secondary" : "primary"}
            size="sm"
            data-testid="settings-cli-action"
            aria-describedby={cliLabelId}
            title={cliDisabledTitle}
            disabled={!cliStatus || cliStatus.disabled || cliMutation.isPending}
            onClick={handleCliInstall}
          >
            {cliStatus?.installed ? messages.settingsCliReinstall() : messages.settingsCliInstall()}
          </Button>
        </div>
      </div>
      {errorText ? (
        <p
          className="m-0 rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2 text-[12px] leading-normal text-status-failed"
          role="alert"
        >
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
