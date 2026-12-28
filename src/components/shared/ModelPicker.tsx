import { memo, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ModelSummary } from "@/api/client";
import {
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxStatus,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { ChevronDown, Server } from "@/components/ui/icons";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface ModelOption {
  key: string;
  label: string;
  providerID: string;
  providerName: string;
  modelID: string;
}

interface ModelGroup {
  label: string;
  items: ModelOption[];
}

export interface ModelPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  suspended?: boolean;
  modelDisplay: { name: string; provider: string };
  modelStatus?: string;
  modelUnavailable?: boolean;
  modelReason?: string;
  models: ModelSummary[];
  providerID?: string;
  modelID?: string;
  onChangeModel: (providerID: string, modelID: string) => void;
  onOpenProviders: () => void;
  triggerShape?: "pill" | "rect";
  triggerClassName?: string;
  triggerTestID?: string;
  popoverTestID?: string;
  statusTestID?: string;
  manageProvidersTestID?: string;
}

export function modelKey(model: Pick<ModelSummary, "provider_id" | "model_id">): string {
  return `${model.provider_id}\u0000${model.model_id}`;
}

export function resolveModelPickerDisplay(
  selectedModel: Pick<ModelSummary, "model_id" | "display_name" | "provider_name"> | null,
  options: { protectedMode?: boolean; loadingLabel?: string } = {},
): { name: string; provider: string } {
  const messages = activeMessages();
  if (options.loadingLabel) {
    return { name: options.loadingLabel, provider: "" };
  }
  const name = selectedModel
    ? selectedModel.display_name || selectedModel.model_id
    : messages.panelSelectModel();
  if (options.protectedMode) {
    return { name, provider: messages.panelProviderProtectedShort() };
  }
  return { name, provider: selectedModel?.provider_name ?? "" };
}

