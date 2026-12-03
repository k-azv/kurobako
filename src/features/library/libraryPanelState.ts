import { useRef, useState, useSyncExternalStore } from "react";
import { type MenuAnchor } from "@/components/ui/menu";
import { type Asset, type AssetItem, type LibrarySnapshot, type SavedPrompt } from "@/mygo";
import { useAssetUsageReport } from "./libraryAssetDeletion";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
import type {
  AssetFilter,
  ClipboardItem,
  FolderFilter,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
} from "./libraryTypes";
import { type MoveTarget, type SelectionState } from "./libraryPanelTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { ProjectAssetOperation } from "./projectAssetOperations";
import type { UsageReport } from "./libraryTypes";

const EMPTY_SNAPSHOT: LibrarySnapshot = { folders: [], asset_items: [], prompts: [] };

interface LibraryStateResult {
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
  usageError: string;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  closeUsage: () => void;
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

export function useLibraryState(open: boolean): LibraryStateResult {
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
    closeUsage,
    usageRef,
    usageError,
    setUsage,
    setUsageError,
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
