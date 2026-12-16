import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { ChevronDown, CircleAlert, Ellipsis, RefreshCw } from "@/components/ui/icons";
import {
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxStatus,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type SelectRootProps,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { parameterGroupLabel, parameterLabel, parameterOptionLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  api,
  formatApiError,
  type InputMode,
  type ModelCapabilities,
  type Parameter,
  type ParameterOption,
} from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import {
  resolveParameterConstraints,
  type FooterParameterGroup,
  type ParameterDiagnostic,
  type ParameterDiagnosticSeverity,
  type ParameterResolution,
} from "./configFormHelpers";

interface OptionList {
  providerID: string;
  options?: ParameterOption[];
  loading: boolean;
  error?: unknown;
  refreshError?: string;
}

const optionStore = createStore<{ readonly lists: ReadonlyMap<string, OptionList> }>(() => ({
  lists: new Map(),
}));
const optionRequests = new Map<string, { providerID: string }>();

const modelCache = new Map<string, ModelCapabilities[]>();
const modelInFlight = new Map<string, Promise<ModelCapabilities[]>>();
const modelKindGenerations = new Map<string, number>();
let modelCacheEpoch = 0;
let modelResetSeq = 0;
let unsubscribeProviderEvents: (() => void) | null = null;

function optionKey(providerID: string, parameterKey: string): string {
  return JSON.stringify([providerID, parameterKey]);
}

function setOptionListEntry(key: string, value: OptionList): void {
  const next = new Map(optionStore.getState().lists);
  next.set(key, value);
  optionStore.setState({ lists: next });
}

function invalidateProviderCaches(providerID?: string): void {
  modelCacheEpoch += 1;
  modelCache.clear();
  modelInFlight.clear();

  for (const [key, request] of optionRequests) {
    if (!providerID || request.providerID === providerID) {
      optionRequests.delete(key);
    }
  }
  const current = optionStore.getState().lists;
  let changed = false;
  const next = new Map<string, OptionList>();
  for (const [key, list] of current) {
    if (!providerID || list.providerID === providerID) {
      changed = true;
    } else {
      next.set(key, list);
    }
  }
  if (changed) optionStore.setState({ lists: next });
}

function ensureProviderSubscription(): void {
  if (unsubscribeProviderEvents) return;
  unsubscribeProviderEvents = subscribeResourceChanges(({ resource, id }) => {
    if (resource !== "provider") return;
    invalidateProviderCaches(id);
  });
}

async function loadOptionList(
  providerID: string,
  parameterKey: string,
  refresh: boolean,
): Promise<void> {
  ensureProviderSubscription();
  const key = optionKey(providerID, parameterKey);
  if (!refresh && optionRequests.has(key)) return;

  const request = { providerID };
  optionRequests.set(key, request);
  const existing = optionStore.getState().lists.get(key);
  setOptionListEntry(key, { providerID, options: existing?.options, loading: true });

  let result: OptionList;
  try {
    const response = await api.generation.listOptions(providerID, parameterKey, refresh);
    result = {
      providerID,
      loading: false,
      options: response.options,
      refreshError: response.refresh_error,
    };
  } catch (error) {
    result = { providerID, loading: false, error };
  }
  if (optionRequests.get(key) !== request) return;
  optionRequests.delete(key);
  setOptionListEntry(key, {
    ...result,
    options: result.options ?? optionStore.getState().lists.get(key)?.options,
  });
}

export function getCachedModels(nodeKind: string): ModelCapabilities[] | undefined {
  return modelCache.get(nodeKind);
}

export function loadModelsCached(
  nodeKind: string,
  forceRefresh = false,
): Promise<ModelCapabilities[]> {
  ensureProviderSubscription();
  if (!forceRefresh) {
    const cached = modelCache.get(nodeKind);
    if (cached) return Promise.resolve(cached);
    const pending = modelInFlight.get(nodeKind);
    if (pending) return pending;
  }
  const epoch = modelCacheEpoch;
  const resetSeq = modelResetSeq;
  const generation = (modelKindGenerations.get(nodeKind) ?? 0) + 1;
  modelKindGenerations.set(nodeKind, generation);
  const request = api.generation.listModels(nodeKind).then(
    (models): Promise<ModelCapabilities[]> | ModelCapabilities[] => {
      if (modelInFlight.get(nodeKind) === request) {
        modelInFlight.delete(nodeKind);
      }
      if (resetSeq !== modelResetSeq) {
        return models;
      }
      if (epoch !== modelCacheEpoch || modelKindGenerations.get(nodeKind) !== generation) {
        const latestPending = modelInFlight.get(nodeKind);
        if (latestPending) return latestPending;
        const latestCached = modelCache.get(nodeKind);
        if (latestCached) return latestCached;
        return loadModelsCached(nodeKind, false);
      }
      modelCache.set(nodeKind, models);
      return models;
    },
    (cause: unknown) => {
      if (modelInFlight.get(nodeKind) === request) {
        modelInFlight.delete(nodeKind);
      }
      throw cause;
    },
  );
  modelInFlight.set(nodeKind, request);
  return request;
}

export function resetConfigurationCaches(): void {
  unsubscribeProviderEvents?.();
  unsubscribeProviderEvents = null;
  modelResetSeq += 1;
  modelCacheEpoch += 1;
  modelCache.clear();
  modelInFlight.clear();
  modelKindGenerations.clear();
  optionRequests.clear();
  optionStore.setState({ lists: new Map() });
}

export function ConfigurationOptionsProvider({ children }: { children: ReactNode }): ReactElement {
  useEffect(() => {
    ensureProviderSubscription();
  }, []);
  return <>{children}</>;
}

function useConfigurationOptions(
  providerID: string,
  parameterKey: string,
): {
  list: OptionList | undefined;
  refresh: () => void;
} {
  const key = optionKey(providerID, parameterKey);
  const list = useStore(optionStore, (state) => state.lists.get(key));
  const needsLoad = !list;
  useEffect(() => {
    if (providerID && needsLoad) void loadOptionList(providerID, parameterKey, false);
  }, [needsLoad, parameterKey, providerID]);
  const refresh = useCallback(() => {
    if (providerID) void loadOptionList(providerID, parameterKey, true);
  }, [parameterKey, providerID]);
  return { list, refresh };
}

export interface ParameterControlProps {
  layout?: "footer" | "row";
  audio?: boolean;
  parameter: Parameter;
  value: string;
  model: ModelCapabilities;
  mode: InputMode;
  params: Record<string, string>;
  parameterState: ParameterDiagnostic;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}

interface MoreParametersProps {
  audio?: boolean;
  groups: FooterParameterGroup[];
  modelName: string;
  model: ModelCapabilities;
  mode: InputMode;
  params: Record<string, string>;
  parameterStates: Record<string, ParameterDiagnostic>;
  moreParametersSeverity: ParameterDiagnosticSeverity;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (key: string, value: string) => void;
}

export const MoreParameters = memo(function MoreParameters({
  audio = false,
  groups,
  modelName,
  model,
  mode,
  params,
  parameterStates,
  moreParametersSeverity,
  providerID,
  modelID,
  suspended,
  readOnly,
  onChange,
}: MoreParametersProps): ReactElement | null {
  const { messages } = useLocale();
  if (!groups.length) return null;
  const showGroupTitles = groups.length > 1;

  return (
    <Popover>
      <PopoverTrigger
        className={cn(
          "configuration-more-trigger grid h-[30px] w-[35px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-interactive-rest p-0 text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest data-[param-state=invalid]:text-status-failed data-[param-state=invalid]:ring-1 data-[param-state=invalid]:ring-inset data-[param-state=invalid]:ring-status-failed-border data-[param-state=warning]:bg-status-warning-soft data-[param-state=warning]:text-status-warning",
          audio && "ml-auto",
        )}
        data-testid="configuration-more-trigger"
        data-param-state={moreParametersSeverity !== "none" ? moreParametersSeverity : undefined}
        type="button"
        aria-label={messages.panelMoreParameters()}
        title={messages.panelMoreParameters()}
        disabled={readOnly}
      >
        <Ellipsis size={15} />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-more-popover w-[min(288px,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-lg! border! border-rim-focused! bg-panel! px-3.5! py-3! shadow-floating-composer!"
        data-testid="configuration-more-popover"
        align="end"
        sideOffset={8}
      >
        <header className="mb-2.5 flex items-center justify-between gap-3 text-xs font-semibold text-ink-primary">
          <span>{messages.panelMoreParameters()}</span>
          <small className="max-w-[55%] truncate font-mono text-[11px] font-medium text-ink-muted">
            {modelName}
          </small>
        </header>
        <div>
          {groups.map((group) => (
            <div
              key={parameterGroupLabel(group.key)}
              className="configuration-more-group flex flex-col gap-2 [&+&]:mt-3 [&+&]:border-t [&+&]:border-border-subtle [&+&]:pt-2.5"
              data-testid="configuration-more-group"
            >
              {showGroupTitles ? (
                <div
                  className="configuration-more-group-title text-[11px] font-semibold tracking-[0.02em] text-ink-muted"
                  data-testid="configuration-more-group-title"
                >
                  {parameterGroupLabel(group.key)}
                </div>
              ) : null}
              {group.parameters.map((parameter) =>
                parameter.kind === "toggle" ? (
                  <MoreParameterSwitch
                    key={parameter.key}
                    parameter={parameter}
                    value={params[parameter.key] ?? parameter.default}
                    model={model}
                    mode={mode}
                    params={params}
                    parameterState={parameterStates[parameter.key] ?? { severity: "none" }}
                    readOnly={readOnly}
                    onChange={(value) => onChange(parameter.key, value)}
                  />
                ) : (
                  <div
                    key={parameter.key}
                    className="configuration-more-row group flex min-h-[30px] min-w-0 items-center justify-between gap-3"
                    data-parameter-key={parameter.key}
                  >
                    <span
                      className="configuration-more-label inline-flex min-w-0 items-center gap-[5px] truncate text-xs text-ink-secondary"
                      data-testid={`configuration-more-label-${parameter.key}`}
                      title={parameterLabel(parameter.key)}
                    >
                      {parameterLabel(parameter.key)}
                    </span>
                    <ParameterControl
                      layout="row"
                      parameter={parameter}
                      value={params[parameter.key] ?? parameter.default}
                      model={model}
                      mode={mode}
                      params={params}
                      parameterState={parameterStates[parameter.key] ?? { severity: "none" }}
                      providerID={providerID}
                      modelID={modelID}
                      suspended={suspended}
                      readOnly={readOnly}
                      onChange={(value) => onChange(parameter.key, value)}
                    />
                  </div>
                ),
              )}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
});

interface MoreParameterSwitchProps {
  parameter: Parameter;
  value: string;
  model: ModelCapabilities;
  mode: InputMode;
  params: Record<string, string>;
  parameterState: ParameterDiagnostic;
  readOnly: boolean;
  onChange: (value: string) => void;
}

function MoreParameterSwitch({
  parameter,
  value,
  model,
  mode,
  params,
  parameterState,
  readOnly,
  onChange,
}: MoreParameterSwitchProps): ReactElement {
  const id = useId();
  const resolution = resolveParameterConstraints(model, mode, parameter, params);
  const { disabled, title, toggle } = resolveToggleAction({
    resolution,
    parameterState,
    parameter,
    value,
    readOnly,
    onChange,
  });
  const state = parameterState.severity !== "none" ? parameterState.severity : undefined;
  return (
    <div
      className="configuration-more-row group flex min-h-[30px] min-w-0 items-center justify-between gap-3"
      data-parameter-key={parameter.key}
      data-param-state={state}
    >
      <label
        className="configuration-more-label inline-flex min-w-0 items-center gap-[5px] truncate text-xs text-ink-secondary"
        htmlFor={id}
        title={parameterLabel(parameter.key)}
      >
        {parameterLabel(parameter.key)}
        {state ? (
          <CircleAlert
            size={11}
            aria-hidden="true"
            className={cn(
              "flex-none",
              state === "warning" ? "text-status-warning" : "text-status-failed",
            )}
          />
        ) : null}
      </label>
      <Switch
        id={id}
        aria-label={parameterLabel(parameter.key)}
        checked={value === "true"}
        disabled={disabled}
        title={title}
        data-param-state={state}
        onCheckedChange={toggle}
      />
    </div>
  );
}

export const ParameterControl = memo(function ParameterControl({
  layout = "footer",
  audio = false,
  parameter,
  value,
  model,
  mode,
  params,
  parameterState,
  providerID,
  suspended,
  readOnly,
  onChange,
}: ParameterControlProps): ReactElement {
  useLocale();
  const resolution = resolveParameterConstraints(model, mode, parameter, params);
  const diagnostic = parameterState;
  const state = diagnostic.severity !== "none" ? diagnostic.severity : undefined;
  const stateClass = state ? ` is-${state}` : "";
  const title = diagnostic.message || resolution.hint || parameterLabel(parameter.key);

  if (parameter.kind === "dynamic_option") {
    return (
      <DynamicOptionControl
        layout={layout}
        audio={audio}
        parameter={parameter}
        value={value}
        providerID={providerID}
        suspended={suspended}
        readOnly={readOnly}
        onChange={onChange}
      />
    );
  }

  const options = resolution.options.map((option) => ({
    ...option,
    label: parameterOptionLabel(parameter, option),
  }));

  if (parameter.kind === "toggle") {
    const selected =
      options.find((option) => option.value === value) ??
      parameter.options.find((option) => option.value === value) ??
      options[0] ??
      parameter.options[0];
    const {
      disabled: toggleDisabled,
      title: toggleTitle,
      toggle,
    } = resolveToggleAction({
      resolution,
      parameterState: diagnostic,
      parameter,
      value,
      readOnly,
      onChange,
    });
    return (
      <button
        className={cn(
          "configuration-toggle inline-flex h-[30px] min-h-[30px] w-auto min-w-[38px] max-w-[160px] flex-[0_1_auto] cursor-pointer items-center justify-center gap-1 overflow-hidden rounded-pill border-0 bg-interactive-rest px-[9px] text-xs whitespace-nowrap text-ink-secondary hover:not-disabled:bg-interactive-hover hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-55 [&>span]:truncate [&>svg]:flex-none",
          stateClass,
          state === "invalid" && "text-status-failed ring-1 ring-inset ring-status-failed-border",
          state === "warning" &&
            "bg-status-warning-soft text-status-warning ring-1 ring-inset ring-status-warning-border",
        )}
        data-param-state={state}
        type="button"
        aria-label={parameterLabel(parameter.key)}
        aria-pressed={value === "true"}
        title={toggleTitle}
        disabled={toggleDisabled}
        onClick={toggle}
      >
        <span>{`${parameterLabel(parameter.key)} · ${selected?.label ?? value}`}</span>
        {state ? <CircleAlert size={11} aria-hidden="true" /> : null}
      </button>
    );
  }

  const selectedValue = value || parameter.default;
  const selectedInOptions = options.some((option) => option.value === selectedValue);
  const savedOption = parameter.options.find((option) => option.value === selectedValue);
  const renderedOptions =
    !selectedInOptions && selectedValue
      ? [
          ...options,
          {
            value: selectedValue,
            label: parameterOptionLabel(
              parameter,
              savedOption ?? {
                value: selectedValue,
                label: selectedValue,
              },
            ),
          },
        ]
      : options;
  return (
    <ConfigurationSelect
      suspended={suspended}
      items={renderedOptions.map((option) => ({
        value: option.value,
        label: option.label,
      }))}
      value={selectedValue}
      disabled={resolution.disabled || readOnly || !renderedOptions.length}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string") onChange(nextValue);
      }}
    >
      <SelectTrigger
        className={cn(
          "configuration-parameter overflow-hidden text-xs! disabled:cursor-not-allowed disabled:opacity-45 [&>span]:min-w-0 [&>span]:truncate [&>svg]:flex-none [&>svg]:opacity-85",
          layout === "row"
            ? "h-7 min-h-7! w-auto! min-w-[112px] max-w-[60%] flex-none! justify-between! gap-2! rounded-sm! border! border-border-subtle! px-2.5! tabular-nums text-ink-primary!"
            : "h-[30px] min-h-[30px]! w-auto! min-w-[38px] max-w-[160px] flex-[0_1_auto] gap-[3px]! border-0! px-2! max-[760px]:px-[7px]! max-[760px]:text-[11px]!",
          stateClass,
          state === "invalid" && "text-status-failed! ring-1 ring-inset ring-status-failed-border",
          state === "warning"
            ? "bg-status-warning-soft! text-status-warning! ring-1 ring-inset ring-status-warning-border"
            : "bg-interactive-rest! hover:not-disabled:bg-interactive-hover!",
        )}
        data-param-state={state}
        aria-label={parameterLabel(parameter.key)}
        title={title}
      >
        <SelectValue />
        {state ? <CircleAlert size={11} aria-hidden="true" /> : null}
      </SelectTrigger>
      <SelectContent finalFocus={!suspended}>
        {renderedOptions.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </ConfigurationSelect>
  );
});

interface DynamicOptionControlProps {
  layout?: "footer" | "row";
  audio?: boolean;
  parameter: Parameter;
  value: string;
  providerID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}

interface DynamicOptionPopupProps {
  parameter: Parameter;
  value: string;
  searchRef: RefObject<HTMLInputElement | null>;
  loading: boolean;
  providerAvailable: boolean;
  statusText: string;
  error: string;
  refreshError: string | undefined;
  readOnly: boolean;
  onRefresh: () => void;
}

function DynamicOptionPopup({
  parameter,
  value,
  searchRef,
  loading,
  providerAvailable,
  statusText,
  error,
  refreshError,
  readOnly,
  onRefresh,
}: DynamicOptionPopupProps): ReactElement {
  const { messages } = useLocale();
  return (
    <>
      <ComboboxSearch
        ref={searchRef}
        aria-label={
          parameter.key === "voice_id"
            ? messages.panelSearchVoicesAriaLabel()
            : messages.panelSearchParameterAriaLabel(parameterLabel(parameter.key))
        }
        placeholder={messages.panelSearchPlaceholder()}
        disabled={readOnly}
      >
        <button
          data-testid="refresh-options-button"
          type="button"
          aria-label={messages.panelRefreshParameterAriaLabel(parameterLabel(parameter.key))}
          title={messages.panelRefreshTitle()}
          disabled={loading || readOnly || !providerAvailable}
          onClick={onRefresh}
        >
          <RefreshCw
            className={loading ? "spin" : ""}
            size={12}
            trigger={loading ? "none" : "auto"}
          />
        </button>
      </ComboboxSearch>
      <ComboboxStatus className="configuration-dynamic-status">{statusText}</ComboboxStatus>
      <ComboboxList className="configuration-dynamic-options [&_small]:flex-none [&_small]:font-mono [&_small]:text-xs [&_small]:text-ink-muted [&_span]:min-w-0 [&_span]:truncate">
        {(option: ParameterOption) => (
          <ComboboxItem
            key={option.value}
            value={option}
            className={option.value === value ? "is-active" : ""}
            disabled={readOnly}
          >
            <span>{option.label}</span>
            <small>{option.value}</small>
          </ComboboxItem>
        )}
      </ComboboxList>
      <ComboboxEmpty className="configuration-dynamic-empty">
        {loading ? null : messages.panelNoMatchingOptions()}
      </ComboboxEmpty>
      {error ? (
        <p className="mt-[7px] mx-1 mb-0.5 text-[13px] leading-[1.45] text-status-failed">
          {error}
        </p>
      ) : null}
      {refreshError ? (
        <p
          className="configuration-option-note mt-[7px] mx-1 mb-0.5 text-[13px] leading-[1.45] text-ink-muted"
          data-testid="configuration-option-note"
        >
          {messages.panelVoiceRefreshFallback()}
        </p>
      ) : null}
    </>
  );
}

function dynamicOptionStatusText(
  loading: boolean,
  refreshPhase: "idle" | "loading" | "done",
  count: number,
  label: string,
  query: string,
): string {
  const messages = activeMessages();
  if (loading) return messages.panelLoading();
  if (refreshPhase === "done") return messages.panelDynamicOptionsRefreshed(count, label);
  if (query.trim()) return messages.panelDynamicOptionsMatched(count, label);
  return messages.panelDynamicOptionsAvailable(count, label);
}

function DynamicOptionControl({
  layout = "footer",
  audio = false,
  parameter,
  value,
  providerID,
  suspended,
  readOnly,
  onChange,
}: DynamicOptionControlProps) {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [refreshPhase, setRefreshPhase] = useState<"idle" | "loading" | "done">("idle");
  const searchRef = useRef<HTMLInputElement>(null);
  const { list, refresh } = useConfigurationOptions(providerID, parameter.key);
  const rawOptions = list?.options?.length ? list.options : parameter.options;
  const options = rawOptions.map((option) => ({
    ...option,
    label: parameterOptionLabel(parameter, option),
  }));
  const loading = Boolean(providerID) && (list?.loading ?? true);
  const error = list?.error ? formatConfigurationError(list.error) : "";
  useLayoutEffect(() => {
    if (suspended || readOnly) setOpen(false);
  }, [readOnly, suspended]);
  useEffect(() => {
    if (refreshPhase === "loading" && !loading) setRefreshPhase("done");
  }, [loading, refreshPhase]);

  const selected = options.find((option) => option.value === value);
  const label =
    loading && !list?.options
      ? messages.panelLoading()
      : (selected?.label ?? (value || parameterLabel(parameter.key)));
  const normalizedQuery = search.trim().toLocaleLowerCase();
  const filtered = options.filter((option) =>
    `${option.label} ${option.value}`.toLocaleLowerCase().includes(normalizedQuery),
  );
  const statusText = dynamicOptionStatusText(
    loading,
    refreshPhase,
    filtered.length,
    parameterLabel(parameter.key),
    search,
  );

  return (
    <ComboboxRoot<ParameterOption>
      items={filtered}
      filter={null}
      value={selected ?? null}
      onValueChange={(option) => {
        if (!option) return;
        onChange(option.value);
        setOpen(false);
      }}
      isItemEqualToValue={(left, right) => left.value === right.value}
      itemToStringLabel={(option) => option.label ?? option.value}
      inputValue={search}
      onInputValueChange={(nextSearch) => {
        setSearch(nextSearch);
        if (refreshPhase === "done") setRefreshPhase("idle");
      }}
      open={suspended ? false : open}
      onOpenChange={(nextOpen) => {
        if (suspended) {
          setOpen(false);
          return;
        }
        if (nextOpen) {
          setSearch("");
          setRefreshPhase("idle");
        }
        setOpen(nextOpen);
      }}
    >
      <ComboboxTrigger
        className={cn(
          "configuration-dynamic-trigger inline-flex! overflow-hidden bg-interactive-rest! text-xs! hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest! [&>span]:min-w-0 [&>span]:flex-1 [&>span]:truncate [&>svg]:flex-none [&>svg]:text-ink-muted",
          layout === "row"
            ? "h-7 min-h-7! w-auto! min-w-[112px] max-w-[60%] flex-none! justify-between! gap-2! rounded-sm! border! border-border-subtle! px-2.5! tabular-nums text-ink-primary!"
            : "h-[30px] min-h-[30px]! min-w-[38px] max-w-[112px] flex-[0_1_auto] gap-1! rounded-pill! border-0! px-[9px]! text-ink-secondary! hover:text-ink-primary!",
          layout === "footer" && audio && "w-[112px]",
        )}
        data-testid={`configuration-dynamic-${parameter.key}`}
        type="button"
        aria-label={`${parameterLabel(parameter.key)} ${label}`}
        title={parameterLabel(parameter.key)}
        disabled={readOnly || suspended}
      >
        <span data-dynamic-value={value}>{label}</span>
        <ChevronDown size={11} aria-hidden="true" />
      </ComboboxTrigger>
      <ComboboxPopup
        className="configuration-dynamic-popover w-[min(318px,calc(100vw-24px))] p-[9px]!"
        data-testid="dynamic-option-popover"
        align="start"
        sideOffset={8}
        initialFocus={searchRef}
        finalFocus={() => !readOnly && !suspended}
      >
        <DynamicOptionPopup
          parameter={parameter}
          value={value}
          searchRef={searchRef}
          loading={loading}
          providerAvailable={Boolean(providerID)}
          statusText={statusText}
          error={error}
          refreshError={list?.refreshError}
          readOnly={readOnly}
          onRefresh={() => {
            setRefreshPhase("loading");
            refresh();
          }}
        />
      </ComboboxPopup>
    </ComboboxRoot>
  );
}

export type ConfigurationSelectProps = SelectRootProps<string> & {
  suspended: boolean;
};

export function ConfigurationSelect({
  suspended,
  open,
  onOpenChange,
  children,
  ...props
}: ConfigurationSelectProps): ReactElement {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  useLayoutEffect(() => {
    if (suspended) setUncontrolledOpen(false);
  }, [suspended]);

  return (
    <Select
      {...props}
      open={suspended ? false : (open ?? uncontrolledOpen)}
      onOpenChange={(nextOpen, details) => {
        if (suspended) {
          setUncontrolledOpen(false);
          return;
        }
        if (open === undefined) setUncontrolledOpen(nextOpen);
        onOpenChange?.(nextOpen, details);
      }}
    >
      {children}
    </Select>
  );
}

export function formatConfigurationError(error: unknown): string {
  return formatApiError(error, "configuration");
}

interface ToggleActionInput {
  resolution: ParameterResolution;
  parameterState: ParameterDiagnostic;
  parameter: Parameter;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
}

function resolveToggleAction({
  resolution,
  parameterState,
  parameter,
  value,
  readOnly,
  onChange,
}: ToggleActionInput) {
  const next = resolution.options.find((option) => option.value !== value);
  return {
    disabled: resolution.disabled || readOnly || !next,
    title: parameterState.message || resolution.hint || parameterLabel(parameter.key),
    toggle: () => {
      if (next) onChange(next.value);
    },
  };
}
