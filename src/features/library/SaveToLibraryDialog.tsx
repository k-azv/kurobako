import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import {
  api,
  formatApiError,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import type { SaveToLibrarySource } from "@/components/shared/workspaceContracts";
import { useLocale } from "@/lib/i18n";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
import { libraryErrorText, type LibraryErrorState, type SaveLibraryScope } from "./libraryTypes";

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
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<SaveLibraryScope>("project");
  const [name, setName] = useState("");
  const [folderID, setFolderID] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<LibraryErrorState>(null);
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
    setActionError(null);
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
    setActionError(null);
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
      setActionError(null);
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
    setActionError(null);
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
      setActionError({ kind: "cause", cause });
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
    libraryErrorText(actionError) ||
    (libraryQuery.isError ? formatApiError(libraryQuery.error, "library") : "");

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="flex max-h-[min(720px,calc(100vh-48px))]! w-[min(480px,100%)]! flex-col gap-[13px] overflow-y-auto! rounded-xl! p-[18px]!"
        data-testid="save-library-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          handleDialogOpenChange(false);
        }}
      >
        <form
          className="flex flex-col gap-[13px]"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <header className="flex items-start justify-between gap-3.5">
            <div>
              <DialogTitle className="m-0 text-[15px] font-semibold">
                {messages.libraryActionSaveToLibrary()}
              </DialogTitle>
              <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
                {source?.kind === "text"
                  ? messages.librarySaveTextDescription()
                  : messages.librarySaveMediaDescription()}
              </DialogDescription>
            </div>
            <Button
              variant="icon"
              size="sm"
              className="h-[30px]! w-[30px]! flex-none bg-interactive-rest text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
              aria-label={messages.librarySaveToLibraryCloseAriaLabel()}
              onClick={() => handleDialogOpenChange(false)}
            >
              <XIcon size={16} />
            </Button>
          </header>
          <label className="grid gap-1.5">
            <span className="text-xs font-semibold text-ink-secondary">
              {messages.libraryFieldName()}
            </span>
            <InputWell
              ref={nameInputRef}
              autoFocus
              radius="sm"
              size="md"
              className="h-[34px] px-2.5 text-xs"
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
            <p
              className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2 pt-0.5">
            <Button variant="secondary" size="md" onClick={() => handleDialogOpenChange(false)}>
              {messages.sharedActionCancel()}
            </Button>
            <Button
              variant="primary"
              size="md"
              className="px-6! text-[13px]! hover:not-disabled:transform-none!"
              type="submit"
              data-testid="save-library-submit"
              disabled={saving || catalogNotReady || !name.trim()}
            >
              {saving ? <LoaderCircle className="spin" size={14} /> : null}
              {messages.sharedActionSave()}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
