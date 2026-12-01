import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  menuPointAnchor,
  menuRectAnchor,
  type MenuAnchor,
} from "@/components/ui/menu";
import { shouldPreserveNativeContextMenu } from "@/lib/desktopContextMenu";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import {
  ArrowUp,
  ChevronRight,
  ClipboardPaste,
  Folder as FolderIcon,
  FolderPlus,
  Library,
  LoaderCircle,
  Upload,
  XIcon,
} from "@/components/ui/icons";
import {
  Assets,
  Library as LibraryService,
  MediaFiles,
  Projects,
  events,
  type Asset,
  type AssetItem,
  type AssetUsage,
  type CanvasNode,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { isMediaKind, mediaKindLabel } from "@/features/media/mediaAssets";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import type { ProjectAssetCommit } from "@/features/canvas/projectAssetPlacement";
import { AssetUsageDialog, uniqueOutputIDs } from "./AssetUsageDialog";
import { InlineNameInput } from "./InlineNameInput";
import {
  DragGhost,
  LibraryAssetItemCard,
  LibraryFolderCard,
  SavedPromptCard,
} from "./LibraryCards";
import { FolderMoveDialog } from "./LibraryFolderControls";
import { LibraryTextPreviewDialog, SavedPromptDetailDialog } from "./LibraryPreviewDialogs";
import { ProjectAssetCard } from "./ProjectAssetCard";
import { LibraryTreeSidebar } from "./LibraryTreeSidebar";
import { useLibraryDrag, type LibraryDragCanvasNode } from "./useLibraryDrag";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
import {
  compareFoldersByName,
  descendantFolderIDs,
  directFolderCount,
  folderBreadcrumbChain,
} from "./libraryTree";
import type {
  AssetFilter,
  ClipboardItem,
  FolderFilter,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
  UsageReport,
} from "./libraryTypes";

type SelectedNodeInfo = { nodeID: string; type: string; taskLocked?: boolean };
type SelectionState = { kind: "folder" | "asset" | "prompt"; id: string };
type MoveTarget = {
  kind: "folder" | "asset" | "prompt";
  id: string;
  name: string;
  currentFolderID: string;
};
type ProjectAssetDropHandler = (
  asset: Asset,
  nodeID: string | undefined,
  point: { x: number; y: number },
  onCommitted?: ProjectAssetCommit,
) => Promise<void>;

export interface LibraryModalProps {
  open: boolean;
  projectID: string;
  selectedNode?: SelectedNodeInfo;
  canvasNodes?: LibraryDragCanvasNode[];
  onOpenChange: (open: boolean) => void;
  onDropAsset: ProjectAssetDropHandler;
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
  onAddLibraryItem?: (item: AssetItem) => Promise<void>;
  onAddProjectAsset?: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<void>;
  onPreview: (asset: Asset) => void;
  onPreviewLibraryItem: (item: AssetItem) => void;
  onSaveAsset: (asset: Asset) => void;
}

const EMPTY_SNAPSHOT: LibrarySnapshot = { folders: [], asset_items: [], prompts: [] };

function canApplyPromptToSelected(prompt: SavedPrompt, selectedNode?: SelectedNodeInfo): boolean {
  return Boolean(
    selectedNode && selectedNode.type === prompt.node_kind && !selectedNode.taskLocked,
  );
}

function promptApplyLabel(prompt: SavedPrompt | null, selectedNode?: SelectedNodeInfo): string {
  if (!prompt) return "应用";
  if (canApplyPromptToSelected(prompt, selectedNode)) return "应用到选中节点";
  return `新建${mediaKindLabel(prompt.node_kind)}节点`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || Boolean(target.closest("input,textarea,select")))
  );
}

