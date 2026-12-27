import { useMemo, useRef, useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { ChevronDown, XIcon } from "@/components/ui/icons";
import { api, formatApiError } from "@/api/client";
import type { TextModelReference } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const MAX_RENDERED_REFERENCES = 100;
const EMPTY_REFERENCES: readonly TextModelReference[] = [];

export interface SameAsComboboxProps {
  label: string;
  value: string;
  missing: boolean;
  disabled?: boolean;
  onSelect: (modelID: string) => void;
  onClear: () => void;
}

function filterReferences(
  references: readonly TextModelReference[],
  search: string,
): TextModelReference[] {
  const query = search.trim().toLocaleLowerCase();
  const matched = query
    ? references.filter(
        (reference) =>
          reference.name.toLocaleLowerCase().includes(query) ||
          reference.id.toLocaleLowerCase().includes(query),
      )
    : references;
  return matched.slice(0, MAX_RENDERED_REFERENCES);
}

function triggerLabelOf(
  value: string,
  missing: boolean,
  selected: TextModelReference | undefined,
  noneLabel: string,
): string {
  if (!value) return noneLabel;
  if (missing) return value;
  const name = selected?.name.trim() ?? "";
  return name || value;
}

export function SameAsCombobox({
  label,
  value,
  missing,
  disabled = false,
  onSelect,
  onClear,
}: SameAsComboboxProps): JSX.Element {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const referencesQuery = useQuery({
    queryKey: queryKeys.providers.textModelReferences(),
    queryFn: () =>
      fetchWithTopicFreshness("providers", () => api.generation.listTextModelReferences()),
  });
  const references = referencesQuery.data ?? EMPTY_REFERENCES;
  const loading = referencesQuery.isPending && !referencesQuery.data;
  const loadError = referencesQuery.isError
    ? formatApiError(referencesQuery.error, "provider")
    : null;
  const selectedReference = value
    ? references.find((reference) => reference.id === value)
    : undefined;
  const triggerLabel = triggerLabelOf(
    value,
    missing,
    selectedReference,
    messages.providersModelSameAsNone(),
  );
  const filtered = useMemo(() => filterReferences(references, search), [references, search]);

  const handleOpenChange = (nextOpen: boolean): void => {
    if (disabled) {
      setOpen(false);
      return;
    }
    if (nextOpen) setSearch("");
    setOpen(nextOpen);
  };

  const handleClear = (): void => {
    setOpen(false);
    onClear();
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="provider-model-modal-same-as">
      <div className="flex min-w-0 items-center gap-1.5">
        <ComboboxRoot<TextModelReference>
          items={filtered}
          filter={null}
          value={selectedReference ?? null}
          onValueChange={(reference) => {
            if (!reference) return;
            if (reference.id !== value) onSelect(reference.id);
            setOpen(false);
          }}
          isItemEqualToValue={(left, right) => left.id === right.id}
          itemToStringLabel={(reference) => reference.name || reference.id}
          inputValue={search}
          onInputValueChange={(nextSearch) => setSearch(nextSearch)}
          open={disabled ? false : open}
          onOpenChange={handleOpenChange}
        >
          <ComboboxTrigger
            className="min-w-0 flex-1 font-medium hover:bg-input-hover disabled:cursor-not-allowed disabled:opacity-45"
            data-testid="provider-model-modal-same-as-select"
            type="button"
            aria-label={`${label} ${triggerLabel}`}
            disabled={disabled}
          >
            <span className={cn("min-w-0 flex-1 truncate text-left", !value && "text-ink-muted")}>
              {triggerLabel}
            </span>
            {missing ? (
              <Chip
                className="flex-none"
                data-testid="provider-model-modal-same-as-missing"
                size="xs"
                variant="warning"
              >
                {messages.providersModelSameAsMissingBadge()}
              </Chip>
            ) : null}
            <ChevronDown className="flex-none text-ink-muted" size={12} aria-hidden="true" />
          </ComboboxTrigger>
          <ComboboxPopup
            className="w-[var(--anchor-width)] bg-panel p-[9px]!"
            data-testid="provider-model-modal-same-as-popup"
            align="start"
            side="bottom"
            sideOffset={6}
            initialFocus={searchRef}
          >
            <ComboboxSearch
              ref={searchRef}
              aria-label={label}
              placeholder={messages.providersModelSameAsSearchPlaceholder()}
              data-testid="provider-model-modal-same-as-search"
              disabled={disabled}
            />
            {loadError ? (
              <div
                className="flex flex-col items-start gap-2 px-2 py-2"
                data-testid="provider-model-modal-same-as-error"
                role="alert"
              >
                <span className="text-xs leading-normal text-status-failed break-words">
                  {loadError}
                </span>
                <Button
                  data-testid="provider-model-modal-same-as-retry"
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={referencesQuery.isFetching}
                  onClick={() => void referencesQuery.refetch()}
                >
                  {messages.sharedActionRetry()}
                </Button>
              </div>
            ) : (
              <>
                <ComboboxList className="max-h-[240px] [&_small]:flex-none [&_small]:font-mono [&_small]:text-[11px] [&_span]:min-w-0 [&_span]:truncate">
                  {(reference: TextModelReference) => {
                    const selected = reference.id === value;
                    return (
                      <ComboboxItem
                        key={reference.id}
                        value={reference}
                        className={selected ? "is-active" : undefined}
                        data-testid={`provider-model-modal-same-as-option-${reference.id}`}
                      >
                        <span>{reference.name || reference.id}</span>
                        <small className={selected ? "text-ink-secondary" : "text-ink-muted"}>
                          {reference.id}
                        </small>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxList>
                <ComboboxEmpty className="m-0 px-2 py-2 text-xs text-ink-muted">
                  {loading ? messages.panelLoading() : messages.panelNoMatchingOptions()}
                </ComboboxEmpty>
              </>
            )}
          </ComboboxPopup>
        </ComboboxRoot>
        {value ? (
          <button
            className="grid size-8 flex-none cursor-pointer place-items-center rounded-sm border border-border-subtle bg-transparent p-0 text-ink-muted transition-[background-color,color,transform] duration-150 ease-optical hover:not-disabled:bg-interactive-hover hover:not-disabled:text-ink-primary active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45"
            data-testid="provider-model-modal-same-as-clear"
            type="button"
            aria-label={messages.providersModelSameAsClear()}
            title={messages.providersModelSameAsClear()}
            disabled={disabled}
            onClick={handleClear}
          >
            <XIcon size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {missing && value ? (
        <p
          className="m-0 text-[11px] leading-normal text-ink-muted"
          data-testid="provider-model-modal-same-as-missing-notice"
        >
          {messages.providersModelSameAsMissingNotice(value)}
        </p>
      ) : null}
    </div>
  );
}
