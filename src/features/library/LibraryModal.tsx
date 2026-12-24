import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import { Surface } from "@/components/ui/surface";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import {
  api,
  formatApiError,
  type Asset,
  type AssetItem,
  type DesignSheet,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import type {
  CanvasNodeProjectionMap,
  ProjectAssetCommit,
} from "@/components/shared/workspaceContracts";
import { cn } from "@/lib/utils";
import { shouldPreserveNativeContextMenu } from "@/lib/desktopContextMenu";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import {
  AssetUsageDialog,
  LibraryDeleteDialog,
  LibraryErrorBanner,
  LibraryTextPreviewDialog,
  SavedPromptDetailDialog,
  createLibraryAssetUsageActions,
  useAssetUsageReport,
} from "./AssetUsageDialog";
import { DesignSheetEditor } from "./DesignSheetEditor";
import { LibraryBrowserPanel, ProjectAssetsPanel } from "./LibraryBrowser";
import { DragGhost, canApplyPromptToSelected, promptApplyLabel } from "./LibraryCards";
import { FolderMoveDialog } from "./LibraryTreeSidebar";
import {
  createProjectAssetOperationGate,
  compareFoldersByName,
  descendantFolderIDs,
  filterMediaAssets,
  folderBreadcrumbChain,
  libraryErrorText,
  type ApplyPromptOutcome,
  type AssetFilter,
  type ClipboardItem,
  type FolderFilter,
  type InlineEditState,
  type ItemFilter,
  type LibraryEntryKind,
  type LibraryErrorState,
  type LibraryScope,
  type MoveTarget,
  type PendingDelete,
  type ProjectAssetOperationGate,
  type SelectedNodeInfo,
  type SelectionState,
} from "./libraryTypes";
import { useLibraryDrag, type LibraryDragCanvasNode } from "./useLibraryDrag";

const EMPTY_SNAPSHOT: LibrarySnapshot = {
  folders: [],
  asset_items: [],
  prompts: [],
  design_sheets: [],
};
const EMPTY_ASSETS: Asset[] = [];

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
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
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
  ) => Promise<ApplyPromptOutcome>;
  onDropDesignSheet?: (
    sheet: DesignSheet,
    nodeID: string | undefined,
    options?: { showNotice?: boolean },
  ) => Promise<"attached" | "rejected_blank">;
  onAttachDesignSheet?: (sheet: DesignSheet, nodeID: string) => Promise<void>;
  onAddLibraryItem?: (item: AssetItem) => Promise<void>;
  onAddProjectAsset?: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<ApplyPromptOutcome>;
  onPreview: (asset: Asset) => void;
  onPreviewLibraryItem: (item: AssetItem) => void;
  onSaveAsset: (asset: Asset) => void;
}

export function LibraryModal(props: LibraryModalProps): ReactElement | null {
  // 跨弹窗开关保留在途互斥锁；延迟初始化避免关闭态构造实例
  const assetOperations = useRef<ProjectAssetOperationGate | null>(null);
  const [prevOpen, setPrevOpen] = useState(props.open);
  const [rendered, setRendered] = useState(props.open);
  const [session, setSession] = useState(0);

  if (props.open !== prevOpen) {
    setPrevOpen(props.open);
    if (props.open) {
      setSession((current) => current + 1);
      setRendered(true);
    }
  }

  if (!rendered) return null;
  if (!assetOperations.current) {
    assetOperations.current = createProjectAssetOperationGate();
  }
  return (
    <EnsureQueryClientProvider>
      <LibraryModalBody
        key={session}
        {...props}
        assetOperations={assetOperations as RefObject<ProjectAssetOperationGate>}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) setRendered(false);
        }}
      />
    </EnsureQueryClientProvider>
  );
}

interface LibraryModalBodyProps extends LibraryModalProps {
  assetOperations: RefObject<ProjectAssetOperationGate>;
  onOpenChangeComplete: (open: boolean) => void;
}

