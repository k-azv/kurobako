import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  CircleSlash2,
  Copy,
  FileText,
  LoaderCircle,
  RotateCcw,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Surface } from "@/components/ui/surface";
import { cn } from "@/lib/utils";
import {
  api,
  formatApiError,
  type AssetMetadata,
  type InputMode,
  type MediaPreview,
  type ModelCapabilities,
  type Parameter,
  type ProviderSummary,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { VersionApplyReloadActions } from "@/components/shared/ConfigOverwriteDialog";
import { formatReceiptUndoActionLabel } from "@/components/shared/configReceipt";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type {
  ConfigApplicationReceipt,
  VersionApplyError,
  VersionApplyOutcome,
  ViewerMedia,
  ViewerReceiptActionResult,
  ViewerVersionApplyFeedback,
} from "@/components/shared/workspaceContracts";
import { APPLY_FEEDBACK_SHORT_TTL_MS } from "@/lib/configOverwrite";
import { activeMessages, useLocale } from "@/lib/i18n";
import {
  libraryInputModeLabel,
  mediaKindLabel,
  parameterLabel,
  parameterOptionLabel,
  roleLabel,
} from "@/lib/catalogLabels";
import {
  archivedPromptTokensDisplayText,
  archivedPromptTokensHaveContent,
  resolveArchivedPromptRef,
} from "@/lib/promptTokens";

type GenerationCatalogState =
  | { readonly status: "idle" | "loading" }
  | {
      readonly status: "ready";
      readonly providers: ProviderSummary[];
      readonly models: ModelCapabilities[];
    }
  | { readonly status: "error" };

interface GenerationInfo {
  readonly provider: string;
  readonly model: string;
  readonly inputMode: string;
  readonly modelCapabilities: ModelCapabilities | null;
  readonly notice: string;
}

type ParametersResult =
  | { readonly ok: true; readonly rows: ParameterSpecificationRow[] }
  | { readonly ok: false; readonly message: string };

interface ParameterSpecificationRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly rawValue: string;
}

