import {
  useMemo,
  type Dispatch,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  ArrowUp,
  ChevronRight,
  ClipboardPaste,
  Folder as FolderIcon,
  FolderPlus,
  Library,
  LoaderCircle,
  Upload,
} from "@/components/ui/icons";
import { Menu, MenuContent, MenuItem, type MenuAnchor } from "@/components/ui/menu";
import type { AssetItem, Folder, LibrarySnapshot, SavedPrompt } from "@/api/client";
import { InlineNameInput } from "./InlineNameInput";
import {
  LibraryAssetItemCard,
  LibraryFolderCard,
  SavedPromptCard,
  canApplyPromptToSelected,
} from "./LibraryCards";
import { LibraryTreeSidebar } from "./LibraryTreeSidebar";
import {
  buildDirectFolderCountMap,
  type ApplyPromptOutcome,
  type ClipboardItem,
  type DragPayload,
  type InlineEditState,
  type ItemFilter,
  type LibraryScope,
  type MoveTarget,
  type SelectedNodeInfo,
  type SelectionState,
} from "./libraryTypes";

export interface LibraryBrowserPanelProps {
  scope: LibraryScope;
  snapshot: LibrarySnapshot;
  folderFilter: string;
  selectedFolderID: string;
  breadcrumbs: Folder[];
  childFolders: Folder[];
  visibleAssetItems: AssetItem[];
  visiblePrompts: SavedPrompt[];
  itemFilter: ItemFilter;
  itemCount: number;
  libraryLoading: boolean;
  showFoldersGrid: boolean;
  showCreateCard: boolean;
  emptyLabel: string;
  dropTargetFolderID: string | null;
  selection: SelectionState | null;
  clipboard: ClipboardItem | null;
  inlineEdit: InlineEditState | null;
  deleting: string;
  addingItemID: string;
  applyingPrompt: string;
  choosingMedia: boolean;
  pasting: boolean;
  selectedNode: SelectedNodeInfo | undefined;
  blankMenuAnchor: MenuAnchor | null;
  blankMenuReturnFocusRef: RefObject<HTMLElement | null>;
  creatingFocusRef: RefObject<boolean>;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  setItemFilter: Dispatch<SetStateAction<ItemFilter>>;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  setBlankMenuAnchor: Dispatch<SetStateAction<MenuAnchor | null>>;
  openMoveDialog: (target: MoveTarget) => void;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  beginDrag: (payload: DragPayload, event: PointerEvent<HTMLElement>) => void;
  navigateUp: () => void;
  startCreateFolder: (parentID?: string) => void;
  commitCreateFolder: (name: string) => Promise<void>;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  deleteFolder: (folderID: string) => Promise<void>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
  importMedia: () => Promise<void>;
  pasteClipboard: () => Promise<void>;
  addAssetItemToCanvas: (item: AssetItem) => Promise<void>;
  applyPrompt: (prompt: SavedPrompt, nodeID?: string) => Promise<ApplyPromptOutcome>;
  onPreviewLibraryItem: (item: AssetItem) => void;
  handleBlankContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
}

export function LibraryBrowserPanel({
  scope,
  snapshot,
  folderFilter,
  selectedFolderID,
  breadcrumbs,
  childFolders,
  visibleAssetItems,
  visiblePrompts,
  itemFilter,
  itemCount,
  libraryLoading,
  showFoldersGrid,
  showCreateCard,
  emptyLabel,
  dropTargetFolderID,
  selection,
  clipboard,
  inlineEdit,
  deleting,
  addingItemID,
  applyingPrompt,
  choosingMedia,
  pasting,
  selectedNode,
  blankMenuAnchor,
  blankMenuReturnFocusRef,
  creatingFocusRef,
  setFolderFilter,
  setItemFilter,
  setSelection,
  setInlineEdit,
  setCreatingFolderParent,
  setClipboard,
  setBlankMenuAnchor,
  openMoveDialog,
  setTextPreview,
  setPromptDetail,
  beginDrag,
  navigateUp,
  startCreateFolder,
  commitCreateFolder,
  commitRename,
  deleteFolder,
  deleteItem,
  importMedia,
  pasteClipboard,
  addAssetItemToCanvas,
  applyPrompt,
  onPreviewLibraryItem,
  handleBlankContextMenu,
}: LibraryBrowserPanelProps): ReactElement {
  const directCountMap = useMemo(
    () => buildDirectFolderCountMap(snapshot.asset_items, snapshot.prompts),
    [snapshot.asset_items, snapshot.prompts],
  );

  return (
    <div className="library-tree-layout">
      <LibraryTreeSidebar
        scope={scope}
        folders={snapshot.folders}
        items={snapshot.asset_items}
        prompts={snapshot.prompts}
        directCountMap={directCountMap}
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
        onMoveFolder={(folder) =>
          openMoveDialog({
            kind: "folder",
            id: folder.id,
            name: folder.name,
            currentFolderID: folder.parent_id ?? "",
          })
        }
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
                  itemCount={directCountMap.get(folder.id) ?? 0}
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
                  onMove={() =>
                    openMoveDialog({
                      kind: "folder",
                      id: folder.id,
                      name: folder.name,
                      currentFolderID: folder.parent_id ?? "",
                    })
                  }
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
                      onMove={() =>
                        openMoveDialog({
                          kind: "asset",
                          id: item.id,
                          name: item.name,
                          currentFolderID: item.folder_id ?? "",
                        })
                      }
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
                        onMove={() =>
                          openMoveDialog({
                            kind: "prompt",
                            id: prompt.id,
                            name: prompt.name,
                            currentFolderID: prompt.folder_id ?? "",
                          })
                        }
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
                pasting ||
                !clipboard ||
                folderFilter === "all" ||
                clipboard.folderID === selectedFolderID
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
}
