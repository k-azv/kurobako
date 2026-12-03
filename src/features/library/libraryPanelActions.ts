import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  type Asset,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { translateLibraryError } from "@/lib/errorMessages";
import type { ProjectAssetCommit } from "@/features/canvas/projectAssetPlacement";
import { createLibraryAssetUsageActions } from "./libraryAssetDeletion";
import type {
  ApplyPromptOutcome,
  ClipboardItem,
  InlineEditState,
  LibraryScope,
  PendingDelete,
  UsageReport,
} from "./libraryTypes";
import { type MoveTarget, type SelectionState } from "./libraryPanelTypes";
import { createLibraryFolderActions } from "./libraryFolderActions";

function createPromptApplyAction({
  setApplyingPrompt,
  onApplyPrompt,
  setError,
  requestOpenChange,
}: Pick<
  CreateLibraryCanvasActionsOptions,
  "setApplyingPrompt" | "onApplyPrompt" | "setError" | "requestOpenChange"
>) {
  return async (prompt: SavedPrompt, nodeID?: string): Promise<ApplyPromptOutcome> => {
    setApplyingPrompt(prompt.id);
    try {
      const outcome = await onApplyPrompt(prompt, nodeID);
      setError("");
      if (outcome === "applied") requestOpenChange(false);
      return outcome;
    } catch (cause) {
      setError(translateLibraryError(cause));
      return "cancelled";
    } finally {
      setApplyingPrompt("");
    }
  };
}

interface CreateLibraryCanvasActionsOptions {
  clipboard: ClipboardItem | null;
  folderFilter: string;
  selectedFolderID: string;
  setPasting: Dispatch<SetStateAction<boolean>>;
  moveItem: (kind: "asset" | "prompt", id: string, folderID: string) => Promise<void>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setError: Dispatch<SetStateAction<string>>;
  onAddLibraryItem: ((item: AssetItem) => Promise<void>) | undefined;
  setAddingItemID: Dispatch<SetStateAction<string>>;
  requestOpenChange: (next: boolean) => void;
  onAddProjectAsset:
    | ((asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>)
    | undefined;
  responseVersion: RefObject<number>;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  openRef: RefObject<boolean>;
  setApplyingPrompt: Dispatch<SetStateAction<string>>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<ApplyPromptOutcome>;
  moveTarget: MoveTarget | null;
  setMovingBusy: Dispatch<SetStateAction<boolean>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  folderByID: Map<string, Folder>;
  moveFolder: (folder: Folder, parentID: string) => Promise<void>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  pendingDelete: PendingDelete | null;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  deleteFolder: (folderID: string) => Promise<void>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
}

function createLibraryCanvasActions({
  clipboard,
  folderFilter,
  selectedFolderID,
  setPasting,
  moveItem,
  setClipboard,
  setError,
  onAddLibraryItem,
  setAddingItemID,
  requestOpenChange,
  onAddProjectAsset,
  responseVersion,
  beginProjectAssetOperation,
  openRef,
  setApplyingPrompt,
  onApplyPrompt,
  moveTarget,
  setMovingBusy,
  setMoveError,
  folderByID,
  moveFolder,
  setMoveTarget,
  pendingDelete,
  setPendingDelete,
  deleteFolder,
  deleteItem,
}: CreateLibraryCanvasActionsOptions) {
  const pasteClipboard = async () => {
    if (!clipboard || folderFilter === "all" || clipboard.folderID === selectedFolderID) return;
    setPasting(true);
    try {
      await moveItem(clipboard.kind, clipboard.id, selectedFolderID);
      setClipboard(null);
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setPasting(false);
    }
  };

  const addAssetItemToCanvas = async (item: AssetItem) => {
    if (!onAddLibraryItem) return;
    setAddingItemID(item.id);
    try {
      await onAddLibraryItem(item);
      setError("");
      requestOpenChange(false);
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setAddingItemID("");
    }
  };

  const addProjectAssetToCanvas = async (asset: Asset) => {
    if (!onAddProjectAsset) return;
    const session = responseVersion.current;
    const release = beginProjectAssetOperation(asset.id, "add");
    if (!release) return;
    try {
      await onAddProjectAsset(asset, () => {
        if (session === responseVersion.current && openRef.current) requestOpenChange(false);
      });
      if (session === responseVersion.current) setError("");
    } catch (cause) {
      if (session === responseVersion.current && openRef.current) {
        setError(translateLibraryError(cause));
      }
    } finally {
      release();
    }
  };

  const applyPrompt = createPromptApplyAction({
    setApplyingPrompt,
    onApplyPrompt,
    setError,
    requestOpenChange,
  });

  const confirmMove = async (targetFolderID: string) => {
    if (!moveTarget) return;
    setMovingBusy(true);
    setMoveError("");
    try {
      if (moveTarget.kind === "folder") {
        const folder = folderByID.get(moveTarget.id);
        if (folder) await moveFolder(folder, targetFolderID);
      } else {
        await moveItem(moveTarget.kind, moveTarget.id, targetFolderID);
      }
      setMoveTarget(null);
    } catch (cause) {
      setMoveError(translateLibraryError(cause));
    } finally {
      setMovingBusy(false);
    }
  };

  const confirmPendingDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    if (target.kind === "folder") await deleteFolder(target.id);
    else await deleteItem(target.kind, target.id);
  };
  return {
    pasteClipboard,
    addProjectAssetToCanvas,
    addAssetItemToCanvas,
    applyPrompt,
    confirmMove,
    confirmPendingDelete,
  };
}

