import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, CircleAlert, Lock, RefreshCw } from "@/components/ui/icons";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  constraintMessage,
  lockSourceLabel,
  parameterGroupLabel,
  parameterLabel,
  parameterOptionLabel,
} from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { renderValidationIssue } from "@/lib/validationMessages";
import {
  api,
  formatApiError,
  type EvaluatedParam,
  type EvaluatedParamOption,
  type ParamOption,
} from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";

export function formatConfigurationError(error: unknown): string {
  return formatApiError(error, "configuration");
}

function parameterText(parameter: EvaluatedParam): string {
  return parameterLabel(parameter.key, parameter.fallback_label, parameter.label);
}

function parameterState(parameter: EvaluatedParam): "invalid" | "warning" | undefined {
  if (parameter.severity === "invalid") return "invalid";
  if (parameter.severity === "warning") return "warning";
  return undefined;
}

function parameterReasonText(parameter: EvaluatedParam): string {
  const messages = activeMessages();
  const label = parameterText(parameter);
  if (parameter.locked) {
    const source = lockSourceLabel(
      parameter.lock_source_code,
      parameter.lock_source_fallback_label,
    );
    return source ? messages.panelParamLockedTooltip(source) : label;
  }
  if (parameter.issues?.length) {
    return renderValidationIssue(parameter.issues[0]!);
  }
  if (parameter.disabled && parameter.disabled_reason_code) {
    return constraintMessage(parameter.disabled_reason_code, parameter.disabled_reason_params);
  }
  return label;
}

function evaluatedOptions(parameter: EvaluatedParam): EvaluatedParamOption[] {
  const options = [...parameter.options];
  const value = parameter.effective_value;
  if (value && !options.some((option) => option.value === value)) {
    options.push({
      value,
      label: parameterOptionLabel(parameter, { value }),
      disabled: false,
    });
  }
  return options;
}

export interface ParameterControlProps {
  id?: string;
  layout?: "footer" | "row";
  parameter: EvaluatedParam;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}

export const ParameterControl = memo(function ParameterControl({
  id,
  layout = "row",
  parameter,
  providerID,
  modelID,
  suspended,
  readOnly,
  onChange,
}: ParameterControlProps): ReactElement {
  useLocale();
  if (parameter.kind === "searchable_select") {
    return (
      <SearchableSelectControl
        id={id}
        layout={layout}
        parameter={parameter}
        providerID={providerID}
        modelID={modelID}
        suspended={suspended}
        readOnly={readOnly}
        onChange={onChange}
      />
    );
  }
  if (parameter.kind === "toggle") {
    return (
      <ToggleParameterControl
        id={id}
        layout={layout}
        parameter={parameter}
        readOnly={readOnly}
        onChange={onChange}
      />
    );
  }
  return (
    <SelectParameterControl
      id={id}
      layout={layout}
      parameter={parameter}
      suspended={suspended}
      readOnly={readOnly}
      onChange={onChange}
    />
  );
});

interface SelectParameterControlProps {
  id?: string;
  layout: "footer" | "row";
  parameter: EvaluatedParam;
  suspended: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}

