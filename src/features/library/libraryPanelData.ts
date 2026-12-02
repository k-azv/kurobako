import type { ProjectAssetOperation } from "./projectAssetOperations";
import type { DragPayload, DragState } from "@/features/library/libraryTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo } from "react";
import { type MenuAnchor } from "@/components/ui/menu";
import {
  Assets,
  Library as LibraryService,
  events,
  type Asset,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { isMediaKind } from "@/features/media/mediaAssets";
import { translateLibraryError } from "@/lib/errorMessages";
import { type LibraryDragCanvasNode } from "./useLibraryDrag";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
import { compareFoldersByName, descendantFolderIDs, folderBreadcrumbChain } from "./libraryTree";
import type {
  AssetFilter,
  ClipboardItem,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
  UsageReport,
} from "./libraryTypes";
import {
  type MoveTarget,
  type SelectionState,
  type ProjectAssetDropHandler,
} from "./libraryPanelTypes";
import { useLibraryDragActions } from "./libraryPanelDrag";

interface UseLibraryFilteringOptions {
  assetFilter: AssetFilter;
  assets: Asset[];
  snapshot: LibrarySnapshot;
  folderFilter: string;
  itemFilter: ItemFilter;
  moveTarget: MoveTarget | null;
}

function useLibraryFiltering({
  assetFilter,
  assets,
  snapshot,
  folderFilter,
  itemFilter,
  moveTarget,
}: UseLibraryFilteringOptions) {
  const filteredAssets = useMemo(
    () => (assetFilter === "all" ? assets : assets.filter((asset) => asset.kind === assetFilter)),
    [assetFilter, assets],
  );
  const folderByID = useMemo(
    () => new Map(snapshot.folders.map((folder) => [folder.id, folder])),
    [snapshot.folders],
  );
  const selectedFolderID = folderByID.has(folderFilter) ? folderFilter : "";
  const childFolders = useMemo(() => {
    if (folderFilter === "all") return [];
    return snapshot.folders
      .filter((folder) => (folder.parent_id ?? "") === selectedFolderID)
      .sort(compareFoldersByName);
  }, [folderFilter, selectedFolderID, snapshot.folders]);
  const breadcrumbs = useMemo(
    () => (folderFilter === "all" ? [] : folderBreadcrumbChain(snapshot.folders, selectedFolderID)),
    [folderFilter, selectedFolderID, snapshot.folders],
  );
  const inCurrentFolder = (entry: { folder_id?: string }) =>
    folderFilter === "all" || (entry.folder_id ?? "") === selectedFolderID;
  const visibleAssetItems = snapshot.asset_items.filter(inCurrentFolder);
  const visiblePrompts = snapshot.prompts.filter(inCurrentFolder);
  const itemCount =
    (itemFilter === "prompts" ? 0 : visibleAssetItems.length) +
    (itemFilter === "assets" ? 0 : visiblePrompts.length);

  const moveExcludedIDs = useMemo(() => {
    if (moveTarget?.kind !== "folder") return undefined;
    const excluded = descendantFolderIDs(snapshot.folders, moveTarget.id);
    excluded.add(moveTarget.id);
    return excluded;
  }, [moveTarget, snapshot.folders]);
  return {
    selectedFolderID,
    folderByID,
    filteredAssets,
    childFolders,
    breadcrumbs,
    itemCount,
    visibleAssetItems,
    visiblePrompts,
    moveExcludedIDs,
  };
}

interface UseLibrarySubscriptionsOptions {
  responseVersion: RefObject<number>;
  assetsRequest: RefObject<number>;
  libraryRequest: RefObject<number>;
  closeUsage: () => void;
  setDeleting: Dispatch<SetStateAction<string>>;
  setAddingItemID: Dispatch<SetStateAction<string>>;
  setApplyingPrompt: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  open: boolean;
  projectID: string;
  cancelDrag: () => void;
  setScope: Dispatch<SetStateAction<LibraryScope>>;
  setAssetFilter: Dispatch<SetStateAction<AssetFilter>>;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  setLoadError: Dispatch<SetStateAction<string>>;
  scope: LibraryScope;
  refreshAssets: () => Promise<void>;
  refreshLibrary: () => Promise<void>;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
}

function useLibrarySubscriptions({
  responseVersion,
  assetsRequest,
  libraryRequest,
  closeUsage,
  setDeleting,
  setAddingItemID,
  setApplyingPrompt,
  setSelection,
  setInlineEdit,
  setCreatingFolderParent,
  setClipboard,
  setBlankMenuAnchor,
  blankMenuReturnFocusRef,
  setMoveTarget,
  setMoveError,
  setPendingDelete,
  setTextPreview,
  setPromptDetail,
  open,
  projectID,
  cancelDrag,
  setScope,
  setAssetFilter,
  setItemFilter,
  setFolderFilter,
  setError,
  setLoadError,
  scope,
  refreshAssets,
  refreshLibrary,
  drag,
  requestOpenChange,
}: UseLibrarySubscriptionsOptions) {
  useEffect(() => {
    responseVersion.current += 1;
    assetsRequest.current += 1;
    libraryRequest.current += 1;
    closeUsage();
    setDeleting("");
    setAddingItemID("");
    setApplyingPrompt("");
    setSelection(null);
    setInlineEdit(null);
    setCreatingFolderParent(null);
    setClipboard(null);
    setBlankMenuAnchor(null);
    blankMenuReturnFocusRef.current = null;
    setMoveTarget(null);
    setMoveError("");
    setPendingDelete(null);
    setTextPreview(null);
    setPromptDetail(null);
  }, [open, projectID, closeUsage]);

  useEffect(() => {
    if (!open) {
      cancelDrag();
      return;
    }
    setScope("project-library");
    setAssetFilter("all");
    setItemFilter("all");
    setFolderFilter("");
    setError("");
    setLoadError("");
  }, [cancelDrag, open]);

  useEffect(() => {
    if (!open) return;
    setFolderFilter("");
    setSelection(null);
    setInlineEdit(null);
    setCreatingFolderParent(null);
    setClipboard(null);
    setBlankMenuAnchor(null);
    blankMenuReturnFocusRef.current = null;
    setMoveTarget(null);
    setMoveError("");
    setPendingDelete(null);
    if (scope === "project-assets") void refreshAssets();
    else void refreshLibrary();
  }, [open, refreshAssets, refreshLibrary, scope]);

  useEffect(() => {
    if (!open) return;
    return events.resourceChanged.on((change) => {
      if (change.resource === "project") {
        if (scope === "project-assets") void refreshAssets();
        else void refreshLibrary();
        return;
      }
      if (scope === "project-assets") {
        if (change.resource === "asset") void refreshAssets();
        return;
      }
      if (change.resource === "library" || change.resource === "asset") void refreshLibrary();
    });
  }, [open, refreshAssets, refreshLibrary, scope]);

  useEffect(() => {
    if (!drag?.active) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (drag.payload.kind === "project-asset" || drag.mode === "canvas-drop") {
        requestOpenChange(false);
        return;
      }
      cancelDrag();
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [cancelDrag, drag?.active, drag?.mode, drag?.payload.kind, requestOpenChange]);
}

interface UseLibraryQueriesOptions {
  responseVersion: RefObject<number>;
  assetsRequest: RefObject<number>;
  setAssetsLoading: Dispatch<SetStateAction<boolean>>;
  projectID: string;
  setAssets: Dispatch<SetStateAction<Asset[]>>;
  setLoadError: Dispatch<SetStateAction<string>>;
  libraryRequest: RefObject<number>;
  setLibraryLoading: Dispatch<SetStateAction<boolean>>;
  scope: LibraryScope;
  setSnapshot: Dispatch<SetStateAction<LibrarySnapshot>>;
}

function useLibraryQueries({
  responseVersion,
  assetsRequest,
  setAssetsLoading,
  projectID,
  setAssets,
  setLoadError,
  libraryRequest,
  setLibraryLoading,
  scope,
  setSnapshot,
}: UseLibraryQueriesOptions) {
  const refreshAssets = useCallback(async () => {
    const version = responseVersion.current;
    const request = ++assetsRequest.current;
    setAssetsLoading(true);
    try {
      const values = await Assets.listProjectAssets(projectID);
      if (version !== responseVersion.current || request !== assetsRequest.current) return;
      setAssets(values.filter((asset) => isMediaKind(asset.kind)));
      setLoadError("");
    } catch (cause) {
      if (version !== responseVersion.current || request !== assetsRequest.current) return;
      setLoadError(translateLibraryError(cause));
    } finally {
      if (version === responseVersion.current && request === assetsRequest.current)
        setAssetsLoading(false);
    }
  }, [projectID]);

  const refreshLibrary = useCallback(async () => {
    const version = responseVersion.current;
    const request = ++libraryRequest.current;
    setLibraryLoading(true);
    try {
      const value = await LibraryService.listLibrary(
        scope === "global-library" ? "global" : "project",
        scope === "global-library" ? "" : projectID,
      );
      if (version !== responseVersion.current || request !== libraryRequest.current) return;
      setSnapshot(value);
      setLoadError("");
    } catch (cause) {
      if (version !== responseVersion.current || request !== libraryRequest.current) return;
      setLoadError(translateLibraryError(cause));
    } finally {
      if (version === responseVersion.current && request === libraryRequest.current)
        setLibraryLoading(false);
    }
  }, [projectID, scope]);
  return { refreshLibrary, refreshAssets };
}

export interface LibraryStateResult {
  responseVersion: RefObject<number>;
  assetsRequest: RefObject<number>;
  setAssetsLoading: Dispatch<SetStateAction<boolean>>;
  setAssets: Dispatch<SetStateAction<Asset[]>>;
  setLoadError: Dispatch<SetStateAction<string>>;
  libraryRequest: RefObject<number>;
  setLibraryLoading: Dispatch<SetStateAction<boolean>>;
  scope: LibraryScope;
  setSnapshot: Dispatch<SetStateAction<LibrarySnapshot>>;
  setError: Dispatch<SetStateAction<string>>;
  assetOperations: RefObject<ProjectAssetOperationGate>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: Dispatch<SetStateAction<UsageReport | null>>;
  openRef: RefObject<boolean>;
  snapshot: LibrarySnapshot;
  setDeleting: Dispatch<SetStateAction<string>>;
  setAddingItemID: Dispatch<SetStateAction<string>>;
  setApplyingPrompt: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  setScope: Dispatch<SetStateAction<LibraryScope>>;
  setAssetFilter: Dispatch<SetStateAction<AssetFilter>>;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  assetFilter: AssetFilter;
  assets: Asset[];
  folderFilter: string;
  itemFilter: ItemFilter;
  moveTarget: MoveTarget | null;
  creatingFolderParent: string | null;
  selection: SelectionState | null;
  clipboard: ClipboardItem | null;
  setChoosingMedia: Dispatch<SetStateAction<boolean>>;
  setPasting: Dispatch<SetStateAction<boolean>>;
  setMovingBusy: Dispatch<SetStateAction<boolean>>;
  pendingDelete: PendingDelete | null;
  inlineEdit: InlineEditState | null;
  blankMenuAnchor: MenuAnchor | null;
  textPreview: AssetItem | null;
  promptDetail: SavedPrompt | null;
  usage: UsageReport | null;
  creatingFocusRef: RefObject<boolean>;
  assetsLoading: boolean;
  assetOperationSnapshot: Readonly<Record<string, ProjectAssetOperation>>;
  deleting: string;
  choosingMedia: boolean;
  pasting: boolean;
  libraryLoading: boolean;
  addingItemID: string;
  applyingPrompt: string;
  error: string;
  loadError: string;
  movingBusy: boolean;
  moveError: string;
}

interface UseLibraryDataInput {
  responseVersion: RefObject<number>;
  assetsRequest: RefObject<number>;
  setAssetsLoading: Dispatch<SetStateAction<boolean>>;
  projectID: string;
  setAssets: Dispatch<SetStateAction<Asset[]>>;
  setLoadError: Dispatch<SetStateAction<string>>;
  libraryRequest: RefObject<number>;
  setLibraryLoading: Dispatch<SetStateAction<boolean>>;
  scope: LibraryScope;
  setSnapshot: Dispatch<SetStateAction<LibrarySnapshot>>;
  setError: Dispatch<SetStateAction<string>>;
  assetOperations: RefObject<ProjectAssetOperationGate>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: Dispatch<SetStateAction<UsageReport | null>>;
  onDropAsset: ProjectAssetDropHandler;
  openRef: RefObject<boolean>;
  open: boolean;
  snapshot: LibrarySnapshot;
  canvasNodes: LibraryDragCanvasNode[];
  onDropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onOpenChange: (open: boolean) => void;
  setDeleting: Dispatch<SetStateAction<string>>;
  setAddingItemID: Dispatch<SetStateAction<string>>;
  setApplyingPrompt: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  setScope: Dispatch<SetStateAction<LibraryScope>>;
  setAssetFilter: Dispatch<SetStateAction<AssetFilter>>;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  assetFilter: AssetFilter;
  assets: Asset[];
  folderFilter: string;
  itemFilter: ItemFilter;
  moveTarget: MoveTarget | null;
}

interface LibraryDataResult {
  selectedFolderID: string;
  folderByID: Map<string, Folder>;
  refreshLibrary: () => Promise<void>;
  moveItem: (kind: "asset" | "prompt", id: string, folderID: string) => Promise<void>;
  requestOpenChange: (next: boolean) => void;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  moveFolder: (folder: Folder, parentID: string) => Promise<void>;
  refreshAssets: () => Promise<void>;
  closeUsage: () => void;
  drag: DragState | null;
  cancelDrag: () => void;
  filteredAssets: Asset[];
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  childFolders: Folder[];
  dropTargetFolderID: string | null;
  breadcrumbs: Folder[];
  itemCount: number;
  visibleAssetItems: AssetItem[];
  visiblePrompts: SavedPrompt[];
  moveExcludedIDs: Set<string> | undefined;
}

export function useLibraryData(context: UseLibraryDataInput): LibraryDataResult {
  const { refreshLibrary, refreshAssets } = useLibraryQueries(context);

  const {
    closeUsage,
    cancelDrag,
    drag,
    requestOpenChange,
    moveItem,
    beginProjectAssetOperation,
    moveFolder,
    beginDrag,
    dropTargetFolderID,
  } = useLibraryDragActions({ ...context, refreshLibrary });

  useLibrarySubscriptions({
    ...context,
    closeUsage,
    cancelDrag,
    refreshAssets,
    refreshLibrary,
    drag,
    requestOpenChange,
  });

  const {
    selectedFolderID,
    folderByID,
    filteredAssets,
    childFolders,
    breadcrumbs,
    itemCount,
    visibleAssetItems,
    visiblePrompts,
    moveExcludedIDs,
  } = useLibraryFiltering(context);
  return {
    selectedFolderID,
    folderByID,
    refreshLibrary,
    moveItem,
    requestOpenChange,
    beginProjectAssetOperation,
    moveFolder,
    refreshAssets,
    closeUsage,
    drag,
    cancelDrag,
    filteredAssets,
    beginDrag,
    childFolders,
    dropTargetFolderID,
    breadcrumbs,
    itemCount,
    visibleAssetItems,
    visiblePrompts,
    moveExcludedIDs,
  };
}
