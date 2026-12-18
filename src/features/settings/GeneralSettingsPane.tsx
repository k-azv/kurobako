import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
} from "@/components/ui/select";
import { api, formatApiError, type LocaleSettings } from "@/api/client";
import { queryKeys } from "@/api/queries";
import { syncEffectiveLocale, useLocale } from "@/lib/i18n";

const SYSTEM_LOCALE_VALUE = "__system__";

export function GeneralSettingsPane(): React.JSX.Element {
  const { messages, locale } = useLocale();
  const queryClient = useQueryClient();
  const languageLabelId = useId();
  const previousLocaleRef = useRef(locale);
  const latestSeqRef = useRef(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: queryKeys.app.localeSettings(),
    queryFn: () => api.app.getLocaleSettings(),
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
      setErrorMessage(null);
    },
    onError: (error) => {
      setErrorMessage(formatApiError(error, "general"));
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

  const queryErrorText = settingsQuery.isError
    ? formatApiError(settingsQuery.error, "general")
    : null;
  const errorText = errorMessage ?? queryErrorText;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border-subtle bg-base px-4 py-3.5">
        <span id={languageLabelId} className="text-[13px] font-semibold text-ink-primary">
          {messages.settingsLanguageLabel()}
        </span>
        <Select<string | null> value={selectValue} onValueChange={handleValueChange}>
          <SelectTrigger
            className="min-w-[184px] font-medium hover:bg-input-hover"
            data-testid="settings-language-trigger"
            aria-labelledby={languageLabelId}
            disabled={!settings || mutation.isPending}
          >
            <span className="inline-flex min-w-0 items-center gap-[7px]">
              <Globe size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
              <span className="truncate">{currentLabel}</span>
            </span>
          </SelectTrigger>
          <SelectContent
            align="end"
            side="bottom"
            sideOffset={6}
            alignItemWithTrigger={false}
            className="max-h-[240px] w-[210px]"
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
      {errorText ? (
        <p className="m-0 text-[13px] leading-normal text-status-failed" role="alert">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
