import {
  forwardRef,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type Dispatch,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { ArrowUp, ChevronDown, LoaderCircle, Lock, Server, Settings } from "@/components/ui/icons";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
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
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  type EvaluatedNodeConfig,
  type EvaluatedParam,
  type ModelSummary,
  type Node,
} from "@/api/client";
import {
  ConfigurationParameterPopover,
  ConfigurationSelect,
  ParameterControl,
} from "./ConfigurationControls";
import { lockSourceLabel, parameterOptionLabel } from "@/lib/catalogLabels";
import { modelKey, type ConfigReadiness } from "./configFormHelpers";
import { TextModelEffortControl } from "./TextModelEffortControl";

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

interface ConfigurationModelPickerProps {
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  readOnly: boolean;
  suspended: boolean;
  modelDisplay: { name: string; provider: string };
  modelStatus?: string;
  modelUnavailable: boolean;
  modelReason: string;
  onOpenProviders: () => void;
  models: ModelSummary[];
  providerID?: string;
  modelID?: string;
  changeModel: (providerID: string, modelID: string) => void;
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
  onManageProviders: () => void;
}

function ModelPopupContent({
  searchRef,
  selectedKey,
  statusText,
  emptyText,
  onManageProviders,
}: ModelPopupContentProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <>
      <header className="flex items-center justify-between gap-3 px-[3px] pt-0.5 pb-[9px]">
        <span className="font-mono text-xs text-ink-muted">{messages.panelSelectModel()}</span>
        <button
          className="inline-flex h-[25px] cursor-pointer items-center gap-1 rounded-pill border-0 bg-interactive-rest px-2.5 text-xs text-ink-secondary transition-colors duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
          data-testid="config-manage-providers"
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
      <ComboboxStatus
        className="configuration-model-status"
        data-testid="configuration-model-status"
      >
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

export const ConfigurationModelPicker = memo(function ConfigurationModelPicker({
  modelPopoverOpen,
  setModelPopoverOpen,
  readOnly,
  suspended,
  modelDisplay,
  modelStatus,
  modelUnavailable,
  modelReason,
  onOpenProviders,
  models,
  providerID,
  modelID,
  changeModel,
}: ConfigurationModelPickerProps): React.JSX.Element {
  const { messages } = useLocale();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const providerHandoff = useRef(false);
  useLayoutEffect(() => {
    if (readOnly || suspended) setModelPopoverOpen(false);
  }, [readOnly, setModelPopoverOpen, suspended]);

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
        changeModel(option.providerID, option.modelID);
        setModelPopoverOpen(false);
      }}
      isItemEqualToValue={(left, right) => left.key === right.key}
      itemToStringLabel={(option) => option.label}
      inputValue={query}
      onInputValueChange={(value) => setQuery(value)}
      open={suspended ? false : modelPopoverOpen}
      onOpenChange={(nextOpen) => {
        if (suspended) {
          setModelPopoverOpen(false);
          return;
        }
        if (nextOpen) {
          setQuery("");
          providerHandoff.current = false;
        }
        setModelPopoverOpen(nextOpen);
      }}
    >
      <ComboboxTrigger
        shape="pill"
        className={cn(
          "configuration-model-trigger inline-flex! h-[30px] min-h-[30px]! min-w-[140px] max-w-none flex-[0_1_auto] cursor-pointer items-center! justify-start! gap-[3px]! overflow-hidden border-0! bg-interactive-rest! pl-[11px]! pr-[9px]! text-left text-xs! text-ink-primary! hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest!",
          disabledModel && "border! border-status-warning-border! text-status-warning!",
          unavailableModel && "is-invalid border! border-status-failed-border! text-status-failed!",
        )}
        data-testid="configuration-model-trigger"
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
        disabled={readOnly || suspended}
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
          className="configuration-model-chevron flex-none text-ink-muted"
          size={12}
          aria-hidden="true"
        />
      </ComboboxTrigger>
      <ComboboxPopup
        className="configuration-model-popover max-h-[min(420px,calc(100vh-96px))] w-[min(340px,calc(100vw-24px))] overflow-y-auto p-[9px]!"
        data-testid="configuration-model-popover"
        align="start"
        sideOffset={8}
        initialFocus={searchRef}
        finalFocus={() => !readOnly && !suspended && !providerHandoff.current}
      >
        <ModelPopupContent
          searchRef={searchRef}
          selectedKey={selected?.key}
          statusText={statusText}
          emptyText={emptyText}
          onManageProviders={() => {
            providerHandoff.current = true;
            setModelPopoverOpen(false);
            onOpenProviders();
          }}
        />
      </ComboboxPopup>
    </ComboboxRoot>
  );
});

