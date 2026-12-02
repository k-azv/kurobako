import type { Dispatch, RefObject, SetStateAction } from "react";
import { useEffect } from "react";
import { CircleSlash2, FileText, LoaderCircle } from "@/components/ui/icons";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { ensureMediaOrigin } from "./mediaOrigin";
import { mediaKindLabel, roleLabel } from "./mediaAssets";
import { Assets, type AssetMetadata, type MediaPreview } from "@/mygo";
import { type ViewerMedia } from "./MediaViewer";

export function MetadataPanel({
  metadata,
  previews,
  error,
  canApplyConfig,
  applyingConfig,
  applyDisabled,
  applyFeedback,
  applyFailed,
  onApplyConfig,
}: {
  metadata: AssetMetadata | null;
  previews: Record<string, MediaPreview>;
  error: string;
  canApplyConfig: boolean;
  applyingConfig: boolean;
  applyDisabled: boolean;
  applyFeedback: string;
  applyFailed: boolean;
  onApplyConfig: () => void;
}): React.JSX.Element {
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
          <div className="viewer-metadata-facts">
            <MetadataFact label="模型" value={metadata.model_id} />
            <MetadataFact label="服务商" value={metadata.provider_id || "未记录"} />
            <MetadataFact label="输入模式" value={metadata.input_mode} />
          </div>
          <div className="viewer-metadata-section">
            <span>提示词</span>
            <p className="viewer-metadata-prompt">{metadata.prompt || "未记录提示词"}</p>
          </div>
          <div className="viewer-metadata-section">
            <span>参数</span>
            <pre className="viewer-metadata-params">{prettyParams(metadata.params_json)}</pre>
          </div>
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

function MetadataFact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value || "未记录"}</strong>
    </div>
  );
}

function prettyParams(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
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

interface UseMediaViewerMetadataOptions {
  metadataRequest: RefObject<number>;
  setMetadataOpen: Dispatch<SetStateAction<boolean>>;
  value: ViewerMedia;
  setApplyingConfig: Dispatch<SetStateAction<boolean>>;
  setApplyFeedback: Dispatch<SetStateAction<string>>;
  setApplyFailed: Dispatch<SetStateAction<boolean>>;
  setMetadata: Dispatch<SetStateAction<AssetMetadata | null>>;
  setMetadataPreviews: Dispatch<SetStateAction<Record<string, MediaPreview>>>;
  setMetadataError: Dispatch<SetStateAction<string>>;
  onApplyConfigToDraft: ((versionID: string) => Promise<string>) | undefined;
  applyingConfig: boolean;
  setOriginReady: Dispatch<SetStateAction<boolean>>;
}

export function useMediaViewerMetadata({
  metadataRequest,
  setMetadataOpen,
  value,
  setApplyingConfig,
  setApplyFeedback,
  setApplyFailed,
  setMetadata,
  setMetadataPreviews,
  setMetadataError,
  onApplyConfigToDraft,
  applyingConfig,
  setOriginReady,
}: UseMediaViewerMetadataOptions): { applyConfig: () => Promise<void> } {
  useEffect(() => {
    const request = ++metadataRequest.current;
    setMetadataOpen(Boolean(value.metadataOpen));
    setApplyingConfig(false);
    setApplyFeedback("");
    setApplyFailed(false);
    setMetadata(null);
    setMetadataPreviews({});
    setMetadataError("");
    if (value.source === "library-item" || !value.assetID) return;
    void (async () => {
      try {
        const next = await Assets.getAssetMetadata(value.assetID!);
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
  }, [value.assetID, value.metadataOpen, value.source, value.versionID]);

  const applyConfig = async () => {
    if (!value.versionID || !onApplyConfigToDraft || applyingConfig) return;
    setApplyingConfig(true);
    setApplyFeedback("");
    setApplyFailed(false);
    try {
      const feedback = await onApplyConfigToDraft(value.versionID);
      setApplyFeedback(feedback || "已应用到草稿");
    } catch (cause) {
      setApplyFailed(true);
      setApplyFeedback(cause instanceof Error ? cause.message : "应用配置失败");
    } finally {
      setApplyingConfig(false);
    }
  };

  useEffect(() => {
    if (value.kind !== "audio") return;
    let active = true;
    void ensureMediaOrigin()
      .then(() => {
        if (active) setOriginReady(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [value.kind]);
  return { applyConfig };
}
