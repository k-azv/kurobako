import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Check, Copy, Crosshair, XIcon } from "@/components/ui/icons";
import {
  api,
  formatApiError,
  type Asset,
  type AssetItem,
  type AssetUsage,
  type DeleteAssetResult,
  type SavedPrompt,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type {
  CanvasNodeProjection,
  CanvasNodeProjectionMap,
} from "@/components/shared/workspaceContracts";
import { mediaKindLabel, roleLabel } from "@/lib/mediaAssets";
import { inputModeLabel } from "@/lib/presetCatalog";
import { nodeKindTaskTitle } from "@/lib/taskState";
import { parseParamEntries, type UsageReport } from "./libraryTypes";

export interface AssetUsageDialogProps {
  usage: UsageReport | null;
  nodeProjection: CanvasNodeProjectionMap;
  onLocateNode: (nodeID: string) => void;
  error: string;
  deleting: string;
  onClose: () => void;
  onConfirmDetach: () => void;
}

interface UsageOutputGroup {
  outputAssetID: string;
  outputName: string;
  entries: AssetUsage[];
}

export function AssetUsageDialog({
  usage,
  nodeProjection,
  onLocateNode,
  error,
  deleting,
  onClose,
  onConfirmDetach,
}: AssetUsageDialogProps): ReactElement {
  const isTier2 = usage?.tier === 2;
  return (
    <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="asset-usage-dialog"
        data-testid="asset-usage-dialog"
        data-tier={isTier2 ? "2" : undefined}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <DialogTitle>{isTier2 ? "删除将解除历史生成参考" : "无法删除正在使用的素材"}</DialogTitle>
        <DialogDescription>
          {isTier2
            ? `${usage.asset.name || usage.asset.id} 仍被以下成果的历史生成记录引用。确认后仅解除历史参考关联并删除素材，成果与配方保留`
            : `${usage?.asset.name || usage?.asset.id} 仍被以下位置直接引用，必须先解除这些引用`}
        </DialogDescription>
        {isTier2 && usage.scopeExpanded ? (
          <p className="asset-usage-expanded" role="status">
            删除影响范围已变化，请核对最新成果清单后再次确认
          </p>
        ) : null}
        <div className="asset-usage-list">
          {isTier2
            ? usageOutputGroups(usage.usages).map((group) => (
                <div
                  key={group.outputAssetID}
                  className="asset-usage-item"
                  data-testid={`asset-usage-output-${group.outputAssetID}`}
                >
                  <strong>{group.outputName || group.outputAssetID}</strong>
                  <span>
                    {group.entries.map((entry) => metadataSlotLabel(entry.location)).join(" · ")}
                  </span>
                </div>
              ))
            : renderUsageReferences(usage?.usages ?? [], nodeProjection, onLocateNode)}
        </div>
        {error ? (
          <p id="asset-usage-error" className="library-form-error asset-usage-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="asset-usage-actions">
          {isTier2 ? (
            <button
              className="is-secondary"
              type="button"
              data-testid="cancel-detach-delete"
              disabled={deleting === usage.asset.id}
              onClick={onClose}
            >
              取消
            </button>
          ) : null}
          <button
            type="button"
            data-testid={isTier2 ? "confirm-detach-delete" : undefined}
            disabled={isTier2 && deleting === usage.asset.id}
            aria-describedby={error ? "asset-usage-error" : undefined}
            onClick={() => (isTier2 ? onConfirmDetach() : onClose())}
          >
            {isTier2 ? "解除历史参考关联并彻底删除" : "知道了"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function useAssetUsageReport(): {
  usage: UsageReport | null;
  usageRef: RefObject<UsageReport | null>;
  usageError: string;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  closeUsage: () => void;
} {
  const [usage, renderUsage] = useState<UsageReport | null>(null);
  const [usageError, setUsageError] = useState("");
  const usageRef = useRef<UsageReport | null>(null);
  const setUsage = useCallback((report: UsageReport | null) => {
    usageRef.current = report;
    setUsageError("");
    renderUsage(report);
  }, []);
  const closeUsage = useCallback(() => setUsage(null), [setUsage]);
  return { usage, usageRef, usageError, setUsage, setUsageError, closeUsage };
}

interface CreateLibraryAssetUsageActionsOptions {
  responseVersion: RefObject<number>;
  openRef: RefObject<boolean>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  setError: Dispatch<SetStateAction<string>>;
  refreshAssets: () => Promise<void>;
  closeUsage: () => void;
}

export function createLibraryAssetUsageActions({
  responseVersion,
  openRef,
  usageRef,
  setUsage,
  setUsageError,
  beginProjectAssetOperation,
  setError,
  refreshAssets,
  closeUsage,
}: CreateLibraryAssetUsageActionsOptions): {
  requestDeleteAsset: (asset: Asset) => Promise<void>;
  confirmDetach: () => Promise<void>;
} {
  const showUsage = (
    asset: Asset,
    { usages, blocked_tier: tier, scope_expanded: scopeExpanded }: DeleteAssetResult,
    version: number,
    originatingReport: UsageReport | null,
  ): void => {
    if (tier !== 1 && tier !== 2) return;
    if (
      version !== responseVersion.current ||
      !openRef.current ||
      usageRef.current !== originatingReport
    ) {
      return;
    }
    setUsage({
      asset,
      tier,
      scopeExpanded,
      expectedAffectedOutputIDs: uniqueOutputIDs(usages),
      usages,
    });
  };

  const requestDeleteAsset = async (asset: Asset) => {
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    const version = responseVersion.current;
    try {
      const result = await api.assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setError("");
        await refreshAssets();
        return;
      }
      showUsage(asset, result, version, null);
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(formatApiError(cause, "library"));
    } finally {
      release();
    }
  };

  const confirmDetach = async () => {
    const report = usageRef.current;
    if (!report || report.tier !== 2) return;
    const version = responseVersion.current;
    const asset = report.asset;
    // Escape 关闭确认弹窗后请求仍持有锁；仅当前展示的 report 可消费结果
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    setUsageError("");
    try {
      const result = await api.assets.deleteProjectAsset(
        asset.id,
        report.expectedAffectedOutputIDs,
        true,
      );
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        if (usageRef.current === report) {
          setError("");
          closeUsage();
        }
        await refreshAssets();
        return;
      }
      if (usageRef.current !== report) return;
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        showUsage(asset, result, version, report);
        if (result.scope_expanded) await refreshAssets();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current || usageRef.current !== report) {
        return;
      }
      setUsageError(formatApiError(cause, "library"));
    } finally {
      release();
    }
  };

  return { requestDeleteAsset, confirmDetach };
}

export interface LibraryTextPreviewDialogProps {
  item: AssetItem | null;
  onOpenChange: (open: boolean) => void;
  onAddToCanvas?: (item: AssetItem) => void;
}

export function LibraryTextPreviewDialog({
  item,
  onOpenChange,
  onAddToCanvas,
}: LibraryTextPreviewDialogProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copySessionRef = useRef(0);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    copySessionRef.current += 1;
    clearCopyTimer();
    setCopied(false);
    return () => {
      copySessionRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer, item?.id]);

  const copyBody = async () => {
    if (!item?.text_body) return;
    const session = copySessionRef.current;
    try {
      await navigator.clipboard.writeText(item.text_body);
      if (session !== copySessionRef.current) return;
      clearCopyTimer();
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (session === copySessionRef.current) setCopied(false);
      }, 1500);
    } catch {
      // 受限环境可能不支持剪贴板 API
    }
  };

  return (
    <Dialog open={Boolean(item)} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-text-preview-dialog"
        data-testid="library-text-preview-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{item?.name || "剧本文本"}</DialogTitle>
            <DialogDescription>资源库文本条目</DialogDescription>
          </div>
          <div className="library-dialog-header-actions">
            {item?.text_body ? (
              <button type="button" className="library-copy-pill" onClick={() => void copyBody()}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? "已复制" : "复制正文"}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="library-dialog-close"
              aria-label="关闭文本预览"
              onClick={() => onOpenChange(false)}
            >
              <XIcon size={16} />
            </button>
          </div>
        </header>
        <div className="library-text-preview-body">
          {item?.text_body?.trim() ? (
            <MarkdownPreview source={item.text_body} />
          ) : (
            <p className="library-text-preview-empty">空剧本文本</p>
          )}
        </div>
        <div className="library-form-actions">
          <button type="button" onClick={() => onOpenChange(false)}>
            关闭
          </button>
          {item && onAddToCanvas ? (
            <button
              className="is-primary"
              type="button"
              onClick={() => {
                onOpenChange(false);
                onAddToCanvas(item);
              }}
            >
              添加到画布
            </button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface SavedPromptDetailDialogProps {
  prompt: SavedPrompt | null;
  onOpenChange: (open: boolean) => void;
  onApply?: (prompt: SavedPrompt) => void;
  applyLabel?: string;
}

export function SavedPromptDetailDialog(props: SavedPromptDetailDialogProps): ReactElement {
  return (
    <EnsureQueryClientProvider>
      <SavedPromptDetailDialogContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function SavedPromptDetailDialogContent({
  prompt,
  onOpenChange,
  onApply,
  applyLabel = "应用",
}: SavedPromptDetailDialogProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copySessionRef = useRef(0);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    copySessionRef.current += 1;
    clearCopyTimer();
    setCopied(false);
    return () => {
      copySessionRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer, prompt]);

  const providersQuery = useQuery({
    queryKey: queryKeys.providers.list(),
    queryFn: () => api.generation.listProviders(),
    enabled: Boolean(prompt),
  });

  const providerDisplay = useMemo(() => {
    if (!prompt?.provider_id) {
      return { text: "未记录服务商", removed: false };
    }
    if (providersQuery.isPending) {
      return { text: "读取服务商中…", removed: false };
    }
    if (providersQuery.isError) {
      return { text: "服务商读取失败", removed: false };
    }
    const providers = providersQuery.data;
    if (!providers) {
      return { text: "读取服务商中…", removed: false };
    }
    const matched = providers.find((provider) => provider.id === prompt.provider_id);
    if (matched) {
      return { text: matched.name, removed: false };
    }
    return { text: "原服务商已移除（应用后需重新选型）", removed: true };
  }, [prompt?.provider_id, providersQuery.data, providersQuery.isError, providersQuery.isPending]);

  const paramEntries = useMemo(
    () => (prompt ? parseParamEntries(prompt.params_json) : []),
    [prompt],
  );

  const copyPrompt = async () => {
    if (!prompt?.prompt) return;
    const session = copySessionRef.current;
    try {
      await navigator.clipboard.writeText(prompt.prompt);
      if (session !== copySessionRef.current) return;
      clearCopyTimer();
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (session === copySessionRef.current) setCopied(false);
      }, 1500);
    } catch {
      // 受限环境可能不支持剪贴板 API
    }
  };

  return (
    <Dialog open={Boolean(prompt)} onOpenChange={onOpenChange}>
      <DialogContent
        className="saved-prompt-detail-dialog"
        data-testid="saved-prompt-detail-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{prompt?.name || "已保存提示词"}</DialogTitle>
            <DialogDescription>可跨项目恢复提示词、参数与参考图片</DialogDescription>
          </div>
          <button type="button" aria-label="关闭提示词详情" onClick={() => onOpenChange(false)}>
            <XIcon size={16} />
          </button>
        </header>
        {prompt ? (
          <div className="saved-prompt-detail">
            <div className="saved-prompt-facts">
              <span>{mediaKindLabel(prompt.node_kind)}</span>
              <span>{prompt.model_id || "未记录模型"}</span>
              <span className={providerDisplay.removed ? "is-warning" : undefined}>
                {providerDisplay.text}
              </span>
              <span>{inputModeLabel(prompt.input_mode)}</span>
            </div>
            <section>
              <div className="saved-prompt-section-head">
                <span>提示词</span>
                {prompt.prompt ? (
                  <button
                    type="button"
                    className="library-copy-pill"
                    onClick={() => void copyPrompt()}
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copied ? "已复制" : "复制"}</span>
                  </button>
                ) : null}
              </div>
              <pre>{prompt.prompt || "空提示词"}</pre>
            </section>
            <section>
              <span>参数</span>
              {paramEntries.length ? (
                <div className="saved-prompt-params-grid">
                  {paramEntries.map(([paramKey, paramValue]) => (
                    <div key={paramKey} className="saved-prompt-param-item">
                      <span>{paramKey}</span>
                      <strong>{paramValue}</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="save-prompt-empty">默认参数</p>
              )}
            </section>
            <section>
              <span>参考图片</span>
              {prompt.attachments.length ? (
                <div className="saved-prompt-attachments">
                  {prompt.attachments.map((attachment) => (
                    <div key={attachment.id} className="saved-prompt-attachment">
                      <MediaAssetVisual
                        kind={attachment.kind}
                        media={attachment.media}
                        name={attachment.name}
                      />
                      <span>
                        <strong>{attachment.name || "参考图片"}</strong>
                        <small>{roleLabel(attachment.role)}</small>
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="save-prompt-empty">没有参考图片附件</p>
              )}
            </section>
          </div>
        ) : null}
        <div className="library-form-actions">
          <button type="button" onClick={() => onOpenChange(false)}>
            关闭
          </button>
          {prompt && onApply ? (
            <button
              className="is-primary"
              type="button"
              data-testid="saved-prompt-detail-apply"
              onClick={() => onApply(prompt)}
            >
              {applyLabel}
            </button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function renderUsageReferences(
  usages: AssetUsage[],
  nodeProjection: CanvasNodeProjectionMap,
  onLocateNode: (nodeID: string) => void,
): ReactElement[] {
  return usages.map((entry) => {
    const nodeID = entry.node_id;
    const node = nodeID ? nodeProjection.get(nodeID) : undefined;
    const testID = `asset-usage-${nodeID || entry.kind}`;
    const content = (
      <>
        {node ? (
          <NodeThumbnail className="asset-usage-thumbnail" kind={node.kind} media={node.media} />
        ) : null}
        <span className="asset-usage-copy">
          <strong>{usageNodeLabel(entry, node)}</strong>
          <span>{usageDetail(entry, node)}</span>
        </span>
        {node ? (
          <span className="asset-usage-locate-icon" title="定位到画布节点" aria-hidden="true">
            <Crosshair size={14} />
          </span>
        ) : null}
      </>
    );
    return node && nodeID ? (
      <button
        key={`${nodeID}-${entry.location}`}
        className="asset-usage-item asset-usage-item--locatable"
        data-testid={testID}
        data-locatable="true"
        type="button"
        title="定位到画布节点"
        aria-label={`定位到${usageNodeLabel(entry, node)}`}
        onClick={() => {
          if (nodeProjection.has(nodeID)) onLocateNode(nodeID);
        }}
      >
        {content}
      </button>
    ) : (
      <div
        key={`${nodeID || entry.kind}-${entry.location}`}
        className="asset-usage-item asset-usage-item--missing"
        data-testid={testID}
        data-locatable="false"
      >
        {content}
      </div>
    );
  });
}

function uniqueOutputIDs(usages: AssetUsage[]): string[] {
  return Array.from(new Set(usages.map((usage) => usage.output_asset_id).filter(Boolean))).sort();
}

function usageOutputGroups(usages: AssetUsage[]): UsageOutputGroup[] {
  const groups = new Map<string, UsageOutputGroup>();
  for (const usage of usages) {
    const existing = groups.get(usage.output_asset_id);
    if (existing) {
      existing.entries.push(usage);
      continue;
    }
    groups.set(usage.output_asset_id, {
      outputAssetID: usage.output_asset_id,
      outputName: usage.output_name,
      entries: [usage],
    });
  }
  return Array.from(groups.values()).sort((left, right) =>
    (left.outputName || left.outputAssetID).localeCompare(right.outputName || right.outputAssetID),
  );
}

function metadataSlotLabel(location: string): string {
  const match = /^metadata_input:(\d+):(.*)$/.exec(location);
  if (!match) return "历史生成参考";
  return `槽位 ${Number(match[1]) + 1} · ${roleLabel(match[2] || "reference")}`;
}

function usageKindLabel(kind: string): string {
  switch (kind) {
    case "node_content":
      return "当前节点内容";
    case "node_draft":
      return "节点草稿参考素材";
    case "generation_task_input":
      return "生成任务输入";
    case "generation_version_output":
      return "生成版本成果";
    default:
      return "素材引用";
  }
}

function usageNodeLabel(entry: AssetUsage, node?: CanvasNodeProjection): string {
  if (node) {
    return node.name.trim() || nodeKindTaskTitle(node.kind);
  }
  if (entry.node_id) return `节点 ${entry.node_id}`;
  return usageKindLabel(entry.kind);
}

function usageDetail(entry: AssetUsage, node?: CanvasNodeProjection): string {
  const label = usageKindLabel(entry.kind);
  if (node) return `${label} · ${nodeKindTaskTitle(node.kind)}`;
  if (entry.node_id) return `${label} · 该节点已不在当前画布`;
  return label;
}
