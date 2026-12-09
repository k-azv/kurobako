import { useEffect, useRef, useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  api,
  formatApiError,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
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

const EMPTY_FOLDERS: Folder[] = [];

export function SaveToLibraryDialog(props: SaveToLibraryDialogProps): ReactElement {
  return (
    <EnsureQueryClientProvider>
      <SaveToLibraryDialogContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function SaveToLibraryDialogContent({
  open,
  projectID,
  source,
  onOpenChange,
  onSaved,
}: SaveToLibraryDialogProps): ReactElement {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<SaveLibraryScope>("project");
  const [name, setName] = useState("");
  const [folderID, setFolderID] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);

  const scopeProjectID = scope === "project" ? projectID : "";
  const libraryQuery = useQuery({
    queryKey: queryKeys.library.list(scope, scopeProjectID),
    queryFn: () => api.library.listLibrary(scope, scopeProjectID),
    enabled: open,
  });
  const folders = libraryQuery.data?.folders ?? EMPTY_FOLDERS;

  useEffect(() => {
    if (!open || !source) return;
    setScope("project");
    setName(source.name);
    setFolderID("");
    setActionError("");
    const timer = window.setTimeout(() => {
      nameInputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, source]);

  useEffect(() => {
    if (!open || !folderID || !libraryQuery.data) return;
    if (!libraryQuery.data.folders.some((folder) => folder.id === folderID)) {
      setFolderID("");
    }
  }, [folderID, libraryQuery.data, open]);

  const handleScopeChange = (nextScope: SaveLibraryScope) => {
    if (nextScope === scope) return;
    setScope(nextScope);
    setFolderID("");
    setActionError("");
  };

  const createFolder = async (folderName: string) => {
    const created = await api.library.createFolder({
      scope,
      project_id: scopeProjectID,
      parent_id: folderID,
      name: folderName,
    });
    queryClient.setQueryData<LibrarySnapshot>(
      queryKeys.library.list(scope, scopeProjectID),
      (current) => (current ? { ...current, folders: [...current.folders, created] } : current),
    );
    setFolderID(created.id);
    setActionError("");
    void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
  };

  const submit = async () => {
    if (!source || saving || !name.trim()) return;
    setSaving(true);
    setActionError("");
    try {
      const target = {
        scope,
        project_id: scopeProjectID,
        folder_id: folderID,
        name: name.trim(),
      };
      const item =
        source.kind === "asset"
          ? await api.library.saveProjectAssetToLibrary({
              ...target,
              asset_id: source.assetID,
            })
          : await api.library.saveTextToLibrary({
              ...target,
              text_body: source.body,
            });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      onSaved?.(item, formatSaveDestination(scope, folders, folderID));
      onOpenChange(false);
    } catch (cause) {
      setActionError(formatApiError(cause, "library"));
    } finally {
      setSaving(false);
    }
  };

  const error =
    actionError || (libraryQuery.isError ? formatApiError(libraryQuery.error, "library") : "");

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
                {source?.kind === "text" ? "保存为独立的剧本文本条目" : "保存为独立媒体条目"}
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
      </DialogContent>
    </Dialog>
  );
}
