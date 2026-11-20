import { useEffect, useMemo, useState } from "react";
import {
  CircleSlash2,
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
  Assets,
  Library,
  type AssetItem,
  type AssetMetadata,
  type Folder,
  type MediaPreview,
  type SavedPrompt,
} from "../../mygo";
import {
  formatBytes,
  formatDuration,
  mediaKindLabel,
  roleLabel,
} from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";

type LibraryScope = "project" | "global";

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
  onSaved?: (item: AssetItem) => void;
}) {
  const [scope, setScope] = useState<LibraryScope>("project");
  const [name, setName] = useState("");
  const [folderID, setFolderID] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !source) return;
    setScope("project");
    setName(source.name);
    setFolderID("");
    setError("");
  }, [open, source]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Library.listLibrary(
      scope,
      scope === "project" ? projectID : "",
    )
      .then((value) => {
        if (active) setFolders(value.folders);
      })
      .catch((cause) => {
        if (active) setError(message(cause));
      });
    return () => {
      active = false;
    };
  }, [open, projectID, scope]);

  const submit = async () => {
    if (!source) return;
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
      onSaved?.(item);
      onOpenChange(false);
    } catch (cause) {
      setError(message(cause));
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
          if (event.key !== "Escape") return;
          event.preventDefault();
          onOpenChange(false);
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>保存到资源库</DialogTitle>
            <DialogDescription>
              {source?.kind === "text"
                ? "保存为独立的剧本文本条"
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
            autoFocus
            data-testid="save-library-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <ScopeSwitch
          prefix="save-library"
          scope={scope}
          onChange={setScope}
        />
        <FolderSelect
          testID="save-library-folder"
          folders={folders}
          value={folderID}
          onChange={setFolderID}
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
            type="button"
            data-testid="save-library-submit"
            disabled={saving || !name.trim()}
            onClick={() => void submit()}
          >
            {saving ? <LoaderCircle className="spin" size={14} /> : null}
            保存
          </button>
        </div>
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
  onSaved?: (prompt: SavedPrompt) => void;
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

  const loadMetadata = async (keepSelection = false) => {
    const value = await Assets.getAssetMetadata(sourceAssetID);
    if (!value) throw new Error("该成果没有可保存的生成信息");
    const images = value.inputs.filter((input) => input.kind === "image");
    const available = images.filter(isAvailableAttachment);
    const previewsValue = available.length
      ? await Assets.getMediaPreviews(
          available.map((input) => input.input_asset_id),
        )
      : {};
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
    setLoading(true);
    void loadMetadata()
      .catch((cause) => setError(message(cause)))
      .finally(() => setLoading(false));
  }, [open, sourceAssetID]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Library.listLibrary(
      scope,
      scope === "project" ? projectID : "",
    )
      .then((value) => {
        if (active) setFolders(value.folders);
      })
      .catch((cause) => {
        if (active) setError(message(cause));
      });
    return () => {
      active = false;
    };
  }, [open, projectID, scope]);

  const imageInputs = useMemo(
    () => metadata?.inputs.filter((input) => input.kind === "image") ?? [],
    [metadata],
  );
  const suggestedName =
    !metadata
      ? ""
      : metadata.prompt.trim().slice(0, 28) ||
        (metadata.model_id
      ? `${metadata.model_id} 提示词`
          : "未命名提示词");

  useEffect(() => {
    if (!open || nameEdited || !suggestedName) return;
    setName(suggestedName);
  }, [nameEdited, open, suggestedName]);

  const submit = async () => {
    if (!metadata) return;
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
        selected_slot_indices: [...selected].sort((left, right) => left - right),
      });
      onSaved?.(prompt);
      onOpenChange(false);
    } catch (cause) {
      setError(message(cause));
      if (attachmentFailure(cause)) {
        await loadMetadata(true).catch(() => {});
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog save-prompt-dialog"
        data-testid="save-prompt-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          onOpenChange(false);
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
        {loading ? (
          <div className="library-form-loading">
            <LoaderCircle className="spin" size={20} />
            <span>正在读取生成信息</span>
          </div>
        ) : (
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
              onChange={setScope}
            />
            <FolderSelect
              testID="save-prompt-folder"
              folders={folders}
              value={folderID}
              onChange={setFolderID}
            />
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
            </section>
            {metadata ? (
              <div className="save-prompt-summary">
                <span>{metadata.model_id || "未记录模型"}</span>
                <span>{mediaKindLabel(nodeKind)}配方</span>
              </div>
            ) : null}
          </>
        )}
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
            data-testid="save-prompt-submit"
            disabled={saving || loading || !metadata || !name.trim()}
            onClick={() => void submit()}
          >
            {saving ? <LoaderCircle className="spin" size={14} /> : null}
            保存提示词
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function LibraryTextPreviewDialog({
  item,
  onOpenChange,
}: {
  item: AssetItem | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={Boolean(item)} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-text-preview-dialog"
        data-testid="library-text-preview-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          onOpenChange(false);
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{item?.name || "剧本文本"}</DialogTitle>
            <DialogDescription>资源库文本条目</DialogDescription>
          </div>
          <button
            type="button"
            aria-label="关闭文本预览"
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={16} />
          </button>
        </header>
        <pre className="library-text-preview-body">
          {item?.text_body || "空文本"}
        </pre>
      </DialogContent>
    </Dialog>
  );
}

export function SavedPromptDetailDialog({
  prompt,
  onOpenChange,
  onApply,
}: {
  prompt: SavedPrompt | null;
  onOpenChange: (open: boolean) => void;
  onApply?: (prompt: SavedPrompt) => void;
}) {
  return (
    <Dialog open={Boolean(prompt)} onOpenChange={onOpenChange}>
      <DialogContent
        className="saved-prompt-detail-dialog"
        data-testid="saved-prompt-detail-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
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
              <span>{prompt.model_id || "模型未记录"}</span>
              <span>{prompt.provider_id || "服务商未记录"}</span>
            </div>
            <section>
              <span>提示词</span>
              <pre>{prompt.prompt || "空提示词"}</pre>
            </section>
            <section>
              <span>参数</span>
              <pre>{prettyParams(prompt.params_json)}</pre>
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
              应用
            </button>
          ) : null}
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
  label = "文件夹",
}: {
  testID: string;
  folders: Folder[];
  value: string;
  onChange: (folderID: string) => void;
  label?: string;
}) {
  const options = flattenFolders(folders);
  return (
    <label className="library-form-field">
      <span>{label}</span>
      <select
        data-testid={testID}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">根目录</option>
        {options.map(({ folder, depth }) => (
          <option key={folder.id} value={folder.id}>
            {`${"— ".repeat(depth)}${folder.name}`}
          </option>
        ))}
      </select>
    </label>
  );
}

export function flattenFolders(folders: Folder[]) {
  const children = new Map<string, Folder[]>();
  const ids = new Set(folders.map((folder) => folder.id));
  for (const folder of folders) {
    const parent = ids.has(folder.parent_id ?? "")
      ? folder.parent_id ?? ""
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
  return /attachment was removed|已移除|不可用/i.test(message(error));
}

function prettyParams(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "资源库操作失败";
}

export function formatAssetItemMetric(item: AssetItem) {
  return item.kind === "audio"
    ? formatDuration(item.media?.duration_ms ?? 0)
    : formatBytes(item.media?.size_bytes ?? 0);
}
