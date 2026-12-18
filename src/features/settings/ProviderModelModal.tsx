import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from "react";
import { Lock, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/api/client";
import type {
  MediaProtocolInfo,
  ReasoningEffort,
  RegistryCatalog,
  ResolveTextModelInput,
  TextModelInput,
  TextModelResolution,
  TextModelView,
  TextOverrides,
} from "@/api/client";
import { reasoningEffortLabel } from "@/lib/catalogLabels";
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

function parsePositiveInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return value > 0 ? value : null;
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
  const [textView, setTextView] = useState<TextModelView | undefined>(initialText);
  const [maxOutput, setMaxOutput] = useState<string>(() => {
    const value = initialText?.overrides?.max_output_tokens;
    return typeof value === "number" ? String(value) : "";
  });
  const [maxOutputTouched, setMaxOutputTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [matchNonce, setMatchNonce] = useState(0);
  const protocolTouchedRef = useRef(isEdit);
  const requestSeqRef = useRef(0);
  const sameAs = textView?.same_as ?? "";
  const overrides = textView?.overrides;

  const applyResolution = (resolution: TextModelResolution, syncMaxOutput: boolean): void => {
    setTextView(resolution.text);
    if (syncMaxOutput) {
      const nextMaxOutput = resolution.text.overrides?.max_output_tokens;
      setMaxOutput(typeof nextMaxOutput === "number" ? String(nextMaxOutput) : "");
      setMaxOutputTouched(false);
    }
    if (!isEdit && !protocolTouchedRef.current && resolution.default_protocol) {
      setBinding(resolution.default_protocol);
    }
  };

  useEffect(() => {
    if (!isEdit || nodeKind !== "text" || !savedText) return;
    if (savedTextSignature === syncedSavedTextRef.current) return;
    if (sameAs.trim() !== (savedText.same_as ?? "").trim()) return;
    syncedSavedTextRef.current = savedTextSignature;
    const normalizedOverrides = cloneTextOverrides(overrides);
    if (textOverridesEqual(normalizedOverrides, savedText.overrides)) {
      setTextView(savedText);
      return;
    }
    const trimmed = modelID.trim();
    if (!trimmed) return;
    const seq = ++requestSeqRef.current;
    void api.generation
      .resolveTextModel({
        model_id: trimmed,
        ...(providerID ? { provider_id: providerID } : {}),
        text: {
          ...(sameAs.trim() ? { same_as: sameAs.trim() } : {}),
          ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}),
        },
      })
      .then((resolution) => {
        if (requestSeqRef.current !== seq) return;
        setTextView(resolution.text);
      })
      .catch(() => {});
  }, [isEdit, nodeKind, savedText, savedTextSignature, modelID, providerID, sameAs, overrides]);

  useEffect(() => {
    if (nodeKind !== "text" || isEdit) return;
    const seq = ++requestSeqRef.current;
    const trimmed = modelID.trim();
    if (!trimmed) {
      setTextView(undefined);
      return;
    }
    let cancelled = false;
    void api.generation
      .resolveTextModel({
        model_id: trimmed,
        ...(providerID ? { provider_id: providerID } : {}),
      })
      .then((resolution) => {
        if (cancelled || requestSeqRef.current !== seq) return;
        applyResolution(resolution, true);
      })
      .catch(() => {
        if (cancelled || requestSeqRef.current !== seq) return;
        setTextView(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeKind, modelID, isEdit, providerID, matchNonce]);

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

  const effective = textView?.effective;
  const displayVision = effective?.vision ?? false;
  const displayReasoning = effective?.reasoning ?? false;
  const candidateEfforts: readonly ReasoningEffort[] = effective?.available_efforts ?? [];
  const activeEfforts: readonly ReasoningEffort[] = effective?.enabled_efforts ?? [];
  const parsedMax = maxOutput.trim() === "" ? null : parsePositiveInteger(maxOutput);
  const maxOutputInvalid = maxOutputTouched && maxOutput.trim() !== "" && parsedMax === null;

  const applyOverrides = (nextRaw: TextOverrides | undefined): void => {
    const trimmed = modelID.trim();
    if (!trimmed) return;
    const next = cloneTextOverrides(nextRaw);
    const seq = ++requestSeqRef.current;
    void api.generation
      .resolveTextModel({
        model_id: trimmed,
        ...(providerID ? { provider_id: providerID } : {}),
        text: {
          ...(sameAs.trim() ? { same_as: sameAs.trim() } : {}),
          ...(next ? { overrides: next } : {}),
        },
      })
      .then((resolution) => {
        if (requestSeqRef.current !== seq) return;
        applyResolution(resolution, false);
      })
      .catch(() => {});
  };

  const selectBinding = (nextBinding: string): void => {
    protocolTouchedRef.current = true;
    setBinding(nextBinding);
  };

  const selectSameAs = (nextSameAs: string): void => {
    const trimmed = modelID.trim();
    if (!trimmed || disabled) return;
    const seq = ++requestSeqRef.current;
    void api.generation
      .resolveTextModel({
        model_id: trimmed,
        ...(providerID ? { provider_id: providerID } : {}),
        text: { same_as: nextSameAs },
      })
      .then((resolution) => {
        if (requestSeqRef.current !== seq) return;
        applyResolution(resolution, true);
      })
      .catch(() => {});
  };

  const clearSameAs = (): void => {
    const trimmed = modelID.trim();
    if (!trimmed || disabled) return;
    const seq = ++requestSeqRef.current;
    setMaxOutput("");
    setMaxOutputTouched(false);
    void api.generation
      .resolveTextModel({
        model_id: trimmed,
        ...(providerID ? { provider_id: providerID } : {}),
        text: {},
      })
      .then((resolution) => {
        if (requestSeqRef.current !== seq) return;
        applyResolution(resolution, true);
      })
      .catch(() => {});
  };

  const toggleVision = (checked: boolean): void => {
    const baselineVision = textView?.baseline?.vision ?? false;
    const next: TextOverrides = { ...overrides };
    if (checked === baselineVision) delete next.vision;
    else next.vision = checked;
    applyOverrides(next);
  };

  const toggleReasoning = (checked: boolean): void => {
    const baselineReasoning = textView?.baseline?.reasoning ?? false;
    const next: TextOverrides = { ...overrides };
    if (checked === baselineReasoning) delete next.reasoning;
    else next.reasoning = checked;
    applyOverrides(next);
  };

  const toggleEffort = (level: ReasoningEffort): void => {
    const currentlyEnabled = activeEfforts.includes(level);
    if (currentlyEnabled && activeEfforts.length <= 1) return;
    const nextSet = new Set<ReasoningEffort>(activeEfforts);
    if (currentlyEnabled) nextSet.delete(level);
    else nextSet.add(level);
    const hiddenInAvailable = candidateEfforts.filter((effort) => !nextSet.has(effort));
    const preservedHidden = (overrides?.disabled_efforts ?? []).filter(
      (effort) => !candidateEfforts.includes(effort),
    );
    const merged = ALL_EFFORT_LEVELS.filter(
      (effort) => hiddenInAvailable.includes(effort) || preservedHidden.includes(effort),
    );
    const next: TextOverrides = { ...overrides };
    if (merged.length > 0) next.disabled_efforts = [...merged];
    else delete next.disabled_efforts;
    applyOverrides(next);
  };

  const updateMaxOutput = (raw: string, touched: boolean): void => {
    const nextValue = raw.replace(/\D+/g, "");
    setMaxOutput(nextValue);
    if (touched) setMaxOutputTouched(true);
    const next: TextOverrides = { ...overrides };
    if (nextValue.trim() === "") {
      delete next.max_output_tokens;
      applyOverrides(next);
      return;
    }
    const parsed = parsePositiveInteger(nextValue);
    if (parsed === null) return;
    const baselineMax = textView?.baseline?.max_output_tokens ?? 0;
    if (parsed === baselineMax) delete next.max_output_tokens;
    else next.max_output_tokens = parsed;
    applyOverrides(next);
  };

  const resetForNodeKind = (nextKind: string): void => {
    requestSeqRef.current += 1;
    protocolTouchedRef.current = isEdit;
    setNodeKind(nextKind);
    setBindingMode("builtin");
    setTextView(undefined);
    setMaxOutput("");
    setMaxOutputTouched(false);
    if (nextKind === "text") {
      setMatchNonce((value) => value + 1);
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

  const handleModelIDChange = (value: string): void => {
    setModelID(value);
    if (isEdit || nodeKind !== "text") return;
    requestSeqRef.current += 1;
    setTextView(undefined);
    setMaxOutput("");
    setMaxOutputTouched(false);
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

  const confirm = async (): Promise<void> => {
    const trimmedID = modelID.trim();
    const trimmedAlias = alias.trim();
    if (!trimmedID || !binding || maxOutputInvalid || confirming) return;
    let nextText: TextModelView | undefined;
    if (nodeKind === "text") {
      const normalizedOverrides = cloneTextOverrides(overrides);
      const explicitText: TextModelInput = {
        ...(sameAs.trim() ? { same_as: sameAs.trim() } : {}),
        ...(normalizedOverrides ? { overrides: normalizedOverrides } : {}),
      };
      const useAutoMatch =
        !isEdit &&
        textView === undefined &&
        sameAs.trim() === "" &&
        normalizedOverrides === undefined;
      const request: ResolveTextModelInput = {
        model_id: trimmedID,
        ...(providerID ? { provider_id: providerID } : {}),
        ...(useAutoMatch ? {} : { text: explicitText }),
      };
      const seq = ++requestSeqRef.current;
      setConfirming(true);
      let resolution: TextModelResolution;
      try {
        resolution = await api.generation.resolveTextModel(request);
      } catch {
        setConfirming(false);
        return;
      }
      if (requestSeqRef.current !== seq) {
        setConfirming(false);
        return;
      }
      nextText = resolution.text;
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
    const presetBuiltin = findPresetBuiltin(catalog, presetID, trimmedID);
    const builtin =
      presetBuiltin ??
      catalog?.presets
        .flatMap((preset) => preset.builtin_models)
        .find((item) => item.model_id === trimmedID);
    const source = initialModel?.source ?? "manual";
    let canDelete: boolean;
    if (nodeKind === "text") {
      canDelete = !presetBuiltin;
    } else {
      const pureBuiltin =
        source === "builtin" &&
        Boolean(builtin) &&
        binding === builtin?.binding &&
        trimmedAlias === "";
      canDelete = !pureBuiltin;
    }
    const nextModel: ProviderDraftModel = {
      model_id: trimmedID,
      display_name: trimmedAlias || builtin?.display_name || trimmedID,
      ...(trimmedAlias ? { alias: trimmedAlias } : {}),
      node_kind: nodeKind,
      source,
      enabled: initialModel?.enabled ?? true,
      configured: nodeKind === "text" ? true : (initialModel?.configured ?? true),
      binding,
      binding_status: bindingStatus,
      binding_display_name: bindingDisplayName || binding,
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
                  onChange={(event) => handleModelIDChange(event.target.value)}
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
                  <span
                    className="text-xs font-semibold text-ink-secondary"
                    data-testid="provider-model-modal-same-as-label"
                  >
                    {messages.providersModelSameAsLabel()}
                  </span>
                  <SameAsCombobox
                    label={messages.providersModelSameAsLabel()}
                    value={sameAs}
                    missing={textView?.same_as_status === "missing"}
                    disabled={disabled || !modelID.trim()}
                    onSelect={selectSameAs}
                    onClear={clearSameAs}
                  />
                </div>

                <div className="grid gap-1.5">
                  <span className="text-xs font-semibold text-ink-secondary">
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
                        onChange={(event) => updateMaxOutput(event.target.value, true)}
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
                              onClick={() =>
                                updateMaxOutput(active ? "" : String(pick.value), true)
                              }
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
              onClick={() => void confirm()}
            >
              {messages.sharedActionConfirm()}
            </Button>
          </div>
        </DialogContent>
      </TooltipProvider>
    </Dialog>
  );
}