interface CreateLibraryActionsInput {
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
  setPasting: Dispatch<SetStateAction<boolean>>;
  moveItem: (kind: "asset" | "prompt", id: string, folderID: string) => Promise<void>;
  onAddLibraryItem: ((item: AssetItem) => Promise<void>) | undefined;
  setAddingItemID: Dispatch<SetStateAction<string>>;
  requestOpenChange: (next: boolean) => void;
  onAddProjectAsset:
    | ((asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>)
    | undefined;
  responseVersion: RefObject<number>;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  openRef: RefObject<boolean>;
  setApplyingPrompt: Dispatch<SetStateAction<string>>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<ApplyPromptOutcome>;
  moveTarget: MoveTarget | null;
  setMovingBusy: Dispatch<SetStateAction<boolean>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  moveFolder: (folder: Folder, parentID: string) => Promise<void>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  pendingDelete: PendingDelete | null;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  refreshAssets: () => Promise<void>;
  closeUsage: () => void;
}

interface LibraryActionsResult {
  resolveSelectedRecord: (target: SelectionState) => SavedPrompt | AssetItem | Folder | undefined;
  navigateUp: () => void;
  pasteClipboard: () => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset) => Promise<void>;
  requestDeleteAsset: (asset: Asset) => Promise<void>;
  startCreateFolder: (parentID?: string) => void;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  deleteFolder: (folderID: string) => Promise<void>;
  importMedia: () => Promise<void>;
  commitCreateFolder: (name: string) => Promise<void>;
  addAssetItemToCanvas: (item: AssetItem) => Promise<void>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
  applyPrompt: (prompt: SavedPrompt, nodeID?: string) => Promise<ApplyPromptOutcome>;
  confirmDetach: () => Promise<void>;
  confirmMove: (targetFolderID: string) => Promise<void>;
  confirmPendingDelete: () => Promise<void>;
}

export function createLibraryActions(context: CreateLibraryActionsInput): LibraryActionsResult {
  const { folderFilter, selectedFolderID, setSelection, setFolderFilter, folderByID, snapshot } =
    context;

  const {
    deleteFolder,
    deleteItem,
    startCreateFolder,
    commitRename,
    importMedia,
    commitCreateFolder,
  } = createLibraryFolderActions(context);

  const {
    pasteClipboard,
    addProjectAssetToCanvas,
    addAssetItemToCanvas,
    applyPrompt,
    confirmMove,
    confirmPendingDelete,
  } = createLibraryCanvasActions({ ...context, deleteFolder, deleteItem });

  const { requestDeleteAsset, confirmDetach } = createLibraryAssetUsageActions(context);

  const navigateUp = () => {
    if (folderFilter === "all" || !selectedFolderID) return;
    setSelection(null);
    setFolderFilter(folderByID.get(selectedFolderID)?.parent_id ?? "");
  };

  const resolveSelectedRecord = (target: SelectionState) => {
    if (target.kind === "folder") return folderByID.get(target.id);
    if (target.kind === "asset") return snapshot.asset_items.find((item) => item.id === target.id);
    return snapshot.prompts.find((prompt) => prompt.id === target.id);
  };
  return {
    resolveSelectedRecord,
    navigateUp,
    pasteClipboard,
    addProjectAssetToCanvas,
    requestDeleteAsset,
    startCreateFolder,
    commitRename,
    deleteFolder,
    importMedia,
    commitCreateFolder,
    addAssetItemToCanvas,
    deleteItem,
    applyPrompt,
    confirmDetach,
    confirmMove,
    confirmPendingDelete,
  };
}
