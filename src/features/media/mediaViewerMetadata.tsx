import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Check, CircleSlash2, Copy, FileText, LoaderCircle } from "@/components/ui/icons";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { mediaKindLabel, roleLabel } from "./mediaAssets";
import { Assets, type AssetMetadata, type MediaPreview } from "@/mygo";
import { type ViewerMedia } from "./MediaViewer";
import type { VersionApplyOutcome } from "@/features/canvas/canvasVersionCoordinator";
import {
  prettyParams,
  resolveGenerationInfo,
  resolveParameterRows,
  useGenerationCatalog,
  type GenerationInfo,
  type ParameterSpecificationRow,
} from "./mediaViewerGenerationInfo";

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

export function MetadataPanel({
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
              <>
                <p className="viewer-metadata-error" role="alert" data-testid="viewer-params-error">
                  {parameters.message}
                </p>
                <pre
                  className="viewer-metadata-params"
                  data-testid="viewer-params-raw"
                  tabIndex={0}
                >
                  <code>{metadata.params_json}</code>
                </pre>
                <CopyRawJSONButton
                  copyState={copyState}
                  copy={copyRawJSON}
                  testID="viewer-copy-raw-json-error"
                />
              </>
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
      <CopyRawJSONButton copyState={copyState} copy={copy} testID="viewer-copy-raw-json" />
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

function CopyRawJSONButton({
  copyState,
  copy,
  testID,
}: {
  copyState: "idle" | "copied" | "failed";
  copy: () => Promise<void>;
  testID: string;
}) {
  return (
    <div className="viewer-raw-copy">
      <button
        type="button"
        className="viewer-copy-action"
        data-testid={testID}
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
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [metadataPreviews, setMetadataPreviews] = useState<Record<string, MediaPreview>>({});
  const [metadataError, setMetadataError] = useState("");
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState("");
  const [applyFailed, setApplyFailed] = useState(false);
  const metadataRequest = useRef(0);

  useEffect(() => {
    // 只接受当前素材和版本的查询结果，包括参考素材预览
    const request = ++metadataRequest.current;
    setApplyingConfig(false);
    setApplyFeedback("");
    setApplyFailed(false);
    setMetadata(null);
    setMetadataPreviews({});
    setMetadataError("");
    const { assetID, source } = value;
    if (source === "library-item" || !assetID) return;
    void (async () => {
      try {
        const next = await Assets.getAssetMetadata(assetID);
        if (request !== metadataRequest.current) return;
        setMetadata(next);
        if (!next) return;
        const assetIDs = next.inputs
          .filter(
            (input) => !input.removed && input.kind !== "text" && Boolean(input.input_asset_id),
          )
          .map((input) => input.input_asset_id);
        if (!assetIDs.length) return;
        const previews = await Assets.getMediaPreviews(assetIDs);
        if (request === metadataRequest.current) {
          setMetadataPreviews(previews);
        }
      } catch (cause) {
        if (request === metadataRequest.current) {
          setMetadataError(metadataMessage(cause));
        }
      }
    })();
  }, [value.assetID, value.source, value.versionID]);

  const applyConfig = async () => {
    if (!value.versionID || !onApplyConfigToDraft || applyingConfig) return;
    setApplyingConfig(true);
    setApplyFeedback("");
    setApplyFailed(false);
    try {
      const outcome = await onApplyConfigToDraft(value.versionID);
      if (outcome.status === "cancelled") {
        setApplyFeedback("");
        return;
      }
      setApplyFailed(outcome.status !== "applied");
      setApplyFeedback(outcome.message || "已应用到草稿");
    } catch (cause) {
      setApplyFailed(true);
      setApplyFeedback(cause instanceof Error ? cause.message : "应用配置失败");
    } finally {
      setApplyingConfig(false);
    }
  };

  return {
    metadata,
    metadataOpen,
    setMetadataOpen,
    metadataPreviews,
    metadataError,
    applyingConfig,
    applyFeedback,
    applyFailed,
    applyConfig,
  };
}
