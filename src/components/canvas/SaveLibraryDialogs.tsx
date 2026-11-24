import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CircleSlash2,
  Copy,
  Folder as FolderIcon,
  FolderPlus,
  LoaderCircle,
  XIcon,
} from "../ui/icons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import {
  Assets,
  Generation,
  Library,
  type AssetItem,
  type AssetMetadata,
  type Folder,
  type MediaPreview,
  type ProviderSummary,
  type SavedPrompt,
} from "../../mygo";
import {
  formatBytes,
  formatDuration,
  mediaKindLabel,
  roleLabel,
} from "../../mediaAssets";
import { inputModeLabel } from "../../presetCatalog";
import { MarkdownPreview } from "./MarkdownPreview";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { translateLibraryError } from "./libraryErrors";

type LibraryScope = "project" | "global";

const ROOT_FOLDER_VALUE = "__root__";

export type SaveToLibrarySource =
  | {
      kind: "asset";
      assetID: string;
      name: string;
    }
  | {
      kind: "text";
      nodeID: string;
      name: string;
      body: string;
    };

export function SaveToLibraryDialog({
  open,
  projectID,
  source,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  projectID: string;
  source: SaveToLibrarySource | null;
  onOpenChange: (open: boolean) => void;
  onSaved?: (item: AssetItem, destinationLabel?: string) => void;
}) {
  const [scope, setScope] = useState<LibraryScope>("project");
  const [name, setName] = useState("");
  const [folderID, setFolderID] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);
  const folderRequest = useRef(0);

  useEffect(() => {
    if (!open || !source) return;
    setScope("project");
    setName(source.name);
    setFolderID("");
    setError("");
    const timer = window.setTimeout(() => {
      nameInputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, source]);

  useEffect(() => {
    if (!open) return;
    const request = ++folderRequest.current;
    void Library.listLibrary(scope, scope === "project" ? projectID : "")
      .then((value) => {
        if (request !== folderRequest.current) return;
        setFolders(value.folders);
        setFolderID((current) =>
          current && !value.folders.some((folder) => folder.id === current)
            ? ""
            : current,
        );
      })
      .catch((cause) => {
        if (request === folderRequest.current) {
          setError(translateLibraryError(cause));
        }
      });
  }, [open, projectID, scope]);

  const handleScopeChange = (nextScope: LibraryScope) => {
    if (nextScope === scope) return;
    setScope(nextScope);
    setFolderID("");
    setError("");
  };

  const createFolder = async (folderName: string) => {
    const created = await Library.createFolder({
      scope,
      project_id: scope === "project" ? projectID : "",
      parent_id: folderID,
      name: folderName,
    });
    setFolders((current) => [...current, created]);
    setFolderID(created.id);
    setError("");
  };

  const submit = async () => {
    if (!source || saving || !name.trim()) return;
    setSaving(true);
    setError("");
    try {
      const target = {
        scope,
        project_id: scope === "project" ? projectID : "",
        folder_id: folderID,
        name: name.trim(),
      };
      const item =
        source.kind === "asset"
          ? await Library.saveProjectAssetToLibrary({
              ...target,
              asset_id: source.assetID,
            })
          : await Library.saveTextToLibrary({
              ...target,
              text_body: source.body,
            });
      onSaved?.(item, formatSaveDestination(scope, folders, folderID));
      onOpenChange(false);
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog"
        data-testid="save-library-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          onOpenChange(false);
        }}
      >
        <form
          className="library-form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <header className="library-form-header">
            <div>
              <DialogTitle>保存到资源库</DialogTitle>
              <DialogDescription>
                {source?.kind === "text"
                  ? "保存为独立的剧本文本条目"
                  : "保存为独立媒体条目"}
              </DialogDescription>
            </div>
            <button
              type="button"
              aria-label="关闭保存资源库窗口"
              onClick={() => onOpenChange(false)}
            >
              <XIcon size={16} />
            </button>
          </header>
          <label className="library-form-field">
            <span>名称</span>
            <input
              ref={nameInputRef}
              autoFocus
              data-testid="save-library-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <ScopeSwitch
            prefix="save-library"
            scope={scope}
            onChange={handleScopeChange}
          />
          <FolderSelect
            testID="save-library-folder"
            folders={folders}
            value={folderID}
            onChange={setFolderID}
            onCreateFolder={createFolder}
          />
          {error ? (
            <p className="library-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="library-form-actions">
            <button type="button" onClick={() => onOpenChange(false)}>
              取消
            </button>
            <button
              className="is-primary"
              type="submit"
              data-testid="save-library-submit"
              disabled={saving || !name.trim()}
            >
              {saving ? <LoaderCircle className="spin" size={14} /> : null}
              保存
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SavePromptDialog({
  open,
  projectID,
  sourceNodeID,
  sourceAssetID,
  nodeKind,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  nodeKind: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (prompt: SavedPrompt, destinationLabel?: string) => void;
}) {
  const [scope, setScope] = useState<LibraryScope>("project");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [folderID, setFolderID] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [previews, setPreviews] = useState<Record<string, MediaPreview>>({});
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const folderRequest = useRef(0);
  const metadataRequest = useRef(0);

  const loadMetadata = async (
    keepSelection = false,
    request = ++metadataRequest.current,
  ) => {
    const value = await Assets.getAssetMetadata(sourceAssetID);
    if (request !== metadataRequest.current) return;
    if (!value) throw new Error("该成果没有可保存的生成信息");
    const images = value.inputs.filter((input) => input.kind === "image");
    const available = images.filter(isAvailableAttachment);
    const previewsValue = available.length
      ? await Assets.getMediaPreviews(
          available.map((input) => input.input_asset_id),
        )
      : {};
    if (request !== metadataRequest.current) return;
    setMetadata(value);
    setPreviews(previewsValue);
    setSelected((current) => {
      if (!keepSelection) {
        return new Set(available.map((input) => input.slot_index));
      }
      const stillAvailable = new Set(
        available.map((input) => input.slot_index),
      );
      return new Set(
        [...current].filter((slot) => stillAvailable.has(slot)),
      );
    });
  };

  useEffect(() => {
    if (!open) return;
    setScope("project");
    setName("");
    setNameEdited(false);
    setFolderID("");
    setError("");
    setMetadata(null);
    setPreviews({});
    setSelected(new Set());
    setLoading(true);
    const request = ++metadataRequest.current;
    void loadMetadata(false, request)
      .catch((cause) => {
        if (request === metadataRequest.current) {
          setError(translateLibraryError(cause));
        }
      })
      .finally(() => {
        if (request === metadataRequest.current) {
          setLoading(false);
        }
      });
    return () => {
      metadataRequest.current++;
    };
  }, [open, sourceAssetID]);

  useEffect(() => {
    if (!open) return;
    const request = ++folderRequest.current;
    void Library.listLibrary(scope, scope === "project" ? projectID : "")
      .then((value) => {
        if (request !== folderRequest.current) return;
        setFolders(value.folders);
        setFolderID((current) =>
          current && !value.folders.some((folder) => folder.id === current)
            ? ""
            : current,
        );
      })
      .catch((cause) => {
        if (request === folderRequest.current) {
          setError(translateLibraryError(cause));
        }
      });
  }, [open, projectID, scope]);

  const imageInputs = useMemo(
    () => metadata?.inputs.filter((input) => input.kind === "image") ?? [],
    [metadata],
  );
  const nonImageInputsCount = useMemo(
    () =>
      metadata?.inputs.filter((input) => input.kind !== "image").length ?? 0,
    [metadata],
  );
  const paramEntries = useMemo(
    () => (metadata ? parseParamEntries(metadata.params_json) : []),
    [metadata],
  );

  const suggestedName = suggestPromptName(metadata);

  useEffect(() => {
    if (!open || nameEdited || !suggestedName) return;
    setName(suggestedName);
  }, [nameEdited, open, suggestedName]);

  const handleScopeChange = (nextScope: LibraryScope) => {
    if (nextScope === scope) return;
    setScope(nextScope);
    setFolderID("");
    setError("");
  };

  const createFolder = async (folderName: string) => {
    const created = await Library.createFolder({
      scope,
      project_id: scope === "project" ? projectID : "",
      parent_id: folderID,
      name: folderName,
    });
    setFolders((current) => [...current, created]);
    setFolderID(created.id);
    setError("");
  };

  const submit = async () => {
    if (!metadata || saving || loading || !name.trim()) return;
    setSaving(true);
    setError("");
    try {
      const prompt = await Library.savePromptFromAsset({
        scope,
        project_id: scope === "project" ? projectID : "",
        folder_id: folderID,
        source_node_id: sourceNodeID,
        source_asset_id: sourceAssetID,
        name: name.trim() || suggestedName,
        node_kind: nodeKind,
        selected_slot_indices: [...selected].sort(
          (left, right) => left - right,
        ),
      });
      onSaved?.(prompt, formatSaveDestination(scope, folders, folderID));
      onOpenChange(false);
    } catch (cause) {
      setError(translateLibraryError(cause));
      if (attachmentFailure(cause)) {
        await loadMetadata(true).catch(() => {});
      }
    } finally {
      setSaving(false);
    }
  };

  let promptFormBody: React.ReactNode;
  if (loading) {
    promptFormBody = (
      <div className="library-form-loading">
        <LoaderCircle className="spin" size={20} />
        <span>正在读取生成信息</span>
      </div>
    );
  } else {
    promptFormBody = (
      <>
        <label className="library-form-field">
          <span>名称</span>
          <input
            autoFocus
            data-testid="save-prompt-name"
            value={name}
            placeholder={suggestedName}
            onChange={(event) => {
              setNameEdited(true);
              setName(event.target.value);
            }}
          />
        </label>
        <ScopeSwitch
          prefix="save-prompt"
          scope={scope}
          onChange={handleScopeChange}
        />
        <FolderSelect
          testID="save-prompt-folder"
          folders={folders}
          value={folderID}
          onChange={setFolderID}
          onCreateFolder={createFolder}
        />
        {metadata ? (
          <section className="save-prompt-recipe" aria-label="配方预览">
            <div className="save-prompt-recipe-facts">
              <span>{mediaKindLabel(nodeKind)}</span>
              <span>{metadata.model_id || "未记录模型"}</span>
              <span>{inputModeLabel(metadata.input_mode)}</span>
            </div>
            <p className="save-prompt-recipe-text">
              {metadata.prompt.trim() || "空提示词"}
            </p>
            {paramEntries.length ? (
              <div className="save-prompt-param-chips">
                {paramEntries.map(([paramKey, paramValue]) => (
                  <span key={paramKey}>
                    {paramKey}: {paramValue}
                  </span>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        <section className="save-prompt-section">
          <header>
            <span>参考图片</span>
            <small>{selected.size} 张已选</small>
          </header>
          {imageInputs.length ? (
            <div className="save-prompt-attachments">
              {imageInputs.map((input) => {
                const available = isAvailableAttachment(input);
                if (!available) {
                  return (
                    <div
                      key={input.slot_index}
                      className="save-prompt-attachment is-removed"
                      data-testid={`save-prompt-attachment-removed-${input.slot_index}`}
                      data-removed="true"
                    >
                      <span className="save-prompt-attachment-visual">
                        <CircleSlash2 size={18} />
                      </span>
                      <span className="save-prompt-attachment-copy">
                        <strong>{input.name || "历史参考图片"}</strong>
                        <small>
                          {roleLabel(input.role)} · 已移除（不可用）
                        </small>
                      </span>
                      <input type="checkbox" disabled checked={false} />
                    </div>
                  );
                }
                return (
                  <label
                    key={input.slot_index}
                    className="save-prompt-attachment"
                    data-testid={`save-prompt-attachment-${input.slot_index}`}
                  >
                    <span className="save-prompt-attachment-visual">
                      <MediaAssetVisual
                        kind="image"
                        media={previews[input.input_asset_id]}
                        name={input.name}
                      />
                    </span>
                    <span className="save-prompt-attachment-copy">
                      <strong>{input.name || "参考图片"}</strong>
                      <small>{roleLabel(input.role)}</small>
                    </span>
                    <input
                      type="checkbox"
                      checked={selected.has(input.slot_index)}
                      onChange={(event) => {
                        setSelected((current) => {
                          const next = new Set(current);
                          if (event.target.checked) {
                            next.add(input.slot_index);
                          } else {
                            next.delete(input.slot_index);
                          }
                          return next;
                        });
                      }}
                    />
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="save-prompt-empty">该成果没有直接参考图片</p>
          )}
          {nonImageInputsCount > 0 ? (
            <p className="save-prompt-note">
              仅保存勾选的参考图片，视频、音频与文本参考不随提示词保存
            </p>
          ) : null}
        </section>
      </>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog save-prompt-dialog"
        data-testid="save-prompt-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          onOpenChange(false);
        }}
      >
        <form
          className="library-form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <header className="library-form-header">
            <div>
              <DialogTitle>保存提示词</DialogTitle>
              <DialogDescription>
                保存提示词、参数与勾选的直接参考图片
              </DialogDescription>
            </div>
            <button
              type="button"
              aria-label="关闭保存提示词窗口"
              onClick={() => onOpenChange(false)}
            >
              <XIcon size={16} />
            </button>
          </header>
          {promptFormBody}
          {error ? (
            <p className="library-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="library-form-actions">
            <button type="button" onClick={() => onOpenChange(false)}>
              取消
            </button>
            <button
              className="is-primary"
              type="submit"
              data-testid="save-prompt-submit"
              disabled={saving || loading || !metadata || !name.trim()}
            >
              {saving ? <LoaderCircle className="spin" size={14} /> : null}
              保存提示词
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function LibraryTextPreviewDialog({
  item,
  onOpenChange,
  onAddToCanvas,
}: {
  item: AssetItem | null;
  onOpenChange: (open: boolean) => void;
  onAddToCanvas?: (item: AssetItem) => void;
}) {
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
              <button
                type="button"
                className="library-copy-pill"
                onClick={() => void copyBody()}
              >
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

export function SavedPromptDetailDialog({
  prompt,
  onOpenChange,
  onApply,
  applyLabel = "应用",
}: {
  prompt: SavedPrompt | null;
  onOpenChange: (open: boolean) => void;
  onApply?: (prompt: SavedPrompt) => void;
  applyLabel?: string;
}) {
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
    const matched = providers.find(
      (provider) => provider.id === prompt.provider_id,
    );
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
            <DialogDescription>
              可跨项目恢复提示词、参数与参考图片
            </DialogDescription>
          </div>
          <button
            type="button"
            aria-label="关闭提示词详情"
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={16} />
          </button>
        </header>
        {prompt ? (
          <div className="saved-prompt-detail">
            <div className="saved-prompt-facts">
              <span>{mediaKindLabel(prompt.node_kind)}</span>
              <span>{prompt.model_id || "未记录模型"}</span>
              <span
                className={providerDisplay.removed ? "is-warning" : undefined}
              >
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
                    <div
                      key={attachment.id}
                      className="saved-prompt-attachment"
                    >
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

export function FolderMoveDialog({
  open,
  title,
  targetName,
  folders,
  excludedFolderIDs,
  currentFolderID,
  busy = false,
  error = "",
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  title: string;
  targetName: string;
  folders: Folder[];
  excludedFolderIDs?: Set<string>;
  currentFolderID: string;
  busy?: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: (folderID: string) => Promise<void>;
}) {
  const [selectedFolderID, setSelectedFolderID] = useState(currentFolderID);

  useEffect(() => {
    if (!open) return;
    setSelectedFolderID(currentFolderID);
  }, [currentFolderID, open]);

  const options = useMemo(
    () =>
      flattenFolders(
        excludedFolderIDs
          ? folders.filter((folder) => !excludedFolderIDs.has(folder.id))
          : folders,
      ),
    [excludedFolderIDs, folders],
  );

  const handleOptionDoubleClick = (targetFolderID: string) => {
    if (busy || targetFolderID === currentFolderID) return;
    void onConfirm(targetFolderID);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog library-move-dialog"
        data-testid="library-move-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>为「{targetName}」选择目标位置</DialogDescription>
          </div>
          <button
            type="button"
            aria-label="关闭移动窗口"
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={16} />
          </button>
        </header>
        <div
          className="library-move-list"
          role="listbox"
          aria-label="目标文件夹"
        >
          <button
            type="button"
            role="option"
            aria-selected={selectedFolderID === ""}
            className={`library-move-option${
              selectedFolderID === "" ? " is-selected" : ""
            }`}
            data-testid="library-move-option-root"
            onClick={() => setSelectedFolderID("")}
            onDoubleClick={() => handleOptionDoubleClick("")}
          >
            <FolderIcon size={14} />
            <span>根目录</span>
            {currentFolderID === "" ? <small>当前位置</small> : null}
          </button>
          {options.map(({ folder, depth }) => (
            <button
              key={folder.id}
              type="button"
              role="option"
              aria-selected={selectedFolderID === folder.id}
              className={`library-move-option${
                selectedFolderID === folder.id ? " is-selected" : ""
              }`}
              data-testid={`library-move-option-${folder.id}`}
              style={{ paddingLeft: `${12 + depth * 16}px` }}
              onClick={() => setSelectedFolderID(folder.id)}
              onDoubleClick={() => handleOptionDoubleClick(folder.id)}
            >
              <FolderIcon size={14} />
              <span>{folder.name}</span>
              {currentFolderID === folder.id ? <small>当前位置</small> : null}
            </button>
          ))}
        </div>
        {error ? (
          <p className="library-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="library-form-actions">
          <button type="button" onClick={() => onOpenChange(false)}>
            取消
          </button>
          <button
            className="is-primary"
            type="button"
            data-testid="library-move-confirm"
            disabled={busy || selectedFolderID === currentFolderID}
            onClick={() => void onConfirm(selectedFolderID)}
          >
            {busy ? <LoaderCircle className="spin" size={14} /> : null}
            确认移动
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ScopeSwitch({
  prefix,
  scope,
  onChange,
}: {
  prefix: string;
  scope: LibraryScope;
  onChange: (scope: LibraryScope) => void;
}) {
  return (
    <div className="library-scope-switch" aria-label="保存范围">
      <button
        type="button"
        aria-pressed={scope === "project"}
        data-testid={`${prefix}-scope-project`}
        onClick={() => onChange("project")}
      >
        项目资源库
      </button>
      <button
        type="button"
        aria-pressed={scope === "global"}
        data-testid={`${prefix}-scope-global`}
        onClick={() => onChange("global")}
      >
        全局资源库
      </button>
    </div>
  );
}

export function FolderSelect({
  testID,
  folders,
  value,
  onChange,
  onCreateFolder,
  label = "文件夹",
}: {
  testID: string;
  folders: Folder[];
  value: string;
  onChange: (folderID: string) => void;
  onCreateFolder?: (name: string) => Promise<void>;
  label?: string;
}) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  const options = useMemo(() => flattenFolders(folders), [folders]);
  const labelMap = useMemo(() => {
    const entries = new Map<string, string>([[ROOT_FOLDER_VALUE, "根目录"]]);
    for (const { folder } of options) {
      entries.set(folder.id, folderBreadcrumbPath(folders, folder.id));
    }
    return entries;
  }, [folders, options]);

  const selectItems = useMemo(
    () => [
      { value: ROOT_FOLDER_VALUE, label: "根目录" },
      ...options.map(({ folder }) => ({
        value: folder.id,
        label: folderBreadcrumbPath(folders, folder.id),
      })),
    ],
    [folders, options],
  );

  const commitInlineFolder = async () => {
    const trimmed = newName.trim();
    if (!trimmed || !onCreateFolder || creatingBusy) return;
    setCreatingBusy(true);
    setCreateError("");
    try {
      await onCreateFolder(trimmed);
      setNewName("");
      setCreating(false);
    } catch (cause) {
      setCreateError(translateLibraryError(cause));
    } finally {
      setCreatingBusy(false);
    }
  };

  return (
    <div className="library-form-field">
      <div className="library-folder-field-head">
        <span>{label}</span>
        {onCreateFolder && !creating ? (
          <button
            type="button"
            className="library-inline-create-trigger"
            data-testid={`${testID}-create-toggle`}
            onClick={() => {
              setCreateError("");
              setNewName("");
              setCreating(true);
            }}
          >
            <FolderPlus size={12} />
            <span>新建文件夹</span>
          </button>
        ) : null}
      </div>
      <Select
        items={selectItems}
        value={value || ROOT_FOLDER_VALUE}
        onValueChange={(nextValue) => {
          if (typeof nextValue === "string") {
            onChange(nextValue === ROOT_FOLDER_VALUE ? "" : nextValue);
          }
        }}
      >
        <SelectTrigger
          type="button"
          className="library-folder-select-trigger"
          data-testid={testID}
        >
          <SelectValue>
            {(current) =>
              labelMap.get(String(current ?? ROOT_FOLDER_VALUE)) ?? "根目录"
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem
            value={ROOT_FOLDER_VALUE}
            data-testid={`${testID}-option-root`}
          >
            根目录
          </SelectItem>
          {options.map(({ folder, depth }) => (
            <SelectItem
              key={folder.id}
              value={folder.id}
              data-testid={`${testID}-option-${folder.id}`}
            >
              {depth > 0 ? `${"· ".repeat(depth)}${folder.name}` : folder.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {creating ? (
        <div className="library-inline-folder-create">
          <input
            autoFocus
            data-testid={`${testID}-create-input`}
            placeholder={
              value
                ? `在「${labelMap.get(value) ?? ""}」中新建文件夹`
                : "在根目录新建文件夹"
            }
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setCreating(false);
                setCreateError("");
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                void commitInlineFolder();
              }
            }}
          />
          <button
            type="button"
            aria-label="确认新建文件夹"
            data-testid={`${testID}-create-submit`}
            disabled={creatingBusy || !newName.trim()}
            onClick={() => void commitInlineFolder()}
          >
            {creatingBusy ? (
              <LoaderCircle className="spin" size={12} />
            ) : (
              <Check size={12} />
            )}
          </button>
          <button
            type="button"
            aria-label="取消新建文件夹"
            onClick={() => {
              setCreating(false);
              setCreateError("");
            }}
          >
            <XIcon size={12} />
          </button>
        </div>
      ) : null}
      {createError ? (
        <p className="library-form-error" role="alert">
          {createError}
        </p>
      ) : null}
    </div>
  );
}

export function flattenFolders(folders: Folder[]) {
  const children = new Map<string, Folder[]>();
  const ids = new Set(folders.map((folder) => folder.id));
  for (const folder of folders) {
    const parent = ids.has(folder.parent_id ?? "")
      ? (folder.parent_id ?? "")
      : "";
    const values = children.get(parent) ?? [];
    values.push(folder);
    children.set(parent, values);
  }
  for (const values of children.values()) {
    values.sort((left, right) =>
      left.name.localeCompare(right.name, "zh-CN"),
    );
  }
  const options: { folder: Folder; depth: number }[] = [];
  const visit = (parentID: string, depth: number) => {
    for (const folder of children.get(parentID) ?? []) {
      options.push({ folder, depth });
      visit(folder.id, depth + 1);
    }
  };
  visit("", 0);
  return options;
}

export function folderBreadcrumbPath(
  folders: Folder[],
  folderID: string,
): string {
  if (!folderID) return "根目录";
  const byID = new Map(folders.map((folder) => [folder.id, folder]));
  const chain: string[] = [];
  const visited = new Set<string>();
  let cursor = byID.get(folderID);
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    chain.unshift(cursor.name);
    cursor = cursor.parent_id ? byID.get(cursor.parent_id) : undefined;
  }
  return chain.length ? chain.join(" / ") : "根目录";
}

function formatSaveDestination(
  scope: LibraryScope,
  folders: Folder[],
  folderID: string,
) {
  const scopeLabel = scope === "global" ? "全局资源库" : "项目资源库";
  const folderLabel = folderID
    ? folderBreadcrumbPath(folders, folderID)
    : "根目录";
  return `${scopeLabel} · ${folderLabel}`;
}

function suggestPromptName(metadata: AssetMetadata | null) {
  if (!metadata) return "";
  const promptPrefix = metadata.prompt.trim().slice(0, 28);
  if (promptPrefix) return promptPrefix;
  if (metadata.model_id) return `${metadata.model_id} 提示词`;
  return "未命名提示词";
}

function parseParamEntries(value: string): [string, string][] {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    return Object.entries(parsed as Record<string, unknown>)
      .map(
        ([paramKey, paramValue]) =>
          [paramKey, String(paramValue ?? "")] as [string, string],
      )
      .filter(([, paramValue]) => paramValue !== "");
  } catch {
    return [];
  }
}

function isAvailableAttachment(input: {
  removed: boolean;
  input_asset_id: string;
  input_blob_id: string;
}) {
  return Boolean(
    !input.removed && input.input_asset_id && input.input_blob_id,
  );
}

function attachmentFailure(error: unknown) {
  return /attachment was removed|已移除|不可用/i.test(
    error instanceof Error ? error.message : "",
  );
}

export function formatAssetItemMetric(item: AssetItem) {
  return item.kind === "audio"
    ? formatDuration(item.media?.duration_ms ?? 0)
    : formatBytes(item.media?.size_bytes ?? 0);
}
