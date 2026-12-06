import type { DragState } from "@/features/library/libraryTypes";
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
import { compareFoldersByName, descendantFolderIDs, folderBreadcrumbChain } from "./libraryTree";
import type {
  AssetFilter,
  ClipboardItem,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
} from "./libraryTypes";
import { type MoveTarget, type SelectionState } from "./libraryPanelTypes";

interface UseLibraryFilteringOptions {
  assetFilter: AssetFilter;
  assets: Asset[];
  snapshot: LibrarySnapshot;
  folderFilter: string;
  itemFilter: ItemFilter;
  moveTarget: MoveTarget | null;
}

export function useLibraryFiltering({
  assetFilter,
  assets,
  snapshot,
  folderFilter,
  itemFilter,
  moveTarget,
}: UseLibraryFilteringOptions): {
  selectedFolderID: string;
  folderByID: Map<string, Folder>;
  filteredAssets: Asset[];
  childFolders: Folder[];
  breadcrumbs: Folder[];
  itemCount: number;
  visibleAssetItems: AssetItem[];
  visiblePrompts: SavedPrompt[];
  moveExcludedIDs: Set<string> | undefined;
} {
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
  const visibleAssetItems = useMemo(
    () =>
      folderFilter === "all"
        ? snapshot.asset_items
        : snapshot.asset_items.filter((entry) => (entry.folder_id ?? "") === selectedFolderID),
    [folderFilter, selectedFolderID, snapshot.asset_items],
  );
  const visiblePrompts = useMemo(
    () =>
      folderFilter === "all"
        ? snapshot.prompts
        : snapshot.prompts.filter((entry) => (entry.folder_id ?? "") === selectedFolderID),
    [folderFilter, selectedFolderID, snapshot.prompts],
  );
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
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  open: boolean;
  cancelDrag: () => void;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  scope: LibraryScope;
  refreshAssets: () => Promise<void>;
  refreshLibrary: () => Promise<void>;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
}

export function useLibrarySubscriptions({
  setSelection,
  setInlineEdit,
  setCreatingFolderParent,
  setClipboard,
  setBlankMenuAnchor,
  blankMenuReturnFocusRef,
  setMoveTarget,
  setMoveError,
  setPendingDelete,
  open,
  cancelDrag,
  setFolderFilter,
  scope,
  refreshAssets,
  refreshLibrary,
  drag,
  requestOpenChange,
}: UseLibrarySubscriptionsOptions): void {
  useEffect(() => {
    if (!open) {
      cancelDrag();
      return;
    }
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

export function useLibraryQueries({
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
}: UseLibraryQueriesOptions): {
  refreshAssets: () => Promise<void>;
  refreshLibrary: () => Promise<void>;
} {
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