export interface ConfigurationFooterProps {
  nodeType: string;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  readOnly: boolean;
  parametersReadOnly?: boolean;
  suspended: boolean;
  modelDisplay: { name: string; provider: string };
  onOpenProviders: () => void;
  models: ModelSummary[];
  changeModel: (providerID: string, modelID: string) => void;
  node: Node | undefined;
  changeNodeType: (kind: string) => void;
  evaluated: EvaluatedNodeConfig | undefined;
  providerID: string;
  modelID: string;
  changeParameter: (key: string, value: string) => void;
  candidateCount?: number;
  changeCandidateCount?: (count: number) => void;
  readiness: ConfigReadiness;
  readinessStatusID: string;
  generate: () => Promise<void>;
  submitting: boolean;
}

const CANDIDATE_COUNT_OPTIONS = [1, 2, 3, 4] as const;
const CANDIDATE_COUNT_ITEMS = CANDIDATE_COUNT_OPTIONS.map((count) => ({
  value: String(count),
  label: `×${count}`,
}));

interface CandidateCountControlProps {
  value: number;
  disabled: boolean;
  suspended: boolean;
  onChange: (count: number) => void;
}

function CandidateCountControl({
  value,
  disabled,
  suspended,
  onChange,
}: CandidateCountControlProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalized = value >= 1 && value <= 4 ? value : 1;
  return (
    <ConfigurationSelect
      suspended={suspended}
      items={CANDIDATE_COUNT_ITEMS}
      value={String(normalized)}
      disabled={disabled}
      onValueChange={(nextValue) => {
        if (typeof nextValue !== "string") return;
        const parsed = Number(nextValue);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 4 && parsed !== normalized) {
          onChange(parsed);
        }
      }}
    >
      <SelectTrigger
        shape="pill"
        className="h-[30px] min-h-[30px]! w-auto! max-w-none min-w-[52px]! flex-none! gap-1! overflow-hidden border-0! bg-interactive-rest! pr-[9px]! pl-[10px]! font-mono text-[11px]! font-semibold whitespace-nowrap tabular-nums hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:min-w-[46px]! max-[760px]:px-[8px]! [&_.ui-select-icon_svg]:size-3"
        data-testid="configuration-candidate-count"
        aria-label={messages.panelCandidateCountAriaLabel()}
        title={messages.panelCandidateCountAriaLabel()}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        className="min-w-[78px]"
        align="start"
        side="bottom"
        sideOffset={8}
        finalFocus={!suspended}
      >
        {CANDIDATE_COUNT_ITEMS.map((item) => (
          <SelectItem
            key={item.value}
            value={item.value}
            data-testid={`configuration-candidate-count-${item.value}`}
            className="font-mono text-[11px] font-semibold tabular-nums"
          >
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </ConfigurationSelect>
  );
}

interface GenerateControlProps {
  readiness: ConfigReadiness;
  readinessStatusID: string;
  submitting: boolean;
  generate: () => Promise<void>;
}

function GenerateControl({
  readiness,
  readinessStatusID,
  submitting,
  generate,
}: GenerateControlProps): React.JSX.Element {
  const { messages } = useLocale();
  const slotClass =
    "configuration-generate-slot grid size-[34px] flex-none place-items-center rounded-full outline-none ml-auto";
  const hasTooltip = readiness.disabled && Boolean(readiness.reason);
  const button = (
    <button
      className={cn(
        "grid size-[34px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical enabled:hover:bg-accent-hover enabled:active:scale-[0.96] disabled:cursor-not-allowed disabled:bg-surface-disabled disabled:text-ink-disabled disabled:opacity-100 data-[generate-state=busy]:cursor-progress data-[generate-state=busy]:bg-ink-primary/50 data-[generate-state=busy]:text-ink-inverse data-[generate-state=busy]:opacity-100 data-[generate-state=incomplete]:bg-surface-disabled data-[generate-state=incomplete]:text-ink-muted data-[generate-state=incomplete]:opacity-100 data-[generate-state=incomplete]:border data-[generate-state=incomplete]:border-border-disabled data-[generate-state=invalid]:bg-status-failed-soft data-[generate-state=invalid]:text-status-failed data-[generate-state=invalid]:opacity-100 data-[generate-state=invalid]:border data-[generate-state=invalid]:border-status-failed-border",
        hasTooltip && "pointer-events-none",
      )}
      data-testid="configuration-generate"
      type="button"
      aria-label={messages.panelGenerateAction()}
      title={hasTooltip ? undefined : readiness.reason || messages.panelGenerateAction()}
      disabled={readiness.disabled}
      data-generate-state={readiness.state}
      data-unavailable-reason={readiness.reason || undefined}
      aria-describedby={readiness.reason ? readinessStatusID : undefined}
      onClick={() => void generate()}
    >
      {submitting ? (
        <LoaderCircle className="spin" size={15} aria-hidden="true" />
      ) : (
        <ArrowUp size={16} aria-hidden="true" />
      )}
    </button>
  );
  if (!hasTooltip) {
    return (
      <span className={slotClass} data-testid="configuration-generate-slot">
        {button}
      </span>
    );
  }
  return (
    <TooltipHint label={readiness.reason} delay={0}>
      <span className={slotClass} data-testid="configuration-generate-slot" tabIndex={0}>
        {button}
      </span>
    </TooltipHint>
  );
}

function summaryItemLabel(
  item: EvaluatedNodeConfig["summary_items"][number],
  parameters: EvaluatedParam[],
): string {
  const parameter = parameters.find((candidate) => candidate.key === item.param_key);
  if (parameter) {
    return parameterOptionLabel(parameter, {
      value: item.value,
      fallback_label: item.fallback_label,
    });
  }
  return item.fallback_label?.trim() || item.value;
}

function summaryLockSource(
  item: EvaluatedNodeConfig["summary_items"][number],
  parameters: EvaluatedParam[],
): string {
  const parameter = parameters.find((candidate) => candidate.key === item.param_key);
  if (!parameter) return "";
  return lockSourceLabel(parameter.lock_source_code, parameter.lock_source_fallback_label);
}

interface ParametersTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  summaryItems: EvaluatedNodeConfig["summary_items"];
  parameters: EvaluatedParam[];
  showSummary: boolean;
}

const ParametersTrigger = forwardRef<HTMLButtonElement, ParametersTriggerProps>(
  function ParametersTrigger(
    { summaryItems, parameters, showSummary, className, ...buttonProps },
    ref,
  ): ReactElement {
    const { messages } = useLocale();
    const summaryText = summaryItems
      .map((item) => summaryItemLabel(item, parameters))
      .filter(Boolean)
      .join(" · ");
    const lockedItem = summaryItems.find((item) => item.locked);
    const lockText = lockedItem ? summaryLockSource(lockedItem, parameters) : "";
    return (
      <button
        {...buttonProps}
        ref={ref}
        className={cn(
          "configuration-more-trigger inline-flex h-[30px] min-h-[30px] max-w-[220px] flex-[0_1_auto] cursor-pointer items-center gap-1 overflow-hidden rounded-pill border-0 bg-interactive-rest px-[11px] text-xs whitespace-nowrap text-ink-secondary transition-colors duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest",
          className,
        )}
        data-testid="configuration-parameters-trigger"
        type="button"
        aria-label={
          showSummary && summaryText
            ? messages.panelParametersSummaryAriaLabel(summaryText)
            : messages.panelParametersButtonLabel()
        }
        title={lockedItem && lockText ? messages.panelParamLockedTooltip(lockText) : undefined}
      >
        {showSummary && summaryText ? (
          <span className="min-w-0 truncate tabular-nums">{summaryText}</span>
        ) : (
          <>
            <Settings size={13} aria-hidden="true" />
            <span>{messages.panelParametersButtonLabel()}</span>
          </>
        )}
        {lockedItem ? (
          <Lock
            size={11}
            aria-hidden="true"
            className="flex-none text-ink-muted"
            data-testid="configuration-summary-lock"
          />
        ) : null}
        <ChevronDown size={11} aria-hidden="true" className="flex-none text-ink-muted" />
      </button>
    );
  },
);

function StaticParametersSummary({
  summaryItems,
  parameters,
  showSummary,
}: Pick<ParametersTriggerProps, "summaryItems" | "parameters" | "showSummary">): ReactElement {
  const { messages } = useLocale();
  const summaryText = summaryItems
    .map((item) => summaryItemLabel(item, parameters))
    .filter(Boolean)
    .join(" · ");
  const lockedItem = summaryItems.find((item) => item.locked);
  const lockText = lockedItem ? summaryLockSource(lockedItem, parameters) : "";
  return (
    <span
      role="group"
      className="configuration-more-trigger inline-flex h-[30px] min-h-[30px] max-w-[220px] flex-[0_1_auto] items-center gap-1 overflow-hidden rounded-pill bg-interactive-rest px-[11px] text-xs whitespace-nowrap text-ink-secondary"
      data-testid="configuration-parameters-trigger"
      aria-label={
        showSummary && summaryText
          ? messages.panelParametersSummaryAriaLabel(summaryText)
          : messages.panelParametersButtonLabel()
      }
      title={lockedItem && lockText ? messages.panelParamLockedTooltip(lockText) : undefined}
    >
      {showSummary && summaryText ? (
        <span className="min-w-0 truncate tabular-nums">{summaryText}</span>
      ) : (
        <>
          <Settings size={13} aria-hidden="true" />
          <span>{messages.panelParametersButtonLabel()}</span>
        </>
      )}
      {lockedItem ? (
        <Lock
          size={11}
          aria-hidden="true"
          className="flex-none text-ink-muted"
          data-testid="configuration-summary-lock"
        />
      ) : null}
    </span>
  );
}

export const ConfigurationFooter = memo(function ConfigurationFooter({
  nodeType: fallbackNodeType,
  modelPopoverOpen,
  setModelPopoverOpen,
  readOnly,
  parametersReadOnly = readOnly,
  suspended,
  modelDisplay,
  onOpenProviders,
  models,
  changeModel,
  node,
  changeNodeType,
  evaluated,
  providerID,
  modelID,
  changeParameter,
  candidateCount = 1,
  changeCandidateCount,
  readiness,
  readinessStatusID,
  generate,
  submitting,
}: ConfigurationFooterProps): React.JSX.Element {
  const { messages } = useLocale();
  const nodeTypes = [
    { value: "text", label: messages.sharedNodeKindText() },
    { value: "image", label: messages.sharedNodeKindImage() },
    { value: "video", label: messages.sharedNodeKindVideo() },
    { value: "audio", label: messages.sharedNodeKindAudio() },
  ];
  const nodeTypeItems = node?.type_locked
    ? nodeTypes.filter((item) => item.value === node.type)
    : nodeTypes;
  const nodeType = node?.type ?? fallbackNodeType;
  const parameters = evaluated?.parameters ?? [];
  const reasoningParam =
    nodeType === "text"
      ? parameters.find((parameter) => parameter.key === "reasoning_effort")
      : undefined;
  const primaryParameters = parameters.filter(
    (parameter) =>
      parameter.placement === "primary" &&
      !(nodeType === "text" && parameter.key === "reasoning_effort"),
  );
  const popoverParameters = parameters.filter(
    (parameter) =>
      parameter.placement !== "primary" &&
      !(nodeType === "text" && parameter.key === "reasoning_effort"),
  );
  const summaryItems = evaluated?.summary_items ?? [];
  const showSummary = nodeType === "image" || nodeType === "video";
  const showSummaryCapsule =
    showSummary && (summaryItems.length > 0 || popoverParameters.length > 0);
  const showAudioSettings = nodeType === "audio" && popoverParameters.length > 0;
  const showPrimaryParameters = nodeType === "audio" || nodeType === "text";
  const showCandidateCount =
    (nodeType === "image" || nodeType === "video" || nodeType === "audio") &&
    Boolean(changeCandidateCount);
  const modelStatus = evaluated?.protected_mode ? "unavailable" : evaluated?.model_status;
  let summaryCapsule: ReactElement | null = null;
  if (showSummaryCapsule) {
    summaryCapsule =
      popoverParameters.length > 0 ? (
        <ConfigurationParameterPopover
          parameters={popoverParameters}
          providerID={providerID}
          modelID={modelID}
          suspended={suspended}
          readOnly={parametersReadOnly}
          onChange={changeParameter}
          trigger={
            <ParametersTrigger
              summaryItems={summaryItems}
              parameters={parameters}
              showSummary={showSummary}
              disabled={parametersReadOnly || suspended}
            />
          }
        />
      ) : (
        <StaticParametersSummary
          summaryItems={summaryItems}
          parameters={parameters}
          showSummary={showSummary}
        />
      );
  }

  return (
    <div
      className="configuration-footer flex min-w-0 shrink-0 flex-nowrap items-center gap-[5px] overflow-visible whitespace-nowrap max-[760px]:gap-1"
      data-testid="configuration-footer"
    >
      <ConfigurationSelect
        suspended={suspended}
        items={nodeTypeItems}
        value={node?.type ?? ""}
        disabled={!node || readOnly}
        onValueChange={(value) => {
          if (typeof value === "string") changeNodeType(value);
        }}
      >
        <SelectTrigger
          shape="pill"
          className="h-[30px] min-h-[30px]! w-auto! max-w-none min-w-0! flex-none! gap-1! overflow-hidden border-0! bg-interactive-rest! px-[10px]! text-xs! whitespace-nowrap hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:px-[7px]! max-[760px]:text-[11px]! [&_span]:overflow-visible [&_span]:text-clip"
          aria-label={messages.panelNodeTypeLabel()}
          title={
            node?.type_locked ? messages.panelNodeTypeLockedTitle() : messages.panelNodeTypeLabel()
          }
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent finalFocus={!suspended}>
          {nodeTypeItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </ConfigurationSelect>

      {nodeType === "text" ? (
        <TextModelEffortControl
          modelPopoverOpen={modelPopoverOpen}
          setModelPopoverOpen={setModelPopoverOpen}
          readOnly={readOnly}
          parametersReadOnly={parametersReadOnly}
          suspended={suspended}
          modelDisplay={modelDisplay}
          modelStatus={modelStatus}
          modelUnavailable={readiness.modelUnavailable}
          modelReason={readiness.modelReason}
          models={models}
          providerID={providerID}
          modelID={modelID}
          changeModel={changeModel}
          reasoningParam={reasoningParam}
          changeParameter={changeParameter}
        />
      ) : (
        <ConfigurationModelPicker
          modelPopoverOpen={modelPopoverOpen}
          setModelPopoverOpen={setModelPopoverOpen}
          readOnly={readOnly}
          suspended={suspended}
          modelDisplay={modelDisplay}
          modelStatus={modelStatus}
          modelUnavailable={readiness.modelUnavailable}
          modelReason={readiness.modelReason}
          onOpenProviders={onOpenProviders}
          models={models}
          providerID={providerID}
          modelID={modelID}
          changeModel={changeModel}
        />
      )}

      {showPrimaryParameters
        ? primaryParameters.map((parameter) => (
            <ParameterControl
              key={`${providerID}:${modelID}:${parameter.key}`}
              layout="footer"
              parameter={parameter}
              providerID={providerID}
              modelID={modelID}
              suspended={suspended}
              readOnly={parametersReadOnly}
              onChange={(value) => changeParameter(parameter.key, value)}
            />
          ))
        : null}

      {summaryCapsule}

      {showAudioSettings ? (
        <ConfigurationParameterPopover
          parameters={popoverParameters}
          providerID={providerID}
          modelID={modelID}
          suspended={suspended}
          readOnly={parametersReadOnly}
          onChange={changeParameter}
          trigger={
            <ParametersTrigger
              summaryItems={[]}
              parameters={parameters}
              showSummary={false}
              disabled={parametersReadOnly || suspended}
            />
          }
        />
      ) : null}

      {showCandidateCount && changeCandidateCount ? (
        <CandidateCountControl
          value={candidateCount}
          disabled={readOnly || suspended}
          suspended={suspended}
          onChange={changeCandidateCount}
        />
      ) : null}

      <GenerateControl
        readiness={readiness}
        readinessStatusID={readinessStatusID}
        submitting={submitting}
        generate={generate}
      />
    </div>
  );
});
