import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { ArrowLeft, Plus, Search } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { InputWell } from "@/components/ui/input-well";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { PresetInfo } from "@/api/client";
import { mediaKindLabel } from "@/lib/catalogLabels";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { modelKindIcon } from "./settingsShared";

type ProviderKindFilter = "all" | "video" | "image" | "audio" | "text";

export interface ProviderPickerViewProps {
  presets: readonly PresetInfo[];
  busy?: boolean;
  onBack: () => void;
  onPickPreset: (preset: PresetInfo) => void;
  onPickCustom: (name: string) => void;
}

const FILTER_BUTTON_BASE =
  "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-sm border border-border-subtle bg-transparent px-2.5 text-xs font-medium text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:bg-interactive-subtle hover:text-ink-primary active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45";
const FILTER_BUTTON_ACTIVE = "border-border-emphasis bg-interactive-active text-ink-primary";

export function ProviderPickerView({
  presets,
  busy = false,
  onBack,
  onPickPreset,
  onPickCustom,
}: ProviderPickerViewProps): JSX.Element {
  const { messages } = useLocale();
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<ProviderKindFilter>("all");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  const needle = query.trim().toLowerCase();
  const filtered = presets.filter((preset) => {
    if (typeFilter !== "all" && !preset.supported_node_kinds.includes(typeFilter)) {
      return false;
    }
    if (!needle) return true;
    if (preset.name.toLowerCase().includes(needle)) return true;
    return preset.sites.some((site) => site.base_url.toLowerCase().includes(needle));
  });

  const handleEscape = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (query !== "") {
      setQuery("");
      return;
    }
    onBack();
  };

  const filters: Array<{ key: ProviderKindFilter; content: JSX.Element }> = [
    {
      key: "all",
      content: (
        <span data-testid="providers-picker-filter-all" className="contents">
          {messages.providersFilterAll()}
        </span>
      ),
    },
    ...(["video", "image", "audio", "text"] as const).map((kind) => ({
      key: kind,
      content: (
        <span data-testid={`providers-picker-filter-${kind}`} className="contents">
          {modelKindIcon(kind, 14)}
        </span>
      ),
    })),
  ];

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel"
      data-testid="providers-picker"
      onKeyDown={handleEscape}
    >
      <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle pr-[56px] pl-[18px]">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            className="size-[30px]! flex-none bg-transparent! p-0! text-ink-secondary! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
            data-testid="providers-picker-back"
            type="button"
            variant="icon"
            size="sm"
            aria-label={messages.providersPickerBackAriaLabel()}
            title={messages.providersPickerBackAriaLabel()}
            disabled={busy}
            onClick={onBack}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </Button>
          <h3 className="m-0 truncate text-[15px] font-semibold text-ink-primary">
            {messages.providersPickerTitle()}
          </h3>
        </div>
        <Button
          data-testid="providers-picker-custom"
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => onPickCustom("")}
        >
          <Plus size={13} aria-hidden="true" />
          {messages.providersPickerCustomButton()}
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4">
        <div className="flex flex-wrap items-center gap-2">
          <InputWell
            ref={searchInputRef}
            className="min-w-[180px] flex-1"
            radius="sm"
            size="sm"
            data-testid="providers-picker-search"
            leading={<Search size={13} className="flex-none text-ink-muted" aria-hidden="true" />}
            value={query}
            placeholder={messages.providersPickerSearchPlaceholder()}
            disabled={busy}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query !== "") {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          <TooltipProvider>
            <div
              className="flex flex-none flex-wrap items-center gap-1"
              role="group"
              aria-label={messages.providersFilterTypeAriaLabel()}
            >
              {filters.map((filter) => {
                const active = typeFilter === filter.key;
                const label =
                  filter.key === "all" ? messages.providersFilterAll() : mediaKindLabel(filter.key);
                const button = (
                  <button
                    key={filter.key}
                    className={cn(FILTER_BUTTON_BASE, active && FILTER_BUTTON_ACTIVE)}
                    data-testid={`providers-picker-type-${filter.key}`}
                    type="button"
                    aria-label={label}
                    aria-pressed={active}
                    disabled={busy}
                    onClick={() => setTypeFilter(filter.key)}
                  >
                    {filter.content}
                  </button>
                );
                if (filter.key === "all") return button;
                return (
                  <Tooltip key={filter.key}>
                    <TooltipTrigger delay={0} render={button} />
                    <TooltipContent side="top" align="center">
                      {label}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          </TooltipProvider>
        </div>

        {filtered.length > 0 ? (
          <div className="grid grid-cols-2 gap-2 max-[620px]:grid-cols-1">
            {filtered.map((preset) => (
              <button
                key={preset.id}
                className="flex cursor-pointer items-center justify-between gap-2.5 rounded-md border border-border-subtle bg-base px-3.5 py-3 text-left transition-colors hover:border-border-strong hover:bg-well disabled:cursor-not-allowed disabled:opacity-45"
                data-testid={`providers-picker-preset-${preset.id}`}
                type="button"
                disabled={busy}
                onClick={() => onPickPreset(preset)}
              >
                <span className="flex min-w-0 flex-col gap-1.5">
                  <span className="truncate text-[13px] font-semibold text-ink-primary">
                    {preset.name}
                  </span>
                  <span className="flex items-center gap-1.5 text-ink-muted">
                    {preset.supported_node_kinds.map((kind) => (
                      <span key={kind} title={mediaKindLabel(kind)}>
                        {modelKindIcon(kind, 14)}
                      </span>
                    ))}
                  </span>
                </span>
                <Plus size={15} className="flex-none text-ink-secondary" aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2.5 rounded-lg border border-border-subtle bg-base px-4 py-7 text-xs text-ink-muted">
            <span>{messages.panelSearchNoMatches()}</span>
            <Button
              data-testid="providers-picker-fallback-custom"
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onPickCustom(query.trim())}
            >
              <Plus size={13} aria-hidden="true" />
              {messages.providersPickerEmptyFallback()}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
