import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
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
import type { SaveToLibrarySource } from "@/components/shared/workspaceContracts";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
import type { SaveLibraryScope } from "./libraryTypes";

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
  const dialogSessionRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const projectIDRef = useRef(projectID);
  projectIDRef.current = projectID;

  const scopeProjectID = scope === "project" ? projectID : "";
  const libraryQuery = useQuery({
    queryKey: queryKeys.library.list(scope, scopeProjectID),
    queryFn: () => api.library.listLibrary(scope, scopeProjectID),
    enabled: open,
  });
  const folders = libraryQuery.data?.folders ?? EMPTY_FOLDERS;
  const catalogNotReady = libraryQuery.isPending || libraryQuery.isError;

  useEffect(() => {
    dialogSessionRef.current += 1;
    if (!open || !source) {
      return () => {
        dialogSessionRef.current += 1;
      };
    }
    setScope("project");
    setName(source.name);
    setFolderID("");
    setSaving(false);
    setActionError("");
    const timer = window.setTimeout(() => {
      nameInputRef.current?.select();
    }, 20);
    return () => {
      dialogSessionRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [open, projectID, source]);

  useEffect(() => {
    if (!open || !folderID || !libraryQuery.data) return;
    if (!libraryQuery.data.folders.some((folder) => folder.id === folderID)) {
      setFolderID("");
    }
  }, [folderID, libraryQuery.data, open]);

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
    const requestSource = sourceRef.current;
    const requestBaseProjectID = projectIDRef.current;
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
      sourceRef.current === requestSource &&
      projectIDRef.current === requestBaseProjectID
    ) {
      setFolderID(created.id);
      setActionError("");
    }
  };

  const submit = async () => {
    if (!source || saving || catalogNotReady || !name.trim()) return;
    const requestSession = dialogSessionRef.current;
    const requestSource = source;
    const requestBaseProjectID = projectID;
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestFolderID = folderID;
    const requestFolders = folders;
    setSaving(true);
    setActionError("");
    try {
      const target = {
        scope: requestScope,
        project_id: requestProjectID,
        folder_id: requestFolderID,
        name: name.trim(),
      };
      const item =
        requestSource.kind === "asset"
          ? await api.library.saveProjectAssetToLibrary({
              ...target,
              asset_id: requestSource.assetID,
            })
          : await api.library.saveTextToLibrary({
              ...target,
              text_body: requestSource.body,
            });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceRef.current !== requestSource ||
        projectIDRef.current !== requestBaseProjectID
      ) {
        return;
      }
      onSaved?.(item, formatSaveDestination(requestScope, requestFolders, requestFolderID));
      handleDialogOpenChange(false);
    } catch (cause) {
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceRef.current !== requestSource ||
        projectIDRef.current !== requestBaseProjectID
      ) {
        return;
      }
      setActionError(formatApiError(cause, "library"));
    } finally {
      if (
        dialogSessionRef.current === requestSession &&
        sourceRef.current === requestSource &&
        projectIDRef.current === requestBaseProjectID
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
        className="library-form-dialog"
        data-testid="save-library-dialog"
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
              <DialogTitle>保存到资源库</DialogTitle>
              <DialogDescription>
                {source?.kind === "text" ? "保存为独立的剧本文本条目" : "保存为独立媒体条目"}
              </DialogDescription>
            </div>
            <button
              type="button"
              aria-label="关闭保存资源库窗口"
              onClick={() => handleDialogOpenChange(false)}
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
            disabled={saving}
            onChange={handleScopeChange}
          />
          <FolderSelect
            testID="save-library-folder"
            folders={folders}
            value={folderID}
            disabled={saving || catalogNotReady}
            resetKey={`${open}:${scope}:${projectID}`}
            onChange={setFolderID}
            onCreateFolder={createFolder}
          />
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
              data-testid="save-library-submit"
              disabled={saving || catalogNotReady || !name.trim()}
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
