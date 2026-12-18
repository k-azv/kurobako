import { useId, useState, type JSX, type KeyboardEvent } from "react";
import { Lock, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { MediaProtocolInfo, RegistryCatalog } from "@/api/client";
import { reasoningEffortLabel } from "@/lib/catalogLabels";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  catalogBindingDisplayName,
  catalogBindingResolved,
  findCatalogTextDefaults,
  findPresetBuiltin,
  type ProviderDraftModel,
  type ProviderTextOverrides,
} from "./providerDraft";
import { SEGMENT_TRACK, modelKindIcon } from "./settingsShared";

const NODE_KINDS = ["video", "image", "audio", "text"] as const;
const ALL_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const SIZE_PICKS = [
  { label: "8K", value: 8192 },
  { label: "16K", value: 16384 },
  { label: "32K", value: 32768 },
  { label: "64K", value: 65536 },
  { label: "128K", value: 131072 },
] as const;

type BindingMode = "builtin" | "protocol";

interface ProtocolGroup {
  namespace: string;
  namespaceName: string;
  items: MediaProtocolInfo[];
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function groupProtocolsByNamespace(protocols: readonly MediaProtocolInfo[]): ProtocolGroup[] {
  const byNamespace = new Map<string, ProtocolGroup>();
  for (const protocol of protocols) {
    const key = protocol.namespace || protocol.namespace_name || protocol.binding;
    const existing = byNamespace.get(key);
    if (existing) {
      existing.items.push(protocol);
    } else {
      byNamespace.set(key, {
        namespace: key,
        namespaceName: protocol.namespace_name || protocol.namespace,
        items: [protocol],
      });
    }
  }
  return Array.from(byNamespace.values());
}

export interface ProviderModelModalProps {
  mode: "add" | "edit";
  initialModel: ProviderDraftModel | null;
  initialNodeKind: string;
  catalog: RegistryCatalog | undefined;
  presetID: string;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: (model: ProviderDraftModel) => void;
}

function normalizeTextOverrides(
  overrides: ProviderTextOverrides | undefined,
): ProviderTextOverrides | undefined {
  if (!overrides) return undefined;
  const next: ProviderTextOverrides = {};
  if (typeof overrides.vision === "boolean") next.vision = overrides.vision;
  if (typeof overrides.reasoning === "boolean") next.reasoning = overrides.reasoning;
  if (Array.isArray(overrides.reasoning_efforts) && overrides.reasoning_efforts.length > 0) {
    next.reasoning_efforts = [...overrides.reasoning_efforts];
  }
  if ("max_output_tokens" in overrides && overrides.max_output_tokens !== undefined) {
    next.max_output_tokens = overrides.max_output_tokens;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function parsePositiveInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return value > 0 ? value : null;
}

export function ProviderModelModal({
  mode,
  initialModel,
  initialNodeKind,
  catalog,
  presetID,
  disabled = false,
  onCancel,
  onConfirm,
}: ProviderModelModalProps): JSX.Element {
  const { messages } = useLocale();
  const isEdit = mode === "edit";
  const idPrefix = useId();
  const existingOverrides = initialModel?.text_capabilities?.overrides;
  const [modelID, setModelID] = useState(initialModel?.model_id ?? "");
  const [alias, setAlias] = useState(initialModel?.alias ?? "");
  const [nodeKind, setNodeKind] = useState(initialModel?.node_kind ?? initialNodeKind);
  const initialMediaMode: BindingMode = initialModel?.binding.startsWith("protocol/")
    ? "protocol"
    : "builtin";
  const [bindingMode, setBindingMode] = useState<BindingMode>(initialMediaMode);
  const [binding, setBinding] = useState(() => {
    if (initialModel) return initialModel.binding;
    if (initialNodeKind === "text") {
      const protocols = catalog?.llm_protocols ?? [];
      return protocols.some((protocol) => protocol.binding === "llm/openai_chat")
        ? "llm/openai_chat"
        : (protocols[0]?.binding ?? "llm/openai_chat");
    }
    return (
      catalog?.builtin_media_models.find((item) => item.node_kind === initialNodeKind)?.binding ??
      catalog?.media_protocols.find((item) => item.node_kind === initialNodeKind)?.binding ??
      ""
    );
  });
  const [visionOverride, setVisionOverride] = useState<boolean | undefined>(
    existingOverrides?.vision,
  );
  const [reasoningOverride, setReasoningOverride] = useState<boolean | undefined>(
    existingOverrides?.reasoning,
  );
  const [effortsOverride, setEffortsOverride] = useState<string[] | undefined>(() =>
    existingOverrides?.reasoning_efforts ? [...existingOverrides.reasoning_efforts] : undefined,
  );
  const [maxOutput, setMaxOutput] = useState<string>(() => {
    const value = existingOverrides?.max_output_tokens;
    return typeof value === "number" ? String(value) : "";
  });
  const [maxOutputTouched, setMaxOutputTouched] = useState(false);

  const kindLabel = (kind: string): string => {
    switch (kind) {
      case "video":
        return messages.catalogKindVideo();
      case "image":
        return messages.catalogKindImage();
      case "audio":
        return messages.catalogKindAudio();
      case "text":
        return messages.catalogKindText();
      default:
        return kind;
    }
  };

  const builtinModels = (catalog?.builtin_media_models ?? []).filter(
    (item) => item.node_kind === nodeKind,
  );
  const mediaProtocols = (catalog?.media_protocols ?? []).filter(
    (item) => item.node_kind === nodeKind,
  );
  const protocolGroups = groupProtocolsByNamespace(mediaProtocols);
  const llmOptions = (catalog?.llm_protocols ?? []).map((item) => ({
    binding: item.binding,
    label: item.display_name || item.binding,
  }));
  const selectedBuiltin = builtinModels.find((item) => item.binding === binding);
  const selectedProtocol = mediaProtocols.find((item) => item.binding === binding);
  const selectedLLMLabel =
    llmOptions.find((option) => option.binding === binding)?.label || binding;
  const hasMediaOptions =
    bindingMode === "builtin" ? builtinModels.length > 0 : mediaProtocols.length > 0;

  const existingTextDefaults = initialModel?.text_capabilities;
  const useExistingTextDefaults =
    Boolean(existingTextDefaults) && (isEdit || modelID.trim() === initialModel?.model_id);
  const catalogTextDefaults =
    nodeKind === "text" && !useExistingTextDefaults
      ? findCatalogTextDefaults(catalog, modelID.trim())
      : undefined;
  const defaults =
    useExistingTextDefaults && existingTextDefaults
      ? {
          vision: existingTextDefaults.vision,
          reasoning: existingTextDefaults.reasoning,
          max_output_tokens: existingTextDefaults.max_output_tokens,
          available_efforts: existingTextDefaults.available_efforts,
          enabled_efforts: existingTextDefaults.enabled_efforts,
          default_effort: existingTextDefaults.default_effort,
        }
      : (catalogTextDefaults ?? { vision: false, reasoning: false, max_output_tokens: 0 });
  const displayVision = visionOverride ?? defaults.vision;
  const displayReasoning = reasoningOverride ?? defaults.reasoning;
  const knownAvailableEfforts =
    defaults.available_efforts && defaults.available_efforts.length > 0
      ? defaults.available_efforts
      : undefined;
  const candidateEfforts: readonly string[] = knownAvailableEfforts ?? ALL_EFFORT_LEVELS;
  const defaultSelectedEfforts: readonly string[] = (() => {
    if (knownAvailableEfforts) return knownAvailableEfforts;
    if (defaults.enabled_efforts && defaults.enabled_efforts.length > 0) {
      const matched = candidateEfforts.filter((effort) =>
        defaults.enabled_efforts!.includes(effort),
      );
      if (matched.length > 0) return matched;
    }
    return ALL_EFFORT_LEVELS;
  })();
  const activeEfforts: readonly string[] = (() => {
    if (effortsOverride && effortsOverride.length > 0) {
      const matched = candidateEfforts.filter((effort) => effortsOverride.includes(effort));
      if (matched.length > 0) return matched;
    }
    return defaultSelectedEfforts;
  })();
  const parsedMax = maxOutput.trim() === "" ? null : parsePositiveInteger(maxOutput);
  const maxOutputInvalid = maxOutputTouched && maxOutput.trim() !== "" && parsedMax === null;

  const toggleEffort = (level: string): void => {
    const nextSet = new Set(activeEfforts);
    if (nextSet.has(level)) {
      if (nextSet.size <= 1) return;
      nextSet.delete(level);
    } else {
      nextSet.add(level);
    }
    const ordered = candidateEfforts.filter((effort) => nextSet.has(effort));
    if (knownAvailableEfforts && sameStringList(ordered, knownAvailableEfforts)) {
      setEffortsOverride(undefined);
    } else if (!knownAvailableEfforts && sameStringList(ordered, defaultSelectedEfforts)) {
      setEffortsOverride(undefined);
    } else {
      setEffortsOverride(ordered);
    }
  };

  const resetForNodeKind = (nextKind: string): void => {
    setNodeKind(nextKind);
    setBindingMode("builtin");
    setVisionOverride(undefined);
    setReasoningOverride(undefined);
    setEffortsOverride(undefined);
    setMaxOutput("");
    setMaxOutputTouched(false);
    if (nextKind === "text") {
      setBinding(
        llmOptions.some((option) => option.binding === "llm/openai_chat")
          ? "llm/openai_chat"
          : (llmOptions[0]?.binding ?? "llm/openai_chat"),
      );
      return;
    }
    setBinding(
      catalog?.builtin_media_models.find((item) => item.node_kind === nextKind)?.binding ??
        catalog?.media_protocols.find((item) => item.node_kind === nextKind)?.binding ??
        "",
    );
  };

  const selectBindingMode = (nextMode: BindingMode): void => {
    setBindingMode(nextMode);
    if (nextMode === "builtin") {
      setBinding(builtinModels[0]?.binding ?? "");
      return;
    }
    setBinding(mediaProtocols[0]?.binding ?? "");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  const confirm = (): void => {
    const trimmedID = modelID.trim();
    const trimmedAlias = alias.trim();
    if (!trimmedID || !binding || maxOutputInvalid) return;
    let overrides: ProviderTextOverrides | undefined;
    let textCapabilities: ProviderDraftModel["text_capabilities"];
    if (nodeKind === "text") {
      const next: ProviderTextOverrides = {};
      if (visionOverride !== undefined) next.vision = visionOverride;
      if (reasoningOverride !== undefined) next.reasoning = reasoningOverride;
      if (displayReasoning && effortsOverride && effortsOverride.length > 0) {
        const filtered = candidateEfforts.filter((effort) => effortsOverride.includes(effort));
        if (
          filtered.length > 0 &&
          !(knownAvailableEfforts && sameStringList(filtered, knownAvailableEfforts))
        ) {
          next.reasoning_efforts = filtered;
        }
      }
      if (maxOutputTouched) {
        next.max_output_tokens = maxOutput.trim() === "" ? null : parsedMax;
      } else if (
        existingOverrides &&
        "max_output_tokens" in existingOverrides &&
        existingOverrides.max_output_tokens !== undefined
      ) {
        next.max_output_tokens = existingOverrides.max_output_tokens;
      }
      overrides = normalizeTextOverrides(next);
      const effectiveMax =
        overrides?.max_output_tokens !== null && typeof overrides?.max_output_tokens === "number"
          ? overrides.max_output_tokens
          : defaults.max_output_tokens;
      textCapabilities = {
        vision: visionOverride ?? defaults.vision,
        reasoning: displayReasoning,
        max_output_tokens: effectiveMax,
        ...(knownAvailableEfforts ? { available_efforts: [...knownAvailableEfforts] } : {}),
        ...(displayReasoning ? { enabled_efforts: [...activeEfforts] } : {}),
        ...(defaults.default_effort ? { default_effort: defaults.default_effort } : {}),
        ...(overrides ? { overrides } : {}),
      };
    }
    let bindingStatus = initialModel?.binding_status ?? "resolved";
    let bindingDisplayName = initialModel?.binding_display_name ?? "";
    if (initialModel && binding === initialModel.binding) {
      if (initialModel.binding_status === "unavailable") {
        bindingStatus = "unavailable";
        bindingDisplayName = initialModel.binding_display_name || binding;
      } else if (!bindingDisplayName) {
        bindingDisplayName = catalogBindingDisplayName(catalog, binding);
      }
    } else if (catalogBindingResolved(catalog, binding)) {
      bindingStatus = "resolved";
      bindingDisplayName = catalogBindingDisplayName(catalog, binding);
    } else {
      bindingStatus = "unavailable";
      bindingDisplayName = binding;
    }
    const builtin =
      findPresetBuiltin(catalog, presetID, trimmedID) ??
      catalog?.presets
        .flatMap((preset) => preset.builtin_models)
        .find((item) => item.model_id === trimmedID);
    const source = initialModel?.source ?? "manual";
    const pureBuiltin =
      source === "builtin" &&
      Boolean(builtin) &&
      binding === builtin?.binding &&
      trimmedAlias === "" &&
      (!overrides || Object.keys(overrides).length === 0);
    const nextModel: ProviderDraftModel = {
      model_id: trimmedID,
      display_name: trimmedAlias || builtin?.display_name || trimmedID,
      ...(trimmedAlias ? { alias: trimmedAlias } : {}),
      node_kind: nodeKind,
      source,
      enabled: initialModel?.enabled ?? true,
      binding,
      binding_status: bindingStatus,
      binding_display_name: bindingDisplayName || binding,
      stale: initialModel?.stale ?? false,
      can_configure: true,
      can_delete: !pureBuiltin,
      ...(nodeKind === "text" && textCapabilities ? { text_capabilities: textCapabilities } : {}),
    };
    onConfirm(nextModel);
  };

  const confirmDisabled = disabled || !modelID.trim() || !binding || maxOutputInvalid;

  const tooltipClass = "max-w-[260px]";
  const helpButtonClass =
    "grid size-4 flex-none cursor-help place-items-center rounded-pill border border-border-subtle bg-transparent p-0 text-[11px] font-semibold text-ink-muted hover:border-border-emphasis hover:text-ink-primary";

  return (
    <Dialog open onOpenChange={(next) => !next && onCancel()}>
      <TooltipProvider>
        <DialogContent
          className="w-[min(460px,100%)]! rounded-xl! p-0!"
          data-testid="provider-model-modal"
          onKeyDown={handleKeyDown}
        >
          <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-[18px] py-3.5">
            <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
              {isEdit
                ? messages.providersModelModalEditTitle()
                : messages.providersModelModalAddTitle()}
            </DialogTitle>
            <Button
              className="size-6! flex-none bg-transparent! p-0! text-ink-muted! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
              data-testid="provider-model-modal-close"
              type="button"
              variant="icon"
              size="sm"
              aria-label={messages.sharedActionClose()}
              disabled={disabled}
              onClick={onCancel}
            >
              <XIcon size={14} aria-hidden="true" />
            </Button>
          </div>

          <div className="flex flex-col gap-3.5 px-[18px] py-4">
            <div className="grid grid-cols-2 gap-3 max-[520px]:grid-cols-1">
              <label className="grid min-w-0 gap-1.5" htmlFor={`${idPrefix}-model-id`}>
                <span className="flex items-center gap-1 text-xs font-semibold text-ink-secondary">
                  {messages.providersModelIdLabel()}
                  <span className="text-status-failed" aria-hidden="true">
                    *
                  </span>
                </span>
                <InputWell
                  id={`${idPrefix}-model-id`}
                  radius="md"
                  data-testid="provider-model-modal-id"
                  value={modelID}
                  disabled={disabled || isEdit}
                  onChange={(event) => setModelID(event.target.value)}
                />
              </label>
              <label className="grid min-w-0 gap-1.5" htmlFor={`${idPrefix}-alias`}>
                <span className="text-xs font-semibold text-ink-secondary">
                  {messages.providersModelAliasLabel()}
                </span>
                <InputWell
                  id={`${idPrefix}-alias`}
                  radius="md"
                  data-testid="provider-model-modal-alias"
                  value={alias}
                  placeholder={messages.providersModelAliasPlaceholder()}
                  disabled={disabled}
                  onChange={(event) => setAlias(event.target.value)}
                />
              </label>
            </div>

            <div className="grid gap-1.5">
              <span className="flex items-center gap-1 text-xs font-semibold text-ink-secondary">
                {messages.providersModelNodeKindLabel()}
                {isEdit ? <Lock className="text-ink-muted" size={11} aria-hidden="true" /> : null}
              </span>
              <div
                className={SEGMENT_TRACK}
                role="group"
                aria-label={messages.providersModelNodeKindLabel()}
              >
                {NODE_KINDS.map((kind) => {
                  const active = nodeKind === kind;
                  return (
                    <button
                      key={kind}
                      className={cn(
                        "inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 truncate rounded-pill border-0 px-2 font-sans text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                        active
                          ? "bg-interactive-active text-ink-primary shadow-rim-subtle"
                          : "bg-transparent text-ink-muted hover:not-disabled:text-ink-primary",
                      )}
                      data-testid={`provider-model-modal-kind-${kind}`}
                      type="button"
                      aria-pressed={active}
                      disabled={disabled || isEdit}
                      onClick={() => resetForNodeKind(kind)}
                    >
                      {modelKindIcon(kind)}
                      {kindLabel(kind)}
                    </button>
                  );
                })}
              </div>
            </div>

            {nodeKind === "text" ? (
              <>
                <div className="grid gap-1.5">
                  <span className="text-xs font-semibold text-ink-secondary">
                    {messages.providersModelBindingProtocolLabel()}
                  </span>
                  <Select<string>
                    value={binding}
                    onValueChange={(nextValue) => {
                      if (typeof nextValue === "string") setBinding(nextValue);
                    }}
                  >
                    <SelectTrigger
                      className="font-medium hover:bg-input-hover"
                      data-testid="provider-model-modal-binding-select"
                      disabled={disabled}
                    >
                      <span className="truncate">{selectedLLMLabel}</span>
                    </SelectTrigger>
                    <SelectContent
                      align="start"
                      side="bottom"
                      sideOffset={6}
                      alignItemWithTrigger={false}
                      data-testid="provider-model-modal-binding-popup"
                    >
                      {llmOptions.map((option) => (
                        <SelectItem
                          key={option.binding}
                          value={option.binding}
                          data-testid={`provider-model-modal-binding-option-${option.binding}`}
                        >
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-2.5 border-t border-border-subtle pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <span
                      className="text-xs font-semibold text-ink-secondary"
                      data-testid="provider-model-modal-vision-label"
                    >
                      {messages.providersModelOverrideVision()}
                    </span>
                    <Switch
                      checked={displayVision}
                      disabled={disabled}
                      aria-label={messages.providersModelOverrideVision()}
                      data-testid="provider-model-modal-vision"
                      onCheckedChange={(checked) => setVisionOverride(checked)}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-1.5">
                      <span
                        className="text-xs font-semibold text-ink-secondary"
                        data-testid="provider-model-modal-reasoning-label"
                      >
                        {messages.providersModelOverrideReasoning()}
                      </span>
                      <Tooltip>
                        <TooltipTrigger
                          delay={0}
                          data-testid="provider-model-modal-reasoning-help"
                          render={
                            <button
                              type="button"
                              className={helpButtonClass}
                              aria-label={messages.providersModelOverrideReasoningTooltip()}
                            />
                          }
                        >
                          ?
                        </TooltipTrigger>
                        <TooltipContent side="top" align="center" className={tooltipClass}>
                          {messages.providersModelOverrideReasoningTooltip()}
                        </TooltipContent>
                      </Tooltip>
                    </span>
                    <Switch
                      checked={displayReasoning}
                      disabled={disabled}
                      aria-label={messages.providersModelOverrideReasoning()}
                      data-testid="provider-model-modal-reasoning"
                      onCheckedChange={(checked) => setReasoningOverride(checked)}
                    />
                  </div>
                  {displayReasoning ? (
                    <div className="flex flex-col gap-2" data-testid="provider-model-modal-efforts">
                      <span className="text-xs font-medium text-ink-muted">Thinking Effort</span>
                      <div
                        className="flex flex-wrap items-center gap-1.5 py-px"
                        role="group"
                        aria-label="Thinking Effort"
                      >
                        {candidateEfforts.map((level) => {
                          const pressed = activeEfforts.includes(level);
                          return (
                            <button
                              key={level}
                              type="button"
                              className="effort-level-pill"
                              data-testid={`provider-model-modal-effort-${level}`}
                              aria-pressed={pressed}
                              disabled={disabled}
                              onClick={() => toggleEffort(level)}
                            >
                              {reasoningEffortLabel(level)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  <div className="flex items-start justify-between gap-3">
                    <span className="flex h-8 items-center gap-1.5">
                      <span
                        className="text-xs font-semibold text-ink-secondary"
                        data-testid="provider-model-modal-max-output-label"
                      >
                        {messages.providersModelOverrideMaxOutput()}
                      </span>
                      <Tooltip>
                        <TooltipTrigger
                          delay={0}
                          data-testid="provider-model-modal-max-output-help"
                          render={
                            <button
                              type="button"
                              className={helpButtonClass}
                              aria-label={messages.providersModelOverrideMaxOutputTooltip()}
                            />
                          }
                        >
                          ?
                        </TooltipTrigger>
                        <TooltipContent side="top" align="center" className={tooltipClass}>
                          {messages.providersModelOverrideMaxOutputTooltip()}
                        </TooltipContent>
                      </Tooltip>
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col items-end gap-1.5">
                      <InputWell
                        className="w-[116px] text-right"
                        inputClassName="text-right tabular-nums"
                        radius="md"
                        type="text"
                        inputMode="numeric"
                        data-testid="provider-model-modal-max-output"
                        value={maxOutput}
                        placeholder={messages.providersModelOverrideDefaultPlaceholder()}
                        disabled={disabled}
                        onChange={(event) => {
                          setMaxOutput(event.target.value.replace(/\D+/g, ""));
                          setMaxOutputTouched(true);
                        }}
                      />
                      <div className="flex flex-wrap justify-end gap-1">
                        {SIZE_PICKS.map((pick) => {
                          const active = parsedMax === pick.value && maxOutput.trim() !== "";
                          return (
                            <button
                              key={pick.value}
                              className={cn(
                                "h-5 cursor-pointer rounded-pill border px-1.5 font-mono text-[11px] font-medium tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                                active
                                  ? "border-border-emphasis bg-interactive-active text-ink-primary"
                                  : "border-border-subtle bg-transparent text-ink-muted hover:text-ink-primary",
                              )}
                              data-testid={`provider-model-modal-size-${pick.value}`}
                              type="button"
                              aria-pressed={active}
                              disabled={disabled}
                              onClick={() => {
                                setMaxOutput(active ? "" : String(pick.value));
                                setMaxOutputTouched(true);
                              }}
                            >
                              {pick.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="grid gap-1.5">
                  <span className="text-xs font-semibold text-ink-secondary">
                    {messages.providersModelBindingModeLabel()}
                  </span>
                  <div
                    className={SEGMENT_TRACK}
                    role="group"
                    aria-label={messages.providersModelBindingModeLabel()}
                  >
                    {(["builtin", "protocol"] as const).map((modeOption) => {
                      const selected = bindingMode === modeOption;
                      return (
                        <button
                          key={modeOption}
                          className={cn(
                            "inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center truncate rounded-pill border-0 px-2 font-sans text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                            selected
                              ? "bg-interactive-active text-ink-primary shadow-rim-subtle"
                              : "bg-transparent text-ink-muted hover:not-disabled:text-ink-primary",
                          )}
                          data-testid={`provider-model-modal-mode-${modeOption}`}
                          type="button"
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => selectBindingMode(modeOption)}
                        >
                          {modeOption === "builtin"
                            ? messages.providersModelBindingModeSameAs()
                            : messages.providersModelBindingModeProtocol()}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="grid gap-1.5">
                  <span className="text-xs font-semibold text-ink-secondary">
                    {bindingMode === "builtin"
                      ? messages.providersModelSameAsPlaceholder()
                      : messages.providersModelBindingProtocolLabel()}
                  </span>
                  <Select<string>
                    value={binding}
                    onValueChange={(nextValue) => {
                      if (typeof nextValue === "string") setBinding(nextValue);
                    }}
                  >
                    <SelectTrigger
                      className="font-medium hover:bg-input-hover"
                      data-testid="provider-model-modal-binding-select"
                      disabled={disabled || !hasMediaOptions}
                    >
                      {bindingMode === "protocol" && selectedProtocol ? (
                        <span className="inline-flex min-w-0 items-baseline gap-2 overflow-hidden">
                          {selectedProtocol.namespace_name ? (
                            <span className="shrink-0 font-medium text-ink-primary">
                              {selectedProtocol.namespace_name}
                            </span>
                          ) : null}
                          <span className="truncate font-mono text-xs text-ink-secondary">
                            {selectedProtocol.endpoint_path ||
                              selectedProtocol.display_name ||
                              selectedProtocol.protocol_id}
                          </span>
                        </span>
                      ) : null}
                      {bindingMode === "builtin" && selectedBuiltin ? (
                        <span className="inline-flex min-w-0 items-baseline gap-2 overflow-hidden">
                          {selectedBuiltin.namespace_name ? (
                            <span className="shrink-0 font-medium text-ink-primary">
                              {selectedBuiltin.namespace_name}
                            </span>
                          ) : null}
                          <span className="truncate text-ink-secondary">
                            {selectedBuiltin.display_name}
                          </span>
                        </span>
                      ) : null}
                      {!(
                        (bindingMode === "protocol" && selectedProtocol) ||
                        (bindingMode === "builtin" && selectedBuiltin)
                      ) ? (
                        <span className="truncate">{binding}</span>
                      ) : null}
                    </SelectTrigger>
                    <SelectContent
                      align="start"
                      side="bottom"
                      sideOffset={6}
                      alignItemWithTrigger={false}
                      data-testid="provider-model-modal-binding-popup"
                    >
                      {bindingMode === "protocol"
                        ? protocolGroups.map((group) => (
                            <div key={group.namespace} className="flex flex-col gap-1">
                              {group.namespaceName ? (
                                <div
                                  className="px-2.5 pt-1 pb-0.5 text-[11px] font-semibold text-ink-muted"
                                  data-testid={`provider-model-modal-protocol-group-${group.namespace}`}
                                >
                                  {group.namespaceName}
                                </div>
                              ) : null}
                              {group.items.map((item) => (
                                <SelectItem
                                  key={item.binding}
                                  value={item.binding}
                                  className="items-start! rounded-sm! px-2.5! py-2!"
                                  data-testid={`provider-model-modal-binding-option-${item.binding}`}
                                >
                                  <span className="flex min-w-0 flex-col gap-0.5">
                                    <span className="font-mono text-xs font-semibold leading-[1.35] text-ink-primary">
                                      {item.endpoint_path || item.display_name || item.protocol_id}
                                    </span>
                                    {item.example_models && item.example_models.length > 0 ? (
                                      <span className="break-words text-[11px] leading-[1.45] text-ink-muted">
                                        {item.example_models.join(", ")}
                                      </span>
                                    ) : null}
                                  </span>
                                </SelectItem>
                              ))}
                            </div>
                          ))
                        : builtinModels.map((item) => (
                            <SelectItem
                              key={item.binding}
                              value={item.binding}
                              data-testid={`provider-model-modal-binding-option-${item.binding}`}
                            >
                              <span className="inline-flex min-w-0 items-baseline gap-2">
                                {item.namespace_name ? (
                                  <span className="shrink-0 font-medium text-ink-primary">
                                    {item.namespace_name}
                                  </span>
                                ) : null}
                                <span className="truncate text-ink-secondary">
                                  {item.display_name}
                                </span>
                              </span>
                            </SelectItem>
                          ))}
                    </SelectContent>
                  </Select>
                </div>
              </>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-border-subtle bg-base px-[18px] py-3">
            <Button
              data-testid="provider-model-modal-cancel"
              type="button"
              size="sm"
              disabled={disabled}
              onClick={onCancel}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              data-testid="provider-model-modal-confirm"
              type="button"
              variant="primary"
              size="sm"
              disabled={confirmDisabled}
              onClick={confirm}
            >
              {messages.sharedActionConfirm()}
            </Button>
          </div>
        </DialogContent>
      </TooltipProvider>
    </Dialog>
  );
}
