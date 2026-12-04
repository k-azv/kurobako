import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import type { SelectRootProps } from "@base-ui/react/select";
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
} from "@/components/ui/select";
import type { Parameter, ParameterConstraint, ParameterOption } from "@/mygo";
import { useConfigurationOptions } from "./configurationOptions";

export interface ParameterControlProps {
  parameter: Parameter;
  value: string;
  constraints: ParameterConstraint[];
  params: Record<string, string>;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  compact?: boolean;
  onChange: (value: string) => void;
}

interface MoreParametersProps extends Omit<
  ParameterControlProps,
  "parameter" | "value" | "compact" | "onChange"
> {
  parameters: Parameter[];
  onChange: (key: string, value: string) => void;
}

export function MoreParameters({
  parameters,
  onChange,
  ...controlProps
}: MoreParametersProps): ReactElement | null {
  if (!parameters.length) return null;

  return (
    <Popover>
      <PopoverTrigger
        className="configuration-more-trigger"
        data-testid="configuration-more-trigger"
        type="button"
        aria-label="更多参数"
        title="更多参数"
        disabled={controlProps.readOnly}
      >
        <Ellipsis size={15} />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-more-popover"
        data-testid="configuration-more-popover"
        align="end"
        sideOffset={8}
      >
        <header>
          <span>更多参数</span>
        </header>
        <div className="configuration-more-list">
          {parameters.map((parameter) => {
            const isToggle = parameter.kind === "toggle";
            return (
              <div
                key={parameter.key}
                className={isToggle ? "configuration-more-toggle" : "configuration-more-row"}
                data-parameter-key={parameter.key}
              >
                {isToggle ? null : (
                  <span className="configuration-more-label">{parameter.label}</span>
                )}
                <ParameterControl
                  key={`${controlProps.providerID}:${controlProps.modelID}:${parameter.key}`}
                  {...controlProps}
                  parameter={parameter}
                  value={controlProps.params[parameter.key] ?? parameter.default}
                  compact
                  onChange={(value) => onChange(parameter.key, value)}
                />
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ParameterControl({
  parameter,
  value,
  constraints,
  params,
  providerID,
  suspended,
  readOnly,
  compact = false,
  onChange,
}: ParameterControlProps): ReactElement {
  const { options, constraint, disabled } = resolveParameterOptions({
    constraints,
    parameter,
    params,
    parameterOptionLabel,
    readOnly,
  });

  if (parameter.kind === "dynamic_option") {
    return (
      <DynamicOptionControl
        parameter={parameter}
        value={value}
        providerID={providerID}
        suspended={suspended}
        readOnly={readOnly}
        compact={compact}
        onChange={onChange}
      />
    );
  }

  if (parameter.kind === "toggle") {
    const selected = compact
      ? undefined
      : (options.find((option) => option.value === value) ??
        parameter.options.find((option) => option.value === value) ??
        options[0] ??
        parameter.options[0]);
    const next = options.find((option) => option.value !== value);
    return (
      <button
        className={`configuration-toggle${compact ? " is-compact" : ""}${
          constraint ? " is-constrained" : ""
        }`}
        type="button"
        aria-label={parameter.label}
        aria-pressed={value === "true"}
        title={constraint?.message || parameter.label}
        disabled={disabled || !next}
        onClick={() => {
          if (next) onChange(next.value);
        }}
      >
        <span>
          {compact ? parameter.label : `${parameter.label} · ${selected?.label ?? value}`}
        </span>
        {constraint ? <CircleAlert size={11} /> : null}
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
      disabled={disabled || !renderedOptions.length}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string") onChange(nextValue);
      }}
    >
      <SelectTrigger
        className={`configuration-select configuration-parameter${
          compact ? " is-compact" : ""
        }${constraint ? " is-constrained" : ""}`}
        aria-label={parameter.label}
        title={constraint?.message || parameter.label}
      >
        <SelectValue />
        {constraint ? <CircleAlert size={11} /> : null}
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
}

function parameterOptionLabel(parameter: Parameter, option: ParameterOption) {
  if (parameter.key === "duration" && /^\d+$/.test(option.value) && !option.label.includes("秒")) {
    return `${option.label} 秒`;
  }
  return option.label;
}

interface DynamicOptionControlProps {
  parameter: Parameter;
  value: string;
  providerID: string;
  suspended: boolean;
  readOnly: boolean;
  compact: boolean;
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
  return (
    <>
      <ComboboxSearch
        ref={searchRef}
        aria-label={parameter.key === "voice_id" ? "搜索音色" : `搜索${parameter.label}`}
        placeholder="搜索"
        disabled={readOnly}
      >
        <button
          data-testid="refresh-options-button"
          type="button"
          aria-label={`刷新${parameter.label}`}
          title="刷新"
          disabled={loading || readOnly || !providerAvailable}
          onClick={onRefresh}
        >
          <RefreshCw className={loading ? "spin" : ""} size={12} />
        </button>
      </ComboboxSearch>
      <ComboboxStatus className="configuration-dynamic-status">{statusText}</ComboboxStatus>
      <ComboboxList className="configuration-dynamic-options">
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
        {loading ? null : "没有匹配的选项"}
      </ComboboxEmpty>
      {error ? <p className="configuration-option-error">{error}</p> : null}
      {refreshError ? <p className="configuration-option-note">刷新失败，已使用缓存音色</p> : null}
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
  if (loading) return "加载中";
  if (refreshPhase === "done") return `刷新完成，${count} 个可用${label}`;
  if (query.trim()) return `找到 ${count} 个匹配${label}`;
  return `${count} 个可用${label}`;
}

function DynamicOptionControl({
  parameter,
  value,
  providerID,
  suspended,
  readOnly,
  compact,
  onChange,
}: DynamicOptionControlProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [refreshPhase, setRefreshPhase] = useState<"idle" | "loading" | "done">("idle");
  const searchRef = useRef<HTMLInputElement>(null);
  const { list, refresh } = useConfigurationOptions(providerID, parameter.key);
  const options = list?.options?.length ? list.options : parameter.options;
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
    loading && !list?.options ? "加载中" : (selected?.label ?? value ?? parameter.label);
  const normalizedQuery = search.trim().toLocaleLowerCase();
  const filtered = options.filter((option) =>
    `${option.label} ${option.value}`.toLocaleLowerCase().includes(normalizedQuery),
  );
  const statusText = dynamicOptionStatusText(
    loading,
    refreshPhase,
    filtered.length,
    parameter.label,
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
      itemToStringLabel={(option) => option.label}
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
        className={`configuration-dynamic-trigger${compact ? " is-compact" : ""}`}
        data-testid={`configuration-dynamic-${parameter.key}`}
        type="button"
        aria-label={`${parameter.label} ${label}`}
        title={parameter.label}
        disabled={readOnly || suspended}
      >
        <span data-dynamic-value={value}>{label}</span>
        <ChevronDown size={11} aria-hidden="true" />
      </ComboboxTrigger>
      <ComboboxPopup
        className="configuration-dynamic-popover"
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
  if (!(error instanceof Error)) return "生成配置操作失败";
  return error.message
    .trim()
    .replace(/^node:\s*/, "")
    .replace(/:\s*generation:.*$/, "");
}

interface ResolveParameterOptionsOptions {
  constraints: ParameterConstraint[];
  parameter: Parameter;
  params: Record<string, string>;
  parameterOptionLabel: (parameter: Parameter, option: ParameterOption) => string;
  readOnly: boolean;
}

function resolveParameterOptions({
  constraints,
  parameter,
  params,
  parameterOptionLabel,
  readOnly,
}: ResolveParameterOptionsOptions) {
  const constraint = constraints.find(
    (candidate) =>
      candidate.target_param === parameter.key &&
      candidate.when_values.includes(params[candidate.when_param] ?? ""),
  );
  const constrainedOptions =
    constraint && constraint.allowed_values.length
      ? parameter.options.filter((option) => constraint.allowed_values.includes(option.value))
      : parameter.options;
  const options = constrainedOptions.map((option) => ({
    ...option,
    label: parameterOptionLabel(parameter, option),
  }));
  const disabled = Boolean(constraint?.disabled) || readOnly;
  return { options, constraint, disabled };
}
