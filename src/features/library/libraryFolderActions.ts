import type { Dispatch, SetStateAction } from "react";
import { Library as LibraryService, MediaFiles, type Folder, type LibrarySnapshot } from "@/mygo";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { descendantFolderIDs } from "./libraryTree";
import type { ClipboardItem, InlineEditState, LibraryScope } from "./libraryTypes";
import { type SelectionState } from "./libraryPanelTypes";

interface CreateLibraryFolderActionsOptions {
  selectedFolderID: string;
  folderByID: Map<string, Folder>;
  folderFilter: string;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  creatingFolderParent: string | null;
  scope: LibraryScope;
  projectID: string;
  setError: Dispatch<SetStateAction<string>>;
  refreshLibrary: () => Promise<void>;
  setDeleting: Dispatch<SetStateAction<string>>;
  snapshot: LibrarySnapshot;
  selection: SelectionState | null;
  clipboard: ClipboardItem | null;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setChoosingMedia: Dispatch<SetStateAction<boolean>>;
}

export function createLibraryFolderActions({
  selectedFolderID,
  folderByID,
  folderFilter,
  setFolderFilter,
  setSelection,
  setInlineEdit,
  setCreatingFolderParent,
  creatingFolderParent,
  scope,
  projectID,
  setError,
  refreshLibrary,
  setDeleting,
  snapshot,
  selection,
  clipboard,
  setClipboard,
  setChoosingMedia,
}: CreateLibraryFolderActionsOptions): {
  deleteFolder: (folderID: string) => Promise<void>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
  startCreateFolder: (parentID?: string) => void;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  importMedia: () => Promise<void>;
  commitCreateFolder: (name: string) => Promise<void>;
} {
  const startCreateFolder = (parentID = selectedFolderID) => {
    const targetParent = folderByID.has(parentID) ? parentID : "";
    if (folderFilter === "all" || folderFilter !== targetParent) setFolderFilter(targetParent);
    setSelection(null);
    setInlineEdit(null);
    setCreatingFolderParent(targetParent);
  };

  const commitCreateFolder = async (name: string) => {
    const parentID = creatingFolderParent ?? selectedFolderID;
    setCreatingFolderParent(null);
    try {
      await LibraryService.createFolder({
        scope: scope === "global-library" ? "global" : "project",
        project_id: scope === "project-library" ? projectID : "",
        parent_id: parentID,
        name,
      });
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(translateLibraryError(cause));
    }
  };

  const commitRename = async (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => {
    setInlineEdit(null);
    if (!nextName || nextName === currentName) return;
    try {
      if (kind === "folder") await LibraryService.renameFolder(id, nextName);
      else if (kind === "asset") await LibraryService.renameAssetItem(id, nextName);
      else await LibraryService.renameSavedPrompt(id, nextName);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(translateLibraryError(cause));
    }
  };

  const deleteFolder = async (folderID: string) => {
    setDeleting(folderID);
    try {
      const removed = folderByID.get(folderID);
      await LibraryService.deleteFolder(folderID);
      if (
        folderFilter === folderID ||
        descendantFolderIDs(snapshot.folders, folderID).has(folderFilter)
      ) {
        setFolderFilter(removed?.parent_id ?? "");
      }
      if (selection?.kind === "folder" && selection.id === folderID) setSelection(null);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setDeleting("");
    }
  };

  const { deleteItem } = createPendingItemDeletion({
    setDeleting,
    selection,
    setSelection,
    clipboard,
    setClipboard,
    setError,
    refreshLibrary,
  });

  const { importMedia } = createLibraryImportAction({
    setChoosingMedia,
    scope,
    projectID,
    selectedFolderID,
    setError,
    refreshLibrary,
  });
  return {
    deleteFolder,
    deleteItem,
    startCreateFolder,
    commitRename,
    importMedia,
    commitCreateFolder,
  };
}

interface CreateLibraryImportActionOptions {
  setChoosingMedia: Dispatch<SetStateAction<boolean>>;
  scope: LibraryScope;
  projectID: string;
  selectedFolderID: string;
  setError: Dispatch<SetStateAction<string>>;
  refreshLibrary: () => Promise<void>;
}

function createLibraryImportAction({
  setChoosingMedia,
  scope,
  projectID,
  selectedFolderID,
  setError,
  refreshLibrary,
}: CreateLibraryImportActionOptions) {
  const importMedia = async () => {
    const focusTrigger = activeFocusElement();
    const focusFallback = document.querySelector<HTMLElement>("[data-testid=library-import-media]");
    setChoosingMedia(true);
    try {
      let path: string;
      try {
        path = await MediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return;
      await LibraryService.importMediaFile({
        scope: scope === "global-library" ? "global" : "project",
        project_id: scope === "project-library" ? projectID : "",
        folder_id: selectedFolderID,
        name: path.split(/[\\/]/).pop() ?? "",
        source_path: path,
      });
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setChoosingMedia(false);
    }
  };
  return { importMedia };
}

interface CreatePendingItemDeletionOptions {
  setDeleting: Dispatch<SetStateAction<string>>;
  selection: SelectionState | null;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  clipboard: ClipboardItem | null;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setError: Dispatch<SetStateAction<string>>;
  refreshLibrary: () => Promise<void>;
}

function createPendingItemDeletion({
  setDeleting,
  selection,
  setSelection,
  clipboard,
  setClipboard,
  setError,
  refreshLibrary,
}: CreatePendingItemDeletionOptions) {
  const deleteItem = async (kind: "asset" | "prompt", id: string) => {
    setDeleting(id);
    try {
      if (kind === "asset") await LibraryService.deleteAssetItem(id);
      else await LibraryService.deleteSavedPrompt(id);
      if (selection?.kind === kind && selection.id === id) setSelection(null);
      if (clipboard?.kind === kind && clipboard.id === id) setClipboard(null);
      setError("");
      await refreshLibrary();
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setDeleting("");
    }
  };
  return { deleteItem };
}
