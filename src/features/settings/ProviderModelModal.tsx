import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { Check, LoaderCircle, Lock, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  MediaProtocolInfo,
  ReasoningEffort,
  RegistryCatalog,
  ResolveTextModelInput,
  TextModelInput,
  TextModelView,
  TextOverrides,
} from "@/api/client";
import { mediaKindLabel, reasoningEffortLabel } from "@/lib/catalogLabels";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  catalogBindingDisplayName,
  catalogBindingResolved,
  cloneTextOverrides,
  findPresetBuiltin,
  textModelViewSignature,
  textOverridesEqual,
  type ProviderDraftModel,
} from "./providerDraft";
import { SameAsCombobox } from "./SameAsCombobox";
import { SEGMENT_TRACK, modelKindIcon } from "./settingsShared";
import { parseNonNegativeInteger, useTextModelResolution } from "./useTextModelResolution";

const NODE_KINDS = ["video", "image", "audio", "text"] as const;
const ALL_EFFORT_LEVELS: readonly ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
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
  liveModel?: ProviderDraftModel | null;
  initialNodeKind: string;
  catalog: RegistryCatalog | undefined;
  presetID: string;
  providerID?: string;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: (model: ProviderDraftModel) => void;
}

export function ProviderModelModal({
  mode,
  initialModel,
  liveModel,
  initialNodeKind,
  catalog,
  presetID,
  providerID,
  disabled = false,
  onCancel,
  onConfirm,
}: ProviderModelModalProps): JSX.Element {
  const { messages } = useLocale();
  const isEdit = mode === "edit";
  const idPrefix = useId();
  const initialText = initialModel?.text;
  const savedText = isEdit ? liveModel?.text : undefined;
  const savedTextSignature = textModelViewSignature(savedText);
  const syncedSavedTextRef = useRef(savedTextSignature);
  const [modelID, setModelID] = useState(initialModel?.model_id ?? "");
  const [alias, setAlias] = useState(initialModel?.alias ?? "");
  const [nodeKind, setNodeKind] = useState(initialModel?.node_kind ?? initialNodeKind);
  const initialMediaMode: BindingMode = initialModel?.binding.startsWith("protocol/")
    ? "protocol"
    : "builtin";
  const [bindingMode, setBindingMode] = useState<BindingMode>(initialMediaMode);
  const [binding, setBindingState] = useState(() => {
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
  const bindingRef = useRef(binding);
  const commitBinding = (nextBinding: string): void => {
    bindingRef.current = nextBinding;
    setBindingState(nextBinding);
  };
  const resolution = useTextModelResolution({
    mode,
    modelID,
    nodeKind,
    providerID,
    initialText,
    disabled,
    onDefaultProtocol: commitBinding,
  });
  const { textView, sameAs, maxOutput, maxOutputTouched, intendedSameAs, intendedOverrides } =
    resolution;
  const [confirming, setConfirming] = useState(false);
  const modalInputRef = useRef({ modelID, alias, nodeKind });
  modalInputRef.current = { modelID, alias, nodeKind };

  useEffect(() => {
    if (!isEdit || nodeKind !== "text" || !savedText) return;
    if (savedTextSignature === syncedSavedTextRef.current) return;
    const normalizedSameAs = intendedSameAs.trim();
    if (normalizedSameAs !== (savedText.same_as ?? "").trim()) return;
    syncedSavedTextRef.current = savedTextSignature;
    const normalizedOverrides = cloneTextOverrides(intendedOverrides);
    if (textOverridesEqual(normalizedOverrides, savedText.overrides)) {
      resolution.applySavedText(savedText);
      return;
    }
    const trimmed = modelID.trim();
    if (!trimmed) return;
    resolution.resolveSavedText({
      model_id: trimmed,
      ...(providerID ? { provider_id: providerID } : {}),
      text: {
        ...(normalizedSameAs ? { same_as: normalizedSameAs } : {}),
        ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}),
      },
    });
  }, [
    isEdit,
    nodeKind,
    savedText,
    savedTextSignature,
    modelID,
    providerID,
    intendedSameAs,
    intendedOverrides,
  ]);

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

  const effective = textView?.effective;
  const displayVision = effective?.vision ?? false;
  const displayReasoning = effective?.reasoning ?? false;
  const candidateEfforts: readonly ReasoningEffort[] =
    effective?.available_efforts && effective.available_efforts.length > 0
      ? effective.available_efforts
      : ALL_EFFORT_LEVELS;
  const activeEfforts: readonly ReasoningEffort[] =
    effective?.enabled_efforts && effective.enabled_efforts.length > 0
      ? effective.enabled_efforts
      : candidateEfforts;
  const parsedMax = maxOutput.trim() === "" ? null : parseNonNegativeInteger(maxOutput);
  const maxOutputInvalid = maxOutputTouched && maxOutput.trim() !== "" && parsedMax === null;
  const baselineMaxOutput = resolution.currentBaseline?.max_output_tokens ?? 0;
  const defaultMaxOutputTokens =
    baselineMaxOutput > 0 ? baselineMaxOutput : (effective?.max_output_tokens ?? 0);
  const maxOutputPlaceholder =
    defaultMaxOutputTokens > 0
      ? String(defaultMaxOutputTokens)
      : messages.providersModelOverrideDefaultPlaceholder();

  const selectBinding = (nextBinding: string): void => {
    resolution.markProtocolTouched();
    commitBinding(nextBinding);
  };

  const toggleVision = (checked: boolean): void => {
    const baselineVision = resolution.currentBaseline?.vision ?? false;
    const next: TextOverrides = { ...resolution.intendedOverrides };
    if (resolution.baselineKnown && checked === baselineVision) delete next.vision;
    else next.vision = checked;
    resolution.applyOverrides(next);
  };

  const toggleReasoning = (checked: boolean): void => {
    const baselineReasoning = resolution.currentBaseline?.reasoning ?? false;
    const next: TextOverrides = { ...resolution.intendedOverrides };
    if (resolution.baselineKnown && checked === baselineReasoning) delete next.reasoning;
    else next.reasoning = checked;
    resolution.applyOverrides(next);
  };

  const toggleEffort = (level: ReasoningEffort): void => {
    const liveOverrides = resolution.intendedOverrides;
    const disabledInAvailable = (liveOverrides?.disabled_efforts ?? []).filter((effort) =>
      candidateEfforts.includes(effort),
    );
    const active = candidateEfforts.filter((effort) => !disabledInAvailable.includes(effort));
    const effectiveActive = active.length > 0 ? active : [...candidateEfforts];
    const currentlyEnabled = effectiveActive.includes(level);
    if (currentlyEnabled && effectiveActive.length <= 1) return;
    const nextSet = new Set<ReasoningEffort>(effectiveActive);
    if (currentlyEnabled) nextSet.delete(level);
    else nextSet.add(level);
    const hiddenInAvailable = candidateEfforts.filter((effort) => !nextSet.has(effort));
    const preservedHidden = (liveOverrides?.disabled_efforts ?? []).filter(
      (effort) => !candidateEfforts.includes(effort),
    );
    const merged = ALL_EFFORT_LEVELS.filter(
      (effort) => hiddenInAvailable.includes(effort) || preservedHidden.includes(effort),
    );
    const next: TextOverrides = { ...liveOverrides };
    if (merged.length > 0) next.disabled_efforts = [...merged];
    else delete next.disabled_efforts;
    resolution.applyOverrides(next);
  };

  const resetForNodeKind = (nextKind: string): void => {
    resolution.resetForNodeKind(nextKind);
    setNodeKind(nextKind);
    setBindingMode("builtin");
    if (nextKind === "text") {
      commitBinding(
        llmOptions.some((option) => option.binding === "llm/openai_chat")
          ? "llm/openai_chat"
          : (llmOptions[0]?.binding ?? "llm/openai_chat"),
      );
      return;
    }
    commitBinding(
      catalog?.builtin_media_models.find((item) => item.node_kind === nextKind)?.binding ??
        catalog?.media_protocols.find((item) => item.node_kind === nextKind)?.binding ??
        "",
    );
  };

  const handleModelIDChange = (value: string, composing: boolean): void => {
    setModelID(value);
    resolution.handleModelIDChange(value, composing);
  };

  const selectBindingMode = (nextMode: BindingMode): void => {
    setBindingMode(nextMode);
    if (nextMode === "builtin") {
      commitBinding(builtinModels[0]?.binding ?? "");
      return;
    }
    commitBinding(mediaProtocols[0]?.binding ?? "");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (!confirming) onCancel();
  };

  const confirm = async (): Promise<void> => {
    const trimmedID = modelID.trim();
    if (!trimmedID || !binding || maxOutputInvalid || confirming) return;
    let nextText: TextModelView | undefined;
    if (nodeKind === "text") {
      setConfirming(true);
      const settled = await resolution.settleBeforeConfirm();
      if (!settled) {
        setConfirming(false);
        return;
      }
      const settledParsedMax =
        settled.maxOutput.trim() === "" ? null : parseNonNegativeInteger(settled.maxOutput);
      const settledMaxInvalid =
        settled.maxOutputTouched && settled.maxOutput.trim() !== "" && settledParsedMax === null;
      if (settledMaxInvalid) {
        setConfirming(false);
        return;
      }
      const normalizedOverrides = cloneTextOverrides(settled.intent.overrides);
      const settledSameAs = settled.intent.sameAs.trim();
      const explicitText: TextModelInput = {
        ...(settledSameAs ? { same_as: settledSameAs } : {}),
        ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}),
      };
      const useAutoMatch = !isEdit && !settled.intent.explicit;
      const latestID = modalInputRef.current.modelID.trim();
      if (!latestID) {
        setConfirming(false);
        return;
      }
      const request: ResolveTextModelInput = {
        model_id: latestID,
        ...(providerID ? { provider_id: providerID } : {}),
        ...(useAutoMatch ? {} : { text: explicitText }),
      };
      const resolved = await resolution.resolveForSubmit(request);
      if (!resolved) {
        setConfirming(false);
        return;
      }
      nextText = resolved.text;
    }
    const latest = modalInputRef.current;
    const finalModelID = latest.modelID.trim();
    const finalAlias = latest.alias.trim();
    const finalNodeKind = latest.nodeKind;
    const finalBinding = bindingRef.current;
    if (!finalModelID || !finalBinding) {
      setConfirming(false);
      return;
    }
    let bindingStatus = initialModel?.binding_status ?? "resolved";
    let bindingDisplayName = initialModel?.binding_display_name ?? "";
    if (initialModel && finalBinding === initialModel.binding) {
      if (initialModel.binding_status === "unavailable") {
        bindingStatus = "unavailable";
        bindingDisplayName = initialModel.binding_display_name || finalBinding;
      } else if (!bindingDisplayName) {
        bindingDisplayName = catalogBindingDisplayName(catalog, finalBinding);
      }
    } else if (catalogBindingResolved(catalog, finalBinding)) {
      bindingStatus = "resolved";
      bindingDisplayName = catalogBindingDisplayName(catalog, finalBinding);
    } else {
      bindingStatus = "unavailable";
      bindingDisplayName = finalBinding;
    }
    const presetBuiltin = findPresetBuiltin(catalog, presetID, finalModelID);
    const builtin =
      presetBuiltin ??
      catalog?.presets
        .flatMap((preset) => preset.builtin_models)
        .find((item) => item.model_id === finalModelID);
    const source = initialModel?.source ?? "manual";
    let canDelete: boolean;
    if (finalNodeKind === "text") {
      canDelete = !presetBuiltin;
    } else {
      const pureBuiltin =
        source === "builtin" &&
        Boolean(builtin) &&
        finalBinding === builtin?.binding &&
        finalAlias === "";
      canDelete = !pureBuiltin;
    }
    const nextModel: ProviderDraftModel = {
      model_id: finalModelID,
      display_name: finalAlias || builtin?.display_name || finalModelID,
      ...(finalAlias ? { alias: finalAlias } : {}),
      node_kind: finalNodeKind,
      source,
      enabled: initialModel?.enabled ?? true,
      configured: finalNodeKind === "text" ? true : (initialModel?.configured ?? true),
      binding: finalBinding,
      binding_status: bindingStatus,
      binding_display_name: bindingDisplayName || finalBinding,
      stale: initialModel?.stale ?? false,
      can_configure: true,
      can_delete: canDelete,
      ...(nextText ? { text: nextText } : {}),
    };
    setConfirming(false);
    onConfirm(nextModel);
  };

  const confirmDisabled = disabled || confirming || !modelID.trim() || !binding || maxOutputInvalid;

  const tooltipClass = "max-w-[260px]";
  const helpButtonClass =
    "grid size-[18px] flex-none cursor-help place-items-center rounded-full border border-border-strong bg-transparent p-0 text-[11px] font-semibold text-ink-secondary transition-colors duration-150 ease-optical hover:border-border-emphasis hover:bg-interactive-hover hover:text-ink-primary";

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !confirming) onCancel();
      }}
    >
      <TooltipProvider>
        <DialogContent
          className="flex max-h-[calc(100vh-32px)] w-[min(512px,calc(100vw-32px))] flex-col overflow-hidden p-0"
          data-testid="provider-model-modal"
          onKeyDown={handleKeyDown}
        >
          <header className="ui-dialog-header flex-none border-b border-border-subtle px-[18px] py-3.5">
            <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
              {isEdit
                ? messages.providersModelModalEditTitle()
                : messages.providersModelModalAddTitle()}
            </DialogTitle>
            <button
              className="ui-dialog-close"
              data-testid="provider-model-modal-close"
              type="button"
              aria-label={messages.sharedActionClose()}
              disabled={disabled || confirming}
              onClick={onCancel}
            >
              <XIcon size={15} aria-hidden="true" />
            </button>
          </header>

          <div className="scroll-fade-bottom flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] pt-4 pb-6">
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
                  radius="sm"
                  data-testid="provider-model-modal-id"
                  value={modelID}
                  disabled={disabled || isEdit}
                  onChange={(event) =>
                    handleModelIDChange(
                      event.target.value,
                      (event.nativeEvent as { isComposing?: boolean }).isComposing === true,
                    )
                  }
                  onCompositionStart={() => resolution.handleCompositionStart()}
                  onCompositionEnd={(event) =>
                    resolution.handleCompositionEnd(event.currentTarget.value)
                  }
                  onPaste={() => resolution.handlePaste()}
                  onBlur={() => resolution.handleBlur()}
                />
              </label>
              <label className="grid min-w-0 gap-1.5" htmlFor={`${idPrefix}-alias`}>
                <span className="text-xs font-semibold text-ink-secondary">
                  {messages.providersModelAliasLabel()}
                </span>
                <InputWell
                  id={`${idPrefix}-alias`}
                  radius="sm"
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
                        "inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 truncate rounded-xs border-0 px-2 font-sans text-xs font-semibold transition-[background-color,color,transform] duration-150 ease-optical active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45",
                        active
                          ? "bg-interactive-active text-ink-primary"
                          : "bg-transparent text-ink-muted hover:not-disabled:bg-interactive-subtle hover:not-disabled:text-ink-primary",
                      )}
                      data-testid={`provider-model-modal-kind-${kind}`}
                      type="button"
                      aria-pressed={active}
                      disabled={disabled || isEdit}
                      onClick={() => resetForNodeKind(kind)}
                    >
                      {modelKindIcon(kind)}
                      {mediaKindLabel(kind)}
                    </button>
                  );
                })}
              </div>
            </div>

            {nodeKind === "text" ? (
              <>
                <div className="grid gap-1.5">
                  <span className="flex items-center gap-1.5">
                    <span
                      className="text-xs font-semibold text-ink-secondary"
                      data-testid="provider-model-modal-same-as-label"
                    >
                      {messages.providersModelSameAsLabel()}
                    </span>
                    <Tooltip>
                      <TooltipTrigger
                        delay={0}
                        data-testid="provider-model-modal-same-as-help"
                        render={
                          <button
                            type="button"
                            className={helpButtonClass}
                            aria-label={messages.providersModelSameAsTooltip()}
                          />
                        }
                      >
                        ?
                      </TooltipTrigger>
                      <TooltipContent side="top" align="center" className={tooltipClass}>
                        {messages.providersModelSameAsTooltip()}
                      </TooltipContent>
                    </Tooltip>
                  </span>
                  <SameAsCombobox
                    label={messages.providersModelSameAsLabel()}
                    value={sameAs}
                    missing={textView?.same_as_status === "missing"}
                    disabled={disabled || !modelID.trim()}
                    onSelect={resolution.selectSameAs}
                    onClear={resolution.clearSameAs}
                  />
                </div>

                <div className="grid gap-1.5">
                  <span
                    id={`${idPrefix}-llm-protocol-label`}
                    className="text-xs font-semibold text-ink-secondary"
                  >
                    {messages.providersModelBindingProtocolLabel()}
                  </span>
                  <Select<string>
                    value={binding}
                    onValueChange={(nextValue) => {
                      if (typeof nextValue === "string") selectBinding(nextValue);
                    }}
                  >
                    <SelectTrigger
                      className="font-medium hover:bg-input-hover"
                      data-testid="provider-model-modal-binding-select"
                      aria-labelledby={`${idPrefix}-llm-protocol-label`}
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
                      onCheckedChange={toggleVision}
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
                      onCheckedChange={toggleReasoning}
                    />
                  </div>
                  {displayReasoning ? (
                    <div className="flex flex-col gap-2" data-testid="provider-model-modal-efforts">
                      <span className="text-xs font-medium text-ink-secondary">
                        {messages.panelThinkingEffortLabel()}
                      </span>
                      <div
                        className="flex flex-wrap items-center gap-1.5 py-px"
                        role="group"
                        aria-label={messages.panelThinkingEffortLabel()}
                      >
                        {candidateEfforts.map((level) => {
                          const pressed = activeEfforts.includes(level);
                          return (
                            <button
                              key={level}
                              type="button"
                              className={cn(
                                "inline-flex h-[26px] cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-sm border px-2.5 text-xs select-none transition-[background-color,border-color,color,transform] duration-150 ease-optical active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45",
                                pressed
                                  ? "border-border-emphasis bg-interactive-strong font-semibold text-ink-primary hover:not-disabled:border-ink-primary/50 hover:not-disabled:bg-interactive-strong"
                                  : "border-border-subtle bg-input font-medium text-ink-muted hover:not-disabled:border-border-strong hover:not-disabled:text-ink-secondary",
                              )}
                              data-testid={`provider-model-modal-effort-${level}`}
                              aria-pressed={pressed}
                              disabled={disabled}
                              onClick={() => toggleEffort(level)}
                            >
                              {pressed ? (
                                <Check
                                  size={11}
                                  strokeWidth={2.5}
                                  className="shrink-0 text-ink-primary"
                                  aria-hidden="true"
                                />
                              ) : null}
                              {reasoningEffortLabel(level)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  <div className="flex items-start justify-between gap-3">
                    <span className="flex h-[34px] items-center gap-1.5">
                      <label
                        htmlFor={`${idPrefix}-max-output`}
                        className="text-xs font-semibold text-ink-secondary"
                        data-testid="provider-model-modal-max-output-label"
                      >
                        {messages.providersModelOverrideMaxOutput()}
                      </label>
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
                        id={`${idPrefix}-max-output`}
                        className={cn(
                          "w-[120px] text-right",
                          maxOutputInvalid &&
                            "border-status-failed-border! focus:border-status-failed!",
                        )}
                        inputClassName="text-right tabular-nums"
                        radius="sm"
                        type="text"
                        inputMode="numeric"
                        aria-invalid={maxOutputInvalid ? "true" : undefined}
                        aria-describedby={
                          maxOutputInvalid ? `${idPrefix}-max-output-error` : undefined
                        }
                        data-testid="provider-model-modal-max-output"
                        value={maxOutput}
                        placeholder={maxOutputPlaceholder}
                        disabled={disabled}
                        onChange={(event) => resolution.updateMaxOutput(event.target.value, true)}
                      />
                      <div className="flex flex-wrap justify-end gap-1">
                        {SIZE_PICKS.map((pick) => {
                          const active = parsedMax === pick.value && maxOutput.trim() !== "";
                          return (
                            <button
                              key={pick.value}
                              className={cn(
                                "h-[22px] cursor-pointer rounded-pill border px-2 font-mono text-[11px] font-medium tabular-nums transition-[background-color,border-color,color,transform] duration-150 ease-optical active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45",
                                active
                                  ? "border-border-emphasis bg-interactive-active text-ink-primary"
                                  : "border-border-subtle bg-transparent text-ink-muted hover:border-border-strong hover:text-ink-primary",
                              )}
                              data-testid={`provider-model-modal-size-${pick.value}`}
                              type="button"
                              aria-pressed={active}
                              disabled={disabled}
                              onClick={() =>
                                resolution.updateMaxOutput(active ? "" : String(pick.value), true)
                              }
                            >
                              {pick.label}
                            </button>
                          );
                        })}
                      </div>
                      {maxOutputInvalid ? (
                        <span
                          id={`${idPrefix}-max-output-error`}
                          className="text-right text-[11px] leading-normal text-status-failed"
                          data-testid="provider-model-modal-max-output-error"
                          role="alert"
                        >
                          {messages.providersModelOverrideMaxOutputInvalid()}
                        </span>
                      ) : null}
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
                            "inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center truncate rounded-xs border-0 px-2 font-sans text-xs font-semibold transition-[background-color,color,transform] duration-150 ease-optical active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45",
                            selected
                              ? "bg-interactive-active text-ink-primary"
                              : "bg-transparent text-ink-muted hover:not-disabled:bg-interactive-subtle hover:not-disabled:text-ink-primary",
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
                  <span
                    id={`${idPrefix}-media-binding-label`}
                    className="text-xs font-semibold text-ink-secondary"
                  >
                    {bindingMode === "builtin"
                      ? messages.providersModelSameAsPlaceholder()
                      : messages.providersModelBindingProtocolLabel()}
                  </span>
                  <Select<string>
                    value={binding}
                    onValueChange={(nextValue) => {
                      if (typeof nextValue === "string") commitBinding(nextValue);
                    }}
                  >
                    <SelectTrigger
                      className="font-medium hover:bg-input-hover"
                      data-testid="provider-model-modal-binding-select"
                      aria-labelledby={`${idPrefix}-media-binding-label`}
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

          {nodeKind === "text" && resolution.resolveError ? (
            <p
              className="m-0 flex-none border-t border-status-failed-border bg-status-failed-soft px-[18px] py-2 text-xs leading-normal text-status-failed"
              data-testid="provider-model-modal-error"
              role="alert"
            >
              {resolution.resolveError}
            </p>
          ) : null}

          <div className="flex flex-none items-center justify-end gap-2 border-t border-border-subtle bg-base px-[18px] py-3">
            <Button
              data-testid="provider-model-modal-cancel"
              type="button"
              size="md"
              disabled={disabled || confirming}
              onClick={onCancel}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              data-testid="provider-model-modal-confirm"
              type="button"
              variant="primary"
              size="md"
              disabled={confirmDisabled}
              aria-busy={confirming || undefined}
              onClick={() => void confirm()}
            >
              {confirming ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
              {messages.sharedActionConfirm()}
            </Button>
          </div>
        </DialogContent>
      </TooltipProvider>
    </Dialog>
  );
}