type ParsedParams =
  | { readonly ok: true; readonly values: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

const EMPTY_PREVIEWS: Record<string, MediaPreview> = {};

function useGenerationCatalog(
  metadata: AssetMetadata | null,
  kind: ViewerMedia["kind"],
): GenerationCatalogState {
  const enabled = Boolean(metadata);
  const providersQuery = useQuery({
    queryKey: queryKeys.providers.state(),
    queryFn: () => api.generation.getProvidersState(),
    enabled,
  });
  const modelsQuery = useQuery({
    queryKey: queryKeys.providers.models(kind),
    queryFn: () => api.generation.listModels(kind),
    enabled,
  });

  return useMemo(() => {
    if (!enabled) return { status: "idle" };
    if (providersQuery.data && modelsQuery.data) {
      return {
        status: "ready",
        providers: providersQuery.data.providers,
        models: modelsQuery.data,
      };
    }
    if (providersQuery.isError || modelsQuery.isError) return { status: "error" };
    return { status: "loading" };
  }, [enabled, modelsQuery.data, modelsQuery.isError, providersQuery.data, providersQuery.isError]);
}

function resolveGenerationInfo(
  metadata: AssetMetadata | null,
  catalog: GenerationCatalogState,
): GenerationInfo {
  if (!metadata) {
    return {
      provider: "",
      model: "",
      inputMode: "",
      modelCapabilities: null,
      notice: "",
    };
  }
  const messages = activeMessages();
  const inputMode = metadata.input_mode
    ? libraryInputModeLabel(metadata.input_mode)
    : messages.viewerMetaInputModeUnrecorded();
  if (!metadata.provider_id) {
    return {
      provider: messages.viewerMetaProviderUnrecorded(),
      model: metadata.model_id
        ? messages.viewerMetaModelUnresolved()
        : messages.viewerMetaModelUnrecorded(),
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }
  if (catalog.status === "error") {
    return {
      provider: messages.viewerMetaCatalogLookupFailed(),
      model: messages.viewerMetaCatalogLookupFailed(),
      inputMode,
      modelCapabilities: null,
      notice: messages.viewerMetaCatalogErrorNotice(),
    };
  }
  if (catalog.status !== "ready") {
    return {
      provider: messages.viewerMetaProviderLoading(),
      model: messages.viewerMetaModelLoading(),
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }

  const provider = catalog.providers.find((value) => value.id === metadata.provider_id);
  if (!provider) {
    return {
      provider: messages.viewerMetaProviderDeleted(),
      model: messages.viewerMetaModelUnavailableWithProvider(),
      inputMode,
      modelCapabilities: null,
      notice: messages.viewerMetaProviderDeletedNotice(),
    };
  }
  if (!metadata.model_id) {
    return {
      provider: provider.name,
      model: messages.viewerMetaModelUnrecorded(),
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }

  const model = catalog.models.find(
    (value) => value.provider_id === metadata.provider_id && value.id === metadata.model_id,
  );
  if (!model) {
    return {
      provider: provider.name,
      model: messages.viewerMetaModelRetired(),
      inputMode,
      modelCapabilities: null,
      notice: messages.viewerMetaModelRetiredNotice(),
    };
  }
  return {
    provider: provider.name,
    model: model.label || model.id,
    inputMode,
    modelCapabilities: model,
    notice: "",
  };
}

function resolveParameterRows(
  metadata: AssetMetadata | null,
  model: ModelCapabilities | null,
): ParametersResult {
  if (!metadata) return { ok: true, rows: [] };
  const parsed = parseParams(metadata.params_json);
  if (!parsed.ok) return parsed;
  if (!model) {
    return {
      ok: true,
      rows: Object.entries(parsed.values).map(([key, value]) => {
        const rawValue = parameterValueText(value);
        return { key, label: key, value: rawValue, rawValue };
      }),
    };
  }

  const mode = model.modes.find((value) => value.id === metadata.input_mode);
  const definitions = mergeParameterDefinitions(model.parameters, mode);
  const rows: ParameterSpecificationRow[] = [];
  const used = new Set<string>();
  for (const definition of definitions) {
    if (!Object.hasOwn(parsed.values, definition.key)) continue;
    const rawValue = parameterValueText(parsed.values[definition.key]);
    rows.push({
      key: definition.key,
      label: parameterLabel(definition.key),
      value: readableParameterValue(definition, rawValue),
      rawValue,
    });
    used.add(definition.key);
  }
  for (const [key, value] of Object.entries(parsed.values)) {
    if (used.has(key)) continue;
    const rawValue = parameterValueText(value);
    rows.push({ key, label: key, value: rawValue, rawValue });
  }
  return { ok: true, rows };
}

function prettyParams(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
}

function mergeParameterDefinitions(parameters: Parameter[], mode: InputMode | undefined) {
  return parameters.map((parameter) => {
    const override = mode?.parameter_overrides[parameter.key];
    return {
      ...parameter,
      options: override?.options.length ? override.options : parameter.options,
      default: override?.default || parameter.default,
    };
  });
}

function readableParameterValue(parameter: Parameter, rawValue: string) {
  if (parameter.key === "duration" && /^\d+$/.test(rawValue)) {
    return activeMessages().viewerMetaDurationSeconds(rawValue);
  }
  const option = parameter.options.find((candidate) => candidate.value === rawValue);
  return parameterOptionLabel(parameter, option ?? { value: rawValue });
}

function parseParams(value: string): ParsedParams {
  try {
    const parsed: unknown = JSON.parse(value || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, message: activeMessages().viewerMetaParamsParseError() };
    }
    return { ok: true, values: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      message: activeMessages().viewerMetaParamsParseError(),
    };
  }
}

function parameterValueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

type ViewerReloadError = Extract<VersionApplyError, { kind: "reload-failed" }>;

interface MetadataPanelApplyControl {
  applying: boolean;
  disabled: boolean;
  feedback: string;
  failed: boolean;
  onApply: () => void;
  activeReceipt?: ConfigApplicationReceipt | null;
  undoingReceipt?: boolean;
  onUndoReceipt?: () => void;
  reloadError?: ViewerReloadError | null;
  reloadingError?: boolean;
  undoingReloadError?: boolean;
  onRetryReload?: () => void;
  onUndoReloadError?: () => void;
}

interface MetadataPanelProps {
  metadata: AssetMetadata | null;
  previews: Record<string, MediaPreview>;
  error: string;
  kind: ViewerMedia["kind"];
  applyControl?: MetadataPanelApplyControl;
}

export function MetadataPanel(props: MetadataPanelProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <MetadataPanelContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function MetadataPanelContent({
  metadata,
  previews,
  error,
  kind,
  applyControl,
}: MetadataPanelProps): React.JSX.Element {
  const { messages, locale } = useLocale();
  const catalog = useGenerationCatalog(metadata, kind);
  const generation = useMemo(
    () => resolveGenerationInfo(metadata, catalog),
    [catalog, locale, metadata],
  );
  const parameters = useMemo(
    () => resolveParameterRows(metadata, generation.modelCapabilities),
    [generation.modelCapabilities, locale, metadata],
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [promptCopyState, setPromptCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [highlightedSlotIndex, setHighlightedSlotIndex] = useState<number | null>(null);

  useEffect(() => {
    setCopyState("idle");
    setPromptCopyState("idle");
    setHighlightedSlotIndex(null);
  }, [metadata?.asset_id]);

  const copyPrompt = async () => {
    if (!metadata) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      const text = archivedPromptTokensDisplayText(metadata.prompt, metadata.inputs);
      await navigator.clipboard.writeText(text);
      setPromptCopyState("copied");
    } catch {
      setPromptCopyState("failed");
    }
  };

  const copyRawJSON = async () => {
    if (!metadata) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(metadata.params_json);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  const applyFeedback = applyControl?.feedback ?? "";
  const applyFailed = applyControl?.failed ?? false;
  const reloadError = applyControl?.reloadError ?? null;
  const receiptUndoActionLabel = applyControl?.activeReceipt
    ? formatReceiptUndoActionLabel(applyControl.activeReceipt)
    : "";
  const visibleFeedback = applyFeedback || reloadError?.message || "";
  const visibleFailed = applyFeedback ? applyFailed : Boolean(reloadError);

  return (
    <Surface
      as="section"
      variant="panel"
      radius="md"
      className="mx-3.5 mb-0.5 grid max-h-[min(34vh,310px)] flex-[0_1_auto] gap-3 overflow-y-auto bg-glass-panel px-3.5 pt-[13px] pb-3.5 shadow-card-sm [scrollbar-width:thin]"
      style={{ scrollbarColor: "var(--interactive-strong) transparent" }}
      data-testid="viewer-metadata-panel"
      aria-label={messages.viewerMetadataLabel()}
    >
      {applyControl ? (
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="h-7! flex-none gap-[5px]! px-3.5! text-[11px]! font-bold!"
            data-testid="viewer-apply-config"
            disabled={applyControl.disabled || applyControl.applying}
            onClick={applyControl.onApply}
          >
            {applyControl.applying ? <LoaderCircle className="spin" size={12} /> : null}
            <span>{messages.viewerMetaApplyConfig()}</span>
          </Button>
          {applyControl.activeReceipt?.undoCommandID && applyControl.onUndoReceipt ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7! flex-none gap-1! bg-status-done-soft! px-2.5! text-[11px]! font-semibold! text-status-done! shadow-none! ring-0! hover:not-disabled:bg-status-done/22! hover:not-disabled:text-status-done!"
              data-testid="viewer-apply-undo"
              aria-label={receiptUndoActionLabel}
              title={receiptUndoActionLabel}
              disabled={
                applyControl.disabled ||
                applyControl.applying ||
                Boolean(applyControl.undoingReceipt)
              }
              aria-busy={applyControl.undoingReceipt || undefined}
              onClick={applyControl.onUndoReceipt}
            >
              {applyControl.undoingReceipt ? (
                <LoaderCircle className="spin" size={12} aria-hidden="true" />
              ) : (
                <RotateCcw size={12} aria-hidden="true" />
              )}
              <span>{messages.sharedActionUndo()}</span>
            </Button>
          ) : null}
          {reloadError && applyControl.onRetryReload ? (
            <VersionApplyReloadActions
              canUndo={Boolean(reloadError.pendingReceipt.undoCommandID)}
              reloading={Boolean(applyControl.reloadingError)}
              undoing={Boolean(applyControl.undoingReloadError)}
              retryTestID="viewer-retry-reload"
              undoTestID="viewer-reload-undo"
              buttonClassName="h-7! flex-none gap-1! border! border-border-strong! bg-interactive-rest! px-2.5! text-[11px]! font-normal! text-ink-primary! shadow-none! ring-0! hover:not-disabled:bg-interactive-active!"
              iconSize={12}
              onRetry={applyControl.onRetryReload}
              onUndo={applyControl.onUndoReloadError}
            />
          ) : null}
          {visibleFeedback ? (
            <p
              className={cn(
                "m-0 min-w-0 text-[11px] leading-[1.45] text-ink-secondary [overflow-wrap:anywhere]",
                visibleFailed && "text-status-failed",
              )}
              role={visibleFailed ? "alert" : "status"}
              data-testid="viewer-apply-feedback"
            >
              {visibleFeedback}
            </p>
          ) : null}
        </div>
      ) : null}
      {metadata ? (
        <>
          <GenerationFacts generation={generation} />
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
                {messages.viewerMetaSectionPrompt()}
              </span>
              {archivedPromptTokensHaveContent(metadata.prompt) ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-[22px]! gap-1! bg-interactive-rest! px-2! font-sans text-[11px]! text-ink-secondary! shadow-none! hover:bg-interactive-hover! hover:text-ink-primary!"
                    data-testid="viewer-copy-prompt"
                    aria-label={messages.viewerMetaCopyPromptAriaLabel()}
                    onClick={() => void copyPrompt()}
                  >
                    {promptCopyState === "copied" ? <Check size={11} /> : <Copy size={11} />}
                    <span>
                      {promptCopyState === "copied"
                        ? messages.viewerMetaCopied()
                        : messages.viewerMetaCopy()}
                    </span>
                  </Button>
                  {promptCopyState === "failed" ? (
                    <span className="text-[11px] text-status-failed" role="alert">
                      {messages.viewerMetaCopyFailed()}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            <MetadataPromptView metadata={metadata} onHighlightSlot={setHighlightedSlotIndex} />
          </div>
          <div className="grid gap-1.5">
            <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
              {messages.viewerMetaSectionParameters()}
            </span>
            {parameters.ok ? (
              renderParameterTable(parameters.rows)
            ) : (
              <p
                className="m-0 text-[11px] text-status-failed select-text"
                role="alert"
                data-testid="viewer-params-error"
              >
                {parameters.message}
              </p>
            )}
          </div>
          <RawGenerationInfo metadata={metadata} copyState={copyState} copy={copyRawJSON} />
          <div className="grid gap-1.5">
            <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
              {messages.viewerMetaSectionDirectInputs()}
            </span>
            {renderMetadataInputs(metadata, previews, highlightedSlotIndex)}
          </div>
        </>
      ) : null}
      {error ? (
        <p className="m-0 text-[11px] text-status-failed select-text" role="alert">
          {error}
        </p>
      ) : null}
    </Surface>
  );
}

function GenerationFacts({ generation }: { generation: GenerationInfo }) {
  const { messages } = useLocale();
  return (
    <>
      <div
        className="grid grid-cols-3 gap-2 max-[680px]:grid-cols-1"
        data-testid="viewer-metadata-facts"
      >
        <MetadataFact
          label={messages.viewerMetaFactModel()}
          value={generation.model}
          testID="viewer-metadata-model"
        />
        <MetadataFact
          label={messages.viewerMetaFactProvider()}
          value={generation.provider}
          testID="viewer-metadata-provider"
        />
        <MetadataFact
          label={messages.viewerMetaFactInputMode()}
          value={generation.inputMode}
          testID="viewer-metadata-mode"
        />
      </div>
      {generation.notice ? (
        <p
          className="-mt-1 mb-0 rounded-sm bg-interactive-rest px-[9px] py-[7px] text-[11px] leading-normal text-ink-secondary"
          data-testid="viewer-metadata-degradation"
        >
          {generation.notice}
        </p>
      ) : null}
    </>
  );
}

function MetadataFact({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const { messages } = useLocale();
  return (
    <div
      className="grid min-w-0 gap-[3px] rounded-sm bg-interactive-subtle px-[9px] py-2"
      data-testid={testID}
    >
      <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">{label}</span>
      <strong className="text-[11px] leading-[1.4] font-semibold text-ink-primary [overflow-wrap:anywhere]">
        {value || messages.sharedConfigUnrecorded()}
      </strong>
    </div>
  );
}

function renderParameterTable(rows: ParameterSpecificationRow[]) {
  const messages = activeMessages();
  return rows.length ? (
    <div className="overflow-x-auto rounded-sm bg-input/65">
      <table className="w-full border-collapse text-left text-[11px] tabular-nums">
        <caption className="sr-only">{messages.viewerMetaParametersCaption()}</caption>
        <thead>
          <tr>
            <th
              className="px-[9px] py-[7px] align-top font-mono text-[11px] font-medium tracking-[0.04em] text-ink-muted"
              scope="col"
            >
              {messages.viewerMetaParamColName()}
            </th>
            <th
              className="px-[9px] py-[7px] align-top font-mono text-[11px] font-medium tracking-[0.04em] text-ink-muted"
              scope="col"
            >
              {messages.viewerMetaParamColValue()}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-testid={`viewer-parameter-${row.key}`}>
              <th
                className="w-[34%] border-t border-border-subtle px-[9px] py-[7px] align-top font-medium text-ink-secondary"
                scope="row"
              >
                {row.label}
              </th>
              <td className="border-t border-border-subtle px-[9px] py-[7px] align-top text-ink-primary [overflow-wrap:anywhere]">
                <span>{row.value}</span>
                {row.value !== row.rawValue ? (
                  <code
                    className="mt-0.5 block font-mono text-[11px] break-all text-ink-muted"
                    data-testid={`viewer-parameter-raw-${row.key}`}
                  >
                    {row.rawValue}
                  </code>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p className="m-0 text-[11px] text-ink-muted select-text">
      {messages.viewerMetaNoParameters()}
    </p>
  );
}

function RawGenerationInfo({
  metadata,
  copyState,
  copy,
}: {
  metadata: AssetMetadata;
  copyState: "idle" | "copied" | "failed";
  copy: () => Promise<void>;
}) {
  const { messages } = useLocale();
  return (
    <details
      className="group grid gap-2 border-t border-border-subtle pt-[9px]"
      data-testid="viewer-raw-info"
    >
      <summary className="w-fit cursor-pointer font-mono text-[11px] tracking-[0.04em] text-ink-muted group-open:text-ink-secondary">
        {messages.viewerMetaRawInfoSummary()}
      </summary>
      <dl className="m-0 grid grid-cols-3 gap-[7px] max-[680px]:grid-cols-1">
        <RawFact label={messages.viewerMetaRawProviderId()} value={metadata.provider_id} />
        <RawFact label={messages.viewerMetaRawModelId()} value={metadata.model_id} />
        <RawFact label={messages.viewerMetaRawInputModeId()} value={metadata.input_mode} />
      </dl>
      <pre
        className="m-0 max-h-[140px] overflow-auto rounded-sm bg-input/70 px-2.5 py-[9px] font-mono text-[11px] leading-normal text-ink-secondary select-text"
        role="region"
        aria-label={messages.viewerMetaRawParamsJsonAriaLabel()}
        tabIndex={0}
      >
        <code>{prettyParams(metadata.params_json)}</code>
      </pre>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="h-[26px]! gap-[5px]! bg-interactive-hover! px-2.5! font-sans text-[11px]! text-ink-secondary! shadow-none! hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid="viewer-copy-raw-json"
          onClick={() => void copy()}
        >
          {copyState === "copied" ? <Check size={12} /> : <Copy size={12} />}
          <span>
            {copyState === "copied"
              ? messages.viewerMetaCopied()
              : messages.viewerMetaCopyRawJson()}
          </span>
        </Button>
        {copyState === "failed" ? (
          <span className="text-[11px] text-status-failed" role="alert">
            {messages.viewerMetaCopyFailed()}
          </span>
        ) : null}
      </div>
    </details>
  );
}

function RawFact({ label, value }: { label: string; value: string }) {
  const { messages } = useLocale();
  return (
    <div className="grid min-w-0 gap-0.5 rounded-xs bg-interactive-subtle px-2 py-[7px]">
      <dt className="font-mono text-[11px] text-ink-muted">{label}</dt>
      <dd className="m-0 font-mono text-[11px] text-ink-secondary [overflow-wrap:anywhere]">
        {value || messages.sharedConfigUnrecorded()}
      </dd>
    </div>
  );
}

function metadataMessage(error: unknown) {
  return formatApiError(error, "library", activeMessages().viewerMetaLoadFailed());
}

function MetadataPromptView({
  metadata,
  onHighlightSlot,
}: {
  metadata: AssetMetadata;
  onHighlightSlot: (slotIndex: number | null) => void;
}) {
  const { messages } = useLocale();
  const inputsBySlotIndex = useMemo(
    () => new Map(metadata.inputs.map((input) => [input.slot_index, input])),
    [metadata.inputs],
  );
  if (!archivedPromptTokensHaveContent(metadata.prompt)) {
    return (
      <p
        className="m-0 max-h-24 overflow-y-auto rounded-sm bg-input/70 px-2.5 py-[9px] text-[11px] leading-[1.55] whitespace-pre-wrap text-ink-secondary select-text"
        data-testid="viewer-metadata-prompt"
      >
        {messages.viewerMetaNoPrompt()}
      </p>
    );
  }
  return (
    <p
      className="m-0 max-h-24 overflow-y-auto rounded-sm bg-input/70 px-2.5 py-[9px] text-[11px] leading-[1.65] whitespace-pre-wrap text-ink-secondary select-text"
      data-testid="viewer-metadata-prompt"
    >
      {metadata.prompt.map((token, index) => {
        if (token.type !== "ref") {
          return <span key={index}>{token.text ?? ""}</span>;
        }
        const resolved = resolveArchivedPromptRef(token, inputsBySlotIndex);
        if (!resolved.valid || resolved.slotIndex === null) {
          return (
            <span
              key={index}
              className="mx-0.5 inline-flex max-w-full items-center rounded-xs border border-status-failed/30 bg-status-failed-soft px-1.5 py-px align-baseline font-medium text-status-failed [overflow-wrap:anywhere]"
              data-testid="viewer-prompt-ref-invalid"
              data-invalid="true"
              title={messages.viewerMetaInvalidPromptRefTitle()}
            >
              @{resolved.label}
            </span>
          );
        }
        const slotIndex = resolved.slotIndex;
        return (
          <span
            key={index}
            tabIndex={0}
            className="mx-0.5 inline-flex max-w-full cursor-default items-center rounded-xs border border-border-subtle bg-interactive-rest px-1.5 py-px align-baseline font-medium text-ink-primary transition-colors hover:border-border-emphasis hover:bg-interactive-hover focus-visible:border-border-emphasis focus-visible:bg-interactive-hover focus-visible:outline-none [overflow-wrap:anywhere]"
            data-testid={`viewer-prompt-ref-${slotIndex}`}
            onMouseEnter={() => onHighlightSlot(slotIndex)}
            onMouseLeave={() => onHighlightSlot(null)}
            onFocus={() => onHighlightSlot(slotIndex)}
            onBlur={() => onHighlightSlot(null)}
          >
            @{resolved.label}
          </span>
        );
      })}
    </p>
  );
}

function renderMetadataInputs(
  metadata: AssetMetadata,
  previews: Record<string, MediaPreview>,
  highlightedSlotIndex: number | null,
) {
  const messages = activeMessages();
  const rowBase =
    "flex min-w-0 items-center gap-[9px] rounded-sm bg-interactive-subtle px-2 py-1.5 transition-colors";
  const visualBase =
    "grid size-[34px] flex-none place-items-center overflow-hidden rounded-xs bg-input text-ink-secondary";

  return metadata.inputs.length ? (
    <div className="grid gap-1.5">
      {metadata.inputs.map((input) => {
        const highlighted = highlightedSlotIndex === input.slot_index;
        const highlightClass = highlighted
          ? "bg-interactive-hover ring-1 ring-border-emphasis"
          : "";
        const slotMeta = messages.viewerMetaInputSlotMeta(
          mediaKindLabel(input.kind),
          roleLabel(input.role),
          input.slot_index + 1,
        );
        return input.removed ? (
          <div
            key={input.slot_index}
            className={cn(rowBase, "bg-interactive-subtle/50 text-ink-muted", highlightClass)}
            data-testid={`metadata-input-removed-${input.slot_index}`}
            data-highlighted={highlighted ? "true" : undefined}
          >
            <span className={cn(visualBase, "text-ink-muted opacity-65")}>
              <CircleSlash2 size={16} />
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="truncate text-[11px] font-semibold text-ink-primary">
                {input.name || messages.sharedConfigUnnamedInput()}
              </strong>
              <small className="font-mono text-[11px] text-ink-muted">{slotMeta}</small>
            </span>
            <em className="flex-none text-[11px] text-ink-muted not-italic">
              {messages.viewerMetaInputRemovedBadge()}
            </em>
          </div>
        ) : (
          <div
            key={input.slot_index}
            className={cn(rowBase, highlightClass)}
            data-testid={`metadata-input-${input.slot_index}`}
            data-highlighted={highlighted ? "true" : undefined}
          >
            <span className={visualBase}>
              {input.kind === "text" ? (
                <FileText size={16} />
              ) : (
                <MediaAssetVisual
                  kind={input.kind}
                  media={previews[input.input_asset_id]}
                  name={input.name}
                />
              )}
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="truncate text-[11px] font-semibold text-ink-primary">
                {input.name || messages.sharedConfigUnnamedInput()}
              </strong>
              <small className="font-mono text-[11px] text-ink-muted">{slotMeta}</small>
            </span>
          </div>
        );
      })}
    </div>
  ) : (
    <p className="m-0 text-[11px] text-ink-muted select-text">
      {messages.viewerMetaNoDirectInputs()}
    </p>
  );
}

interface ViewerMetadataState {
  metadata: AssetMetadata | null;
  metadataOpen: boolean;
  setMetadataOpen: Dispatch<SetStateAction<boolean>>;
  metadataPreviews: Record<string, MediaPreview>;
  metadataError: string;
  applyingConfig: boolean;
  applyFeedback: string;
  applyFailed: boolean;
  applyConfig: () => Promise<void>;
  activeReceipt: ConfigApplicationReceipt | null;
  undoingReceipt: boolean;
  undoReceipt: () => Promise<void>;
  reloadError: ViewerReloadError | null;
  reloadingError: boolean;
  undoingReloadError: boolean;
  retryReload: () => Promise<void>;
  undoReloadError: () => Promise<void>;
}

type ViewerApplyFeedbackFallback = "applied" | "failed" | "reloaded";

interface ViewerApplyFeedbackState {
  readonly failed: boolean;
  readonly message: string;
  readonly fallback: ViewerApplyFeedbackFallback | null;
}

type ViewerMessages = ReturnType<typeof activeMessages>;

function viewerApplyFeedbackText(
  state: ViewerApplyFeedbackState | null,
  messages: ViewerMessages,
): string {
  if (!state) return "";
  if (state.message) return state.message;
  switch (state.fallback) {
    case "applied":
      return messages.viewerMetaApplySuccess();
    case "failed":
      return messages.viewerMetaApplyFailed();
    case "reloaded":
      return messages.viewerMetaCanvasReloaded();
    default:
      return "";
  }
}

export function useMediaViewerMetadata(
  value: ViewerMedia,
  onApplyVersionConfig?: (versionID: string) => Promise<VersionApplyOutcome>,
  versionApplyFeedback?: ViewerVersionApplyFeedback,
): ViewerMetadataState {
  const { messages } = useLocale();
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedbackState, setApplyFeedbackState] = useState<ViewerApplyFeedbackState | null>(
    null,
  );
  const versionEpochRef = useRef(0);
  const feedbackTimerRef = useRef<number | null>(null);

  const canQueryMetadata = Boolean(value.source !== "library-item" && value.assetID);
  const metadataQuery = useQuery({
    queryKey: queryKeys.assets.metadata(value.assetID ?? ""),
    queryFn: () => api.assets.getAssetMetadata(value.assetID!),
    enabled: canQueryMetadata,
  });

  const metadata = canQueryMetadata ? (metadataQuery.data ?? null) : null;
  const previewAssetIDs = useMemo(
    () =>
      metadata
        ? metadata.inputs
            .filter(
              (input) => !input.removed && input.kind !== "text" && Boolean(input.input_asset_id),
            )
            .map((input) => input.input_asset_id)
        : [],
    [metadata],
  );

  const previewsQuery = useQuery({
    queryKey: queryKeys.assets.previews(previewAssetIDs),
    queryFn: () => api.assets.getMediaPreviews(previewAssetIDs),
    enabled: previewAssetIDs.length > 0,
  });

  const matchingReceipt =
    value.nodeID &&
    value.versionID &&
    versionApplyFeedback?.activeReceipt?.nodeID === value.nodeID &&
    versionApplyFeedback.activeReceipt.versionID === value.versionID
      ? versionApplyFeedback.activeReceipt
      : null;
  const reloadError =
    value.nodeID &&
    value.versionID &&
    versionApplyFeedback?.versionApplyError?.kind === "reload-failed" &&
    versionApplyFeedback.versionApplyError.nodeID === value.nodeID &&
    versionApplyFeedback.versionApplyError.versionID === value.versionID
      ? versionApplyFeedback.versionApplyError
      : null;

  const clearFeedbackTimer = useCallback(() => {
    if (feedbackTimerRef.current === null) return;
    window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = null;
  }, []);

  const scheduleFeedbackClear = useCallback(
    (epoch: number) => {
      clearFeedbackTimer();
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        if (versionEpochRef.current !== epoch) return;
        setApplyFeedbackState(null);
      }, APPLY_FEEDBACK_SHORT_TTL_MS);
    },
    [clearFeedbackTimer],
  );

  const versionKey = `${value.source ?? ""}\u0000${value.assetID ?? ""}\u0000${value.versionID ?? ""}`;

  useEffect(() => {
    versionEpochRef.current += 1;
    clearFeedbackTimer();
    setApplyFeedbackState(null);
    return () => {
      versionEpochRef.current += 1;
      clearFeedbackTimer();
    };
  }, [clearFeedbackTimer, versionKey]);

  const applyConfig = async () => {
    if (!value.versionID || !onApplyVersionConfig || applyingConfig) return;
    const epoch = versionEpochRef.current;
    clearFeedbackTimer();
    setApplyingConfig(true);
    setApplyFeedbackState(null);
    try {
      const outcome = await onApplyVersionConfig(value.versionID);
      if (epoch !== versionEpochRef.current) return;
      if (outcome.status === "cancelled") {
        setApplyFeedbackState(null);
        return;
      }
      if (outcome.status === "applied") {
        setApplyFeedbackState({
          failed: false,
          message: outcome.message,
          fallback: outcome.message ? null : "applied",
        });
        scheduleFeedbackClear(epoch);
        return;
      }
      setApplyFeedbackState({
        failed: true,
        message: outcome.message,
        fallback: outcome.message ? null : "failed",
      });
    } catch (cause) {
      if (epoch !== versionEpochRef.current) return;
      const message = cause instanceof Error && cause.message ? cause.message : "";
      setApplyFeedbackState({
        failed: true,
        message,
        fallback: message ? null : "failed",
      });
    } finally {
      setApplyingConfig(false);
    }
  };

  const runFeedbackAction = async (
    action: () => Promise<ViewerReceiptActionResult>,
    fallback: ViewerApplyFeedbackFallback | null = null,
  ) => {
    const epoch = versionEpochRef.current;
    clearFeedbackTimer();
    const result = await action();
    if (epoch !== versionEpochRef.current) return;
    const message = result.message;
    const resolvedFallback = !message && result.ok ? fallback : null;
    if (!message && !resolvedFallback) return;
    if (result.ok) {
      setApplyFeedbackState({ failed: false, message, fallback: resolvedFallback });
      scheduleFeedbackClear(epoch);
      return;
    }
    setApplyFeedbackState({ failed: true, message, fallback: null });
  };

  const undoReceipt = async () => {
    if (
      !matchingReceipt ||
      !versionApplyFeedback ||
      versionApplyFeedback.undoingReceipt ||
      applyingConfig
    ) {
      return;
    }
    await runFeedbackAction(() => versionApplyFeedback.onUndoReceipt());
  };

  const retryReload = async () => {
    if (
      !reloadError ||
      !versionApplyFeedback ||
      versionApplyFeedback.reloadingError ||
      versionApplyFeedback.undoingError
    ) {
      return;
    }
    await runFeedbackAction(() => versionApplyFeedback.onRetryReload(reloadError), "reloaded");
  };

  const undoReloadError = async () => {
    if (
      !reloadError ||
      !versionApplyFeedback ||
      versionApplyFeedback.reloadingError ||
      versionApplyFeedback.undoingError
    ) {
      return;
    }
    await runFeedbackAction(() => versionApplyFeedback.onUndoError(reloadError));
  };

  let metadataError = "";
  if (canQueryMetadata && metadataQuery.isError) {
    metadataError = metadataMessage(metadataQuery.error);
  } else if (previewAssetIDs.length > 0 && previewsQuery.isError) {
    metadataError = metadataMessage(previewsQuery.error);
  }

  return {
    metadata,
    metadataOpen,
    setMetadataOpen,
    metadataPreviews:
      previewAssetIDs.length > 0 ? (previewsQuery.data ?? EMPTY_PREVIEWS) : EMPTY_PREVIEWS,
    metadataError,
    applyingConfig,
    applyFeedback: viewerApplyFeedbackText(applyFeedbackState, messages),
    applyFailed: applyFeedbackState?.failed ?? false,
    applyConfig,
    activeReceipt: matchingReceipt,
    undoingReceipt: Boolean(versionApplyFeedback?.undoingReceipt),
    undoReceipt,
    reloadError,
    reloadingError: Boolean(versionApplyFeedback?.reloadingError),
    undoingReloadError: Boolean(versionApplyFeedback?.undoingError),
    retryReload,
    undoReloadError,
  };
}
