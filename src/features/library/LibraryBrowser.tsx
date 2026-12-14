import {
  useMemo,
  type Dispatch,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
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
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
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
  const { messages } = useLocale();
  const directCountMap = useMemo(
    () => buildDirectFolderCountMap(snapshot.asset_items, snapshot.prompts),
    [snapshot.asset_items, snapshot.prompts],
  );
  const itemFilters: readonly [ItemFilter, string, string][] = [
    ["all", messages.libraryFilterAll(), "library-item-filter-all"],
    ["assets", messages.libraryFilterAssets(), "library-item-filter-assets"],
    ["prompts", messages.libraryFilterPrompts(), "library-item-filter-prompts"],
  ];

  const breadcrumbClass = (active: boolean) =>
    cn(
      "block h-[26px] max-w-[150px] flex-none truncate rounded-xs border-0 bg-transparent px-[7px] text-xs leading-[26px] transition-colors duration-150 ease-optical",
      active ? "font-semibold text-ink-primary" : "font-medium text-ink-secondary",
    );

  return (
    <div className="flex min-h-0 flex-1 gap-3">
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
      <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-h-[30px] min-w-0 flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="size-7! flex-none rounded-xs! border border-border-subtle bg-interactive-subtle! p-0! text-ink-secondary! ring-0! shadow-none! hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary! disabled:cursor-default! disabled:opacity-36!"
            data-testid="library-nav-up"
            aria-label={messages.libraryNavUp()}
            title={messages.libraryNavUp()}
            disabled={folderFilter === "all" || !selectedFolderID}
            onClick={navigateUp}
          >
            <ArrowUp size={14} />
          </Button>
          <nav
            className="library-breadcrumbs flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
            aria-label={messages.libraryBreadcrumbsAriaLabel()}
          >
            {folderFilter === "all" ? (
              <span className={breadcrumbClass(true)}>{messages.libraryAllItems()}</span>
            ) : (
              <>
                <button
                  type="button"
                  className={cn(
                    breadcrumbClass(selectedFolderID === ""),
                    "cursor-pointer hover:bg-interactive-rest hover:text-ink-primary",
                  )}
                  data-drop-folder-id=""
                  data-drop-active={dropTargetFolderID === "" ? "true" : undefined}
                  onClick={() => {
                    setFolderFilter("");
                    setSelection(null);
                  }}
                >
                  {messages.libraryRootFolder()}
                </button>
                {breadcrumbs.map((folder, index) => (
                  <span
                    key={folder.id}
                    className="inline-flex min-w-0 flex-none items-center gap-0.5"
                  >
                    <ChevronRight
                      className="flex-none text-ink-muted opacity-70"
                      size={12}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      className={cn(
                        breadcrumbClass(index === breadcrumbs.length - 1),
                        "cursor-pointer hover:bg-interactive-rest hover:text-ink-primary",
                      )}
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
          <div className="flex max-w-full flex-none flex-wrap items-center gap-1.5">
            <Chip
              interactive
              size="md"
              variant="status"
              className="gap-[5px] border border-border-subtle px-2.5 text-[11.5px] ring-0 hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary"
              data-testid="library-create-folder"
              onClick={() => startCreateFolder(selectedFolderID)}
            >
              <FolderPlus size={13} />
              {messages.libraryActionNewFolder()}
            </Chip>
            <Chip
              interactive
              size="md"
              variant="status"
              className="gap-[5px] border border-border-subtle px-2.5 text-[11.5px] ring-0 hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary disabled:cursor-wait disabled:opacity-60"
              data-testid="library-import-media"
              disabled={choosingMedia}
              onClick={() => void importMedia()}
            >
              {choosingMedia ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />}
              {messages.libraryActionImportMedia()}
            </Chip>
            {clipboard !== null ? (
              <Chip
                interactive
                size="md"
                variant="done"
                className="gap-[5px] border border-status-done/35 px-2.5 text-[11.5px] hover:not-disabled:border-status-done/55 hover:not-disabled:bg-status-done-soft hover:not-disabled:text-ink-primary"
                data-testid="library-paste"
                disabled={
                  pasting || folderFilter === "all" || clipboard.folderID === selectedFolderID
                }
                onClick={() => void pasteClipboard()}
              >
                <ClipboardPaste size={13} />
                {messages.libraryActionPasteHere()}
              </Chip>
            ) : null}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2.5" data-testid="library-subbar">
          <div
            className="flex flex-wrap gap-[5px]"
            role="group"
            aria-label={messages.libraryItemTypeFilterAriaLabel()}
          >
            {itemFilters.map(([value, label, testID]) => (
              <Chip
                key={value}
                interactive
                size="md"
                variant="status"
                className={cn(
                  "h-[27px] border-0 px-[11px] text-[11.5px] ring-0",
                  itemFilter === value
                    ? "bg-interactive-active font-semibold text-ink-primary"
                    : "font-medium text-ink-secondary hover:bg-interactive-active hover:text-ink-primary",
                )}
                aria-pressed={itemFilter === value}
                data-testid={testID}
                onClick={() => {
                  if (itemFilter === value) return;
                  setItemFilter(value);
                  setSelection(null);
                }}
              >
                {label}
              </Chip>
            ))}
          </div>
          <div className="flex-none px-0.5 font-mono text-[11px] whitespace-nowrap tabular-nums text-ink-muted">
            {messages.libraryItemCount(itemCount)}
          </div>
        </div>

        <div
          className="library-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pr-0.5"
          data-testid="library-browser-scroll"
          onClick={(event) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest("[data-library-card]")
            ) {
              setSelection(null);
            }
          }}
          onContextMenu={handleBlankContextMenu}
        >
          {libraryLoading ? (
            <div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
              <LoaderCircle className="spin" size={24} />
              <strong className="text-[13px] font-semibold text-ink-secondary">
                {messages.libraryLoading()}
              </strong>
            </div>
          ) : null}
          {!libraryLoading && showFoldersGrid ? (
            <div className="grid grid-cols-2 content-start gap-2.5 md:grid-cols-3">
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
                <article
                  data-library-card
                  className="relative flex min-w-0 cursor-default items-center gap-[9px] rounded-md bg-well p-[9px_10px] ring-1 ring-inset ring-rim-focused"
                >
                  <span
                    className="grid size-[30px] flex-none place-items-center rounded-xs bg-interactive-subtle text-ink-secondary"
                    aria-hidden="true"
                  >
                    <FolderIcon size={16} />
                  </span>
                  <div className="grid min-w-0 flex-1 gap-0.5">
                    <InlineNameInput
                      initialValue=""
                      placeholder={messages.libraryNewFolderPlaceholder()}
                      testID="library-create-folder-input"
                      ariaLabel={messages.libraryNewFolderAriaLabel()}
                      onCommit={(nextName) => void commitCreateFolder(nextName)}
                      onCancel={() => setCreatingFolderParent(null)}
                    />
                    <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                      {messages.libraryItemCount(0)}
                    </span>
                  </div>
                </article>
              ) : null}
            </div>
          ) : null}
          {!libraryLoading && itemCount > 0 ? (
            <div className="grid grid-cols-2 content-start gap-2.5 md:grid-cols-3">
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
            <div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
              <Library size={26} />
              <strong className="text-[13px] font-semibold text-ink-secondary">{emptyLabel}</strong>
              <span className="text-xs text-ink-muted">{messages.libraryEmptyHint()}</span>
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
              {messages.libraryActionNewFolder()}
            </MenuItem>
            <MenuItem
              disabled={choosingMedia}
              onClick={() => {
                creatingFocusRef.current = true;
                void importMedia();
              }}
            >
              <Upload size={14} />
              {messages.libraryActionImportMedia()}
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
              {messages.libraryActionPasteHere()}
            </MenuItem>
          </MenuContent>
        </Menu>
      </section>
    </div>
  );
}
