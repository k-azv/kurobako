import { useId, useState, type JSX, type KeyboardEvent } from "react";
import { AudioLines, FileText, Film, ImageIcon, Lock, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { RegistryCatalog } from "@/api/client";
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

const NODE_KINDS = ["video", "image", "audio", "text"] as const;
const SIZE_PICKS = [
  { label: "8K", value: 8192 },
  { label: "16K", value: 16384 },
  { label: "32K", value: 32768 },
  { label: "64K", value: 65536 },
  { label: "128K", value: 131072 },
] as const;

type BindingMode = "builtin" | "protocol";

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

function kindIcon(kind: string): JSX.Element {
  switch (kind) {
    case "video":
      return <Film size={13} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={13} aria-hidden="true" />;
    case "audio":
      return <AudioLines size={13} aria-hidden="true" />;
    case "text":
      return <FileText size={13} aria-hidden="true" />;
    default:
      return <Film size={13} aria-hidden="true" />;
  }
}

function normalizeTextOverrides(
  overrides: ProviderTextOverrides | undefined,
): ProviderTextOverrides | undefined {
  if (!overrides) return undefined;
  const next: ProviderTextOverrides = {};
  if (typeof overrides.vision === "boolean") next.vision = overrides.vision;
  if (typeof overrides.reasoning === "boolean") next.reasoning = overrides.reasoning;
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

  const builtinOptions = (catalog?.builtin_media_models ?? [])
    .filter((item) => item.node_kind === nodeKind)
    .map((item) => ({
      binding: item.binding,
      label: `${item.vendor_name} · ${item.display_name}`,
    }));
  const protocolOptions = (catalog?.media_protocols ?? [])
    .filter((item) => item.node_kind === nodeKind)
    .map((item) => ({ binding: item.binding, label: item.display_name || item.protocol_id }));
  const llmOptions = (catalog?.llm_protocols ?? []).map((item) => ({
    binding: item.binding,
    label: item.display_name || item.binding,
  }));
  const mediaOptions = bindingMode === "builtin" ? builtinOptions : protocolOptions;
  const bindingOptions = nodeKind === "text" ? llmOptions : mediaOptions;
  const selectedBindingLabel =
    bindingOptions.find((option) => option.binding === binding)?.label || binding;

  const existingTextDefaults = initialModel?.text_capabilities;
  const catalogTextDefaults =
    nodeKind === "text" && (!existingTextDefaults || modelID.trim() !== initialModel?.model_id)
      ? findCatalogTextDefaults(catalog, modelID.trim())
      : undefined;
  const defaults = existingTextDefaults
    ? {
        vision: existingTextDefaults.vision,
        reasoning: existingTextDefaults.reasoning,
        max_output_tokens: existingTextDefaults.max_output_tokens,
      }
    : (catalogTextDefaults ?? { vision: false, reasoning: false, max_output_tokens: 0 });
  const displayVision = visionOverride ?? defaults.vision;
  const displayReasoning = reasoningOverride ?? defaults.reasoning;
  const parsedMax = maxOutput.trim() === "" ? null : parsePositiveInteger(maxOutput);
  const maxOutputInvalid = maxOutputTouched && maxOutput.trim() !== "" && parsedMax === null;

  const resetForNodeKind = (nextKind: string): void => {
    setNodeKind(nextKind);
    setBindingMode("builtin");
    setVisionOverride(undefined);
    setReasoningOverride(undefined);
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
    const options = nextMode === "builtin" ? builtinOptions : protocolOptions;
    setBinding(options[0]?.binding ?? "");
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
        reasoning: reasoningOverride ?? defaults.reasoning,
        max_output_tokens: effectiveMax,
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
                className="flex min-w-0 gap-1 rounded-pill border border-border-subtle bg-input p-[3px]"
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
                      {kindIcon(kind)}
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
                      <span className="truncate">{selectedBindingLabel}</span>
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
                        type="number"
                        min={1}
                        inputMode="numeric"
                        data-testid="provider-model-modal-max-output"
                        value={maxOutput}
                        placeholder={messages.providersModelOverrideDefaultPlaceholder()}
                        disabled={disabled}
                        onChange={(event) => {
                          setMaxOutput(event.target.value);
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
                  <div className="grid grid-cols-2 gap-2">
                    {(["builtin", "protocol"] as const).map((modeOption) => {
                      const selected = bindingMode === modeOption;
                      return (
                        <button
                          key={modeOption}
                          className={cn(
                            "flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2.5 text-left text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                            selected
                              ? "border-border-emphasis bg-interactive-active text-ink-primary shadow-rim-subtle"
                              : "border-border-subtle bg-base text-ink-secondary hover:border-border-strong hover:text-ink-primary",
                          )}
                          data-testid={`provider-model-modal-mode-${modeOption}`}
                          type="button"
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => selectBindingMode(modeOption)}
                        >
                          <span>
                            {modeOption === "builtin"
                              ? messages.providersModelBindingModeSameAs()
                              : messages.providersModelBindingModeProtocol()}
                          </span>
                          <span
                            className={cn(
                              "size-3 flex-none rounded-full border",
                              selected
                                ? "border-accent-primary bg-accent-primary"
                                : "border-border-strong bg-transparent",
                            )}
                            aria-hidden="true"
                          />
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
                      disabled={disabled || mediaOptions.length === 0}
                    >
                      <span className="truncate">{selectedBindingLabel}</span>
                    </SelectTrigger>
                    <SelectContent
                      align="start"
                      side="bottom"
                      sideOffset={6}
                      alignItemWithTrigger={false}
                      data-testid="provider-model-modal-binding-popup"
                    >
                      {mediaOptions.map((option) => (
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