/** Explorer-style modal for browsing project/global libraries and dragging items to canvas */
export function LibraryModal({
  open,
  projectID,
  selectedNode,
  canvasNodes = [],
  onOpenChange,
  onDropAsset,
  onDropLibraryItem,
  onDropPrompt,
  onAddLibraryItem,
  onAddProjectAsset,
  onApplyPrompt,
  onPreview,
  onPreviewLibraryItem,
  onSaveAsset,
}: LibraryModalProps): ReactElement {
  const [scope, setScope] = useState<LibraryScope>("project-library");
  const [assetFilter, setAssetFilter] = useState<AssetFilter>("all");
  const [itemFilter, setItemFilter] = useState<ItemFilter>("all");
  const [folderFilter, setFolderFilter] = useState<FolderFilter>("");
  const [assets, setAssets] = useState<Asset[]>([]);
  const [snapshot, setSnapshot] = useState<LibrarySnapshot>(EMPTY_SNAPSHOT);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [choosingMedia, setChoosingMedia] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [deleting, setDeleting] = useState("");
  const [addingItemID, setAddingItemID] = useState("");
  const [applyingPrompt, setApplyingPrompt] = useState("");
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [usageConfirming, setUsageConfirming] = useState(false);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardItem | null>(null);
  const [pasting, setPasting] = useState(false);
  const [blankMenuAnchor, setBlankMenuAnchor] = useState<MenuAnchor | null>(null);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [movingBusy, setMovingBusy] = useState(false);
  const [moveError, setMoveError] = useState("");
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [textPreview, setTextPreview] = useState<AssetItem | null>(null);
  const [promptDetail, setPromptDetail] = useState<SavedPrompt | null>(null);

  const responseVersion = useRef(0);
  const assetsRequest = useRef(0);
  const libraryRequest = useRef(0);
  const openRef = useRef(open);
  const creatingFocusRef = useRef(false);
  const blankMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const assetOperations = useRef(new ProjectAssetOperationGate());
  const assetOperationSnapshot = useSyncExternalStore(
    assetOperations.current.subscribe,
    assetOperations.current.getSnapshot,
    assetOperations.current.getSnapshot,
  );
  const usageReleaseRef = useRef<(() => void) | null>(null);
  const usageDeletePendingRef = useRef(false);
  const usageRef = useRef<UsageReport | null>(null);
  openRef.current = open;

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

  const moveFolder = useCallback(
    async (folder: Folder, parentID: string) => {
      await LibraryService.moveFolder(folder.id, parentID);
      setError("");
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const moveItem = useCallback(
    async (kind: "asset" | "prompt", id: string, folderID: string) => {
      if (kind === "asset") await LibraryService.moveAssetItem(id, folderID);
      else await LibraryService.moveSavedPrompt(id, folderID);
      setError("");
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const beginProjectAssetOperation = useCallback(
    (assetID: string, operation: "add" | "delete") =>
      assetOperations.current.begin(assetID, operation),
    [],
  );

  const releaseUsageOperation = useCallback(() => {
    if (usageDeletePendingRef.current) return;
    usageReleaseRef.current?.();
    usageReleaseRef.current = null;
  }, []);

  const closeUsage = useCallback(() => {
    usageRef.current = null;
    setUsage(null);
    releaseUsageOperation();
  }, [releaseUsageOperation]);

  const dropProjectAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ): Promise<void> => {
    const session = responseVersion.current;
    const release = beginProjectAssetOperation(asset.id, "add");
    if (!release) throw new Error("该素材正在处理中，请稍后再试");
    try {
      await onDropAsset(asset, nodeID, point, () => {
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

  const { drag, dropTargetFolderID, beginDrag, cancelDrag } = useLibraryDrag({
    open,
    folders: snapshot.folders,
    canvasNodes,
    onDropProjectAsset: dropProjectAsset,
    onDropLibraryItem,
    onDropPrompt,
    onOrganizeFolder: moveFolder,
    onOrganizeItem: moveItem,
    onCanvasSuccess: (payload) => {
      if (payload.kind === "project-asset") return;
      setError("");
      onOpenChange(false);
    },
    onError: (cause) => setError(translateLibraryError(cause)),
    onOutsideDropWithoutPane: () => setError("请将条目拖到画布内"),
  });

  const requestOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        responseVersion.current += 1;
        cancelDrag();
      }
      onOpenChange(next);
    },
    [cancelDrag, onOpenChange],
  );

  useEffect(() => {
    responseVersion.current += 1;
    assetsRequest.current += 1;
    libraryRequest.current += 1;
    releaseUsageOperation();
    setUsage(null);
    usageRef.current = null;
    setUsageConfirming(false);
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
  }, [open, projectID, releaseUsageOperation]);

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

  const applyPrompt = async (prompt: SavedPrompt, nodeID?: string) => {
    setApplyingPrompt(prompt.id);
    try {
      await onApplyPrompt(prompt, nodeID);
      setError("");
      requestOpenChange(false);
    } catch (cause) {
      setError(translateLibraryError(cause));
    } finally {
      setApplyingPrompt("");
    }
  };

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

  const showUsage = async (
    asset: Asset,
    usages: AssetUsage[],
    tier: 1 | 2,
    scopeExpanded: boolean,
    version: number,
  ): Promise<boolean> => {
    const byID = new Map<string, CanvasNode>();
    if (tier === 1 && usages.some((entry) => entry.node_id)) {
      const canvas = await Projects.getCanvas(projectID);
      if (version !== responseVersion.current || !openRef.current) return false;
      for (const record of canvas.nodes) byID.set(record.node.id, record);
    }
    if (version !== responseVersion.current || !openRef.current) return false;
    const report: UsageReport = {
      asset,
      tier,
      scopeExpanded,
      expectedAffectedOutputIDs: uniqueOutputIDs(usages),
      usages: usages.map((entry) => ({ usage: entry, node: byID.get(entry.node_id) })),
    };
    usageRef.current = report;
    setUsage(report);
    return true;
  };

  const requestDeleteAsset = async (asset: Asset) => {
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    const version = responseVersion.current;
    let keepOperation = false;
    try {
      const result = await Assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setError("");
        await refreshAssets();
        return;
      }
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        const shown = await showUsage(
          asset,
          result.usages,
          result.blocked_tier,
          result.scope_expanded,
          version,
        );
        if (shown) {
          usageReleaseRef.current = release;
          keepOperation = true;
        }
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(translateLibraryError(cause));
    } finally {
      if (!keepOperation) release();
    }
  };

  const confirmDetach = async () => {
    if (!usage || usage.tier !== 2) return;
    const version = responseVersion.current;
    const asset = usage.asset;
    if (assetOperations.current.operationFor(asset.id) !== "delete") {
      closeUsage();
      return;
    }
    usageDeletePendingRef.current = true;
    setUsageConfirming(true);
    try {
      const result = await Assets.deleteProjectAsset(
        asset.id,
        usage.expectedAffectedOutputIDs,
        true,
      );
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setError("");
        closeUsage();
        await refreshAssets();
        return;
      }
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        const shown = await showUsage(
          asset,
          result.usages,
          result.blocked_tier,
          result.scope_expanded,
          version,
        );
        if (!shown) closeUsage();
        if (result.scope_expanded) await refreshAssets();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(translateLibraryError(cause));
    } finally {
      usageDeletePendingRef.current = false;
      setUsageConfirming(false);
      if (!usageRef.current || version !== responseVersion.current) releaseUsageOperation();
    }
  };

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

  const handleModalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.target instanceof Element && event.target.closest(".ui-menu-popup")) return;
    if (event.key === "Escape") {
      if (inlineEdit) {
        event.preventDefault();
        event.stopPropagation();
        setInlineEdit(null);
        return;
      }
      if (creatingFolderParent !== null) {
        event.preventDefault();
        event.stopPropagation();
        setCreatingFolderParent(null);
        return;
      }
      if (blankMenuAnchor) {
        event.preventDefault();
        event.stopPropagation();
        setBlankMenuAnchor(null);
        blankMenuReturnFocusRef.current = null;
        return;
      }
      if (moveTarget || textPreview || promptDetail || usage || pendingDelete) {
        event.stopPropagation();
        return;
      }
      if (drag?.active) {
        event.preventDefault();
        event.stopPropagation();
        if (drag.payload.kind === "project-asset" || drag.mode === "canvas-drop")
          requestOpenChange(false);
        else cancelDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      requestOpenChange(false);
      return;
    }
    const requestedContextMenu =
      event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (requestedContextMenu) {
      if (scope === "project-assets" || isEditableTarget(event.target)) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          ".library-folder-card,.library-item-card,.library-prompt-card,.library-tree-row,button,a,input,select,textarea,[role='tab']",
        )
      ) {
        return;
      }
      const browser = event.currentTarget.querySelector<HTMLElement>(".library-browser-scroll");
      if (!browser) return;
      event.preventDefault();
      event.stopPropagation();
      creatingFocusRef.current = false;
      blankMenuReturnFocusRef.current = event.target instanceof HTMLElement ? event.target : null;
      setBlankMenuAnchor(menuRectAnchor(browser.getBoundingClientRect()));
      return;
    }
    if (
      scope === "project-assets" ||
      inlineEdit ||
      creatingFolderParent !== null ||
      moveTarget ||
      textPreview ||
      promptDetail ||
      usage ||
      pendingDelete
    )
      return;
    if (isEditableTarget(event.target)) return;

    if (event.key === "F2" && selection) {
      const record = resolveSelectedRecord(selection);
      if (record) {
        event.preventDefault();
        setInlineEdit({ kind: selection.kind, id: record.id, name: record.name, surface: "grid" });
      }
      return;
    }
    if (
      event.key === "Enter" &&
      selection &&
      !(event.target instanceof Element && event.target.closest("button,a,[role='group']"))
    ) {
      event.preventDefault();
      if (selection.kind === "folder") {
        setFolderFilter(selection.id);
        setSelection(null);
      } else if (selection.kind === "asset") {
        const item = snapshot.asset_items.find((entry) => entry.id === selection.id);
        if (item) {
          if (item.kind === "text") setTextPreview(item);
          else onPreviewLibraryItem(item);
        }
      } else {
        const prompt = snapshot.prompts.find((entry) => entry.id === selection.id);
        if (prompt) setPromptDetail(prompt);
      }
      return;
    }
    if (
      (event.key === "Backspace" || (event.altKey && event.key === "ArrowUp")) &&
      folderFilter !== "all" &&
      selectedFolderID
    ) {
      event.preventDefault();
      navigateUp();
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === "x" &&
      selection &&
      selection.kind !== "folder"
    ) {
      const item = resolveSelectedRecord(selection);
      if (item && "folder_id" in item) {
        event.preventDefault();
        setClipboard({
          kind: selection.kind,
          id: item.id,
          name: item.name,
          scope,
          folderID: item.folder_id ?? "",
        });
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v" && clipboard) {
      event.preventDefault();
      void pasteClipboard();
      return;
    }
    if (event.key === "Delete" && selection) {
      const record = resolveSelectedRecord(selection);
      if (record) {
        event.preventDefault();
        setPendingDelete({ kind: selection.kind, id: record.id, name: record.name });
      }
    }
  };

  const handleBlankContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        ".library-folder-card,.library-item-card,.library-prompt-card,button,input",
      )
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    creatingFocusRef.current = false;
    blankMenuReturnFocusRef.current = event.currentTarget;
    setBlankMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
  };

  let projectAssetContent: ReactNode;
  if (assetsLoading) {
    projectAssetContent = (
      <div className="library-empty">
        <LoaderCircle className="spin" size={24} />
        <strong>正在读取本项目素材</strong>
      </div>
    );
  } else if (filteredAssets.length) {
    projectAssetContent = (
      <div className="library-assets-grid">
        {filteredAssets.map((asset) => {
          const operation = assetOperationSnapshot[asset.id] ?? null;
          return (
            <ProjectAssetCard
              key={asset.id}
              asset={asset}
              busy={operation !== null}
              adding={operation === "add"}
              deleting={operation === "delete"}
              onSelect={() => {}}
              onBeginDrag={(event) => {
                if (operation !== null) return;
                beginDrag({ kind: "project-asset", asset }, event);
              }}
              onPreview={() => onPreview(asset)}
              onAddToCanvas={() => void addProjectAssetToCanvas(asset)}
              onSaveToLibrary={() => onSaveAsset(asset)}
              onDelete={() => void requestDeleteAsset(asset)}
            />
          );
        })}
      </div>
    );
  } else {
    projectAssetContent = (
      <div className="library-empty">
        <Library size={24} />
        <strong>当前类型暂无本项目素材</strong>
        <span>从画布导入或拖入本地媒体后会显示在这里</span>
      </div>
    );
  }

  const showCreateCard =
    creatingFolderParent !== null &&
    creatingFolderParent === selectedFolderID &&
    folderFilter !== "all";
  const showFoldersGrid = (folderFilter !== "all" && childFolders.length > 0) || showCreateCard;
  let emptyLabel = "当前目录暂无内容";
  if (itemFilter === "prompts") emptyLabel = "当前目录暂无已保存提示词";
  else if (itemFilter === "assets") emptyLabel = "当前目录暂无素材条目";

  const renderLibraryPanel = () => (
    <div className="library-tree-layout">
      <LibraryTreeSidebar
        scope={scope}
        folders={snapshot.folders}
        items={snapshot.asset_items}
        prompts={snapshot.prompts}
        folderFilter={folderFilter}
        dropTargetFolderID={dropTargetFolderID}
        editingFolder={
          inlineEdit?.kind === "folder" && inlineEdit.surface === "tree" ? inlineEdit : null
        }
        deletingID={deleting}
        onSelectFolder={(nextFolder) => {
          setFolderFilter(nextFolder);
          setSelection(null);
        }}
        onBeginFolderDrag={(folder, event) => beginDrag({ kind: "folder", folder }, event)}
        onCreateSubfolder={(parentID) => startCreateFolder(parentID)}
        onStartRename={(folder) =>
          setInlineEdit({ kind: "folder", id: folder.id, name: folder.name, surface: "tree" })
        }
        onCommitRename={(nextName, folder) =>
          void commitRename("folder", folder.id, folder.name, nextName)
        }
        onCancelRename={() => setInlineEdit(null)}
        onMoveFolder={(folder) => {
          setMoveError("");
          setMoveTarget({
            kind: "folder",
            id: folder.id,
            name: folder.name,
            currentFolderID: folder.parent_id ?? "",
          });
        }}
        onDeleteFolder={(folder) => void deleteFolder(folder.id)}
      />
      <section className="library-library-content">
        <div className="library-pathbar">
          <button
            type="button"
            className="library-nav-up"
            data-testid="library-nav-up"
            aria-label="返回上级目录"
            title="返回上级目录"
            disabled={folderFilter === "all" || !selectedFolderID}
            onClick={navigateUp}
          >
            <ArrowUp size={14} />
          </button>
          <nav className="library-breadcrumbs" aria-label="当前路径">
            {folderFilter === "all" ? (
              <span className="library-breadcrumb is-active">全部内容</span>
            ) : (
              <>
                <button
                  type="button"
                  className={`library-breadcrumb${selectedFolderID === "" ? " is-active" : ""}`}
                  data-drop-folder-id=""
                  data-drop-active={dropTargetFolderID === "" ? "true" : undefined}
                  onClick={() => {
                    setFolderFilter("");
                    setSelection(null);
                  }}
                >
                  根目录
                </button>
                {breadcrumbs.map((folder, index) => (
                  <span key={folder.id} className="library-breadcrumb-segment">
                    <ChevronRight className="library-breadcrumb-sep" size={12} aria-hidden="true" />
                    <button
                      type="button"
                      className={`library-breadcrumb${index === breadcrumbs.length - 1 ? " is-active" : ""}`}
                      data-drop-folder-id={folder.id}
                      data-drop-active={dropTargetFolderID === folder.id ? "true" : undefined}
                      onClick={() => {
                        setFolderFilter(folder.id);
                        setSelection(null);
                      }}
                    >
                      {folder.name}
                    </button>
                  </span>
                ))}
              </>
            )}
          </nav>
          <div className="library-pathbar-actions">
            <button
              type="button"
              className="library-pathbar-btn"
              data-testid="library-create-folder"
              onClick={() => startCreateFolder(selectedFolderID)}
            >
              <FolderPlus size={13} />
              新建文件夹
            </button>
            <button
              type="button"
              className="library-import-media"
              data-testid="library-import-media"
              disabled={choosingMedia}
              onClick={() => void importMedia()}
            >
              {choosingMedia ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />}
              导入媒体
            </button>
            {clipboard !== null ? (
              <button
                type="button"
                className="library-pathbar-btn library-paste-btn"
                data-testid="library-paste"
                disabled={
                  pasting || folderFilter === "all" || clipboard.folderID === selectedFolderID
                }
                onClick={() => void pasteClipboard()}
              >
                <ClipboardPaste size={13} />
                粘贴到此目录
              </button>
            ) : null}
          </div>
        </div>
        <div className="library-subbar">
          <div className="library-type-filters" role="group" aria-label="资源库条目类型">
            {(
              [
                ["all", "全部", "library-item-filter-all"],
                ["assets", "素材", "library-item-filter-assets"],
                ["prompts", "提示词", "library-item-filter-prompts"],
              ] as const
            ).map(([value, label, testID]) => (
              <button
                key={value}
                type="button"
                className={itemFilter === value ? "is-active" : ""}
                aria-pressed={itemFilter === value}
                data-testid={testID}
                onClick={() => {
                  if (itemFilter === value) return;
                  setItemFilter(value);
                  setSelection(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="library-item-count">{itemCount} 项</div>
        </div>
        <div
          className="library-browser-scroll"
          onClick={(event) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest(".library-folder-card,.library-item-card,.library-prompt-card")
            ) {
              setSelection(null);
            }
          }}
          onContextMenu={handleBlankContextMenu}
        >
          {libraryLoading ? (
            <div className="library-empty">
              <LoaderCircle className="spin" size={24} />
              <strong>正在读取资源库</strong>
            </div>
          ) : null}
          {!libraryLoading && showFoldersGrid ? (
            <div className="library-folders-grid">
              {childFolders.map((folder) => (
                <LibraryFolderCard
                  key={folder.id}
                  folder={folder}
                  itemCount={directFolderCount(folder.id, snapshot.asset_items, snapshot.prompts)}
                  selected={selection?.kind === "folder" && selection.id === folder.id}
                  dropActive={dropTargetFolderID === folder.id}
                  renaming={
                    inlineEdit?.kind === "folder" &&
                    inlineEdit.surface === "grid" &&
                    inlineEdit.id === folder.id
                  }
                  deleting={deleting === folder.id}
                  onSelect={() => setSelection({ kind: "folder", id: folder.id })}
                  onOpen={() => {
                    setFolderFilter(folder.id);
                    setSelection(null);
                  }}
                  onBeginDrag={(event) => beginDrag({ kind: "folder", folder }, event)}
                  onStartRename={() =>
                    setInlineEdit({
                      kind: "folder",
                      id: folder.id,
                      name: folder.name,
                      surface: "grid",
                    })
                  }
                  onCommitRename={(nextName) =>
                    void commitRename("folder", folder.id, folder.name, nextName)
                  }
                  onCancelRename={() => setInlineEdit(null)}
                  onMove={() => {
                    setMoveError("");
                    setMoveTarget({
                      kind: "folder",
                      id: folder.id,
                      name: folder.name,
                      currentFolderID: folder.parent_id ?? "",
                    });
                  }}
                  onDelete={() => void deleteFolder(folder.id)}
                />
              ))}
              {showCreateCard ? (
                <article className="library-folder-card is-creating">
                  <span className="library-folder-card-icon" aria-hidden="true">
                    <FolderIcon size={16} />
                  </span>
                  <div className="library-folder-card-copy">
                    <InlineNameInput
                      className="library-inline-input"
                      initialValue=""
                      placeholder="新建文件夹"
                      testID="library-create-folder-input"
                      ariaLabel="新建文件夹名称"
                      onCommit={(nextName) => void commitCreateFolder(nextName)}
                      onCancel={() => setCreatingFolderParent(null)}
                    />
                    <span>0 项</span>
                  </div>
                </article>
              ) : null}
            </div>
          ) : null}
          {!libraryLoading && itemCount > 0 ? (
            <div className="library-items-grid">
              {itemFilter !== "prompts"
                ? visibleAssetItems.map((item) => (
                    <LibraryAssetItemCard
                      key={item.id}
                      item={item}
                      selected={selection?.kind === "asset" && selection.id === item.id}
                      cut={clipboard?.kind === "asset" && clipboard.id === item.id}
                      renaming={
                        inlineEdit?.kind === "asset" &&
                        inlineEdit.surface === "grid" &&
                        inlineEdit.id === item.id
                      }
                      deleting={deleting === item.id}
                      adding={addingItemID === item.id}
                      onSelect={() => setSelection({ kind: "asset", id: item.id })}
                      onBeginDrag={(event) => beginDrag({ kind: "library-item", item }, event)}
                      onPreview={() =>
                        item.kind === "text" ? setTextPreview(item) : onPreviewLibraryItem(item)
                      }
                      onAddToCanvas={() => void addAssetItemToCanvas(item)}
                      onStartRename={() =>
                        setInlineEdit({
                          kind: "asset",
                          id: item.id,
                          name: item.name,
                          surface: "grid",
                        })
                      }
                      onCommitRename={(nextName) =>
                        void commitRename("asset", item.id, item.name, nextName)
                      }
                      onCancelRename={() => setInlineEdit(null)}
                      onCut={() =>
                        setClipboard({
                          kind: "asset",
                          id: item.id,
                          name: item.name,
                          scope,
                          folderID: item.folder_id ?? "",
                        })
                      }
                      onMove={() => {
                        setMoveError("");
                        setMoveTarget({
                          kind: "asset",
                          id: item.id,
                          name: item.name,
                          currentFolderID: item.folder_id ?? "",
                        });
                      }}
                      onDelete={() => void deleteItem("asset", item.id)}
                    />
                  ))
                : null}
              {itemFilter !== "assets"
                ? visiblePrompts.map((prompt) => {
                    const canApply = canApplyPromptToSelected(prompt, selectedNode);
                    return (
                      <SavedPromptCard
                        key={prompt.id}
                        prompt={prompt}
                        canApplyToSelected={canApply}
                        selected={selection?.kind === "prompt" && selection.id === prompt.id}
                        cut={clipboard?.kind === "prompt" && clipboard.id === prompt.id}
                        renaming={
                          inlineEdit?.kind === "prompt" &&
                          inlineEdit.surface === "grid" &&
                          inlineEdit.id === prompt.id
                        }
                        applying={applyingPrompt === prompt.id}
                        deleting={deleting === prompt.id}
                        onSelect={() => setSelection({ kind: "prompt", id: prompt.id })}
                        onBeginDrag={(event) => beginDrag({ kind: "prompt", prompt }, event)}
                        onOpen={() => setPromptDetail(prompt)}
                        onApply={() =>
                          void applyPrompt(prompt, canApply ? selectedNode?.nodeID : undefined)
                        }
                        onStartRename={() =>
                          setInlineEdit({
                            kind: "prompt",
                            id: prompt.id,
                            name: prompt.name,
                            surface: "grid",
                          })
                        }
                        onCommitRename={(nextName) =>
                          void commitRename("prompt", prompt.id, prompt.name, nextName)
                        }
                        onCancelRename={() => setInlineEdit(null)}
                        onCut={() =>
                          setClipboard({
                            kind: "prompt",
                            id: prompt.id,
                            name: prompt.name,
                            scope,
                            folderID: prompt.folder_id ?? "",
                          })
                        }
                        onMove={() => {
                          setMoveError("");
                          setMoveTarget({
                            kind: "prompt",
                            id: prompt.id,
                            name: prompt.name,
                            currentFolderID: prompt.folder_id ?? "",
                          });
                        }}
                        onDelete={() => void deleteItem("prompt", prompt.id)}
                      />
                    );
                  })
                : null}
            </div>
          ) : null}
          {!libraryLoading && !showFoldersGrid && itemCount === 0 ? (
            <div className="library-empty">
              <Library size={26} />
              <strong>{emptyLabel}</strong>
              <span>可新建目录、导入媒体或从画布保存内容</span>
            </div>
          ) : null}
        </div>
        <Menu
          open={Boolean(blankMenuAnchor)}
          onOpenChange={(next) => {
            if (!next) {
              setBlankMenuAnchor(null);
              blankMenuReturnFocusRef.current = null;
            }
          }}
        >
          <MenuContent
            open={Boolean(blankMenuAnchor)}
            anchor={blankMenuAnchor ?? undefined}
            align="start"
            finalFocus={() =>
              creatingFocusRef.current ? false : (blankMenuReturnFocusRef.current ?? true)
            }
            data-testid="library-blank-context-menu"
          >
            <MenuItem
              onClick={() => {
                creatingFocusRef.current = true;
                startCreateFolder(selectedFolderID);
              }}
            >
              <FolderPlus size={14} />
              新建文件夹
            </MenuItem>
            <MenuItem
              disabled={choosingMedia}
              onClick={() => {
                creatingFocusRef.current = true;
                void importMedia();
              }}
            >
              <Upload size={14} />
              导入媒体
            </MenuItem>
            <MenuItem
              disabled={
                !clipboard || folderFilter === "all" || clipboard.folderID === selectedFolderID
              }
              onClick={() => void pasteClipboard()}
            >
              <ClipboardPaste size={14} />
              粘贴到此目录
            </MenuItem>
          </MenuContent>
        </Menu>
      </section>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={requestOpenChange}>
      <DialogContent
        className="library-modal"
        backdropClassName={
          drag?.active && drag.mode === "canvas-drop" ? "is-dragging-out" : undefined
        }
        data-testid="library-modal"
        onKeyDown={handleModalKeyDown}
      >
        <Tabs
          value={scope}
          onValueChange={(value) => {
            responseVersion.current += 1;
            setScope(value as LibraryScope);
            setItemFilter("all");
          }}
          className="library-scope-tabs"
        >
          <header className="library-modal-header">
            <TabsList aria-label="资源库范围">
              <TabsTab value="project-library" data-testid="library-tab-project">
                项目资源库
              </TabsTab>
              <TabsTab value="global-library" data-testid="library-tab-global">
                全局资源库
              </TabsTab>
              <TabsTab value="project-assets" data-testid="library-tab-assets">
                本项目素材
              </TabsTab>
            </TabsList>
            <DialogTitle className="sr-only">资源库</DialogTitle>
            <button
              type="button"
              aria-label="关闭资源库"
              title="关闭资源库"
              onClick={() => requestOpenChange(false)}
            >
              <XIcon size={17} />
            </button>
          </header>
          <TabsPanel value="project-library" className="library-panel">
            {scope === "project-library" ? renderLibraryPanel() : null}
          </TabsPanel>
          <TabsPanel value="global-library" className="library-panel">
            {scope === "global-library" ? renderLibraryPanel() : null}
          </TabsPanel>
          <TabsPanel value="project-assets" className="library-panel">
            <div className="library-assets-toolbar">
              <div className="library-kind-filters" role="group" aria-label="素材类型">
                {(
                  [
                    ["all", "全部"],
                    ["video", "视频"],
                    ["image", "图片"],
                    ["audio", "音频"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={assetFilter === value ? "is-active" : ""}
                    aria-pressed={assetFilter === value}
                    data-testid={`library-filter-${value}`}
                    onClick={() => setAssetFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span>{filteredAssets.length} 项</span>
            </div>
            {projectAssetContent}
          </TabsPanel>
        </Tabs>
        {error || loadError ? (
          <p className="library-error" role="alert">
            {error || loadError}
          </p>
        ) : null}
      </DialogContent>

      <AssetUsageDialog
        usage={usage}
        deleting={usage && usageConfirming ? usage.asset.id : ""}
        onClose={closeUsage}
        onConfirmDetach={() => void confirmDetach()}
      />
      <FolderMoveDialog
        open={Boolean(moveTarget)}
        title={moveTarget?.kind === "folder" ? "移动文件夹" : "移动到文件夹"}
        targetName={moveTarget?.name ?? ""}
        folders={snapshot.folders}
        excludedFolderIDs={moveExcludedIDs}
        currentFolderID={moveTarget?.currentFolderID ?? ""}
        busy={movingBusy}
        error={moveError}
        onOpenChange={(next) => {
          if (!next) {
            setMoveTarget(null);
            setMoveError("");
          }
        }}
        onConfirm={confirmMove}
      />
      <LibraryTextPreviewDialog
        item={textPreview}
        onOpenChange={(next) => !next && setTextPreview(null)}
        onAddToCanvas={
          onAddLibraryItem
            ? (item) => {
                void addAssetItemToCanvas(item);
              }
            : undefined
        }
      />
      <SavedPromptDetailDialog
        prompt={promptDetail}
        onOpenChange={(next) => !next && setPromptDetail(null)}
        applyLabel={promptApplyLabel(promptDetail, selectedNode)}
        onApply={(prompt) => {
          setPromptDetail(null);
          const canApply = canApplyPromptToSelected(prompt, selectedNode);
          void applyPrompt(prompt, canApply ? selectedNode?.nodeID : undefined);
        }}
      />
      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(next) => {
          if (!next) setPendingDelete(null);
        }}
      >
        <DialogContent
          className="library-form-dialog library-delete-dialog"
          data-testid="library-delete-dialog"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setPendingDelete(null);
          }}
        >
          <header className="library-form-header">
            <div>
              <DialogTitle>
                {pendingDelete?.kind === "folder" ? "删除空文件夹" : "确认删除"}
              </DialogTitle>
              <DialogDescription>
                确认删除「{pendingDelete?.name ?? ""}」吗？此操作无法撤销
              </DialogDescription>
            </div>
            <button type="button" aria-label="关闭删除确认" onClick={() => setPendingDelete(null)}>
              <XIcon size={16} />
            </button>
          </header>
          <div className="library-form-actions">
            <button type="button" onClick={() => setPendingDelete(null)}>
              取消
            </button>
            <button
              type="button"
              className="is-danger"
              data-testid="library-delete-confirm"
              disabled={Boolean(pendingDelete && deleting === pendingDelete.id)}
              onClick={() => void confirmPendingDelete()}
            >
              {pendingDelete && deleting === pendingDelete.id ? (
                <LoaderCircle className="spin" size={14} />
              ) : null}
              确认删除
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {drag?.active
        ? createPortal(
            <div className="library-drag-ghost" style={{ left: drag.x + 12, top: drag.y + 12 }}>
              <DragGhost payload={drag.payload} />
            </div>,
            document.body,
          )
        : null}
    </Dialog>
  );
}
