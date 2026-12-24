import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { Button } from "@/components/ui/button";
import {
  ArrowUp,
  ChevronRight,
  ClipboardPaste,
  Folder as FolderIcon,
  FolderPlus,
  Layers3,
  Library,
  LoaderCircle,
  Search,
  Upload,
  XIcon,
} from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { Menu, MenuContent, MenuItem, type MenuAnchor } from "@/components/ui/menu";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type {
  Asset,
  AssetItem,
  DesignSheet,
  Folder,
  LibrarySnapshot,
  SavedPrompt,
} from "@/api/client";
import { InlineNameInput } from "./InlineNameInput";
import { DesignSheetCard } from "./DesignSheetCard";
import {
  LibraryAssetItemCard,
  LibraryFolderCard,
  ProjectAssetCard,
  SavedPromptCard,
  canApplyPromptToSelected,
} from "./LibraryCards";
import { LibraryTreeSidebar } from "./LibraryTreeSidebar";
import {
  buildDirectFolderCountMap,
  type ApplyPromptOutcome,
  type AssetFilter,
  type ClipboardItem,
  type DragPayload,
  type InlineEditState,
  type ItemFilter,
  type LibraryEntryKind,
  type LibraryScope,
  type MoveTarget,
  type ProjectAssetOperationGate,
  type SelectedNodeInfo,
  type SelectionState,
} from "./libraryTypes";

function libraryFilterTabClass(active: boolean): string {
  return cn(
    "relative inline-flex h-[28px] cursor-pointer items-center border-0 bg-transparent px-0.5 text-xs whitespace-nowrap transition-colors duration-150 ease-optical",
    active
      ? "font-semibold text-ink-primary after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-t-micro after:bg-ink-primary after:content-['']"
      : "font-medium text-ink-muted hover:text-ink-primary",
  );
}

