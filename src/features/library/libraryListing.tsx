import type { DragPayload } from "@/features/library/libraryTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type MouseEvent } from "react";
import { Menu, MenuContent, MenuItem, type MenuAnchor } from "@/components/ui/menu";
import {
  ArrowUp,
  ChevronRight,
  ClipboardPaste,
  FolderPlus,
  Library,
  LoaderCircle,
  Upload,
} from "@/components/ui/icons";
import { type Folder, type LibrarySnapshot } from "@/mygo";
import { LibraryTreeSidebar } from "./LibraryTreeSidebar";
import type { ClipboardItem, InlineEditState, ItemFilter, LibraryScope } from "./libraryTypes";
import { type SelectionState, type MoveTarget } from "./libraryPanelTypes";
import { type RenderLibraryInput } from "./libraryPanelView";
import {
  renderLibraryFolders,
  renderLibraryAssets,
  renderLibraryPrompts,
} from "./libraryListingCards";

interface RenderLibraryBlankMenuProps {
  blankMenuAnchor: MenuAnchor | null;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  creatingFocusRef: RefObject<boolean>;
  startCreateFolder: (parentID?: string) => void;
  selectedFolderID: string;
  choosingMedia: boolean;
  importMedia: () => Promise<void>;
  clipboard: ClipboardItem | null;
  folderFilter: string;
  pasteClipboard: () => Promise<void>;
}

function renderLibraryBlankMenu({
  blankMenuAnchor,
  setBlankMenuAnchor,
  blankMenuReturnFocusRef,
  creatingFocusRef,
  startCreateFolder,
  selectedFolderID,
  choosingMedia,
  importMedia,
  clipboard,
  folderFilter,
  pasteClipboard,
}: RenderLibraryBlankMenuProps) {
  return (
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
          disabled={!clipboard || folderFilter === "all" || clipboard.folderID === selectedFolderID}
          onClick={() => void pasteClipboard()}
        >
          <ClipboardPaste size={14} />
          粘贴到此目录
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

interface RenderLibraryPathbarProps {
  folderFilter: string;
  selectedFolderID: string;
  navigateUp: () => void;
  dropTargetFolderID: string | null;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  breadcrumbs: Folder[];
  startCreateFolder: (parentID?: string) => void;
  choosingMedia: boolean;
  importMedia: () => Promise<void>;
  clipboard: ClipboardItem | null;
  pasting: boolean;
  pasteClipboard: () => Promise<void>;
}

function renderLibraryPathbar({
  folderFilter,
  selectedFolderID,
  navigateUp,
  dropTargetFolderID,
  setFolderFilter,
  setSelection,
  breadcrumbs,
  startCreateFolder,
  choosingMedia,
  importMedia,
  clipboard,
  pasting,
  pasteClipboard,
}: RenderLibraryPathbarProps) {
  return (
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
            disabled={pasting || folderFilter === "all" || clipboard.folderID === selectedFolderID}
            onClick={() => void pasteClipboard()}
          >
            <ClipboardPaste size={13} />
            粘贴到此目录
          </button>
        ) : null}
      </div>
    </div>
  );
}

interface CreateLibraryListingOptions {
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
  context: RenderLibraryInput;
  itemFilter: ItemFilter;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  itemCount: number;
  handleBlankContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  libraryLoading: boolean;
  showFoldersGrid: boolean;
  emptyLabel: string;
}

export function createLibraryListing({
  scope,
  snapshot,
  folderFilter,
  dropTargetFolderID,
  inlineEdit,
  deleting,
  setFolderFilter,
  setSelection,
  beginDrag,
  startCreateFolder,
  setInlineEdit,
  commitRename,
  setMoveError,
  setMoveTarget,
  deleteFolder,
  context,
  itemFilter,
  setItemFilter,
  itemCount,
  handleBlankContextMenu,
  libraryLoading,
  showFoldersGrid,
  emptyLabel,
}: CreateLibraryListingOptions): { renderLibraryPanel: () => React.JSX.Element } {
  const renderLibraryPanel = () => (
    <div className="library-tree-layout">
      {renderLibrarySidebar({
        scope,
        snapshot,
        folderFilter,
        dropTargetFolderID,
        inlineEdit,
        deleting,
        setFolderFilter,
        setSelection,
        beginDrag,
        startCreateFolder,
        setInlineEdit,
        commitRename,
        setMoveError,
        setMoveTarget,
        deleteFolder,
      })}
      <section className="library-library-content">
        {renderLibraryPathbar(context)}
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
          {renderLibraryFolders(context)}
          {!libraryLoading && itemCount > 0 ? (
            <div className="library-items-grid">
              {renderLibraryAssets(context)}
              {renderLibraryPrompts(context)}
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
        {renderLibraryBlankMenu(context)}
      </section>
    </div>
  );
  return { renderLibraryPanel };
}

interface RenderLibrarySidebarProps {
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
}

function renderLibrarySidebar({
  scope,
  snapshot,
  folderFilter,
  dropTargetFolderID,
  inlineEdit,
  deleting,
  setFolderFilter,
  setSelection,
  beginDrag,
  startCreateFolder,
  setInlineEdit,
  commitRename,
  setMoveError,
  setMoveTarget,
  deleteFolder,
}: RenderLibrarySidebarProps) {
  return (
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
  );
}