function modelMatches(option: ModelOption, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return (
    !normalizedQuery ||
    `${option.label} ${option.providerName} ${option.modelID}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  );
}

function buildModelGroups(
  options: ModelOption[],
  selected: ModelOption | null,
  query: string,
): { visible: ModelOption[]; groups: ModelGroup[] } {
  const visible = options.filter((option) => modelMatches(option, query));
  const pinned = selected && modelMatches(selected, query) ? selected : undefined;
  const groups: ModelGroup[] = pinned
    ? [{ label: activeMessages().panelModelGroupCurrent(), items: [pinned] }]
    : [];
  const providerGroups = new Map<string, ModelOption[]>();
  for (const option of visible) {
    if (pinned && option.key === pinned.key) continue;
    const group = providerGroups.get(option.providerName);
    if (group) group.push(option);
    else providerGroups.set(option.providerName, [option]);
  }
  for (const [label, items] of providerGroups) groups.push({ label, items });
  return { visible, groups };
}

function modelStatusText(modelsLength: number, visibleLength: number, query: string): string {
  const messages = activeMessages();
  if (modelsLength === 0) return messages.panelModelStatusNone();
  if (query.trim()) return messages.panelModelStatusMatched(visibleLength);
  return messages.panelModelStatusAvailable(visibleLength);
}

interface ModelPopupContentProps {
  searchRef: RefObject<HTMLInputElement | null>;
  selectedKey: string | undefined;
  statusText: string;
  emptyText: string;
  statusTestID: string;
  manageProvidersTestID: string;
  onManageProviders: () => void;
}

function ModelPopupContent({
  searchRef,
  selectedKey,
  statusText,
  emptyText,
  statusTestID,
  manageProvidersTestID,
  onManageProviders,
}: ModelPopupContentProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <>
      <header className="flex items-center justify-between gap-3 px-[3px] pt-0.5 pb-[9px]">
        <span className="font-mono text-xs text-ink-muted">{messages.panelSelectModel()}</span>
        <button
          className="inline-flex h-[25px] cursor-pointer items-center gap-1 rounded-pill border-0 bg-interactive-rest px-2.5 text-xs text-ink-secondary transition-colors duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
          data-testid={manageProvidersTestID}
          type="button"
          onClick={onManageProviders}
        >
          <Server size={12} />
          {messages.panelManageProviders()}
        </button>
      </header>
      <ComboboxSearch
        ref={searchRef}
        aria-label={messages.panelSearchModelsAriaLabel()}
        placeholder={messages.panelSearchModelsPlaceholder()}
      />
      <ComboboxStatus className="configuration-model-status" data-testid={statusTestID}>
        {statusText}
      </ComboboxStatus>
      <ComboboxEmpty className="configuration-model-empty">{emptyText}</ComboboxEmpty>
      <ComboboxList className="configuration-model-options mt-[7px]! grid! max-h-none! gap-0.5! overflow-visible!">
        {(group: ModelGroup) => (
          <ComboboxGroup
            key={group.label}
            items={group.items}
            className="configuration-model-group grid! gap-0.5! [&+&]:mt-1"
          >
            <ComboboxGroupLabel className="configuration-model-group-label">
              {group.label}
            </ComboboxGroupLabel>
            <ComboboxCollection>
              {(option: ModelOption) => (
                <ComboboxItem
                  key={option.key}
                  value={option}
                  className={cn(
                    "configuration-model-option",
                    selectedKey === option.key && "is-active",
                  )}
                  data-provider-id={option.providerID}
                  data-model-id={option.modelID}
                >
                  <span className="configuration-model-option-name min-w-0 truncate">
                    {option.label}
                  </span>
                  <span className="configuration-model-option-provider min-w-0 truncate text-ink-muted">
                    · {option.providerName}
                  </span>
                </ComboboxItem>
              )}
            </ComboboxCollection>
          </ComboboxGroup>
        )}
      </ComboboxList>
    </>
  );
}

export const ModelPicker = memo(function ModelPicker({
  open,
  onOpenChange,
  disabled = false,
  suspended = false,
  modelDisplay,
  modelStatus,
  modelUnavailable = false,
  modelReason = "",
  models,
  providerID,
  modelID,
  onChangeModel,
  onOpenProviders,
  triggerShape = "pill",
  triggerClassName,
  triggerTestID = "model-picker-trigger",
  popoverTestID = "model-picker-popover",
  statusTestID = "model-picker-status",
  manageProvidersTestID = "model-picker-manage-providers",
}: ModelPickerProps): React.JSX.Element {
  const { messages } = useLocale();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const providerHandoff = useRef(false);
  useLayoutEffect(() => {
    if (disabled || suspended) onOpenChange(false);
  }, [disabled, onOpenChange, suspended]);

  const currentProviderID = providerID ?? "";
  const currentModelID = modelID ?? "";
  const disabledModel = modelStatus === "disabled";
  const unavailableModel = !disabledModel && (modelStatus === "unavailable" || modelUnavailable);
  let modelStatusAttr: "disabled" | "unavailable" | undefined;
  if (disabledModel) {
    modelStatusAttr = "disabled";
  } else if (unavailableModel) {
    modelStatusAttr = "unavailable";
  }
  let providerClass = "text-ink-muted";
  if (disabledModel) {
    providerClass = "text-status-warning opacity-80";
  } else if (unavailableModel) {
    providerClass = "text-status-failed opacity-80";
  }
  const options = useMemo(
    () =>
      models.map((model) => ({
        key: modelKey(model),
        label: model.display_name || model.model_id,
        providerID: model.provider_id,
        providerName: model.provider_name,
        modelID: model.model_id,
      })),
    [models],
  );
  const selected =
    options.find(
      (option) => option.providerID === currentProviderID && option.modelID === currentModelID,
    ) ?? null;
  const { visible, groups } = buildModelGroups(options, selected, query);
  const statusText = modelStatusText(models.length, visible.length, query);
  const emptyText =
    models.length === 0 ? messages.panelModelsEmpty() : messages.panelSearchNoMatches();

  return (
    <ComboboxRoot<ModelOption>
      items={groups}
      filter={null}
      value={selected}
      onValueChange={(option) => {
        if (!option) return;
        onChangeModel(option.providerID, option.modelID);
        onOpenChange(false);
      }}
      isItemEqualToValue={(left, right) => left.key === right.key}
      itemToStringLabel={(option) => option.label}
      inputValue={query}
      onInputValueChange={(value) => setQuery(value)}
      open={suspended ? false : open}
      onOpenChange={(nextOpen) => {
        if (suspended) {
          onOpenChange(false);
          return;
        }
        if (nextOpen) {
          setQuery("");
          providerHandoff.current = false;
        }
        onOpenChange(nextOpen);
      }}
    >
      <ComboboxTrigger
        shape={triggerShape}
        className={cn(
          triggerShape === "pill"
            ? "configuration-model-trigger inline-flex! h-[30px] min-h-[30px]! min-w-[140px] max-w-none flex-[0_1_auto] cursor-pointer items-center! justify-start! gap-[3px]! overflow-hidden border-0! bg-interactive-rest! pl-[11px]! pr-[9px]! text-left text-xs! text-ink-primary! hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest!"
            : "configuration-model-trigger inline-flex! min-w-0 cursor-pointer items-center! justify-start! gap-[3px]! overflow-hidden text-left text-xs! text-ink-primary! disabled:cursor-not-allowed disabled:opacity-42",
          disabledModel && "border! border-status-warning-border! text-status-warning!",
          unavailableModel && "is-invalid border! border-status-failed-border! text-status-failed!",
          triggerClassName,
        )}
        data-testid={triggerTestID}
        data-unavailable={disabledModel || unavailableModel ? "true" : undefined}
        data-model-status={modelStatusAttr}
        title={modelReason || undefined}
        aria-label={
          modelDisplay.provider
            ? messages.panelModelTriggerWithProviderAriaLabel(
                modelDisplay.name,
                modelDisplay.provider,
              )
            : messages.panelModelTriggerAriaLabel(modelDisplay.name)
        }
        type="button"
        disabled={disabled || suspended}
      >
        <span className="configuration-model-name min-w-[48px] flex-[0_1_auto] truncate">
          {modelDisplay.name}
        </span>
        {modelDisplay.provider ? (
          <>
            <span
              className="configuration-model-separator flex-none text-ink-muted"
              aria-hidden="true"
            >
              ·
            </span>
            <span
              className={cn(
                "configuration-model-provider min-w-[40px] max-w-none flex-[0_1_auto] truncate",
                providerClass,
              )}
            >
              {modelDisplay.provider}
            </span>
          </>
        ) : null}
        <ChevronDown
          className={cn(
            "configuration-model-chevron flex-none text-ink-muted",
            triggerShape === "rect" && "ml-auto",
          )}
          size={12}
          aria-hidden="true"
        />
      </ComboboxTrigger>
      <ComboboxPopup
        className="configuration-model-popover max-h-[min(420px,calc(100vh-96px))] w-[min(340px,calc(100vw-24px))] overflow-y-auto p-[9px]!"
        data-testid={popoverTestID}
        align="start"
        sideOffset={8}
        initialFocus={searchRef}
        finalFocus={() => !disabled && !suspended && !providerHandoff.current}
      >
        <ModelPopupContent
          searchRef={searchRef}
          selectedKey={selected?.key}
          statusText={statusText}
          emptyText={emptyText}
          statusTestID={statusTestID}
          manageProvidersTestID={manageProvidersTestID}
          onManageProviders={() => {
            providerHandoff.current = true;
            onOpenChange(false);
            onOpenProviders();
          }}
        />
      </ComboboxPopup>
    </ComboboxRoot>
  );
});