export interface LibraryBrowserPanelProps {
  scope: LibraryScope;
  snapshot: LibrarySnapshot;
  folderFilter: string;
  selectedFolderID: string;
  breadcrumbs: Folder[];
  childFolders: Folder[];
  visibleAssetItems: AssetItem[];
  visiblePrompts: SavedPrompt[];
  visibleDesignSheets: DesignSheet[];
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
  attachingDesignSheetID?: string;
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
  deleteItem: (kind: LibraryEntryKind, id: string) => Promise<void>;
  onCreateDesignSheet: () => void;
  onEditDesignSheet: (sheet: DesignSheet) => void;
  onAttachDesignSheet?: (sheet: DesignSheet, nodeID: string) => Promise<void>;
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
  visibleDesignSheets,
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
  attachingDesignSheetID = "",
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
  onCreateDesignSheet,
  onEditDesignSheet,
  onAttachDesignSheet,
  importMedia,
  pasteClipboard,
  addAssetItemToCanvas,
  applyPrompt,
  onPreviewLibraryItem,
  handleBlankContextMenu,
}: LibraryBrowserPanelProps): ReactElement {
  const { messages } = useLocale();
  const [designSheetSearch, setDesignSheetSearch] = useState("");
  useEffect(() => {
    setDesignSheetSearch("");
  }, [itemFilter, scope]);
  const normalizedDesignSheetSearch =
    itemFilter === "design-sheets" ? designSheetSearch.trim().toLowerCase() : "";
  const displayedDesignSheets = useMemo(() => {
    if (!normalizedDesignSheetSearch) return visibleDesignSheets;
    return visibleDesignSheets.filter(
      (entry) =>
        entry.name.toLowerCase().includes(normalizedDesignSheetSearch) ||
        entry.description.toLowerCase().includes(normalizedDesignSheetSearch),
    );
  }, [normalizedDesignSheetSearch, visibleDesignSheets]);
  const effectiveItemCount =
    itemFilter === "design-sheets" ? displayedDesignSheets.length : itemCount;
  const effectiveEmptyLabel =
    itemFilter === "design-sheets" && normalizedDesignSheetSearch
      ? messages.libraryEmptyDesignSheetsSearch()
      : emptyLabel;
  const visibleFoldersGrid = showFoldersGrid && !normalizedDesignSheetSearch;
  const directCountMap = useMemo(
    () => buildDirectFolderCountMap(snapshot.asset_items, snapshot.prompts, snapshot.design_sheets),
    [snapshot.asset_items, snapshot.design_sheets, snapshot.prompts],
  );
  const itemFilters: readonly [ItemFilter, string, string][] = [
    ["all", messages.libraryFilterAll(), "library-item-filter-all"],
    ["assets", messages.libraryFilterAssets(), "library-item-filter-assets"],
    ["prompts", messages.libraryFilterPrompts(), "library-item-filter-prompts"],
    ["design-sheets", messages.libraryFilterDesignSheets(), "library-item-filter-design-sheets"],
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
        designSheets={snapshot.design_sheets}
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
            className="size-7 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary disabled:border disabled:border-border-strong disabled:bg-surface-disabled disabled:text-ink-disabled disabled:opacity-100"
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
            <Button
              variant="secondary"
              size="sm"
              className="gap-1.5 px-2.5 text-[11.5px]"
              data-testid="library-create-design-sheet"
              onClick={onCreateDesignSheet}
            >
              <Layers3 size={13} />
              {messages.libraryActionNewDesignSheet()}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="gap-1.5 px-2.5 text-[11.5px]"
              data-testid="library-create-folder"
              onClick={() => startCreateFolder(selectedFolderID)}
            >
              <FolderPlus size={13} />
              {messages.libraryActionNewFolder()}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="gap-1.5 px-2.5 text-[11.5px] disabled:cursor-wait"
              data-testid="library-import-media"
              disabled={choosingMedia}
              onClick={() => void importMedia()}
            >
              {choosingMedia ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />}
              {messages.libraryActionImportMedia()}
            </Button>
            {clipboard !== null ? (
              <Button
                variant="secondary"
                size="sm"
                className="gap-1.5 border border-status-done/35 bg-status-done-soft px-2.5 text-[11.5px] text-status-done shadow-none hover:not-disabled:border-status-done/55 hover:not-disabled:bg-status-done-soft hover:not-disabled:text-ink-primary"
                data-testid="library-paste"
                disabled={
                  pasting || folderFilter === "all" || clipboard.folderID === selectedFolderID
                }
                onClick={() => void pasteClipboard()}
              >
                <ClipboardPaste size={13} />
                {messages.libraryActionPasteHere()}
              </Button>
            ) : null}
          </div>
        </div>

        <div
          className="flex items-center justify-between gap-2.5 border-b border-border-subtle"
          data-testid="library-subbar"
        >
          <div
            className="flex flex-wrap items-center gap-3.5 px-0.5"
            role="group"
            aria-label={messages.libraryItemTypeFilterAriaLabel()}
          >
            {itemFilters.map(([value, label, testID]) => (
              <button
                key={value}
                type="button"
                className={libraryFilterTabClass(itemFilter === value)}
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
          <div className="flex flex-none items-center gap-2.5">
            {itemFilter === "design-sheets" ? (
              <InputWell
                radius="sm"
                size="sm"
                className="h-7 w-[220px] max-w-full"
                leading={<Search size={13} className="flex-none text-ink-muted" />}
                trailing={
                  designSheetSearch ? (
                    <button
                      type="button"
                      data-testid="library-design-sheet-search-clear"
                      aria-label={messages.libraryDesignSheetSearchClearAriaLabel()}
                      className="grid size-4 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted transition-colors hover:text-ink-primary"
                      onClick={() => setDesignSheetSearch("")}
                    >
                      <XIcon size={12} aria-hidden="true" />
                    </button>
                  ) : null
                }
                data-testid="library-design-sheet-search"
                aria-label={messages.libraryDesignSheetSearchAriaLabel()}
                placeholder={messages.libraryDesignSheetSearchPlaceholder()}
                value={designSheetSearch}
                onChange={(event) => setDesignSheetSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && designSheetSearch) {
                    event.preventDefault();
                    event.stopPropagation();
                    setDesignSheetSearch("");
                  }
                }}
              />
            ) : null}
            <div className="flex-none px-0.5 pb-0.5 font-mono text-[11px] whitespace-nowrap tabular-nums text-ink-muted">
              {messages.libraryItemCount(effectiveItemCount)}
            </div>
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
          {!libraryLoading && visibleFoldersGrid ? (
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
          {!libraryLoading && effectiveItemCount > 0 ? (
            <div className="grid grid-cols-2 content-start gap-2.5 md:grid-cols-3">
              {itemFilter === "all" || itemFilter === "assets"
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
              {itemFilter === "all" || itemFilter === "prompts"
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
              {itemFilter === "all" || itemFilter === "design-sheets"
                ? displayedDesignSheets.map((sheet) => {
                    const canAttach = Boolean(selectedNode && !selectedNode.taskLocked);
                    return (
                      <DesignSheetCard
                        key={sheet.id}
                        sheet={sheet}
                        selected={selection?.kind === "design-sheet" && selection.id === sheet.id}
                        cut={clipboard?.kind === "design-sheet" && clipboard.id === sheet.id}
                        renaming={
                          inlineEdit?.kind === "design-sheet" &&
                          inlineEdit.surface === "grid" &&
                          inlineEdit.id === sheet.id
                        }
                        deleting={deleting === sheet.id}
                        canAttachToSelected={canAttach}
                        attaching={attachingDesignSheetID === sheet.id}
                        onAttachToSelected={
                          onAttachDesignSheet
                            ? () => {
                                if (!canAttach || !selectedNode) return;
                                void onAttachDesignSheet(sheet, selectedNode.nodeID);
                              }
                            : undefined
                        }
                        onSelect={() => setSelection({ kind: "design-sheet", id: sheet.id })}
                        onBeginDrag={(event) => beginDrag({ kind: "design-sheet", sheet }, event)}
                        onEdit={() => onEditDesignSheet(sheet)}
                        onStartRename={() =>
                          setInlineEdit({
                            kind: "design-sheet",
                            id: sheet.id,
                            name: sheet.name,
                            surface: "grid",
                          })
                        }
                        onCommitRename={(nextName) =>
                          void commitRename("design-sheet", sheet.id, sheet.name, nextName)
                        }
                        onCancelRename={() => setInlineEdit(null)}
                        onCut={() =>
                          setClipboard({
                            kind: "design-sheet",
                            id: sheet.id,
                            name: sheet.name,
                            scope,
                            folderID: sheet.folder_id ?? "",
                          })
                        }
                        onMove={() =>
                          openMoveDialog({
                            kind: "design-sheet",
                            id: sheet.id,
                            name: sheet.name,
                            currentFolderID: sheet.folder_id ?? "",
                          })
                        }
                        onDelete={() => void deleteItem("design-sheet", sheet.id)}
                      />
                    );
                  })
                : null}
            </div>
          ) : null}
          {!libraryLoading && !visibleFoldersGrid && effectiveItemCount === 0 ? (
            <div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
              <Library size={26} />
              <strong className="text-[13px] font-semibold text-ink-secondary">
                {effectiveEmptyLabel}
              </strong>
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
                onCreateDesignSheet();
              }}
            >
              <Layers3 size={14} />
              {messages.libraryActionNewDesignSheet()}
            </MenuItem>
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

export interface ProjectAssetsPanelProps {
  assetsLoading: boolean;
  filteredAssets: Asset[];
  assetFilter: AssetFilter;
  assetOperationSnapshot: ReturnType<ProjectAssetOperationGate["getSnapshot"]>;
  onSelectFilter: (filter: AssetFilter) => void;
  onBeginDrag: (asset: Asset, event: PointerEvent<HTMLElement>) => void;
  onPreview: (asset: Asset) => void;
  onAddToCanvas: (asset: Asset) => void;
  onSaveToLibrary: (asset: Asset) => void;
  onDelete: (asset: Asset) => void;
}

export function ProjectAssetsPanel({
  assetsLoading,
  filteredAssets,
  assetFilter,
  assetOperationSnapshot,
  onSelectFilter,
  onBeginDrag,
  onPreview,
  onAddToCanvas,
  onSaveToLibrary,
  onDelete,
}: ProjectAssetsPanelProps): ReactElement {
  const { messages } = useLocale();
  const assetKindFilters: readonly [AssetFilter, string][] = [
    ["all", messages.libraryFilterAll()],
    ["video", messages.sharedMediaKindVideo()],
    ["image", messages.sharedMediaKindImage()],
    ["audio", messages.sharedMediaKindAudio()],
  ];

  let body: ReactElement;
  if (assetsLoading) {
    body = (
      <div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
        <LoaderCircle className="spin" size={24} />
        <strong className="text-[13px] font-semibold text-ink-secondary">
          {messages.libraryLoadingProjectAssets()}
        </strong>
      </div>
    );
  } else if (filteredAssets.length) {
    body = (
      <div className="library-scroll grid min-h-0 grid-cols-2 content-start gap-2.5 overflow-y-auto pr-0.5 md:grid-cols-3">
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
                if (operation !== null || (asset.status && asset.status !== "ready")) return;
                onBeginDrag(asset, event);
              }}
              onPreview={() => onPreview(asset)}
              onAddToCanvas={() => onAddToCanvas(asset)}
              onSaveToLibrary={() => onSaveToLibrary(asset)}
              onDelete={() => onDelete(asset)}
            />
          );
        })}
      </div>
    );
  } else {
    body = (
      <div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
        <Library size={24} />
        <strong className="text-[13px] font-semibold text-ink-secondary">
          {messages.libraryProjectAssetsEmptyTitle()}
        </strong>
        <span className="text-xs text-ink-muted">{messages.libraryProjectAssetsEmptyHint()}</span>
      </div>
    );
  }

  return (
    <>
      <div className="mb-2.5 flex items-center justify-between gap-3 border-b border-border-subtle">
        <div
          className="flex flex-wrap items-center gap-3.5 px-0.5"
          role="group"
          aria-label={messages.libraryAssetKindFilterAriaLabel()}
          data-testid="library-kind-filters"
        >
          {assetKindFilters.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={libraryFilterTabClass(assetFilter === value)}
              aria-pressed={assetFilter === value}
              data-testid={`library-filter-${value}`}
              onClick={() => onSelectFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="flex-none px-0.5 pb-0.5 font-mono text-[11px] whitespace-nowrap tabular-nums text-ink-muted">
          {messages.libraryItemCount(filteredAssets.length)}
        </span>
      </div>
      {body}
    </>
  );
}