function LibraryModalBody({
  open,
  projectID,
  selectedNode,
  canvasNodes = [],
  nodeProjection,
  onFocusNode,
  onOpenChange,
  onOpenChangeComplete,
  assetOperations,
  onDropAsset,
  onDropLibraryItem,
  onDropPrompt,
  onDropDesignSheet,
  onAttachDesignSheet,
  onAddLibraryItem,
  onAddProjectAsset,
  onApplyPrompt,
  onPreview,
  onPreviewLibraryItem,
  onSaveAsset,
}: LibraryModalBodyProps): ReactElement {
  const { messages, locale } = useLocale();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<LibraryScope>("project-library");
  const [assetFilter, setAssetFilter] = useState<AssetFilter>("all");
  const [itemFilter, setItemFilter] = useState<ItemFilter>("all");
  const [folderFilter, setFolderFilter] = useState<FolderFilter>("");
  const [choosingMedia, setChoosingMedia] = useState(false);
  const [error, setError] = useState<LibraryErrorState>(null);
  const [deleting, setDeleting] = useState("");
  const [addingItemID, setAddingItemID] = useState("");
  const [applyingPrompt, setApplyingPrompt] = useState("");
  const [attachingDesignSheetID, setAttachingDesignSheetID] = useState("");
  const { usage, usageRef, usageError, setUsage, setUsageError, closeUsage } =
    useAssetUsageReport();
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardItem | null>(null);
  const [pasting, setPasting] = useState(false);
  const [blankMenuAnchor, setBlankMenuAnchor] = useState<MenuAnchor | null>(null);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [movingBusy, setMovingBusy] = useState(false);
  const [moveError, setMoveError] = useState<LibraryErrorState>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [pendingDeleteError, setPendingDeleteError] = useState<LibraryErrorState>(null);
  const [textPreview, setTextPreview] = useState<AssetItem | null>(null);
  const [promptDetail, setPromptDetail] = useState<SavedPrompt | null>(null);
  const [designSheetEditor, setDesignSheetEditor] = useState<
    { mode: "create" } | { mode: "edit"; sheet: DesignSheet } | null
  >(null);

  const responseVersion = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const pastingRef = useRef(false);
  const moveSessionRef = useRef(0);
  const creatingFocusRef = useRef(false);
  const blankMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const assetOperationSnapshot = useStore(assetOperations.current.store, (entry) => entry.snapshot);

  const libraryScopeKey = scope === "global-library" ? "global" : "project";
  const libraryProjectID = scope === "global-library" ? "" : projectID;
  const assetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    queryFn: async () => filterMediaAssets(await api.assets.listProjectAssets(projectID)),
    enabled: open && scope === "project-assets",
  });
  const libraryQuery = useQuery({
    queryKey: queryKeys.library.list(libraryScopeKey, libraryProjectID),
    queryFn: () => api.library.listLibrary(libraryScopeKey, libraryProjectID),
    enabled: open && scope !== "project-assets",
  });

  const assets = assetsQuery.data ?? EMPTY_ASSETS;
  const snapshot = libraryQuery.data ?? EMPTY_SNAPSHOT;
  const foldersRef = useRef(snapshot.folders);
  foldersRef.current = snapshot.folders;
  const assetsLoading = scope === "project-assets" && assetsQuery.isPending;
  const libraryLoading = scope !== "project-assets" && libraryQuery.isPending;

  let loadError = "";
  if (scope === "project-assets" && assetsQuery.isError) {
    loadError = formatApiError(assetsQuery.error, "library");
  } else if (scope !== "project-assets" && libraryQuery.isError) {
    loadError = formatApiError(libraryQuery.error, "library");
  }

  const refreshAssets = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: queryKeys.library.projectAssets(projectID),
    });
  }, [projectID, queryClient]);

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
  }, [folderFilter, locale, selectedFolderID, snapshot.folders]);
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
  const visibleDesignSheets = useMemo(
    () =>
      folderFilter === "all"
        ? snapshot.design_sheets
        : snapshot.design_sheets.filter((entry) => (entry.folder_id ?? "") === selectedFolderID),
    [folderFilter, selectedFolderID, snapshot.design_sheets],
  );
  const itemCount =
    (itemFilter === "all" || itemFilter === "assets" ? visibleAssetItems.length : 0) +
    (itemFilter === "all" || itemFilter === "prompts" ? visiblePrompts.length : 0) +
    (itemFilter === "all" || itemFilter === "design-sheets" ? visibleDesignSheets.length : 0);

  const moveExcludedIDs = useMemo(() => {
    if (moveTarget?.kind !== "folder") return undefined;
    const excluded = descendantFolderIDs(snapshot.folders, moveTarget.id);
    excluded.add(moveTarget.id);
    return excluded;
  }, [moveTarget, snapshot.folders]);

  const invalidateLibraryScope = useCallback(
    (requestScope: string, requestProjectID: string) =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.library.list(requestScope, requestProjectID),
      }),
    [queryClient],
  );

  const moveFolder = useCallback(
    async (folder: Folder, parentID: string) => {
      const [requestScope, requestProjectID] = [libraryScopeKey, libraryProjectID];
      await api.library.moveFolder(folder.id, parentID);
      await invalidateLibraryScope(requestScope, requestProjectID);
    },
    [invalidateLibraryScope, libraryProjectID, libraryScopeKey],
  );

  const moveItem = useCallback(
    async (kind: LibraryEntryKind, id: string, folderID: string) => {
      const [requestScope, requestProjectID] = [libraryScopeKey, libraryProjectID];
      if (kind === "asset") await api.library.moveAssetItem(id, folderID);
      else if (kind === "prompt") await api.library.moveSavedPrompt(id, folderID);
      else await api.library.moveDesignSheet(id, folderID);
      await invalidateLibraryScope(requestScope, requestProjectID);
    },
    [invalidateLibraryScope, libraryProjectID, libraryScopeKey],
  );

  const openMoveDialog = useCallback((target: MoveTarget) => {
    moveSessionRef.current += 1;
    setMoveError(null);
    setMovingBusy(false);
    setMoveTarget(target);
  }, []);

  const closeMoveDialog = useCallback(() => {
    moveSessionRef.current += 1;
    setMoveTarget(null);
    setMoveError(null);
    setMovingBusy(false);
  }, []);

  const beginProjectAssetOperation = useCallback(
    (assetID: string, operation: "add" | "delete") =>
      assetOperations.current.begin(assetID, operation),
    [assetOperations],
  );

  const cancelDragRef = useRef<() => void>(() => {});
  const requestOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        responseVersion.current += 1;
        cancelDragRef.current();
      }
      onOpenChange(next);
    },
    [onOpenChange],
  );

  const dropProjectAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ): Promise<void> => {
    if (asset.status && asset.status !== "ready") return;
    const sessionVersion = responseVersion.current;
    const release = beginProjectAssetOperation(asset.id, "add");
    if (!release) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "local", message: "asset-busy" });
      }
      return;
    }
    try {
      await onDropAsset(asset, nodeID, point, () => {
        if (sessionVersion === responseVersion.current && openRef.current) requestOpenChange(false);
      });
      if (sessionVersion === responseVersion.current && openRef.current) setError(null);
    } catch (cause) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "cause", cause });
      }
    } finally {
      release();
    }
  };

  const { drag, dropTargetFolderID, beginDrag, cancelDrag } = useLibraryDrag({
    open,
    folders: snapshot.folders,
    canvasNodes,
    getSessionVersion: () => responseVersion.current,
    onDropProjectAsset: dropProjectAsset,
    onDropLibraryItem,
    onDropPrompt,
    onDropDesignSheet,
    onOrganizeFolder: async (folder, targetFolderID) => {
      const sessionVersion = responseVersion.current;
      await moveFolder(folder, targetFolderID);
      if (sessionVersion === responseVersion.current && openRef.current) setError(null);
    },
    onOrganizeItem: async (kind, id, targetFolderID) => {
      const sessionVersion = responseVersion.current;
      await moveItem(kind, id, targetFolderID);
      if (sessionVersion === responseVersion.current && openRef.current) setError(null);
    },
    onCanvasSuccess: (payload, sessionVersion) => {
      if (payload.kind === "project-asset") return;
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError(null);
      requestOpenChange(false);
    },
    onError: (cause, sessionVersion) => {
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError({ kind: "cause", cause });
    },
    onOutsideDropWithoutPane: (sessionVersion) => {
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError({ kind: "local", message: "drop-outside" });
    },
    onDesignSheetBlankDrop: (sessionVersion) => {
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError({ kind: "local", message: "drop-design-sheet-blank" });
    },
  });
  cancelDragRef.current = cancelDrag;

  useEffect(() => {
    if (!open) {
      responseVersion.current += 1;
      cancelDrag();
      return;
    }
    setFolderFilter("");
    setSelection(null);
    setInlineEdit(null);
    setCreatingFolderParent(null);
    setClipboard(null);
    setBlankMenuAnchor(null);
    blankMenuReturnFocusRef.current = null;
    closeMoveDialog();
    setPendingDelete(null);
    setPendingDeleteError(null);
    closeUsage();
    setTextPreview(null);
    setPromptDetail(null);
    setDesignSheetEditor(null);
    setError(null);
    setAddingItemID("");
    setApplyingPrompt("");
    setAttachingDesignSheetID("");
  }, [cancelDrag, closeMoveDialog, closeUsage, open, scope]);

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

  const { requestDeleteAsset, confirmDetach } = createLibraryAssetUsageActions({
    responseVersion,
    openRef,
    usageRef,
    setUsage,
    setUsageError,
    beginProjectAssetOperation,
    setError,
    refreshAssets,
    closeUsage,
  });

  const startCreateFolder = (parentID = selectedFolderID) => {
    const targetParent = folderByID.has(parentID) ? parentID : "";
    if (folderFilter === "all" || folderFilter !== targetParent) setFolderFilter(targetParent);
    setSelection(null);
    setInlineEdit(null);
    setCreatingFolderParent(targetParent);
  };

  const runScopedMutation = async (
    action: (requestScope: string, requestProjectID: string) => Promise<unknown>,
    options?: {
      deleteID?: string;
      suppressGlobalError?: boolean;
      onSuccess?: () => void;
    },
  ): Promise<LibraryErrorState> => {
    const sessionVersion = responseVersion.current;
    const requestScope = libraryScopeKey;
    const requestProjectID = libraryProjectID;
    const isCurrent = () => sessionVersion === responseVersion.current && openRef.current;
    if (options?.deleteID) setDeleting(options.deleteID);
    try {
      await action(requestScope, requestProjectID);
      if (isCurrent()) {
        options?.onSuccess?.();
        setError(null);
      }
      await invalidateLibraryScope(requestScope, requestProjectID);
      return null;
    } catch (cause) {
      const failure: LibraryErrorState = { kind: "cause", cause };
      if (!options?.suppressGlobalError && isCurrent()) setError(failure);
      return failure;
    } finally {
      if (options?.deleteID) {
        setDeleting((current) => (current === options.deleteID ? "" : current));
      }
    }
  };

  const commitCreateFolder = async (name: string) => {
    const parentID = creatingFolderParent ?? selectedFolderID;
    setCreatingFolderParent(null);
    await runScopedMutation((scopeKey, projID) =>
      api.library.createFolder({ scope: scopeKey, project_id: projID, parent_id: parentID, name }),
    );
  };

  const commitRename = async (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => {
    setInlineEdit(null);
    if (!nextName || nextName === currentName) return;
    await runScopedMutation(async () => {
      if (kind === "folder") await api.library.renameFolder(id, nextName);
      else if (kind === "asset") await api.library.renameAssetItem(id, nextName);
      else if (kind === "prompt") await api.library.renameSavedPrompt(id, nextName);
      else await api.library.renameDesignSheet(id, nextName);
    });
  };

  const deleteFolder = (folderID: string, options?: { suppressGlobalError?: boolean }) => {
    const removedParentID = folderByID.get(folderID)?.parent_id ?? "";
    const initialDescendants = descendantFolderIDs(snapshot.folders, folderID);
    return runScopedMutation(() => api.library.deleteFolder(folderID), {
      deleteID: folderID,
      suppressGlobalError: options?.suppressGlobalError,
      onSuccess: () => {
        setFolderFilter((currentFilter) => {
          if (
            currentFilter === folderID ||
            initialDescendants.has(currentFilter) ||
            descendantFolderIDs(foldersRef.current, folderID).has(currentFilter)
          ) {
            return (
              foldersRef.current.find((entry) => entry.id === folderID)?.parent_id ??
              removedParentID
            );
          }
          return currentFilter;
        });
        setSelection((current) =>
          current?.kind === "folder" && current.id === folderID ? null : current,
        );
      },
    });
  };

  const deleteItem = (
    kind: LibraryEntryKind,
    id: string,
    options?: { suppressGlobalError?: boolean },
  ) =>
    runScopedMutation(
      () => {
        if (kind === "asset") return api.library.deleteAssetItem(id);
        if (kind === "prompt") return api.library.deleteSavedPrompt(id);
        return api.library.deleteDesignSheet(id);
      },
      {
        deleteID: id,
        suppressGlobalError: options?.suppressGlobalError,
        onSuccess: () => {
          setSelection((current) => (current?.kind === kind && current.id === id ? null : current));
          setClipboard((current) => (current?.kind === kind && current.id === id ? null : current));
        },
      },
    );

  const importMedia = async () => {
    const sessionVersion = responseVersion.current;
    const requestFolderID = selectedFolderID;
    const focusTrigger = activeFocusElement();
    const focusFallback = document.querySelector<HTMLElement>("[data-testid=library-import-media]");
    setChoosingMedia(true);
    try {
      let path: string;
      try {
        path = await api.mediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path || sessionVersion !== responseVersion.current || !openRef.current) return;
      await runScopedMutation((scopeKey, projID) =>
        api.library.importMediaFile({
          scope: scopeKey,
          project_id: projID,
          folder_id: requestFolderID,
          name: path.split(/[\\/]/).pop() ?? "",
          source_path: path,
        }),
      );
    } catch (cause) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "cause", cause });
      }
    } finally {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setChoosingMedia(false);
      }
    }
  };

  const pasteClipboard = async () => {
    const targetClipboard = clipboard;
    if (
      pastingRef.current ||
      !targetClipboard ||
      folderFilter === "all" ||
      targetClipboard.folderID === selectedFolderID
    ) {
      return;
    }
    const sessionVersion = responseVersion.current;
    pastingRef.current = true;
    setPasting(true);
    try {
      await moveItem(targetClipboard.kind, targetClipboard.id, selectedFolderID);
      if (sessionVersion === responseVersion.current && openRef.current) {
        setClipboard((current) =>
          current &&
          current.kind === targetClipboard.kind &&
          current.id === targetClipboard.id &&
          current.scope === targetClipboard.scope &&
          current.folderID === targetClipboard.folderID
            ? null
            : current,
        );
        setError(null);
      }
    } catch (cause) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "cause", cause });
      }
    } finally {
      pastingRef.current = false;
      if (openRef.current) {
        setPasting(false);
      }
    }
  };

  const addAssetItemToCanvas = async (item: AssetItem) => {
    if (!onAddLibraryItem) return;
    const sessionVersion = responseVersion.current;
    setAddingItemID(item.id);
    try {
      await onAddLibraryItem(item);
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError(null);
      requestOpenChange(false);
    } catch (cause) {
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError({ kind: "cause", cause });
    } finally {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setAddingItemID("");
      }
    }
  };

  const addProjectAssetToCanvas = async (asset: Asset) => {
    if (!onAddProjectAsset || (asset.status && asset.status !== "ready")) return;
    const sessionVersion = responseVersion.current;
    const release = beginProjectAssetOperation(asset.id, "add");
    if (!release) return;
    try {
      await onAddProjectAsset(asset, () => {
        if (sessionVersion === responseVersion.current && openRef.current) requestOpenChange(false);
      });
      if (sessionVersion === responseVersion.current && openRef.current) setError(null);
    } catch (cause) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "cause", cause });
      }
    } finally {
      release();
    }
  };

  const attachDesignSheet = async (sheet: DesignSheet, nodeID: string) => {
    if (!onAttachDesignSheet) return;
    const sessionVersion = responseVersion.current;
    setAttachingDesignSheetID(sheet.id);
    try {
      await onAttachDesignSheet(sheet, nodeID);
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError(null);
      requestOpenChange(false);
    } catch (cause) {
      if (sessionVersion !== responseVersion.current || !openRef.current) return;
      setError({ kind: "cause", cause });
    } finally {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setAttachingDesignSheetID("");
      }
    }
  };

  const applyPrompt = async (prompt: SavedPrompt, nodeID?: string): Promise<ApplyPromptOutcome> => {
    const sessionVersion = responseVersion.current;
    setApplyingPrompt(prompt.id);
    try {
      const outcome = await onApplyPrompt(prompt, nodeID);
      if (sessionVersion !== responseVersion.current || !openRef.current) return outcome;
      setError(null);
      if (outcome === "applied") requestOpenChange(false);
      return outcome;
    } catch (cause) {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setError({ kind: "cause", cause });
      }
      return "cancelled";
    } finally {
      if (sessionVersion === responseVersion.current && openRef.current) {
        setApplyingPrompt("");
      }
    }
  };

  const confirmMove = async (targetFolderID: string) => {
    if (!moveTarget) return;
    const moveSession = moveSessionRef.current;
    const target = moveTarget;
    setMovingBusy(true);
    setMoveError(null);
    try {
      if (target.kind === "folder") {
        const folder = foldersRef.current.find((entry) => entry.id === target.id);
        if (folder) await moveFolder(folder, targetFolderID);
      } else {
        await moveItem(target.kind, target.id, targetFolderID);
      }
      if (moveSession !== moveSessionRef.current) return;
      closeMoveDialog();
    } catch (cause) {
      if (moveSession !== moveSessionRef.current) return;
      setMoveError({ kind: "cause", cause });
    } finally {
      if (moveSession === moveSessionRef.current) {
        setMovingBusy(false);
      }
    }
  };

  const confirmPendingDelete = async () => {
    if (!pendingDelete || deleting === pendingDelete.id) return;
    const target = pendingDelete;
    const sessionVersion = responseVersion.current;
    setPendingDeleteError(null);
    const failure =
      target.kind === "folder"
        ? await deleteFolder(target.id, { suppressGlobalError: true })
        : await deleteItem(target.kind, target.id, { suppressGlobalError: true });
    if (sessionVersion !== responseVersion.current || !openRef.current) return;
    if (failure) {
      setPendingDeleteError(failure);
      return;
    }
    setPendingDelete((current) =>
      current && current.kind === target.kind && current.id === target.id ? null : current,
    );
  };

  const navigateUp = () => {
    if (folderFilter === "all" || !selectedFolderID) return;
    setSelection(null);
    setFolderFilter(folderByID.get(selectedFolderID)?.parent_id ?? "");
  };

  const resolveSelectedRecord = (target: SelectionState) => {
    if (target.kind === "folder") return folderByID.get(target.id);
    if (target.kind === "asset") return snapshot.asset_items.find((item) => item.id === target.id);
    if (target.kind === "prompt") return snapshot.prompts.find((prompt) => prompt.id === target.id);
    return snapshot.design_sheets.find((sheet) => sheet.id === target.id);
  };

  const handleBlankContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    if (
      event.target instanceof Element &&
      event.target.closest("[data-library-card],button,input")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    creatingFocusRef.current = false;
    blankMenuReturnFocusRef.current = event.currentTarget;
    setBlankMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
  };

  const handleModalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingKeyEvent(event.nativeEvent, null)) return;
    if (event.target instanceof Element && event.target.closest(".ui-menu-popup")) return;
    if (event.key === "Escape") {
      if (moveTarget || textPreview || promptDetail || usage || pendingDelete) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (designSheetEditor) setDesignSheetEditor(null);
      else if (inlineEdit) setInlineEdit(null);
      else if (creatingFolderParent !== null) setCreatingFolderParent(null);
      else if (blankMenuAnchor) {
        setBlankMenuAnchor(null);
        blankMenuReturnFocusRef.current = null;
      } else if (
        drag?.active &&
        drag.payload.kind !== "project-asset" &&
        drag.mode !== "canvas-drop"
      ) {
        cancelDrag();
      } else {
        requestOpenChange(false);
      }
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (scope === "project-assets" || isEditableTarget(event.target)) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "[data-library-card],[data-library-tree-item],[data-drop-folder-id],button,a,input,select,textarea,[role='tab']",
        )
      ) {
        return;
      }
      const browser = event.currentTarget.querySelector<HTMLElement>(
        '[data-testid="library-browser-scroll"]',
      );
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
      designSheetEditor ||
      inlineEdit ||
      creatingFolderParent !== null ||
      moveTarget ||
      textPreview ||
      promptDetail ||
      usage ||
      pendingDelete ||
      isEditableTarget(event.target)
    ) {
      return;
    }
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
      } else if (selection.kind === "prompt") {
        const prompt = snapshot.prompts.find((entry) => entry.id === selection.id);
        if (prompt) setPromptDetail(prompt);
      } else {
        const sheet = snapshot.design_sheets.find((entry) => entry.id === selection.id);
        if (sheet) setDesignSheetEditor({ mode: "edit", sheet });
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
        setPendingDeleteError(null);
        setPendingDelete({ kind: selection.kind, id: record.id, name: record.name });
      }
    }
  };

  const clearError = useCallback((matcher?: (current: LibraryErrorState) => boolean) => {
    setError((current) => (!matcher || matcher(current) ? null : current));
  }, []);

  const showCreateCard =
    creatingFolderParent !== null &&
    creatingFolderParent === selectedFolderID &&
    folderFilter !== "all";
  const showFoldersGrid = (folderFilter !== "all" && childFolders.length > 0) || showCreateCard;
  let emptyLabel = messages.libraryEmptyFolder();
  if (itemFilter === "prompts") emptyLabel = messages.libraryEmptyPrompts();
  else if (itemFilter === "assets") emptyLabel = messages.libraryEmptyAssets();
  else if (itemFilter === "design-sheets") emptyLabel = messages.libraryEmptyDesignSheets();

  let libraryPanel: ReactElement | null = null;
  if (scope !== "project-assets") {
    if (designSheetEditor) {
      libraryPanel = (
        <DesignSheetEditor
          mode={designSheetEditor.mode}
          projectID={projectID}
          initialSheet={designSheetEditor.mode === "edit" ? designSheetEditor.sheet : undefined}
          initialScope={scope === "global-library" ? "global" : "project"}
          initialFolderID={selectedFolderID}
          onCancel={() => setDesignSheetEditor(null)}
          onSaved={() => {
            setDesignSheetEditor(null);
            setError(null);
          }}
        />
      );
    } else {
      libraryPanel = (
        <LibraryBrowserPanel
          scope={scope}
          snapshot={snapshot}
          folderFilter={folderFilter}
          selectedFolderID={selectedFolderID}
          breadcrumbs={breadcrumbs}
          childFolders={childFolders}
          visibleAssetItems={visibleAssetItems}
          visiblePrompts={visiblePrompts}
          visibleDesignSheets={visibleDesignSheets}
          itemFilter={itemFilter}
          itemCount={itemCount}
          libraryLoading={libraryLoading}
          showFoldersGrid={showFoldersGrid}
          showCreateCard={showCreateCard}
          emptyLabel={emptyLabel}
          dropTargetFolderID={dropTargetFolderID}
          selection={selection}
          clipboard={clipboard}
          inlineEdit={inlineEdit}
          deleting={deleting}
          addingItemID={addingItemID}
          applyingPrompt={applyingPrompt}
          attachingDesignSheetID={attachingDesignSheetID}
          choosingMedia={choosingMedia}
          pasting={pasting}
          selectedNode={selectedNode}
          blankMenuAnchor={blankMenuAnchor}
          blankMenuReturnFocusRef={blankMenuReturnFocusRef}
          creatingFocusRef={creatingFocusRef}
          setFolderFilter={setFolderFilter}
          setItemFilter={setItemFilter}
          setSelection={setSelection}
          setInlineEdit={setInlineEdit}
          setCreatingFolderParent={setCreatingFolderParent}
          setClipboard={setClipboard}
          setBlankMenuAnchor={setBlankMenuAnchor}
          openMoveDialog={openMoveDialog}
          setTextPreview={setTextPreview}
          setPromptDetail={setPromptDetail}
          beginDrag={beginDrag}
          navigateUp={navigateUp}
          startCreateFolder={startCreateFolder}
          commitCreateFolder={commitCreateFolder}
          commitRename={commitRename}
          deleteFolder={async (folderID) => {
            await deleteFolder(folderID);
          }}
          deleteItem={async (kind, id) => {
            await deleteItem(kind, id);
          }}
          onCreateDesignSheet={() => setDesignSheetEditor({ mode: "create" })}
          onEditDesignSheet={(sheet) => setDesignSheetEditor({ mode: "edit", sheet })}
          onAttachDesignSheet={onAttachDesignSheet ? attachDesignSheet : undefined}
          importMedia={importMedia}
          pasteClipboard={pasteClipboard}
          addAssetItemToCanvas={addAssetItemToCanvas}
          applyPrompt={applyPrompt}
          onPreviewLibraryItem={onPreviewLibraryItem}
          handleBlankContextMenu={handleBlankContextMenu}
        />
      );
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={requestOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        size="wide"
        className={cn(
          "flex h-[min(560px,calc(100vh-48px))] w-[min(860px,100%)] flex-col gap-3.5 p-[14px_18px_18px]",
          drag?.active && drag.mode === "canvas-drop" && "opacity-15",
        )}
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
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <header
            className="flex items-center justify-between gap-3"
            data-testid="library-modal-header"
          >
            <TabsList
              variant="segmented"
              className="w-fit max-w-full min-w-0"
              aria-label={messages.libraryScopeTabsAriaLabel()}
            >
              <TabsTab
                className="flex-none whitespace-nowrap"
                value="project-library"
                data-testid="library-tab-project"
              >
                {messages.libraryScopeProject()}
              </TabsTab>
              <TabsTab
                className="flex-none whitespace-nowrap"
                value="global-library"
                data-testid="library-tab-global"
              >
                {messages.libraryScopeGlobal()}
              </TabsTab>
              <TabsTab
                className="flex-none whitespace-nowrap"
                value="project-assets"
                data-testid="library-tab-assets"
              >
                {messages.libraryScopeProjectAssets()}
              </TabsTab>
            </TabsList>
            <DialogTitle className="sr-only">{messages.libraryDialogTitle()}</DialogTitle>
            <DialogCloseButton
              className="ml-auto flex-none"
              aria-label={messages.libraryCloseAriaLabel()}
              title={messages.libraryCloseAriaLabel()}
            />
          </header>
          <TabsPanel
            value="project-library"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            {scope === "project-library" ? libraryPanel : null}
          </TabsPanel>
          <TabsPanel
            value="global-library"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            {scope === "global-library" ? libraryPanel : null}
          </TabsPanel>
          <TabsPanel
            value="project-assets"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <ProjectAssetsPanel
              assetsLoading={assetsLoading}
              filteredAssets={filteredAssets}
              assetFilter={assetFilter}
              assetOperationSnapshot={assetOperationSnapshot}
              onSelectFilter={setAssetFilter}
              onBeginDrag={(asset, event) => beginDrag({ kind: "project-asset", asset }, event)}
              onPreview={onPreview}
              onAddToCanvas={(asset) => void addProjectAssetToCanvas(asset)}
              onSaveToLibrary={onSaveAsset}
              onDelete={(asset) => void requestDeleteAsset(asset)}
            />
          </TabsPanel>
        </Tabs>
        <LibraryErrorBanner error={error} loadError={loadError} onClearError={clearError} />
      </DialogContent>

      <AssetUsageDialog
        usage={usage}
        nodeProjection={nodeProjection}
        onLocateNode={(nodeID) => {
          closeUsage();
          requestOpenChange(false);
          // 两层 Base UI 弹窗关闭后再移交焦点，避免其焦点恢复覆盖画布主卡
          requestAnimationFrame(() => onFocusNode(nodeID));
        }}
        error={libraryErrorText(usageError)}
        deleting={
          usage && assetOperationSnapshot[usage.asset.id] === "delete" ? usage.asset.id : ""
        }
        onClose={closeUsage}
        onConfirmDetach={() => void confirmDetach()}
      />
      <FolderMoveDialog
        open={Boolean(moveTarget)}
        title={
          moveTarget?.kind === "folder"
            ? messages.libraryMoveFolderTitle()
            : messages.libraryMoveToFolderTitle()
        }
        targetName={moveTarget?.name ?? ""}
        folders={snapshot.folders}
        excludedFolderIDs={moveExcludedIDs}
        currentFolderID={moveTarget?.currentFolderID ?? ""}
        busy={movingBusy}
        error={libraryErrorText(moveError)}
        onOpenChange={(next) => {
          if (!next) closeMoveDialog();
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
      <LibraryDeleteDialog
        pendingDelete={pendingDelete}
        deleting={Boolean(pendingDelete && deleting === pendingDelete.id)}
        error={libraryErrorText(pendingDeleteError)}
        onCancel={() => {
          setPendingDelete(null);
          setPendingDeleteError(null);
        }}
        onConfirm={() => void confirmPendingDelete()}
      />

      {drag?.active
        ? createPortal(
            <Surface
              variant="elevated"
              rim="focused"
              radius="sm"
              data-testid="library-drag-ghost"
              className="pointer-events-none fixed z-110 h-[68px] w-28 overflow-hidden shadow-floating-composer ring-focus-ring [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
              style={{ left: drag.x + 12, top: drag.y + 12 }}
            >
              <DragGhost payload={drag.payload} />
            </Surface>,
            document.body,
          )
        : null}
    </Dialog>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || Boolean(target.closest("input,textarea,select")))
  );
}
