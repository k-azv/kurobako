import type { AssetMetadataInput } from "@/mygo";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { mediaKindLabel } from "@/features/media/mediaAssets";
import { isRemovedAttachmentError, translateLibraryError } from "@/lib/errorMessages";
import { inputModeLabel } from "@/lib/presetCatalog";
import {
  Assets,
  Library,
  type AssetMetadata,
  type Folder,
  type MediaPreview,
  type SavedPrompt,
} from "@/mygo";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryFolderControls";
import { parseParamEntries, type SaveLibraryScope } from "./libraryTypes";
import { isAvailableAttachment, renderPromptAttachments } from "./savePromptAttachments";

export interface SavePromptDialogProps {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  nodeKind: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (prompt: SavedPrompt, destinationLabel?: string) => void;
}

export function SavePromptDialog({
  open,
  projectID,
  sourceNodeID,
  sourceAssetID,
  nodeKind,
  onOpenChange,
  onSaved,
}: SavePromptDialogProps): ReactElement {
  const [scope, setScope] = useState<SaveLibraryScope>("project");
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

  const { suggestedName, loadMetadata, paramEntries, imageInputs, nonImageInputsCount } =
    useSavePromptMetadata({
      metadataRequest,
      sourceAssetID,
      setMetadata,
      setPreviews,
      setSelected,
      open,
      setScope,
      setName,
      setNameEdited,
      setFolderID,
      setError,
      setLoading,
      folderRequest,
      scope,
      projectID,
      setFolders,
      metadata,
      nameEdited,
    });

  const { handleScopeChange, createFolder, submit } = createSavePromptActions({
    scope,
    setScope,
    setFolderID,
    setError,
    projectID,
    folderID,
    setFolders,
    metadata,
    saving,
    loading,
    name,
    setSaving,
    sourceNodeID,
    sourceAssetID,
    suggestedName,
    nodeKind,
    selected,
    onSaved,
    folders,
    onOpenChange,
    loadMetadata,
  });

  const { promptFormBody } = renderSavePromptBody({
    loading,
    name,
    suggestedName,
    setNameEdited,
    setName,
    scope,
    handleScopeChange,
    folders,
    folderID,
    setFolderID,
    createFolder,
    metadata,
    nodeKind,
    paramEntries,
    selected,
    imageInputs,
    previews,
    setSelected,
    nonImageInputsCount,
  });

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
        {renderSavePromptForm({
          submit,
          onOpenChange,
          promptFormBody,
          error,
          saving,
          loading,
          metadata,
          name,
        })}
      </DialogContent>
    </Dialog>
  );
}

function suggestPromptName(metadata: AssetMetadata | null) {
  if (!metadata) return "";
  const promptPrefix = metadata.prompt.trim().slice(0, 28);
  if (promptPrefix) return promptPrefix;
  if (metadata.model_id) return `${metadata.model_id} 提示词`;
  return "未命名提示词";
}

interface RenderSavePromptFormProps {
  submit: () => Promise<void>;
  onOpenChange: (open: boolean) => void;
  promptFormBody: ReactNode;
  error: string;
  saving: boolean;
  loading: boolean;
  metadata: AssetMetadata | null;
  name: string;
}

function renderSavePromptForm({
  submit,
  onOpenChange,
  promptFormBody,
  error,
  saving,
  loading,
  metadata,
  name,
}: RenderSavePromptFormProps) {
  return (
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
        <button type="button" aria-label="关闭保存提示词窗口" onClick={() => onOpenChange(false)}>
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
  );
}

interface UseSavePromptMetadataOptions {
  metadataRequest: RefObject<number>;
  sourceAssetID: string;
  setMetadata: Dispatch<SetStateAction<AssetMetadata | null>>;
  setPreviews: Dispatch<SetStateAction<Record<string, MediaPreview>>>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  open: boolean;
  setScope: Dispatch<SetStateAction<SaveLibraryScope>>;
  setName: Dispatch<SetStateAction<string>>;
  setNameEdited: Dispatch<SetStateAction<boolean>>;
  setFolderID: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  folderRequest: RefObject<number>;
  scope: SaveLibraryScope;
  projectID: string;
  setFolders: Dispatch<SetStateAction<Folder[]>>;
  metadata: AssetMetadata | null;
  nameEdited: boolean;
}

