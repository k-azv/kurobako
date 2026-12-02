import { useEffect, useMemo, useState, type ReactElement } from "react";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Check, Copy, XIcon } from "@/components/ui/icons";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { mediaKindLabel, roleLabel } from "@/features/media/mediaAssets";
import { inputModeLabel } from "@/lib/presetCatalog";
import { Generation, type AssetItem, type ProviderSummary, type SavedPrompt } from "@/mygo";
import { parseParamEntries } from "./libraryTypes";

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

  useEffect(() => {
    setCopied(false);
  }, [item?.id]);

  const copyBody = async () => {
    if (!item?.text_body) return;
    try {
      await navigator.clipboard.writeText(item.text_body);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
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

export function SavedPromptDetailDialog({
  prompt,
  onOpenChange,
  onApply,
  applyLabel = "应用",
}: SavedPromptDetailDialogProps): ReactElement {
  const [providers, setProviders] = useState<ProviderSummary[] | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
    if (!prompt) return;
    let active = true;
    void Generation.listProviders()
      .then((values) => {
        if (active) setProviders(values);
      })
      .catch(() => {
        if (active) setProviders([]);
      });
    return () => {
      active = false;
    };
  }, [prompt]);

  const providerDisplay = useMemo(() => {
    if (!prompt?.provider_id) {
      return { text: "未记录服务商", removed: false };
    }
    if (!providers) {
      return { text: "读取服务商中…", removed: false };
    }
    const matched = providers.find((provider) => provider.id === prompt.provider_id);
    if (matched) {
      return { text: matched.name, removed: false };
    }
    return { text: "原服务商已移除（应用后需重新选型）", removed: true };
  }, [prompt?.provider_id, providers]);

  const paramEntries = useMemo(
    () => (prompt ? parseParamEntries(prompt.params_json) : []),
    [prompt],
  );

  const copyPrompt = async () => {
    if (!prompt?.prompt) return;
    try {
      await navigator.clipboard.writeText(prompt.prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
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
        {renderSavedPromptDetail({ prompt, providerDisplay, copyPrompt, copied, paramEntries })}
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

interface RenderSavedPromptDetailProps {
  prompt: SavedPrompt | null;
  providerDisplay: { text: string; removed: boolean };
  copyPrompt: () => Promise<void>;
  copied: boolean;
  paramEntries: [string, string][];
}

function renderSavedPromptDetail({
  prompt,
  providerDisplay,
  copyPrompt,
  copied,
  paramEntries,
}: RenderSavedPromptDetailProps) {
  return prompt ? (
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
            <button type="button" className="library-copy-pill" onClick={() => void copyPrompt()}>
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
  ) : null;
}