function SelectParameterControl({
  id,
  layout,
  parameter,
  suspended,
  readOnly,
  onChange,
}: SelectParameterControlProps): ReactElement {
  useLocale();
  const label = parameterText(parameter);
  const state = parameterState(parameter);
  const stateClass = state ? ` is-${state}` : "";
  const title = parameterReasonText(parameter);
  const disabled = parameter.disabled || parameter.locked || readOnly;
  const items = evaluatedOptions(parameter).map((option) => ({
    value: option.value,
    label: parameterOptionLabel(parameter, option),
    disabled: option.disabled,
    title: option.disabled
      ? constraintMessage(option.disabled_reason_code, option.disabled_reason_params)
      : undefined,
  }));
  const value = parameter.effective_value || parameter.default_value;
  return (
    <ConfigurationSelect
      suspended={suspended}
      items={items}
      value={value}
      disabled={disabled || items.length === 0}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string") onChange(nextValue);
      }}
    >
      <SelectTrigger
        id={id}
        shape={layout === "row" ? "rect" : "pill"}
        className={cn(
          "configuration-parameter overflow-hidden text-xs! disabled:cursor-not-allowed disabled:opacity-45 [&>span]:min-w-0 [&>span]:truncate [&>svg]:flex-none [&>svg]:opacity-85",
          layout === "row"
            ? "h-7 min-h-7! w-auto! min-w-[112px] max-w-[60%] flex-none! justify-between! gap-2! border! border-border-subtle! px-2.5! tabular-nums text-ink-primary!"
            : "h-[30px] min-h-[30px]! w-auto! min-w-[38px] max-w-[160px] flex-[0_1_auto] gap-[3px]! border-0! px-[10px]! max-[760px]:px-[7px]! max-[760px]:text-[11px]!",
          stateClass,
          state === "invalid" && "border! border-status-failed-border! text-status-failed!",
          state === "warning"
            ? "border! border-status-warning-border! bg-status-warning-soft! text-status-warning!"
            : "bg-interactive-rest! hover:not-disabled:bg-interactive-hover!",
        )}
        data-param-state={state}
        data-testid={`configuration-parameter-${parameter.key}`}
        aria-label={label}
        title={title}
      >
        <SelectValue />
        {parameter.locked ? <Lock size={11} aria-hidden="true" /> : null}
        {state ? <CircleAlert size={11} aria-hidden="true" /> : null}
      </SelectTrigger>
      <SelectContent finalFocus={!suspended}>
        {items.map((item) => {
          const selectItem = (
            <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
              {item.label}
            </SelectItem>
          );
          if (item.disabled && item.title) {
            return (
              <Tooltip key={item.value}>
                <TooltipTrigger delay={0} render={selectItem} />
                <TooltipContent side="right" align="center">
                  {item.title}
                </TooltipContent>
              </Tooltip>
            );
          }
          return selectItem;
        })}
      </SelectContent>
    </ConfigurationSelect>
  );
}

interface ToggleParameterControlProps {
  id?: string;
  layout: "footer" | "row";
  parameter: EvaluatedParam;
  readOnly: boolean;
  onChange: (value: string) => void;
}

function ToggleParameterControl({
  id,
  layout,
  parameter,
  readOnly,
  onChange,
}: ToggleParameterControlProps): ReactElement {
  useLocale();
  const fallbackId = useId();
  const controlID = id ?? fallbackId;
  const label = parameterText(parameter);
  const state = parameterState(parameter);
  const title = parameterReasonText(parameter);
  const disabled = parameter.disabled || parameter.locked || readOnly;
  const checked = parameter.effective_value === "true";
  if (layout === "row") {
    return (
      <Switch
        id={controlID}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        title={title}
        data-param-state={state}
        data-testid={`configuration-toggle-${parameter.key}`}
        onCheckedChange={(next) => onChange(next ? "true" : "false")}
      />
    );
  }
  return (
    <button
      className={cn(
        "configuration-toggle inline-flex h-[30px] min-h-[30px] w-auto min-w-[38px] max-w-[160px] flex-[0_1_auto] cursor-pointer items-center justify-center gap-1 overflow-hidden rounded-pill border-0 px-[10px] text-xs whitespace-nowrap transition-colors duration-150 ease-optical disabled:cursor-not-allowed disabled:opacity-55 [&>span]:truncate [&>svg]:flex-none",
        checked
          ? "border border-border-strong bg-interactive-active font-medium text-ink-primary hover:not-disabled:bg-interactive-strong"
          : "bg-interactive-rest text-ink-secondary hover:not-disabled:bg-interactive-hover hover:not-disabled:text-ink-primary",
        state === "invalid" && "border border-status-failed-border text-status-failed",
        state === "warning" &&
          "border border-status-warning-border bg-status-warning-soft text-status-warning",
      )}
      data-param-state={state}
      type="button"
      aria-label={label}
      aria-pressed={checked}
      title={title}
      disabled={disabled}
      onClick={() => onChange(checked ? "false" : "true")}
    >
      <span>{label}</span>
      {state ? <CircleAlert size={11} aria-hidden="true" /> : null}
    </button>
  );
}

interface SearchableSelectControlProps {
  id?: string;
  layout: "footer" | "row";
  parameter: EvaluatedParam;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
}

interface SearchableOption {
  value: string;
  label: string;
  fallbackLabel?: string;
  disabled: boolean;
}

