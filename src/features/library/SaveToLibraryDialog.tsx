import type { Dispatch, RefObject, SetStateAction } from "react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { translateLibraryError } from "@/lib/errorMessages";
import { Library, type AssetItem, type Folder } from "@/mygo";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryFolderControls";
import type { SaveLibraryScope } from "./libraryTypes";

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

export interface SaveToLibraryDialogProps {
  open: boolean;
  projectID: string;
  source: SaveToLibrarySource | null;
  onOpenChange: (open: boolean) => void;
  onSaved?: (item: AssetItem, destinationLabel?: string) => void;
}

export function SaveToLibraryDialog({
  open,
  projectID,
  source,
  onOpenChange,
  onSaved,
}: SaveToLibraryDialogProps): ReactElement {
  const [scope, setScope] = useState<SaveLibraryScope>("project");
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
          current && !value.folders.some((folder) => folder.id === current) ? "" : current,
        );
      })
      .catch((cause) => {
        if (request === folderRequest.current) {
          setError(translateLibraryError(cause));
        }
      });
  }, [open, projectID, scope]);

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
        {renderSaveAssetForm({
          submit,
          source,
          onOpenChange,
          nameInputRef,
          name,
          setName,
          scope,
          handleScopeChange,
          folders,
          folderID,
          setFolderID,
          createFolder,
          error,
          saving,
        })}
      </DialogContent>
    </Dialog>
  );
}

interface RenderSaveAssetFormProps {
  submit: () => Promise<void>;
  source: SaveToLibrarySource | null;
  onOpenChange: (open: boolean) => void;
  nameInputRef: RefObject<HTMLInputElement | null>;
  name: string;
  setName: Dispatch<SetStateAction<string>>;
  scope: SaveLibraryScope;
  handleScopeChange: (nextScope: SaveLibraryScope) => void;
  folders: Folder[];
  folderID: string;
  setFolderID: Dispatch<SetStateAction<string>>;
  createFolder: (folderName: string) => Promise<void>;
  error: string;
  saving: boolean;
}

function renderSaveAssetForm({
  submit,
  source,
  onOpenChange,
  nameInputRef,
  name,
  setName,
  scope,
  handleScopeChange,
  folders,
  folderID,
  setFolderID,
  createFolder,
  error,
  saving,
}: RenderSaveAssetFormProps) {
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
          <DialogTitle>保存到资源库</DialogTitle>
          <DialogDescription>
            {source?.kind === "text" ? "保存为独立的剧本文本条目" : "保存为独立媒体条目"}
          </DialogDescription>
        </div>
        <button type="button" aria-label="关闭保存资源库窗口" onClick={() => onOpenChange(false)}>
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
      <ScopeSwitch prefix="save-library" scope={scope} onChange={handleScopeChange} />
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
  );
}
