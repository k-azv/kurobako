import { shouldPreserveNativeContextMenu } from "@/lib/desktopContextMenu";
import type { ProjectAssetOperation } from "./projectAssetOperations";
import type { DragPayload, DragState } from "@/features/library/libraryTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import { Library, LoaderCircle } from "@/components/ui/icons";
import {
  type Asset,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { ProjectAssetCard } from "./ProjectAssetCard";
import type {
  ClipboardItem,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
  UsageReport,
} from "./libraryTypes";
import { type MoveTarget, type SelectionState } from "./libraryPanelTypes";

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || Boolean(target.closest("input,textarea,select")))
  );
}

interface CreateLibraryKeyboardActionsOptions {
  inlineEdit: InlineEditState | null;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  creatingFolderParent: string | null;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  blankMenuAnchor: MenuAnchor | null;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  moveTarget: MoveTarget | null;
  textPreview: AssetItem | null;
  promptDetail: SavedPrompt | null;
  usage: UsageReport | null;
  pendingDelete: PendingDelete | null;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
  cancelDrag: () => void;
  scope: LibraryScope;
  creatingFocusRef: RefObject<boolean>;
  selection: SelectionState | null;
  resolveSelectedRecord: (target: SelectionState) => AssetItem | SavedPrompt | Folder | undefined;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  snapshot: LibrarySnapshot;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  onPreviewLibraryItem: (item: AssetItem) => void;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  folderFilter: string;
  selectedFolderID: string;
  navigateUp: () => void;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  clipboard: ClipboardItem | null;
  pasteClipboard: () => Promise<void>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
}

function createLibraryKeyboardActions(options: CreateLibraryKeyboardActionsOptions) {
  const {
    scope,
    creatingFocusRef,
    blankMenuReturnFocusRef,
    setBlankMenuAnchor,
    inlineEdit,
    creatingFolderParent,
    moveTarget,
    textPreview,
    promptDetail,
    usage,
    pendingDelete,
  } = options;
  const { handleLibraryEscape } = createLibraryEscapeHandler(options);

  const handleModalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.target instanceof Element && event.target.closest(".ui-menu-popup")) return;
    if (event.key === "Escape") {
      handleLibraryEscape(event);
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

    handleLibraryItemShortcut(event, options);
  };

  const { handleBlankContextMenu } = createLibraryBlankMenuHandler(
    creatingFocusRef,
    blankMenuReturnFocusRef,
    setBlankMenuAnchor,
  );
  return { handleBlankContextMenu, handleModalKeyDown };
}

interface CreateLibraryPanelActionsInput {
  inlineEdit: InlineEditState | null;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  creatingFolderParent: string | null;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  blankMenuAnchor: MenuAnchor | null;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  moveTarget: MoveTarget | null;
  textPreview: AssetItem | null;
  promptDetail: SavedPrompt | null;
  usage: UsageReport | null;
  pendingDelete: PendingDelete | null;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
  cancelDrag: () => void;
  scope: LibraryScope;
  creatingFocusRef: RefObject<boolean>;
  selection: SelectionState | null;
  resolveSelectedRecord: (target: SelectionState) => AssetItem | SavedPrompt | Folder | undefined;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  snapshot: LibrarySnapshot;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  onPreviewLibraryItem: (item: AssetItem) => void;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  folderFilter: string;
  selectedFolderID: string;
  navigateUp: () => void;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  clipboard: ClipboardItem | null;
  pasteClipboard: () => Promise<void>;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  assetsLoading: boolean;
  filteredAssets: Asset[];
  assetOperationSnapshot: Readonly<Record<string, ProjectAssetOperation>>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  onPreview: (asset: Asset) => void;
  addProjectAssetToCanvas: (asset: Asset) => Promise<void>;
  onSaveAsset: (asset: Asset) => void;
  requestDeleteAsset: (asset: Asset) => Promise<void>;
  childFolders: Folder[];
  itemFilter: ItemFilter;
}

export function createLibraryPanelActions(context: CreateLibraryPanelActionsInput): {
  handleBlankContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  showFoldersGrid: boolean;
  showCreateCard: boolean;
  emptyLabel: string;
  handleModalKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  projectAssetContent: React.JSX.Element;
} {
  const {
    assetsLoading,
    filteredAssets,
    assetOperationSnapshot,
    beginDrag,
    onPreview,
    addProjectAssetToCanvas,
    onSaveAsset,
    requestDeleteAsset,
    creatingFolderParent,
    selectedFolderID,
    folderFilter,
    childFolders,
    itemFilter,
  } = context;

  const { handleBlankContextMenu, handleModalKeyDown } = createLibraryKeyboardActions(context);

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
  return {
    handleBlankContextMenu,
    showFoldersGrid,
    showCreateCard,
    emptyLabel,
    handleModalKeyDown,
    projectAssetContent,
  };
}

interface CreateLibraryEscapeHandlerOptions {
  inlineEdit: InlineEditState | null;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  creatingFolderParent: string | null;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  blankMenuAnchor: MenuAnchor | null;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  moveTarget: MoveTarget | null;
  textPreview: AssetItem | null;
  promptDetail: SavedPrompt | null;
  usage: UsageReport | null;
  pendingDelete: PendingDelete | null;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
  cancelDrag: () => void;
}

function createLibraryEscapeHandler({
  inlineEdit,
  setInlineEdit,
  creatingFolderParent,
  setCreatingFolderParent,
  blankMenuAnchor,
  setBlankMenuAnchor,
  blankMenuReturnFocusRef,
  moveTarget,
  textPreview,
  promptDetail,
  usage,
  pendingDelete,
  drag,
  requestOpenChange,
  cancelDrag,
}: CreateLibraryEscapeHandlerOptions) {
  const handleLibraryEscape = (event: KeyboardEvent<HTMLDivElement>) => {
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
  };
  return { handleLibraryEscape };
}

function createLibraryBlankMenuHandler(
  creatingFocusRef: RefObject<boolean>,
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>,
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>,
) {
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
  return { handleBlankContextMenu };
}

function handleLibraryItemShortcut(
  event: KeyboardEvent<HTMLDivElement>,
  options: CreateLibraryKeyboardActionsOptions,
): void {
  const {
    scope,
    selection,
    resolveSelectedRecord,
    setInlineEdit,
    setFolderFilter,
    setSelection,
    snapshot,
    setTextPreview,
    onPreviewLibraryItem,
    setPromptDetail,
    folderFilter,
    selectedFolderID,
    navigateUp,
    setClipboard,
    clipboard,
    pasteClipboard,
    setPendingDelete,
  } = options;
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
}