function useDynamicOptions(providerID: string, modelID: string, parameter: EvaluatedParam) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.providers.options(providerID, modelID, parameter.key);
  const enabled = parameter.dynamic_options && Boolean(providerID && modelID);
  const query = useQuery({
    queryKey,
    queryFn: () =>
      fetchWithTopicFreshness("providers", () =>
        api.generation.listOptions(providerID, modelID, parameter.key, false),
      ),
    enabled,
  });
  const [refreshPhase, setRefreshPhase] = useState<"idle" | "loading" | "done">("idle");
  const [refreshFailure, setRefreshFailure] = useState("");
  const epoch = useRef(0);
  const refreshInFlightRef = useRef(false);
  useEffect(() => {
    epoch.current += 1;
    refreshInFlightRef.current = false;
    setRefreshPhase("idle");
    setRefreshFailure("");
  }, [providerID, modelID, parameter.key]);
  useEffect(
    () => () => {
      epoch.current += 1;
      refreshInFlightRef.current = false;
    },
    [],
  );
  const refresh = useCallback(() => {
    if (!enabled || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const current = ++epoch.current;
    setRefreshPhase("loading");
    setRefreshFailure("");
    void api.generation
      .listOptions(providerID, modelID, parameter.key, true)
      .then((fresh) => {
        if (epoch.current !== current) return;
        refreshInFlightRef.current = false;
        queryClient.setQueryData(queryKey, fresh);
        setRefreshPhase("done");
      })
      .catch((cause) => {
        if (epoch.current !== current) return;
        refreshInFlightRef.current = false;
        setRefreshPhase("idle");
        setRefreshFailure(formatConfigurationError(cause));
      });
  }, [enabled, modelID, parameter.key, providerID, queryClient, queryKey]);
  return {
    data: query.data,
    loading: enabled && query.isPending && !query.data,
    queryError: query.error ? formatConfigurationError(query.error) : "",
    refreshFailure,
    refreshPhase,
    isRefreshing: refreshPhase === "loading",
    refresh,
  };
}

function dynamicOptionStatusText(
  loading: boolean,
  refreshPhase: "idle" | "loading" | "done",
  count: number,
  label: string,
  query: string,
): string {
  const messages = activeMessages();
  if (loading || refreshPhase === "loading") return messages.panelLoading();
  if (refreshPhase === "done") return messages.panelDynamicOptionsRefreshed(count, label);
  if (query.trim()) return messages.panelDynamicOptionsMatched(count, label);
  return messages.panelDynamicOptionsAvailable(count, label);
}

interface SearchableOptionPopupProps {
  parameter: EvaluatedParam;
  label: string;
  value: string;
  options: SearchableOption[];
  searchRef: RefObject<HTMLInputElement | null>;
  loading: boolean;
  isRefreshing: boolean;
  providerAvailable: boolean;
  statusText: string;
  error: string;
  refreshError: boolean;
  readOnly: boolean;
  search: string;
  onRefresh: () => void;
  onChooseCustom: (value: string) => void;
}

function SearchableOptionPopup({
  parameter,
  label,
  value,
  options,
  searchRef,
  loading,
  isRefreshing,
  providerAvailable,
  statusText,
  error,
  refreshError,
  readOnly,
  search,
  onRefresh,
  onChooseCustom,
}: SearchableOptionPopupProps): ReactElement {
  const { messages } = useLocale();
  const busy = loading || isRefreshing;
  const trimmed = search.trim();
  const showCustomAction =
    parameter.allow_custom_value &&
    trimmed !== "" &&
    !options.some((option) => option.value === trimmed);
  return (
    <>
      <ComboboxSearch
        ref={searchRef}
        aria-label={messages.panelSearchParameterAriaLabel(label)}
        placeholder={messages.panelSearchPlaceholder()}
        disabled={readOnly}
      >
        {parameter.dynamic_options ? (
          <button
            data-testid="refresh-options-button"
            type="button"
            aria-label={messages.panelRefreshParameterAriaLabel(label)}
            aria-busy={isRefreshing ? "true" : undefined}
            title={messages.panelRefreshTitle()}
            disabled={busy || readOnly || !providerAvailable}
            onClick={onRefresh}
          >
            <RefreshCw className={busy ? "spin" : ""} size={12} trigger={busy ? "none" : "auto"} />
          </button>
        ) : null}
      </ComboboxSearch>
      <ComboboxStatus className="configuration-dynamic-status">{statusText}</ComboboxStatus>
      <ComboboxList className="configuration-dynamic-options [&_small]:flex-none [&_small]:font-mono [&_small]:text-xs [&_small]:text-ink-muted [&_span]:min-w-0 [&_span]:truncate">
        {(option: SearchableOption) => (
          <ComboboxItem
            key={option.value}
            value={option}
            className={option.value === value ? "is-active" : ""}
            disabled={readOnly || option.disabled}
            title={option.disabled ? option.fallbackLabel : undefined}
          >
            <span>{option.label}</span>
            <small>{option.value}</small>
          </ComboboxItem>
        )}
      </ComboboxList>
      <ComboboxEmpty className="configuration-dynamic-empty">
        {loading ? null : messages.panelNoMatchingOptions()}
      </ComboboxEmpty>
      {showCustomAction ? (
        <button
          className="configuration-dynamic-custom mt-[5px] flex w-full cursor-pointer items-center rounded-xs border-0 bg-transparent px-2 py-1.5 text-left text-xs text-ink-primary hover:not-disabled:bg-interactive-hover disabled:cursor-not-allowed disabled:opacity-45"
          data-testid="configuration-use-custom-value"
          type="button"
          disabled={readOnly}
          onClick={() => {
            if (readOnly) return;
            onChooseCustom(trimmed);
          }}
        >
          {messages.panelUseCustomValue(trimmed)}
        </button>
      ) : null}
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
          {messages.panelOptionsRefreshFallback()}
        </p>
      ) : null}
    </>
  );
}

