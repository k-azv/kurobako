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
  type AssetMetadata,
  type InputMode,
  type MediaPreview,
  type ModelCapabilities,
  type Parameter,
  type ProviderSummary,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { VersionApplyReloadActions } from "@/components/shared/ConfigOverwriteDialog";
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
import { mediaKindLabel, roleLabel } from "@/lib/mediaAssets";
import { inputModeLabel } from "@/lib/presetCatalog";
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
    queryKey: queryKeys.providers.list(),
    queryFn: () => api.generation.listProviders(),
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
      return { status: "ready", providers: providersQuery.data, models: modelsQuery.data };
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
  const inputMode = metadata.input_mode ? inputModeLabel(metadata.input_mode) : "未记录输入模式";
  if (!metadata.provider_id) {
    return {
      provider: "未记录服务商",
      model: metadata.model_id ? "无法解析模型名称" : "未记录模型",
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }
  if (catalog.status === "error") {
    return {
      provider: "目录查询失败",
      model: "目录查询失败",
      inputMode,
      modelCapabilities: null,
      notice: "服务商与模型目录查询失败，暂时无法解析可读名称，原始标识已保留",
    };
  }
  if (catalog.status !== "ready") {
    return {
      provider: "读取服务商目录中…",
      model: "读取模型目录中…",
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }

  const provider = catalog.providers.find((value) => value.id === metadata.provider_id);
  if (!provider) {
    return {
      provider: "已删除服务商",
      model: "模型随之不可用",
      inputMode,
      modelCapabilities: null,
      notice: "已删除服务商：暂时无法解析模型名称，原始标识已保留",
    };
  }
  if (!metadata.model_id) {
    return {
      provider: provider.name,
      model: "未记录模型",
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
      model: "模型已下架",
      inputMode,
      modelCapabilities: null,
      notice: "模型已下架：当前模型目录中没有该模型，原始标识已保留",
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
      label: definition.label || definition.key,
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
  const option = parameter.options.find((candidate) => candidate.value === rawValue);
  let readable = option?.label || rawValue;
  if (
    parameter.key === "duration" &&
    /^\d+(?:\.\d+)?$/.test(rawValue) &&
    !readable.includes("秒")
  ) {
    readable = `${readable} 秒`;
  }
  return readable;
}

function parseParams(value: string): ParsedParams {
  try {
    const parsed: unknown = JSON.parse(value || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("参数 JSON 不是对象");
    }
    return { ok: true, values: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      message: "参数 JSON 无法解析，可展开原始信息查看和复制",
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
  const catalog = useGenerationCatalog(metadata, kind);
  const generation = useMemo(() => resolveGenerationInfo(metadata, catalog), [catalog, metadata]);
  const parameters = useMemo(
    () => resolveParameterRows(metadata, generation.modelCapabilities),
    [generation.modelCapabilities, metadata],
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
      aria-label="生成信息"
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
            <span>应用配置</span>
          </Button>
          {applyControl.activeReceipt?.undoCommandID && applyControl.onUndoReceipt ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7! flex-none gap-1! bg-status-done-soft! px-2.5! text-[11px]! font-semibold! text-status-done! shadow-none! ring-0! hover:not-disabled:bg-status-done/22! hover:not-disabled:text-status-done!"
              data-testid="viewer-apply-undo"
              aria-label="撤销配置覆盖"
              title="撤销配置覆盖"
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
              <span>撤销</span>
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
              <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">提示词</span>
              {archivedPromptTokensHaveContent(metadata.prompt) ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-[22px]! gap-1! bg-interactive-rest! px-2! font-sans text-[11px]! text-ink-secondary! shadow-none! hover:bg-interactive-hover! hover:text-ink-primary!"
                    data-testid="viewer-copy-prompt"
                    aria-label="复制提示词"
                    onClick={() => void copyPrompt()}
                  >
                    {promptCopyState === "copied" ? <Check size={11} /> : <Copy size={11} />}
                    <span>{promptCopyState === "copied" ? "已复制" : "复制"}</span>
                  </Button>
                  {promptCopyState === "failed" ? (
                    <span className="text-[11px] text-status-failed" role="alert">
                      复制失败
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            <MetadataPromptView metadata={metadata} onHighlightSlot={setHighlightedSlotIndex} />
          </div>
          <div className="grid gap-1.5">
            <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">参数</span>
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
            <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">直接输入</span>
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
  return (
    <>
      <div
        className="grid grid-cols-3 gap-2 max-[680px]:grid-cols-1"
        data-testid="viewer-metadata-facts"
      >
        <MetadataFact label="模型" value={generation.model} testID="viewer-metadata-model" />
        <MetadataFact
          label="服务商"
          value={generation.provider}
          testID="viewer-metadata-provider"
        />
        <MetadataFact label="输入模式" value={generation.inputMode} testID="viewer-metadata-mode" />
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
  return (
    <div
      className="grid min-w-0 gap-[3px] rounded-sm bg-interactive-subtle px-[9px] py-2"
      data-testid={testID}
    >
      <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">{label}</span>
      <strong className="truncate text-[11px] font-semibold text-ink-primary">
        {value || "未记录"}
      </strong>
    </div>
  );
}

function renderParameterTable(rows: ParameterSpecificationRow[]) {
  return rows.length ? (
    <div className="overflow-x-auto rounded-sm bg-input/65">
      <table className="w-full border-collapse text-left text-[11px] tabular-nums">
        <caption className="sr-only">生成参数</caption>
        <thead>
          <tr>
            <th
              className="px-[9px] py-[7px] align-top font-mono text-[11px] font-medium tracking-[0.04em] text-ink-muted"
              scope="col"
            >
              参数
            </th>
            <th
              className="px-[9px] py-[7px] align-top font-mono text-[11px] font-medium tracking-[0.04em] text-ink-muted"
              scope="col"
            >
              取值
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
    <p className="m-0 text-[11px] text-ink-muted select-text">未记录参数</p>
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
  return (
    <details
      className="group grid gap-2 border-t border-border-subtle pt-[9px]"
      data-testid="viewer-raw-info"
    >
      <summary className="w-fit cursor-pointer font-mono text-[11px] tracking-[0.04em] text-ink-muted group-open:text-ink-secondary">
        原始信息 / JSON
      </summary>
      <dl className="m-0 grid grid-cols-3 gap-[7px] max-[680px]:grid-cols-1">
        <RawFact label="服务商 ID" value={metadata.provider_id} />
        <RawFact label="模型 ID" value={metadata.model_id} />
        <RawFact label="输入模式 ID" value={metadata.input_mode} />
      </dl>
      <pre
        className="m-0 max-h-[140px] overflow-auto rounded-sm bg-input/70 px-2.5 py-[9px] font-mono text-[11px] leading-normal text-ink-secondary select-text"
        role="region"
        aria-label="原始参数 JSON"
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
          <span>{copyState === "copied" ? "已复制" : "复制原始 JSON"}</span>
        </Button>
        {copyState === "failed" ? (
          <span className="text-[11px] text-status-failed" role="alert">
            复制失败
          </span>
        ) : null}
      </div>
    </details>
  );
}

function RawFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-w-0 gap-0.5 rounded-xs bg-interactive-subtle px-2 py-[7px]">
      <dt className="font-mono text-[11px] text-ink-muted">{label}</dt>
      <dd className="m-0 font-mono text-[11px] text-ink-secondary [overflow-wrap:anywhere]">
        {value || "未记录"}
      </dd>
    </div>
  );
}

function metadataMessage(error: unknown) {
  return error instanceof Error ? error.message : "生成信息读取失败";
}

function MetadataPromptView({
  metadata,
  onHighlightSlot,
}: {
  metadata: AssetMetadata;
  onHighlightSlot: (slotIndex: number | null) => void;
}) {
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
        未记录提示词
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
              className="mx-0.5 inline-flex max-w-full items-center rounded-xs border border-status-failed/30 bg-status-failed-soft px-1.5 py-px align-baseline font-medium text-status-failed"
              data-testid="viewer-prompt-ref-invalid"
              data-invalid="true"
              title="该引用对应的输入已移除或未随记录保留"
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
            className="mx-0.5 inline-flex max-w-full cursor-default items-center rounded-xs border border-border-subtle bg-interactive-rest px-1.5 py-px align-baseline font-medium text-ink-primary transition-colors hover:border-border-emphasis hover:bg-interactive-hover focus-visible:border-border-emphasis focus-visible:bg-interactive-hover focus-visible:outline-none"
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
                {input.name || "未命名输入"}
              </strong>
              <small className="font-mono text-[11px] text-ink-muted">
                {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位 {input.slot_index + 1}
              </small>
            </span>
            <em className="flex-none text-[11px] text-ink-muted not-italic">已移除（不可用）</em>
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
                {input.name || "未命名输入"}
              </strong>
              <small className="font-mono text-[11px] text-ink-muted">
                {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位 {input.slot_index + 1}
              </small>
            </span>
          </div>
        );
      })}
    </div>
  ) : (
    <p className="m-0 text-[11px] text-ink-muted select-text">未记录直接输入</p>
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

export function useMediaViewerMetadata(
  value: ViewerMedia,
  onApplyVersionConfig?: (versionID: string) => Promise<VersionApplyOutcome>,
  versionApplyFeedback?: ViewerVersionApplyFeedback,
): ViewerMetadataState {
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState("");
  const [applyFailed, setApplyFailed] = useState(false);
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
        setApplyFeedback("");
        setApplyFailed(false);
      }, APPLY_FEEDBACK_SHORT_TTL_MS);
    },
    [clearFeedbackTimer],
  );

  const versionKey = `${value.source ?? ""}\u0000${value.assetID ?? ""}\u0000${value.versionID ?? ""}`;

  useEffect(() => {
    versionEpochRef.current += 1;
    clearFeedbackTimer();
    setApplyFeedback("");
    setApplyFailed(false);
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
    setApplyFeedback("");
    setApplyFailed(false);
    try {
      const outcome = await onApplyVersionConfig(value.versionID);
      if (epoch !== versionEpochRef.current) return;
      if (outcome.status === "cancelled") {
        setApplyFeedback("");
        setApplyFailed(false);
        return;
      }
      if (outcome.status === "applied") {
        setApplyFailed(false);
        setApplyFeedback(outcome.message || "已应用配置");
        scheduleFeedbackClear(epoch);
        return;
      }
      setApplyFailed(true);
      setApplyFeedback(outcome.message || "应用配置失败");
    } catch (cause) {
      if (epoch !== versionEpochRef.current) return;
      setApplyFailed(true);
      setApplyFeedback(cause instanceof Error ? cause.message : "应用配置失败");
    } finally {
      setApplyingConfig(false);
    }
  };

  const runFeedbackAction = async (
    action: () => Promise<ViewerReceiptActionResult>,
    fallbackSuccess = "",
  ) => {
    const epoch = versionEpochRef.current;
    clearFeedbackTimer();
    const result = await action();
    if (epoch !== versionEpochRef.current) return;
    const message = result.message || (result.ok ? fallbackSuccess : "");
    if (!message) return;
    if (result.ok) {
      setApplyFailed(false);
      setApplyFeedback(message);
      scheduleFeedbackClear(epoch);
      return;
    }
    setApplyFailed(true);
    setApplyFeedback(message);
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
    await runFeedbackAction(
      () => versionApplyFeedback.onRetryReload(reloadError),
      "已重新读取画布",
    );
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
    applyFeedback,
    applyFailed,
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
