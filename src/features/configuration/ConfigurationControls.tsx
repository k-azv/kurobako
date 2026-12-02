import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type { SelectRootProps } from "@base-ui/react/select";
import { ChevronDown, CircleAlert, Ellipsis, RefreshCw, Search } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Generation, type Parameter, type ParameterConstraint, type ParameterOption } from "@/mygo";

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
  modelID,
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
        modelID={modelID}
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
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  compact: boolean;
  onChange: (value: string) => void;
}

function DynamicOptionControl({
  parameter,
  value,
  providerID,
  modelID,
  suspended,
  readOnly,
  compact,
  onChange,
}: DynamicOptionControlProps) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<ParameterOption[]>(parameter.options);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [error, setError] = useState("");
  const request = useRef(0);

  const { load } = useDynamicParameterOptions({
    providerID,
    setError,
    request,
    setLoading,
    setRefreshError,
    parameter,
    setOptions,
    formatConfigurationError,
    setSearch,
    modelID,
    suspended,
    readOnly,
    setOpen,
  });

  const selected = options.find((option) => option.value === value);
  const filtered = options.filter((option) =>
    `${option.label} ${option.value}`
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={`configuration-dynamic-trigger${compact ? " is-compact" : ""}`}
        data-testid={`configuration-dynamic-${parameter.key}`}
        type="button"
        aria-label={parameter.label}
        title={parameter.label}
        disabled={readOnly}
      >
        <span data-dynamic-value={value}>{selected?.label ?? value ?? parameter.label}</span>
        <ChevronDown size={11} />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-dynamic-popover"
        data-testid="dynamic-option-popover"
        align="start"
        sideOffset={8}
      >
        <div className="configuration-dynamic-search">
          <Search size={12} />
          <input
            aria-label={parameter.key === "voice_id" ? "搜索音色" : `搜索${parameter.label}`}
            value={search}
            placeholder="搜索"
            disabled={readOnly}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button
            data-testid="refresh-options-button"
            type="button"
            aria-label={`刷新${parameter.label}`}
            title="刷新"
            disabled={loading || readOnly}
            onClick={() => void load(true)}
          >
            <RefreshCw className={loading ? "spin" : ""} size={12} />
          </button>
        </div>
        <div className="configuration-dynamic-options" role="listbox">
          {filtered.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={option.value === value ? "is-active" : ""}
              disabled={readOnly}
              onClick={() => {
                onChange(option.value);
                setOpen(false);
              }}
            >
              <span>{option.label}</span>
              <small>{option.value}</small>
            </button>
          ))}
          {!filtered.length && !loading ? <p>没有匹配的选项</p> : null}
        </div>
        {error ? <p className="configuration-option-error">{error}</p> : null}
        {refreshError ? (
          <p className="configuration-option-note">刷新失败，已使用缓存音色</p>
        ) : null}
      </PopoverContent>
    </Popover>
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

interface UseDynamicParameterOptionsOptions {
  providerID: string;
  setError: Dispatch<SetStateAction<string>>;
  request: RefObject<number>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setRefreshError: Dispatch<SetStateAction<string>>;
  parameter: Parameter;
  setOptions: Dispatch<SetStateAction<ParameterOption[]>>;
  formatConfigurationError: (error: unknown) => string;
  setSearch: Dispatch<SetStateAction<string>>;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
}

function useDynamicParameterOptions({
  providerID,
  setError,
  request,
  setLoading,
  setRefreshError,
  parameter,
  setOptions,
  formatConfigurationError,
  setSearch,
  modelID,
  suspended,
  readOnly,
  setOpen,
}: UseDynamicParameterOptionsOptions) {
  const load = useCallback(
    async (refresh: boolean) => {
      if (!providerID) {
        setError("请先选择服务商");
        return;
      }
      const serial = ++request.current;
      setLoading(true);
      setError("");
      setRefreshError("");
      try {
        const result = await Generation.listOptions(providerID, parameter.key, refresh);
        if (serial !== request.current) return;
        if (result.options.length) setOptions(result.options);
        setRefreshError(result.refresh_error ?? "");
      } catch (cause) {
        if (serial !== request.current) return;
        setError(formatConfigurationError(cause));
      } finally {
        if (serial === request.current) setLoading(false);
      }
    },
    [parameter.key, providerID],
  );

  useEffect(() => {
    setOptions(parameter.options);
    setSearch("");
    void load(false);
    return () => {
      request.current += 1;
    };
  }, [load, modelID, parameter.options]);

  useLayoutEffect(() => {
    if (suspended || readOnly) setOpen(false);
  }, [readOnly, suspended]);
  return { load };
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
