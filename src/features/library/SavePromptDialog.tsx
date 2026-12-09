import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleSlash2, LoaderCircle, XIcon } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  api,
  formatApiError,
  type AssetMetadata,
  type AssetMetadataInput,
  type Folder,
  type LibrarySnapshot,
  type MediaPreview,
  type SavedPrompt,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { mediaKindLabel, roleLabel } from "@/lib/mediaAssets";
import { isRemovedAttachmentError } from "@/lib/errorMessages";
import { inputModeLabel } from "@/lib/presetCatalog";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
import { parseParamEntries, type SaveLibraryScope } from "./libraryTypes";

export interface SavePromptDialogProps {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  nodeKind: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (prompt: SavedPrompt, destinationLabel?: string) => void;
}

const EMPTY_FOLDERS: Folder[] = [];

export function SavePromptDialog(props: SavePromptDialogProps): ReactElement {
  return (
    <EnsureQueryClientProvider>
      <SavePromptDialogContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function SavePromptDialogContent({
  open,
  projectID,
  sourceNodeID,
  sourceAssetID,
  nodeKind,
  onOpenChange,
  onSaved,
}: SavePromptDialogProps): ReactElement {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<SaveLibraryScope>("project");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [folderID, setFolderID] = useState("");
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [previews, setPreviews] = useState<Record<string, MediaPreview>>({});
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const metadataRequest = useRef(0);
  const dialogSessionRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const sourceKey = `${projectID}:${sourceNodeID}:${sourceAssetID}`;
  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;

  const scopeProjectID = scope === "project" ? projectID : "";
  const libraryQuery = useQuery({
    queryKey: queryKeys.library.list(scope, scopeProjectID),
    queryFn: () => api.library.listLibrary(scope, scopeProjectID),
    enabled: open,
  });
  const folders = libraryQuery.data?.folders ?? EMPTY_FOLDERS;
  const catalogNotReady = libraryQuery.isPending || libraryQuery.isError;

  const loadMetadata = useCallback(
    async (keepSelection = false, request = ++metadataRequest.current) => {
      const value = await api.assets.getAssetMetadata(sourceAssetID);
      if (request !== metadataRequest.current) return;
      if (!value) throw new Error("该成果没有可保存的生成信息");
      const images = value.inputs.filter((input) => input.kind === "image");
      const available = images.filter(isAvailableAttachment);
      const previewsValue = available.length
        ? await api.assets.getMediaPreviews(available.map((input) => input.input_asset_id))
        : {};
      if (request !== metadataRequest.current) return;
      setMetadata(value);
      setPreviews(previewsValue);
      setSelected((current) => {
        if (!keepSelection) {
          return new Set(available.map((input) => input.slot_index));
        }
        const stillAvailable = new Set(available.map((input) => input.slot_index));
        return new Set([...current].filter((slot) => stillAvailable.has(slot)));
      });
    },
    [sourceAssetID],
  );

  useEffect(() => {
    dialogSessionRef.current += 1;
    if (!open) return;
    setScope("project");
    setName("");
    setNameEdited(false);
    setFolderID("");
    setSaving(false);
    setActionError("");
    setMetadata(null);
    setPreviews({});
    setSelected(new Set());
    setLoading(true);
    const request = ++metadataRequest.current;
    void loadMetadata(false, request)
      .catch((cause) => {
        if (request === metadataRequest.current) {
          setActionError(formatApiError(cause, "library"));
        }
      })
      .finally(() => {
        if (request === metadataRequest.current) {
          setLoading(false);
        }
      });
    return () => {
      dialogSessionRef.current += 1;
      metadataRequest.current += 1;
    };
  }, [loadMetadata, open, projectID, sourceNodeID]);

  useEffect(() => {
    if (!open || !folderID || !libraryQuery.data) return;
    if (!libraryQuery.data.folders.some((folder) => folder.id === folderID)) {
      setFolderID("");
    }
  }, [folderID, libraryQuery.data, open]);

  const imageInputs = useMemo(
    () => metadata?.inputs.filter((input) => input.kind === "image") ?? [],
    [metadata],
  );
  const nonImageInputsCount = useMemo(
    () => metadata?.inputs.filter((input) => input.kind !== "image").length ?? 0,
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

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        dialogSessionRef.current += 1;
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const handleScopeChange = (nextScope: SaveLibraryScope) => {
    if (nextScope === scope) return;
    setScope(nextScope);
    setFolderID("");
    setActionError("");
  };

  const createFolder = async (folderName: string) => {
    if (catalogNotReady) return;
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestSession = dialogSessionRef.current;
    const requestSourceKey = sourceKeyRef.current;
    const created = await api.library.createFolder({
      scope: requestScope,
      project_id: requestProjectID,
      parent_id: folderID,
      name: folderName,
    });
    queryClient.setQueryData<LibrarySnapshot>(
      queryKeys.library.list(requestScope, requestProjectID),
      (current) => {
        if (!current) return current;
        const exists = current.folders.some((folder) => folder.id === created.id);
        return exists
          ? {
              ...current,
              folders: current.folders.map((folder) =>
                folder.id === created.id ? created : folder,
              ),
            }
          : { ...current, folders: [...current.folders, created] };
      },
    );
    void queryClient.invalidateQueries({
      queryKey: queryKeys.library.list(requestScope, requestProjectID),
    });
    if (
      openRef.current &&
      dialogSessionRef.current === requestSession &&
      scopeRef.current === requestScope &&
      sourceKeyRef.current === requestSourceKey
    ) {
      setFolderID(created.id);
      setActionError("");
    }
  };

  const submit = async () => {
    if (!metadata || saving || loading || catalogNotReady || !name.trim()) return;
    const requestSession = dialogSessionRef.current;
    const requestSourceKey = sourceKeyRef.current;
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestFolderID = folderID;
    const requestFolders = folders;
    setSaving(true);
    setActionError("");
    try {
      const prompt = await api.library.savePromptFromAsset({
        scope: requestScope,
        project_id: requestProjectID,
        folder_id: requestFolderID,
        source_node_id: sourceNodeID,
        source_asset_id: sourceAssetID,
        name: name.trim() || suggestedName,
        node_kind: nodeKind,
        selected_slot_indices: [...selected].sort((left, right) => left - right),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceKeyRef.current !== requestSourceKey
      ) {
        return;
      }
      onSaved?.(prompt, formatSaveDestination(requestScope, requestFolders, requestFolderID));
      handleDialogOpenChange(false);
    } catch (cause) {
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceKeyRef.current !== requestSourceKey
      ) {
        return;
      }
      setActionError(formatApiError(cause, "library"));
      if (isRemovedAttachmentError(cause)) {
        await loadMetadata(true).catch(() => {});
      }
    } finally {
      if (
        dialogSessionRef.current === requestSession &&
        sourceKeyRef.current === requestSourceKey
      ) {
        setSaving(false);
      }
    }
  };

  const error =
    actionError || (libraryQuery.isError ? formatApiError(libraryQuery.error, "library") : "");

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="library-form-dialog save-prompt-dialog"
        data-testid="save-prompt-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          handleDialogOpenChange(false);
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
              <DialogDescription>保存提示词、参数与勾选的直接参考图片</DialogDescription>
            </div>
            <button
              type="button"
              aria-label="关闭保存提示词窗口"
              onClick={() => handleDialogOpenChange(false)}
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
                disabled={saving}
                onChange={handleScopeChange}
              />
              <FolderSelect
                testID="save-prompt-folder"
                folders={folders}
                value={folderID}
                disabled={saving || catalogNotReady}
                resetKey={`${open}:${scope}:${sourceKey}`}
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
                  <p className="save-prompt-recipe-text">{metadata.prompt.trim() || "空提示词"}</p>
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
              <PromptAttachmentsSection
                selected={selected}
                imageInputs={imageInputs}
                previews={previews}
                setSelected={setSelected}
                nonImageInputsCount={nonImageInputsCount}
              />
            </>
          )}
          {error ? (
            <p className="library-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="library-form-actions">
            <button type="button" onClick={() => handleDialogOpenChange(false)}>
              取消
            </button>
            <button
              className="is-primary"
              type="submit"
              data-testid="save-prompt-submit"
              disabled={saving || loading || !metadata || catalogNotReady || !name.trim()}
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

function suggestPromptName(metadata: AssetMetadata | null): string {
  if (!metadata) return "";
  const promptPrefix = metadata.prompt.trim().slice(0, 28);
  if (promptPrefix) return promptPrefix;
  if (metadata.model_id) return `${metadata.model_id} 提示词`;
  return "未命名提示词";
}

function isAvailableAttachment(input: {
  removed: boolean;
  input_asset_id: string;
  input_blob_id: string;
}): boolean {
  return Boolean(!input.removed && input.input_asset_id && input.input_blob_id);
}

interface PromptAttachmentsSectionProps {
  selected: Set<number>;
  imageInputs: AssetMetadataInput[];
  previews: Record<string, MediaPreview>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  nonImageInputsCount: number;
}

function PromptAttachmentsSection({
  selected,
  imageInputs,
  previews,
  setSelected,
  nonImageInputsCount,
}: PromptAttachmentsSectionProps): ReactElement {
  return (
    <section className="save-prompt-section">
      <header>
        <span>参考图片</span>
        <small>{selected.size} 张已选</small>
      </header>
      {imageInputs.length ? (
        <div className="save-prompt-attachments">
          {imageInputs.map((input) => {
            if (!isAvailableAttachment(input)) {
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
                    <small>{roleLabel(input.role)} · 已移除（不可用）</small>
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
        <p className="save-prompt-note">仅保存勾选的参考图片，视频、音频与文本参考不随提示词保存</p>
      ) : null}
    </section>
  );
}
