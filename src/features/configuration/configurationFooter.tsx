import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { ArrowUp, ChevronDown, LoaderCircle, Server } from "@/components/ui/icons";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type InputMode, type ModelCapabilities, type Node, type NodeConfig } from "@/api/client";
import { ConfigurationSelect, MoreParameters, ParameterControl } from "./ConfigurationControls";
import {
  modelKey,
  type ConfigReadiness,
  type FooterParameterPartition,
  type ParameterDiagnostic,
} from "./configFormHelpers";

const NONE_PARAMETER_DIAGNOSTIC: ParameterDiagnostic = { severity: "none" };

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
  modelUnavailable: boolean;
  modelReason: string;
  onOpenProviders: () => void;
  models: ModelCapabilities[];
  config?: NodeConfig;
  providerID?: string;
  modelID?: string;
  changeModel: (providerID: string, modelID: string) => void;
}

function modelMatches(option: ModelOption, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return (
    !normalizedQuery ||
    `${option.label} ${option.providerName}`.toLocaleLowerCase().includes(normalizedQuery)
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
    // 当前模型置顶后必须从原服务商分组移除，否则同一 listbox 内会出现重复选项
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
          className="inline-flex h-[25px] cursor-pointer items-center gap-1 rounded-pill border-0 bg-interactive-rest px-2 text-xs text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary"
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
  modelUnavailable,
  modelReason,
  onOpenProviders,
  models,
  config,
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

  const currentProviderID = providerID ?? config?.provider_id ?? "";
  const currentModelID = modelID ?? config?.model_id ?? "";
  const options = useMemo(
    () =>
      models.map((model) => ({
        key: modelKey(model),
        label: model.label,
        providerID: model.provider_id,
        providerName: model.provider_name,
        modelID: model.id,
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
        className={cn(
          "configuration-model-trigger inline-flex! h-[30px] min-h-[30px]! min-w-[140px] max-w-none flex-[0_1_auto] cursor-pointer items-center! justify-start! gap-[3px]! overflow-hidden rounded-pill! border-0! bg-interactive-rest! px-2! text-left text-xs! text-ink-primary! hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest!",
          modelUnavailable &&
            "is-invalid text-status-failed! ring-1 ring-inset ring-status-failed-border",
        )}
        data-testid="configuration-model-trigger"
        data-unavailable={modelUnavailable ? "true" : undefined}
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
                modelUnavailable ? "text-status-failed opacity-80" : "text-ink-muted",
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

export function useViewportSize(): { width: number; height: number } {
  const [size, setSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useEffect(() => {
    const handleResize = () => {
      setSize((current) =>
        current.width === window.innerWidth && current.height === window.innerHeight
          ? current
          : { width: window.innerWidth, height: window.innerHeight },
      );
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return size;
}

export interface ConfigurationFooterProps {
  audio?: boolean;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  readOnly: boolean;
  parametersReadOnly?: boolean;
  suspended: boolean;
  modelDisplay: { name: string; provider: string };
  onOpenProviders: () => void;
  models: ModelCapabilities[];
  changeModel: (providerID: string, modelID: string) => void;
  node: Node | undefined;
  changeNodeType: (kind: string) => void;
  footerParameters: FooterParameterPartition;
  providerID: string;
  modelID: string;
  params: Record<string, string>;
  model: ModelCapabilities | undefined;
  mode: InputMode | undefined;
  parameterStates: Record<string, ParameterDiagnostic>;
  readiness: ConfigReadiness;
  readinessStatusID: string;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
  submitting: boolean;
}

interface GenerateControlProps {
  flushLeft?: boolean;
  readiness: ConfigReadiness;
  readinessStatusID: string;
  submitting: boolean;
  generate: () => Promise<void>;
}

function GenerateControl({
  flushLeft = false,
  readiness,
  readinessStatusID,
  submitting,
  generate,
}: GenerateControlProps): React.JSX.Element {
  const { messages } = useLocale();
  const slotClass = cn(
    "configuration-generate-slot grid size-[34px] flex-none place-items-center rounded-full outline-none",
    flushLeft ? "ml-0" : "ml-auto",
  );
  const button = (
    <button
      className="grid size-[34px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-canvas transition-[background-color,scale] duration-160 ease-optical enabled:hover:bg-accent-hover enabled:hover:scale-[1.03] disabled:cursor-not-allowed disabled:bg-ink-primary/52 disabled:opacity-55 data-[generate-state=busy]:cursor-progress data-[generate-state=busy]:bg-ink-primary/50 data-[generate-state=busy]:text-canvas data-[generate-state=busy]:opacity-100 data-[generate-state=incomplete]:bg-ink-primary/14 data-[generate-state=incomplete]:text-ink-muted data-[generate-state=incomplete]:opacity-100 data-[generate-state=incomplete]:ring-1 data-[generate-state=incomplete]:ring-inset data-[generate-state=incomplete]:ring-border-subtle data-[generate-state=invalid]:bg-ink-primary/14 data-[generate-state=invalid]:text-ink-muted data-[generate-state=invalid]:opacity-100 data-[generate-state=invalid]:ring-1 data-[generate-state=invalid]:ring-inset data-[generate-state=invalid]:ring-border-strong"
      data-testid="configuration-generate"
      type="button"
      aria-label={messages.panelGenerateAction()}
      title={readiness.reason || messages.panelGenerateAction()}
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
  if (!(readiness.disabled && readiness.reason)) {
    return (
      <span className={slotClass} data-testid="configuration-generate-slot">
        {button}
      </span>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        render={
          <span className={slotClass} data-testid="configuration-generate-slot" tabIndex={0} />
        }
      >
        {button}
      </TooltipTrigger>
      <TooltipContent side="top" align="center">
        {readiness.reason}
      </TooltipContent>
    </Tooltip>
  );
}

export const ConfigurationFooter = memo(function ConfigurationFooter({
  audio = false,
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
  footerParameters,
  providerID,
  modelID,
  params,
  model,
  mode,
  parameterStates,
  readiness,
  readinessStatusID,
  changeParameter,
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
  const hasMore = Boolean(model && mode && footerParameters.moreGroups.length > 0);
  return (
    <div
      className="configuration-footer flex min-w-0 flex-nowrap items-center gap-[5px] overflow-visible whitespace-nowrap max-[760px]:gap-1"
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
          className="h-[30px] min-h-[30px]! w-auto! max-w-none min-w-0! flex-none! gap-1! overflow-hidden border-0! bg-interactive-rest! px-[9px]! text-xs! whitespace-nowrap hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:px-[7px]! max-[760px]:text-[11px]! [&_span]:overflow-visible [&_span]:text-clip"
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

      <ConfigurationModelPicker
        modelPopoverOpen={modelPopoverOpen}
        setModelPopoverOpen={setModelPopoverOpen}
        readOnly={readOnly}
        suspended={suspended}
        modelDisplay={modelDisplay}
        modelUnavailable={readiness.modelUnavailable}
        modelReason={readiness.modelReason}
        onOpenProviders={onOpenProviders}
        models={models}
        providerID={providerID}
        modelID={modelID}
        changeModel={changeModel}
      />

      {model && mode
        ? footerParameters.inlineParams.map((parameter) => (
            <ParameterControl
              key={`${providerID}:${modelID}:${parameter.key}`}
              layout="footer"
              audio={audio}
              parameter={parameter}
              value={params[parameter.key] ?? parameter.default}
              model={model}
              mode={mode}
              params={params}
              parameterState={parameterStates[parameter.key] ?? NONE_PARAMETER_DIAGNOSTIC}
              providerID={providerID}
              modelID={modelID}
              suspended={suspended}
              readOnly={parametersReadOnly}
              onChange={(value) => changeParameter(parameter.key, value)}
            />
          ))
        : null}

      {model && mode ? (
        <MoreParameters
          audio={audio}
          groups={footerParameters.moreGroups}
          modelName={modelDisplay.name}
          model={model}
          mode={mode}
          params={params}
          parameterStates={parameterStates}
          moreParametersSeverity={readiness.moreParametersSeverity}
          providerID={providerID}
          modelID={modelID}
          suspended={suspended}
          readOnly={parametersReadOnly}
          onChange={changeParameter}
        />
      ) : null}

      <GenerateControl
        flushLeft={audio && hasMore}
        readiness={readiness}
        readinessStatusID={readinessStatusID}
        submitting={submitting}
        generate={generate}
      />
    </div>
  );
});
