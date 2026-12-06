import type { ProjectAssetOperation } from "./projectAssetOperations";
import type { DragPayload, DragState } from "@/features/library/libraryTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { type MenuAnchor } from "@/components/ui/menu";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { LoaderCircle, XIcon } from "@/components/ui/icons";
import {
  type Asset,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { AssetUsageDialog } from "./AssetUsageDialog";
import { DragGhost } from "./LibraryCards";
import { FolderMoveDialog } from "./LibraryFolderControls";
import { LibraryTextPreviewDialog, SavedPromptDetailDialog } from "./LibraryPreviewDialogs";
import type {
  ApplyPromptOutcome,
  AssetFilter,
  ClipboardItem,
  InlineEditState,
  ItemFilter,
  LibraryScope,
  PendingDelete,
  UsageReport,
} from "./libraryTypes";
import { type SelectionState, type MoveTarget, type SelectedNodeInfo } from "./libraryPanelTypes";
import { renderLibraryPanel } from "./libraryListing";
import { promptApplyLabel, canApplyPromptToSelected } from "./libraryListingCards";
import type { CanvasNodeProjectionMap } from "@/features/canvas/canvasNodeProjection";

interface RenderLibraryAssetUsageProps {
  pendingDelete: PendingDelete | null;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  deleting: string;
  confirmPendingDelete: () => Promise<void>;
}

function renderLibraryAssetUsage({
  pendingDelete,
  setPendingDelete,
  deleting,
  confirmPendingDelete,
}: RenderLibraryAssetUsageProps) {
  return (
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
  );
}

interface RenderLibraryTabsProps {
  scope: LibraryScope;
  responseVersion: RefObject<number>;
  setScope: Dispatch<SetStateAction<LibraryScope>>;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  requestOpenChange: (next: boolean) => void;
  libraryPanel: ReactNode;
  assetFilter: AssetFilter;
  setAssetFilter: Dispatch<SetStateAction<AssetFilter>>;
  filteredAssets: Asset[];
  projectAssetContent: ReactNode;
}

function renderLibraryTabs({
  scope,
  responseVersion,
  setScope,
  setItemFilter,
  requestOpenChange,
  libraryPanel,
  assetFilter,
  setAssetFilter,
  filteredAssets,
  projectAssetContent,
}: RenderLibraryTabsProps) {
  return (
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
        {scope === "project-library" ? libraryPanel : null}
      </TabsPanel>
      <TabsPanel value="global-library" className="library-panel">
        {scope === "global-library" ? libraryPanel : null}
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
  );
}

export interface RenderLibraryInput {
  scope: LibraryScope;
  snapshot: LibrarySnapshot;
  folderFilter: string;
  dropTargetFolderID: string | null;
  inlineEdit: InlineEditState | null;
  deleting: string;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  startCreateFolder: (parentID?: string) => void;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  deleteFolder: (folderID: string) => Promise<void>;
  selectedFolderID: string;
  navigateUp: () => void;
  breadcrumbs: Folder[];
  choosingMedia: boolean;
  importMedia: () => Promise<void>;
  clipboard: ClipboardItem | null;
  pasting: boolean;
  pasteClipboard: () => Promise<void>;
  itemFilter: ItemFilter;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  itemCount: number;
  handleBlankContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  libraryLoading: boolean;
  showFoldersGrid: boolean;
  childFolders: Folder[];
  selection: SelectionState | null;
  showCreateCard: boolean;
  commitCreateFolder: (name: string) => Promise<void>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  visibleAssetItems: AssetItem[];
  addingItemID: string;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  onPreviewLibraryItem: (item: AssetItem) => void;
  addAssetItemToCanvas: (item: AssetItem) => Promise<void>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
  visiblePrompts: SavedPrompt[];
  selectedNode: SelectedNodeInfo | undefined;
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
  applyingPrompt: string;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  applyPrompt: (prompt: SavedPrompt, nodeID?: string) => Promise<ApplyPromptOutcome>;
  emptyLabel: string;
  blankMenuAnchor: MenuAnchor | null;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  creatingFocusRef: RefObject<boolean>;
  open: boolean;
  requestOpenChange: (next: boolean) => void;
  onOpenChangeComplete: (open: boolean) => void;
  drag: DragState | null;
  handleModalKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  responseVersion: RefObject<number>;
  setScope: Dispatch<SetStateAction<LibraryScope>>;
  assetFilter: AssetFilter;
  setAssetFilter: Dispatch<SetStateAction<AssetFilter>>;
  filteredAssets: Asset[];
  projectAssetContent: ReactNode;
  error: string;
  loadError: string;
  usage: UsageReport | null;
  usageError: string;
  assetOperationSnapshot: Readonly<Record<string, ProjectAssetOperation>>;
  closeUsage: () => void;
  confirmDetach: () => Promise<void>;
  moveTarget: MoveTarget | null;
  moveExcludedIDs: Set<string> | undefined;
  movingBusy: boolean;
  moveError: string;
  confirmMove: (targetFolderID: string) => Promise<void>;
  textPreview: AssetItem | null;
  onAddLibraryItem: ((item: AssetItem) => Promise<void>) | undefined;
  promptDetail: SavedPrompt | null;
  pendingDelete: PendingDelete | null;
  setPendingDelete: Dispatch<SetStateAction<PendingDelete | null>>;
  confirmPendingDelete: () => Promise<void>;
}

export function renderLibrary(context: RenderLibraryInput): React.JSX.Element {
  const {
    open,
    requestOpenChange,
    onOpenChangeComplete,
    drag,
    handleModalKeyDown,
    error,
    loadError,
    usage,
    usageError,
    assetOperationSnapshot,
    closeUsage,
    confirmDetach,
    moveTarget,
    snapshot,
    moveExcludedIDs,
    movingBusy,
    moveError,
    setMoveTarget,
    setMoveError,
    confirmMove,
    textPreview,
    setTextPreview,
    onAddLibraryItem,
    addAssetItemToCanvas,
    promptDetail,
    setPromptDetail,
    selectedNode,
    nodeProjection,
    onFocusNode,
    applyPrompt,
  } = context;

  const libraryPanel = context.scope === "project-assets" ? null : renderLibraryPanel(context);

  return (
    <Dialog
      open={open}
      onOpenChange={requestOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        className="library-modal"
        backdropClassName={
          drag?.active && drag.mode === "canvas-drop" ? "is-dragging-out" : undefined
        }
        data-testid="library-modal"
        onKeyDown={handleModalKeyDown}
      >
        {renderLibraryTabs({ ...context, libraryPanel })}
        {error || loadError ? (
          <p className="library-error" role="alert">
            {error || loadError}
          </p>
        ) : null}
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
        error={usageError}
        deleting={
          usage && assetOperationSnapshot[usage.asset.id] === "delete" ? usage.asset.id : ""
        }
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
      {renderLibraryAssetUsage(context)}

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
