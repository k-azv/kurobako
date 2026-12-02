import { useRef, useState, useSyncExternalStore } from "react";
import { type MenuAnchor } from "@/components/ui/menu";
import { type Asset, type AssetItem, type LibrarySnapshot, type SavedPrompt } from "@/mygo";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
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
import { type MoveTarget, type SelectionState } from "./libraryPanelTypes";
import { type LibraryStateResult } from "./libraryPanelData";

const EMPTY_SNAPSHOT: LibrarySnapshot = { folders: [], asset_items: [], prompts: [] };

interface UseLibraryStateInput {
  open: boolean;
}

export function useLibraryState(context: UseLibraryStateInput): LibraryStateResult {
  const { open } = context;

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
  const usageRef = useRef<UsageReport | null>(null);
  openRef.current = open;
  return {
    responseVersion,
    assetsRequest,
    setAssetsLoading,
    setAssets,
    setLoadError,
    libraryRequest,
    setLibraryLoading,
    scope,
    setSnapshot,
    setError,
    assetOperations,
    usageRef,
    setUsage,
    openRef,
    snapshot,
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
    setScope,
    setAssetFilter,
    setItemFilter,
    setFolderFilter,
    assetFilter,
    assets,
    folderFilter,
    itemFilter,
    moveTarget,
    creatingFolderParent,
    selection,
    clipboard,
    setChoosingMedia,
    setPasting,
    setMovingBusy,
    pendingDelete,
    inlineEdit,
    blankMenuAnchor,
    textPreview,
    promptDetail,
    usage,
    creatingFocusRef,
    assetsLoading,
    assetOperationSnapshot,
    deleting,
    choosingMedia,
    pasting,
    libraryLoading,
    addingItemID,
    applyingPrompt,
    error,
    loadError,
    movingBusy,
    moveError,
  };
}
