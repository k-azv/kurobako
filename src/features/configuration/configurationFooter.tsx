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
import { type InputMode, type ModelCapabilities, type Node, type NodeDraft } from "@/api/client";
import { ConfigurationSelect, MoreParameters, ParameterControl } from "./ConfigurationControls";
import {
  modelKey,
  type DraftReadiness,
  type FooterParameterPartition,
  type ParameterDiagnostic,
} from "./draftFormHelpers";

const nodeTypes = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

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
  draft?: NodeDraft;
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
  const groups: ModelGroup[] = pinned ? [{ label: "当前使用", items: [pinned] }] : [];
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
  if (modelsLength === 0) return "没有可用的模型";
  if (query.trim()) return `找到 ${visibleLength} 个模型`;
  return `${visibleLength} 个可用模型`;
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
  return (
    <>
      <header className="configuration-model-popover-header">
        <span>选择模型</span>
        <button data-testid="config-manage-providers" type="button" onClick={onManageProviders}>
          <Server size={12} />
          管理服务商
        </button>
      </header>
      <ComboboxSearch ref={searchRef} aria-label="搜索模型" placeholder="搜索模型或服务商" />
      <ComboboxStatus
        className="configuration-model-status"
        data-testid="configuration-model-status"
      >
        {statusText}
      </ComboboxStatus>
      <ComboboxEmpty className="configuration-model-empty">{emptyText}</ComboboxEmpty>
      <ComboboxList className="configuration-model-options">
        {(group: ModelGroup) => (
          <ComboboxGroup
            key={group.label}
            items={group.items}
            className="configuration-model-group"
          >
            <ComboboxGroupLabel className="configuration-model-group-label">
              {group.label}
            </ComboboxGroupLabel>
            <ComboboxCollection>
              {(option: ModelOption) => (
                <ComboboxItem
                  key={option.key}
                  value={option}
                  className={`configuration-model-option${
                    selectedKey === option.key ? " is-active" : ""
                  }`}
                  data-provider-id={option.providerID}
                  data-model-id={option.modelID}
                >
                  <span className="configuration-model-option-name">{option.label}</span>
                  <span className="configuration-model-option-provider">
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
  draft,
  providerID,
  modelID,
  changeModel,
}: ConfigurationModelPickerProps): React.JSX.Element {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const providerHandoff = useRef(false);
  useLayoutEffect(() => {
    if (readOnly || suspended) setModelPopoverOpen(false);
  }, [readOnly, setModelPopoverOpen, suspended]);

  const currentProviderID = providerID ?? draft?.provider_id ?? "";
  const currentModelID = modelID ?? draft?.model_id ?? "";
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
  const emptyText = models.length === 0 ? "还没有可用的模型" : "没有匹配的搜索结果";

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
        className={`configuration-model-trigger${modelUnavailable ? " is-invalid" : ""}`}
        data-testid="configuration-model-trigger"
        data-unavailable={modelUnavailable ? "true" : undefined}
        title={modelReason || undefined}
        aria-label={`模型 ${modelDisplay.name}${
          modelDisplay.provider ? ` · ${modelDisplay.provider}` : ""
        }`}
        type="button"
        disabled={readOnly || suspended}
      >
        <span className="configuration-model-name">{modelDisplay.name}</span>
        {modelDisplay.provider ? (
          <>
            <span className="configuration-model-separator" aria-hidden="true">
              ·
            </span>
            <span className="configuration-model-provider">{modelDisplay.provider}</span>
          </>
        ) : null}
        <ChevronDown className="configuration-model-chevron" size={12} aria-hidden="true" />
      </ComboboxTrigger>
      <ComboboxPopup
        className="configuration-model-popover"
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

export function useViewportWidth(): number {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return viewportWidth;
}

export interface ConfigurationFooterProps {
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
  readiness: DraftReadiness;
  readinessStatusID: string;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
  submitting: boolean;
}

interface GenerateControlProps {
  readiness: DraftReadiness;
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
  const button = (
    <button
      className="configuration-generate"
      type="button"
      aria-label="生成"
      title={readiness.reason || "生成"}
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
    return <span className="configuration-generate-slot">{button}</span>;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        render={<span className="configuration-generate-slot" tabIndex={0} />}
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
  const nodeTypeItems = node?.type_locked
    ? nodeTypes.filter((item) => item.value === node.type)
    : nodeTypes;
  return (
    <div className="configuration-footer">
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
          className="configuration-select configuration-node-type"
          aria-label="节点类型"
          title={node?.type_locked ? "节点类型已锁定" : "节点类型"}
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
        readiness={readiness}
        readinessStatusID={readinessStatusID}
        submitting={submitting}
        generate={generate}
      />
    </div>
  );
});
