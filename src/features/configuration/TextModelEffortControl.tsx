import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type SetStateAction,
} from "react";
import { Check, ChevronDown, ChevronRight, Lock, Search } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { EvaluatedParam, EvaluatedParamOption, ModelSummary } from "@/api/client";
import { parameterOptionLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { modelKey } from "./configFormHelpers";

interface TextModelOption {
  key: string;
  label: string;
  providerID: string;
  providerName: string;
  modelID: string;
}

interface TextModelGroup {
  label: string;
  items: TextModelOption[];
}

function stopPercent(index: number, count: number, isOff = false): number {
  if (count <= 1) return isOff ? 0 : 100;
  return (index / (count - 1)) * 100;
}

function findNearestEnabledOption(
  options: readonly EvaluatedParamOption[],
  targetIndex: number,
): EvaluatedParamOption | undefined {
  const direct = options[targetIndex];
  if (direct && !direct.disabled) return direct;
  for (let offset = 1; offset < options.length; offset += 1) {
    const right = options[targetIndex + offset];
    if (right && !right.disabled) return right;
    const left = options[targetIndex - offset];
    if (left && !left.disabled) return left;
  }
  return undefined;
}

function stepEnabledOption(
  options: readonly EvaluatedParamOption[],
  fromIndex: number,
  delta: -1 | 1,
): EvaluatedParamOption | undefined {
  for (let cursor = fromIndex + delta; cursor >= 0 && cursor < options.length; cursor += delta) {
    const candidate = options[cursor];
    if (candidate && !candidate.disabled) return candidate;
  }
  return undefined;
}

function groupTextModelsByProvider(
  options: readonly TextModelOption[],
  query: string,
): { visible: TextModelOption[]; groups: TextModelGroup[] } {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visible = options.filter(
    (option) =>
      !normalizedQuery ||
      `${option.label} ${option.providerName}`.toLocaleLowerCase().includes(normalizedQuery),
  );
  const byProvider = new Map<string, TextModelOption[]>();
  for (const option of visible) {
    const existing = byProvider.get(option.providerName);
    if (existing) existing.push(option);
    else byProvider.set(option.providerName, [option]);
  }
  const groups: TextModelGroup[] = [];
  for (const [label, items] of byProvider) {
    groups.push({ label, items });
  }
  return { visible, groups };
}

function textModelStatusText(modelsLength: number, visibleLength: number, query: string): string {
  const messages = activeMessages();
  if (modelsLength === 0) return messages.panelModelStatusNone();
  if (query.trim()) return messages.panelModelStatusMatched(visibleLength);
  return messages.panelModelStatusAvailable(visibleLength);
}

interface EffortSteppedSliderProps {
  parameter: EvaluatedParam;
  options: readonly EvaluatedParamOption[];
  currentValue: string;
  dragValue: string | null;
  disabled: boolean;
  onDragValueChange: (value: string | null) => void;
  onSelect: (value: string) => void;
}

function EffortSteppedSlider({
  parameter,
  options,
  currentValue,
  dragValue,
  disabled,
  onDragValueChange,
  onSelect,
}: EffortSteppedSliderProps): ReactElement {
  const { messages } = useLocale();
  const railRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const dragValueRef = useRef<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const activeValue = dragging && dragValue !== null ? dragValue : currentValue;
  const rawIndex = options.findIndex((option) => option.value === activeValue);
  const currentIndex = rawIndex >= 0 ? rawIndex : 0;
  const currentOption = rawIndex >= 0 ? options[rawIndex] : undefined;
  const currentLabel = parameterOptionLabel(parameter, currentOption ?? { value: activeValue });
  const isOff = activeValue.trim().toLowerCase() === "off";
  const isFixed = options.length === 1;
  const percent = stopPercent(currentIndex, options.length, isOff);
  const indicatorScale = isOff ? 0 : percent / 100;

  const pickByClientX = (clientX: number): void => {
    if (disabled || isFixed || options.length === 0) return;
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    const targetIndex = Math.round(ratio * (options.length - 1));
    const chosen = findNearestEnabledOption(options, targetIndex);
    if (chosen && chosen.value !== dragValueRef.current) {
      dragValueRef.current = chosen.value;
      onDragValueChange(chosen.value);
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (disabled || isFixed || options.length === 0) return;
    event.stopPropagation();
    draggingRef.current = true;
    dragValueRef.current = currentValue;
    setDragging(true);
    onDragValueChange(currentValue);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pickByClientX(event.clientX);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current || disabled) return;
    pickByClientX(event.clientX);
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    const committed = dragValueRef.current;
    draggingRef.current = false;
    dragValueRef.current = null;
    setDragging(false);
    onDragValueChange(null);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (committed && committed !== currentValue) {
      onSelect(committed);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || isFixed || options.length === 0) return;
    let nextOption: EvaluatedParamOption | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextOption = stepEnabledOption(options, rawIndex >= 0 ? rawIndex : -1, 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextOption = stepEnabledOption(options, rawIndex >= 0 ? rawIndex : options.length, -1);
    } else if (event.key === "Home") {
      nextOption = options.find((option) => !option.disabled);
    } else if (event.key === "End") {
      nextOption = [...options].reverse().find((option) => !option.disabled);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (nextOption && nextOption.value !== currentValue) {
      onSelect(nextOption.value);
    }
  };

  return (
    <div className="effort-slider-shell">
      <div
        className={cn(
          "effort-slider-control",
          isFixed && "is-fixed",
          dragging && "is-dragging",
          disabled && "is-disabled",
        )}
        role="slider"
        tabIndex={disabled || isFixed ? -1 : 0}
        aria-label={messages.panelThinkingEffortLabel()}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, options.length - 1)}
        aria-valuenow={currentIndex}
        aria-valuetext={currentLabel}
        aria-disabled={disabled || isFixed || undefined}
        title={isFixed ? messages.panelEffortFixedHint() : undefined}
        data-testid="configuration-effort-slider"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onKeyDown={handleKeyDown}
      >
        <div ref={railRef} className="effort-slider-rail">
          <div
            className={cn("effort-slider-indicator", isFixed && "is-muted-fill", isOff && "is-off")}
            style={{ transform: `scaleX(${indicatorScale})` }}
            data-effort-percent={isOff ? 0 : percent}
          />
          <div className="effort-slider-dots">
            {options.map((option, index) => {
              const dotPercent = stopPercent(index, options.length, isOff);
              const isFilled = !isOff && rawIndex >= 0 && index < rawIndex;
              const isActive = index === rawIndex;
              return (
                <span
                  key={option.value}
                  className={cn(
                    "effort-slider-dot",
                    isFilled && "is-filled",
                    isActive && "is-active",
                  )}
                  style={{ left: `${dotPercent}%` }}
                />
              );
            })}
          </div>
          <div
            className="effort-slider-thumb-track"
            style={{ transform: `translateX(${percent}%)` }}
            data-effort-percent={percent}
          >
            <div
              className={cn(
                "effort-slider-thumb",
                isFixed && "is-locked-terminal",
                isOff && "is-off",
              )}
            />
          </div>
        </div>
      </div>
      <div className="effort-slider-ticks">
        {options.map((option, index) => {
          const tickPercent = stopPercent(index, options.length, isOff);
          const tickLabel = parameterOptionLabel(parameter, option);
          const isActive = index === rawIndex;
          return (
            <button
              key={option.value}
              type="button"
              className={cn(
                "effort-slider-tick",
                isActive && "is-active",
                isFixed && "is-fixed",
                isFixed && (isOff ? "align-start" : "align-end"),
                isFixed && isOff && "is-off",
              )}
              style={{ left: `${tickPercent}%` }}
              disabled={disabled || option.disabled || isFixed}
              data-testid={`configuration-effort-tick-${option.value}`}
              aria-pressed={isActive}
              onClick={(event) => {
                event.stopPropagation();
                if (isFixed) return;
                if (!disabled && !option.disabled && option.value !== currentValue) {
                  onSelect(option.value);
                }
              }}
            >
              {tickLabel}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface TextModelEffortControlProps {
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  readOnly: boolean;
  parametersReadOnly: boolean;
  suspended: boolean;
  modelDisplay: { name: string; provider: string };
  modelStatus?: string;
  modelUnavailable: boolean;
  modelReason: string;
  models: ModelSummary[];
  providerID: string;
  modelID: string;
  changeModel: (providerID: string, modelID: string) => void;
  reasoningParam: EvaluatedParam | undefined;
  changeParameter: (key: string, value: string) => void;
}

export const TextModelEffortControl = memo(function TextModelEffortControl({
  modelPopoverOpen,
  setModelPopoverOpen,
  readOnly,
  parametersReadOnly,
  suspended,
  modelDisplay,
  modelStatus,
  modelUnavailable,
  modelReason,
  models,
  providerID,
  modelID,
  changeModel,
  reasoningParam,
  changeParameter,
}: TextModelEffortControlProps): ReactElement {
  const { messages } = useLocale();
  const idPrefix = useId();
  const [view, setView] = useState<"effort" | "models">("effort");
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [dragEffortValue, setDragEffortValue] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(false);
  const pendingSwitchRef = useRef<{ providerID: string; modelID: string } | null>(null);
  const listboxId = `${idPrefix}-model-listbox`;

  const effortOptions = useMemo(() => {
    if (!reasoningParam) return [];
    return [...reasoningParam.options];
  }, [reasoningParam]);

  const hasThinking = Boolean(reasoningParam && effortOptions.length > 0);
  const currentEffortValue =
    reasoningParam?.effective_value ||
    reasoningParam?.default_value ||
    effortOptions[0]?.value ||
    "";
  const currentEffortOption = effortOptions.find((option) => option.value === currentEffortValue);
  const currentEffortLabel =
    hasThinking && reasoningParam
      ? parameterOptionLabel(reasoningParam, currentEffortOption ?? { value: currentEffortValue })
      : "";
  const isEffortOff = currentEffortValue.trim().toLowerCase() === "off";
  const displayEffortValue = dragEffortValue ?? currentEffortValue;
  const displayEffortOption = effortOptions.find((option) => option.value === displayEffortValue);
  const displayEffortLabel =
    hasThinking && reasoningParam
      ? parameterOptionLabel(reasoningParam, displayEffortOption ?? { value: displayEffortValue })
      : "";
  const isDisplayEffortOff = displayEffortValue.trim().toLowerCase() === "off";

  useLayoutEffect(() => {
    if (readOnly || suspended) {
      setModelPopoverOpen(false);
    }
  }, [readOnly, setModelPopoverOpen, suspended]);

  const open = !suspended && !readOnly && modelPopoverOpen;
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      setQuery("");
      setHighlightedIndex(0);
      setDragEffortValue(null);
      pendingSwitchRef.current = null;
      setView(hasThinking ? "effort" : "models");
    }
    if (!open) {
      setDragEffortValue(null);
      pendingSwitchRef.current = null;
    }
    wasOpenRef.current = open;
  }, [hasThinking, open]);

  useLayoutEffect(() => {
    setDragEffortValue(null);
  }, [modelID, providerID]);

  useEffect(() => {
    const pending = pendingSwitchRef.current;
    if (!open || !pending || parametersReadOnly) return;
    if (providerID !== pending.providerID || modelID !== pending.modelID) return;
    pendingSwitchRef.current = null;
    if (hasThinking) {
      setView("effort");
    } else {
      setModelPopoverOpen(false);
    }
  }, [hasThinking, modelID, open, parametersReadOnly, providerID, setModelPopoverOpen]);

  const effectiveView: "effort" | "models" = hasThinking ? view : "models";

  useEffect(() => {
    if (!open || effectiveView !== "models") return;
    const frame = requestAnimationFrame(() => {
      searchRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [effectiveView, open]);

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
  const { visible, groups } = useMemo(
    () => groupTextModelsByProvider(options, query),
    [options, query],
  );
  const clampedHighlight = visible.length > 0 ? Math.min(highlightedIndex, visible.length - 1) : -1;
  const statusText = textModelStatusText(models.length, visible.length, query);
  const emptyText =
    models.length === 0 ? messages.panelModelsEmpty() : messages.panelSearchNoMatches();

  const switchingModels = readOnly || parametersReadOnly || suspended;

  const selectModelOption = (option: TextModelOption): void => {
    if (switchingModels) return;
    if (option.providerID === providerID && option.modelID === modelID) {
      if (hasThinking) {
        setView("effort");
      } else {
        setModelPopoverOpen(false);
      }
      return;
    }
    pendingSwitchRef.current = { providerID: option.providerID, modelID: option.modelID };
    changeModel(option.providerID, option.modelID);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (visible.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % visible.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + visible.length) % visible.length);
      return;
    }
    if (event.key === "Enter" && clampedHighlight >= 0) {
      event.preventDefault();
      if (switchingModels) return;
      const chosen = visible[clampedHighlight];
      if (chosen) selectModelOption(chosen);
    }
  };

  useEffect(() => {
    if (!open || effectiveView !== "models" || clampedHighlight < 0) return;
    document.getElementById(`${idPrefix}-model-opt-${clampedHighlight}`)?.scrollIntoView?.({
      block: "nearest",
    });
  }, [clampedHighlight, effectiveView, idPrefix, open]);

  const effortDisabled =
    parametersReadOnly || suspended || Boolean(reasoningParam?.disabled || reasoningParam?.locked);
  const providerSuffix = modelDisplay.provider ? ` ${modelDisplay.provider}` : "";
  const isEffortFixed = effortOptions.length === 1;
  const triggerAriaLabel = hasThinking
    ? `${modelDisplay.name}${providerSuffix} ${messages.panelThinkingEffortLabel()} ${currentEffortLabel}`
    : `${modelDisplay.name}${providerSuffix}`;

  let flatCounter = 0;

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (suspended || readOnly) {
          setModelPopoverOpen(false);
          return;
        }
        setModelPopoverOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        render={
          <button
            className={cn(
              "configuration-model-trigger inline-flex h-[30px] min-h-[30px] min-w-0 flex-[0_1_auto] cursor-pointer items-center justify-start gap-0 overflow-hidden rounded-pill border-0 bg-interactive-rest pr-[9px] pl-[11px] text-left text-xs font-medium whitespace-nowrap text-ink-primary transition-colors duration-150 ease-optical hover:bg-interactive-hover aria-expanded:bg-interactive-active disabled:cursor-not-allowed disabled:opacity-42 disabled:hover:bg-interactive-rest",
              disabledModel && "border border-status-warning-border text-status-warning",
              unavailableModel &&
                "is-invalid border border-status-failed-border text-status-failed",
            )}
            data-testid="configuration-model-trigger"
            data-unavailable={disabledModel || unavailableModel ? "true" : undefined}
            data-model-status={modelStatusAttr}
            title={modelReason || undefined}
            aria-label={triggerAriaLabel}
            type="button"
            disabled={readOnly || suspended}
          />
        }
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className="configuration-model-name max-w-[170px] min-w-[48px] flex-[0_1_auto] truncate font-medium">
            {modelDisplay.name}
          </span>
          {modelDisplay.provider ? (
            <span
              className={cn(
                "configuration-model-provider min-w-0 flex-[0_1_auto] truncate font-normal",
                providerClass,
              )}
            >
              {modelDisplay.provider}
            </span>
          ) : null}
        </span>
        {hasThinking ? (
          <>
            <span
              className="mx-2 h-[11px] w-px flex-none bg-border-subtle"
              aria-hidden="true"
              data-testid="configuration-effort-separator"
            />
            <span
              className={cn(
                "inline-flex flex-none items-center text-xs font-medium tabular-nums",
                isEffortOff ? "text-ink-muted" : "text-ink-secondary",
              )}
              data-testid="configuration-effort-pill-label"
            >
              {currentEffortLabel}
            </span>
          </>
        ) : null}
        <ChevronDown
          className="configuration-model-chevron ml-[5px] flex-none text-ink-muted"
          size={12}
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-model-popover w-[356px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg! border! border-border-subtle! bg-glass-popover! p-0! shadow-floating-composer!"
        data-testid="configuration-model-popover"
        align="start"
        side="top"
        sideOffset={8}
        aria-label={messages.panelModelAndEffortAriaLabel()}
      >
        {effectiveView === "effort" && reasoningParam ? (
          <div
            key="effort"
            className="flex flex-col gap-2.5 px-3.5 pt-[13px] pb-1.5 transition-[opacity,transform] duration-150 ease-optical motion-reduce:transition-none starting:translate-x-[-6px] starting:opacity-0"
            data-testid="configuration-effort-view"
          >
            <div className="flex items-center justify-between gap-2.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary">
                <span>{messages.panelThinkingEffortLabel()}</span>
                {isEffortFixed ? (
                  <span className="inline-flex items-center gap-1 rounded-xs bg-interactive-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
                    <Lock size={10} aria-hidden="true" />
                    {messages.panelEffortFixedHint()}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  "text-xs font-semibold tabular-nums",
                  isDisplayEffortOff ? "text-ink-muted" : "text-ink-primary",
                )}
                data-testid="configuration-effort-readout"
              >
                {displayEffortLabel}
              </span>
            </div>

            <EffortSteppedSlider
              parameter={reasoningParam}
              options={effortOptions}
              currentValue={currentEffortValue}
              dragValue={dragEffortValue}
              disabled={effortDisabled}
              onDragValueChange={setDragEffortValue}
              onSelect={(nextValue) => changeParameter(reasoningParam.key, nextValue)}
            />

            <div className="effort-popover-divider" />

            <button
              type="button"
              className="effort-model-drill-btn"
              data-testid="configuration-switch-model-row"
              aria-label={messages.panelSwitchModelAriaLabel()}
              disabled={readOnly || suspended}
              onClick={(event) => {
                event.stopPropagation();
                setQuery("");
                setHighlightedIndex(0);
                setView("models");
              }}
            >
              <span className="inline-flex min-w-0 items-baseline gap-1.5 text-xs">
                <span className="truncate font-medium text-ink-primary">{modelDisplay.name}</span>
                {modelDisplay.provider ? (
                  <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-muted">
                    {modelDisplay.provider}
                  </span>
                ) : null}
              </span>
              <ChevronRight className="flex-none text-ink-muted" size={13} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div
            key="models"
            className="flex flex-col gap-2 p-2.5 transition-[opacity,transform] duration-150 ease-optical motion-reduce:transition-none starting:translate-x-[6px] starting:opacity-0"
            data-testid="configuration-models-view"
          >
            <div className="flex items-center gap-1 px-0.5 pt-px">
              {hasThinking ? (
                <button
                  type="button"
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-ink-secondary transition-colors duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
                  data-testid="configuration-back-to-effort"
                  aria-label={messages.panelBackToEffortAriaLabel()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setView("effort");
                  }}
                >
                  <ChevronRight className="rotate-180" size={14} aria-hidden="true" />
                </button>
              ) : null}
              <span className="text-xs font-semibold text-ink-secondary">
                {messages.panelSelectModel()}
              </span>
            </div>

            <div className="flex h-[30px] items-center gap-[7px] rounded-sm border border-border-strong bg-input px-[9px] text-ink-muted transition-[background-color,border-color] duration-150 ease-optical focus-within:border-border-emphasis focus-within:bg-input-hover">
              <Search size={13} aria-hidden="true" />
              <input
                ref={searchRef}
                type="text"
                className="w-full border-0 bg-transparent text-xs text-ink-primary outline-none placeholder:text-ink-muted"
                value={query}
                placeholder={messages.panelSearchModelsPlaceholder()}
                aria-label={messages.panelSearchModelsAriaLabel()}
                aria-controls={listboxId}
                aria-activedescendant={
                  clampedHighlight >= 0 ? `${idPrefix}-model-opt-${clampedHighlight}` : undefined
                }
                onChange={(event) => {
                  setQuery(event.target.value);
                  setHighlightedIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
              />
            </div>

            <span className="sr-only" role="status" data-testid="configuration-model-status">
              {statusText}
            </span>

            <div
              id={listboxId}
              className={cn(
                "flex max-h-[236px] flex-col gap-2 overflow-y-auto pr-0.5 pb-2",
                visible.length > 5 && "scroll-fade-bottom",
              )}
              role="listbox"
              aria-label={messages.panelSelectModel()}
            >
              {visible.length === 0 ? (
                <div className="configuration-model-empty px-2 py-[18px] text-center text-xs text-ink-muted">
                  {emptyText}
                </div>
              ) : (
                groups.map((group, groupIndex) => {
                  const groupHeadingID = `${idPrefix}-group-${groupIndex}`;
                  return (
                    <div
                      key={group.label}
                      className="flex flex-col gap-0.5"
                      role="group"
                      aria-labelledby={groupHeadingID}
                    >
                      <div
                        id={groupHeadingID}
                        className="px-2 pt-0.5 pb-[3px] text-[11px] font-semibold text-ink-muted"
                      >
                        {group.label}
                      </div>
                      {group.items.map((option) => {
                        const optionIndex = flatCounter;
                        flatCounter += 1;
                        const isSelected =
                          option.providerID === providerID && option.modelID === modelID;
                        const isHighlighted = optionIndex === clampedHighlight;
                        return (
                          <button
                            key={option.key}
                            id={`${idPrefix}-model-opt-${optionIndex}`}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            disabled={switchingModels}
                            data-provider-id={option.providerID}
                            data-model-id={option.modelID}
                            className={cn(
                              "flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-xs border-0 bg-transparent px-2 text-left text-xs transition-colors hover:bg-interactive-hover disabled:cursor-not-allowed disabled:opacity-45",
                              isSelected && "bg-interactive-active",
                              isHighlighted && !isSelected && "bg-interactive-hover",
                            )}
                            onMouseEnter={() => setHighlightedIndex(optionIndex)}
                            onClick={(event) => {
                              event.stopPropagation();
                              selectModelOption(option);
                            }}
                          >
                            <span className="min-w-0 truncate font-medium text-ink-primary">
                              {option.label}
                            </span>
                            <span className="inline-flex size-4 flex-none items-center justify-center text-ink-primary">
                              {isSelected ? <Check size={13} aria-hidden="true" /> : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});