function SearchableSelectControl({
  id,
  layout,
  parameter,
  providerID,
  modelID,
  suspended,
  readOnly,
  onChange,
}: SearchableSelectControlProps): ReactElement {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const label = parameterText(parameter);
  const { data, loading, queryError, refreshFailure, refreshPhase, isRefreshing, refresh } =
    useDynamicOptions(providerID, modelID, parameter);
  const rawOptions: ParamOption[] =
    data && data.options.length > 0 ? data.options : parameter.options;
  const options: SearchableOption[] = rawOptions.map((option) => ({
    value: option.value,
    label: parameterOptionLabel(parameter, option),
    fallbackLabel: option.fallback_label,
    disabled: false,
  }));
  const error = queryError || refreshFailure;
  const refreshError = Boolean(data?.refresh_error);
  const disabled = parameter.disabled || parameter.locked || readOnly;
  useLayoutEffect(() => {
    if (suspended || readOnly) setOpen(false);
  }, [readOnly, suspended]);

  const selected = options.find((option) => option.value === parameter.effective_value);
  const displayedLabel =
    loading && !data
      ? messages.panelLoading()
      : selected?.label || parameter.effective_value || label;
  const normalizedQuery = search.trim().toLocaleLowerCase();
  const filtered = options.filter((option) =>
    `${option.label} ${option.value}`.toLocaleLowerCase().includes(normalizedQuery),
  );
  const statusText = dynamicOptionStatusText(loading, refreshPhase, filtered.length, label, search);

  return (
    <ComboboxRoot<SearchableOption>
      items={filtered}
      filter={null}
      value={selected ?? null}
      onValueChange={(option) => {
        if (!option) return;
        onChange(option.value);
        setOpen(false);
      }}
      isItemEqualToValue={(left, right) => left.value === right.value}
      itemToStringLabel={(option) => option.label}
      inputValue={search}
      onInputValueChange={(nextSearch) => {
        setSearch(nextSearch);
      }}
      open={suspended || disabled ? false : open}
      onOpenChange={(nextOpen) => {
        if (suspended || disabled) {
          setOpen(false);
          return;
        }
        if (nextOpen) {
          setSearch("");
        }
        setOpen(nextOpen);
      }}
    >
      <ComboboxTrigger
        id={id}
        shape={layout === "row" ? "rect" : "pill"}
        className={cn(
          "configuration-dynamic-trigger inline-flex! overflow-hidden bg-interactive-rest! text-xs! hover:bg-interactive-hover! disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest! [&>span]:min-w-0 [&>span]:flex-1 [&>span]:truncate [&>svg]:flex-none [&>svg]:text-ink-muted",
          layout === "row"
            ? "h-7 min-h-7! w-auto! min-w-[112px] max-w-[60%] flex-none! justify-between! gap-2! border! border-border-subtle! px-2.5! tabular-nums text-ink-primary!"
            : "h-[30px] min-h-[30px]! min-w-[38px] max-w-[112px] flex-[0_1_auto] gap-1! border-0! px-[10px]! text-ink-secondary! hover:text-ink-primary!",
        )}
        data-testid={`configuration-dynamic-${parameter.key}`}
        type="button"
        aria-label={`${label} ${displayedLabel}`}
        title={parameterReasonText(parameter)}
        disabled={suspended || disabled}
      >
        <span data-dynamic-value={parameter.effective_value}>{displayedLabel}</span>
        {parameter.locked ? <Lock size={11} aria-hidden="true" /> : null}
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
        <SearchableOptionPopup
          parameter={parameter}
          label={label}
          value={parameter.effective_value}
          options={options}
          searchRef={searchRef}
          loading={loading}
          isRefreshing={isRefreshing}
          providerAvailable={Boolean(providerID)}
          statusText={statusText}
          error={error}
          refreshError={refreshError}
          readOnly={readOnly}
          search={search}
          onRefresh={refresh}
          onChooseCustom={(customValue) => {
            onChange(customValue);
            setOpen(false);
          }}
        />
      </ComboboxPopup>
    </ComboboxRoot>
  );
}

