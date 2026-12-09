import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, CircleSlash2, Copy, FileText, LoaderCircle } from "@/components/ui/icons";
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
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type { VersionApplyOutcome, ViewerMedia } from "@/components/shared/workspaceContracts";
import { mediaKindLabel, roleLabel } from "@/lib/mediaAssets";
import { inputModeLabel } from "@/lib/presetCatalog";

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

interface MetadataPanelProps {
  metadata: AssetMetadata | null;
  previews: Record<string, MediaPreview>;
  error: string;
  kind: ViewerMedia["kind"];
  canApplyConfig: boolean;
  applyingConfig: boolean;
  applyDisabled: boolean;
  applyFeedback: string;
  applyFailed: boolean;
  onApplyConfig: () => void;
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
  canApplyConfig,
  applyingConfig,
  applyDisabled,
  applyFeedback,
  applyFailed,
  onApplyConfig,
}: MetadataPanelProps): React.JSX.Element {
  const catalog = useGenerationCatalog(metadata, kind);
  const generation = useMemo(() => resolveGenerationInfo(metadata, catalog), [catalog, metadata]);
  const parameters = useMemo(
    () => resolveParameterRows(metadata, generation.modelCapabilities),
    [generation.modelCapabilities, metadata],
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    setCopyState("idle");
  }, [metadata?.asset_id]);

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

  return (
    <section
      className="viewer-metadata-panel"
      data-testid="viewer-metadata-panel"
      aria-label="生成信息"
    >
      {canApplyConfig ? (
        <div className="viewer-metadata-apply">
          <button
            type="button"
            data-testid="viewer-apply-config"
            disabled={applyDisabled || applyingConfig}
            onClick={onApplyConfig}
          >
            {applyingConfig ? <LoaderCircle className="spin" size={12} /> : null}
            <span>应用配置到草稿</span>
          </button>
          {applyFeedback ? (
            <p
              className={`viewer-apply-feedback${applyFailed ? " is-error" : ""}`}
              role={applyFailed ? "alert" : "status"}
              data-testid="viewer-apply-feedback"
            >
              {applyFeedback}
            </p>
          ) : null}
        </div>
      ) : null}
      {metadata ? (
        <>
          <GenerationFacts generation={generation} />
          <div className="viewer-metadata-section">
            <span>提示词</span>
            <p className="viewer-metadata-prompt">{metadata.prompt || "未记录提示词"}</p>
          </div>
          <div className="viewer-metadata-section">
            <span>参数</span>
            {parameters.ok ? (
              renderParameterTable(parameters.rows)
            ) : (
              <p className="viewer-metadata-error" role="alert" data-testid="viewer-params-error">
                {parameters.message}
              </p>
            )}
          </div>
          <RawGenerationInfo metadata={metadata} copyState={copyState} copy={copyRawJSON} />
          <div className="viewer-metadata-section">
            <span>直接输入</span>
            {renderMetadataInputs(metadata, previews)}
          </div>
        </>
      ) : null}
      {error ? (
        <p className="viewer-metadata-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function GenerationFacts({ generation }: { generation: GenerationInfo }) {
  return (
    <>
      <div className="viewer-metadata-facts">
        <MetadataFact label="模型" value={generation.model} testID="viewer-metadata-model" />
        <MetadataFact
          label="服务商"
          value={generation.provider}
          testID="viewer-metadata-provider"
        />
        <MetadataFact label="输入模式" value={generation.inputMode} testID="viewer-metadata-mode" />
      </div>
      {generation.notice ? (
        <p className="viewer-metadata-degradation" data-testid="viewer-metadata-degradation">
          {generation.notice}
        </p>
      ) : null}
    </>
  );
}

function MetadataFact({ label, value, testID }: { label: string; value: string; testID?: string }) {
  return (
    <div data-testid={testID}>
      <span>{label}</span>
      <strong>{value || "未记录"}</strong>
    </div>
  );
}

function renderParameterTable(rows: ParameterSpecificationRow[]) {
  return rows.length ? (
    <div className="viewer-parameter-table-wrap">
      <table className="viewer-parameter-table">
        <caption className="sr-only">生成参数</caption>
        <thead>
          <tr>
            <th scope="col">参数</th>
            <th scope="col">取值</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-testid={`viewer-parameter-${row.key}`}>
              <th scope="row">{row.label}</th>
              <td>
                <span>{row.value}</span>
                {row.value !== row.rawValue ? (
                  <code
                    className="viewer-parameter-raw"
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
    <p className="viewer-metadata-empty">未记录参数</p>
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
    <details className="viewer-raw-info" data-testid="viewer-raw-info">
      <summary>原始信息 / JSON</summary>
      <dl className="viewer-raw-facts">
        <RawFact label="服务商 ID" value={metadata.provider_id} />
        <RawFact label="模型 ID" value={metadata.model_id} />
        <RawFact label="输入模式 ID" value={metadata.input_mode} />
      </dl>
      <pre
        className="viewer-metadata-params viewer-raw-json"
        role="region"
        aria-label="原始参数 JSON"
        tabIndex={0}
      >
        <code>{prettyParams(metadata.params_json)}</code>
      </pre>
      <div className="viewer-raw-copy">
        <button
          type="button"
          className="viewer-copy-action"
          data-testid="viewer-copy-raw-json"
          onClick={() => void copy()}
        >
          {copyState === "copied" ? <Check size={12} /> : <Copy size={12} />}
          <span>{copyState === "copied" ? "已复制" : "复制原始 JSON"}</span>
        </button>
        {copyState === "failed" ? (
          <span className="viewer-copy-error" role="alert">
            复制失败
          </span>
        ) : null}
      </div>
    </details>
  );
}

function RawFact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value || "未记录"}</dd>
    </div>
  );
}

function metadataMessage(error: unknown) {
  return error instanceof Error ? error.message : "生成信息读取失败";
}

function renderMetadataInputs(metadata: AssetMetadata, previews: Record<string, MediaPreview>) {
  return metadata.inputs.length ? (
    <div className="viewer-metadata-inputs">
      {metadata.inputs.map((input) =>
        input.removed ? (
          <div
            key={input.slot_index}
            className="viewer-metadata-input is-removed"
            data-testid={`metadata-input-removed-${input.slot_index}`}
          >
            <span className="viewer-metadata-input-visual">
              <CircleSlash2 size={16} />
            </span>
            <span className="viewer-metadata-input-copy">
              <strong>{input.name || "未命名输入"}</strong>
              <small>
                {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位 {input.slot_index + 1}
              </small>
            </span>
            <em>已移除（不可用）</em>
          </div>
        ) : (
          <div
            key={input.slot_index}
            className="viewer-metadata-input"
            data-testid={`metadata-input-${input.slot_index}`}
          >
            <span className="viewer-metadata-input-visual">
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
            <span className="viewer-metadata-input-copy">
              <strong>{input.name || "未命名输入"}</strong>
              <small>
                {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位 {input.slot_index + 1}
              </small>
            </span>
          </div>
        ),
      )}
    </div>
  ) : (
    <p className="viewer-metadata-empty">未记录直接输入</p>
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
}

export function useMediaViewerMetadata(
  value: ViewerMedia,
  onApplyConfigToDraft?: (versionID: string) => Promise<VersionApplyOutcome>,
): ViewerMetadataState {
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState("");
  const [applyFailed, setApplyFailed] = useState(false);
  const versionEpochRef = useRef(0);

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

  useEffect(() => {
    versionEpochRef.current += 1;
    setApplyFeedback("");
    setApplyFailed(false);
    return () => {
      versionEpochRef.current += 1;
    };
  }, [value.assetID, value.source, value.versionID]);

  const applyConfig = async () => {
    if (!value.versionID || !onApplyConfigToDraft || applyingConfig) return;
    const epoch = versionEpochRef.current;
    setApplyingConfig(true);
    setApplyFeedback("");
    setApplyFailed(false);
    try {
      const outcome = await onApplyConfigToDraft(value.versionID);
      if (epoch !== versionEpochRef.current) return;
      if (outcome.status === "cancelled") {
        setApplyFeedback("");
        return;
      }
      setApplyFailed(outcome.status !== "applied");
      setApplyFeedback(outcome.message || "已应用到草稿");
    } catch (cause) {
      if (epoch !== versionEpochRef.current) return;
      setApplyFailed(true);
      setApplyFeedback(cause instanceof Error ? cause.message : "应用配置失败");
    } finally {
      setApplyingConfig(false);
    }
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
  };
}