function useSavePromptMetadata({
  metadataRequest,
  sourceAssetID,
  setMetadata,
  setPreviews,
  setSelected,
  open,
  setScope,
  setName,
  setNameEdited,
  setFolderID,
  setError,
  setLoading,
  folderRequest,
  scope,
  projectID,
  setFolders,
  metadata,
  nameEdited,
}: UseSavePromptMetadataOptions) {
  const loadMetadata = async (keepSelection = false, request = ++metadataRequest.current) => {
    const value = await Assets.getAssetMetadata(sourceAssetID);
    if (request !== metadataRequest.current) return;
    if (!value) throw new Error("该成果没有可保存的生成信息");
    const images = value.inputs.filter((input) => input.kind === "image");
    const available = images.filter(isAvailableAttachment);
    const previewsValue = available.length
      ? await Assets.getMediaPreviews(available.map((input) => input.input_asset_id))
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
          current && !value.folders.some((folder) => folder.id === current) ? "" : current,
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
  return { suggestedName, loadMetadata, paramEntries, imageInputs, nonImageInputsCount };
}

interface RenderSavePromptBodyOptions {
  loading: boolean;
  name: string;
  suggestedName: string;
  setNameEdited: Dispatch<SetStateAction<boolean>>;
  setName: Dispatch<SetStateAction<string>>;
  scope: SaveLibraryScope;
  handleScopeChange: (nextScope: SaveLibraryScope) => void;
  folders: Folder[];
  folderID: string;
  setFolderID: Dispatch<SetStateAction<string>>;
  createFolder: (folderName: string) => Promise<void>;
  metadata: AssetMetadata | null;
  nodeKind: string;
  paramEntries: [string, string][];
  selected: Set<number>;
  imageInputs: AssetMetadataInput[];
  previews: Record<string, MediaPreview>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  nonImageInputsCount: number;
}

function renderSavePromptBody({
  loading,
  name,
  suggestedName,
  setNameEdited,
  setName,
  scope,
  handleScopeChange,
  folders,
  folderID,
  setFolderID,
  createFolder,
  metadata,
  nodeKind,
  paramEntries,
  selected,
  imageInputs,
  previews,
  setSelected,
  nonImageInputsCount,
}: RenderSavePromptBodyOptions) {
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
        <ScopeSwitch prefix="save-prompt" scope={scope} onChange={handleScopeChange} />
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
        {renderPromptAttachments({
          selected,
          imageInputs,
          previews,
          setSelected,
          nonImageInputsCount,
        })}
      </>
    );
  }
  return { promptFormBody };
}

interface CreateSavePromptActionsOptions {
  scope: SaveLibraryScope;
  setScope: Dispatch<SetStateAction<SaveLibraryScope>>;
  setFolderID: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  projectID: string;
  folderID: string;
  setFolders: Dispatch<SetStateAction<Folder[]>>;
  metadata: AssetMetadata | null;
  saving: boolean;
  loading: boolean;
  name: string;
  setSaving: Dispatch<SetStateAction<boolean>>;
  sourceNodeID: string;
  sourceAssetID: string;
  suggestedName: string;
  nodeKind: string;
  selected: Set<number>;
  onSaved: ((prompt: SavedPrompt, destinationLabel?: string) => void) | undefined;
  folders: Folder[];
  onOpenChange: (open: boolean) => void;
  loadMetadata: (keepSelection?: boolean, request?: number) => Promise<void>;
}

function createSavePromptActions({
  scope,
  setScope,
  setFolderID,
  setError,
  projectID,
  folderID,
  setFolders,
  metadata,
  saving,
  loading,
  name,
  setSaving,
  sourceNodeID,
  sourceAssetID,
  suggestedName,
  nodeKind,
  selected,
  onSaved,
  folders,
  onOpenChange,
  loadMetadata,
}: CreateSavePromptActionsOptions) {
  const handleScopeChange = (nextScope: SaveLibraryScope) => {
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
        selected_slot_indices: [...selected].sort((left, right) => left - right),
      });
      onSaved?.(prompt, formatSaveDestination(scope, folders, folderID));
      onOpenChange(false);
    } catch (cause) {
      setError(translateLibraryError(cause));
      if (isRemovedAttachmentError(cause)) {
        await loadMetadata(true).catch(() => {});
      }
    } finally {
      setSaving(false);
    }
  };
  return { handleScopeChange, createFolder, submit };
}