export interface ConfigurationParameterPopoverProps {
  parameters: EvaluatedParam[];
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  trigger: ReactElement;
  onChange: (key: string, value: string) => void;
  contentTestID?: string;
  contentClassName?: string;
}

interface ParameterGroup {
  key: string;
  parameters: EvaluatedParam[];
}

function groupParameters(parameters: EvaluatedParam[]): ParameterGroup[] {
  const groups: ParameterGroup[] = [];
  for (const parameter of parameters) {
    const key = parameter.group?.trim() || "common";
    const existing = groups.find((group) => group.key === key);
    if (existing) existing.parameters.push(parameter);
    else groups.push({ key, parameters: [parameter] });
  }
  return groups;
}

function ParameterRow({
  parameter,
  providerID,
  modelID,
  suspended,
  readOnly,
  onChange,
}: {
  parameter: EvaluatedParam;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  onChange: (key: string, value: string) => void;
}): ReactElement {
  const label = parameterText(parameter);
  const state = parameterState(parameter);
  const title = parameterReasonText(parameter);
  const lockText = parameter.locked
    ? lockSourceLabel(parameter.lock_source_code, parameter.lock_source_fallback_label)
    : "";
  const id = useId();
  return (
    <div
      className="configuration-more-row group flex min-h-[30px] min-w-0 items-center justify-between gap-3"
      data-parameter-key={parameter.key}
      data-param-state={state}
      data-locked={parameter.locked ? "true" : undefined}
    >
      <label
        className="configuration-more-label inline-flex min-w-0 items-center gap-[5px] truncate text-xs text-ink-secondary"
        htmlFor={id}
        data-testid={`configuration-more-label-${parameter.key}`}
        title={title}
      >
        <span className="truncate">{label}</span>
        {parameter.locked ? (
          <>
            <Lock size={11} aria-hidden="true" className="flex-none text-ink-muted" />
            {lockText ? (
              <small
                className="configuration-lock-source flex-none text-[11px] font-normal text-ink-muted"
                data-testid={`configuration-lock-source-${parameter.key}`}
              >
                {lockText}
              </small>
            ) : null}
          </>
        ) : null}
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
      <ParameterControl
        id={id}
        layout="row"
        parameter={parameter}
        providerID={providerID}
        modelID={modelID}
        suspended={suspended}
        readOnly={readOnly}
        onChange={(value) => onChange(parameter.key, value)}
      />
    </div>
  );
}

export const ConfigurationParameterPopover = memo(function ConfigurationParameterPopover({
  parameters,
  providerID,
  modelID,
  suspended,
  readOnly,
  trigger,
  onChange,
  contentTestID = "configuration-parameter-popover",
  contentClassName,
}: ConfigurationParameterPopoverProps): ReactElement | null {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (suspended || readOnly) setOpen(false);
  }, [readOnly, suspended]);
  if (!parameters.length) return null;
  const groups = groupParameters(parameters);
  const showGroupTitles = groups.length > 1;
  return (
    <Popover
      open={suspended || readOnly ? false : open}
      onOpenChange={(nextOpen) => {
        if (suspended || readOnly) {
          setOpen(false);
          return;
        }
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger render={trigger} />
      <PopoverContent
        className={cn(
          "configuration-more-popover w-[min(288px,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-lg! border! border-rim-focused! bg-glass-popover! px-3.5! py-3! shadow-floating-composer!",
          contentClassName,
        )}
        data-testid={contentTestID}
        align="end"
        sideOffset={8}
        finalFocus={() => !readOnly && !suspended}
      >
        <header className="mb-2.5 flex items-center justify-between gap-3 text-xs font-semibold text-ink-primary">
          <span>{messages.panelParametersButtonLabel()}</span>
        </header>
        <div>
          {groups.map((group) => (
            <div
              key={group.key}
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
              {group.parameters.map((parameter) => (
                <ParameterRow
                  key={parameter.key}
                  parameter={parameter}
                  providerID={providerID}
                  modelID={modelID}
                  suspended={suspended}
                  readOnly={readOnly}
                  onChange={onChange}
                />
              ))}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
});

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
