import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Library,
  LoaderCircle,
  Pencil,
  Trash2,
  XIcon,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Surface } from "@/components/ui/surface";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AssetItem, Folder, SavedPrompt } from "@/api/client";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { formatNumber } from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { cn } from "@/lib/utils";
import { InlineNameInput } from "./InlineNameInput";
import {
  buildDirectFolderCountMap,
  buildFolderChildrenMap,
  collectAncestorFolderIDs,
  flattenFolders,
  folderBreadcrumbPath,
  libraryErrorText,
  type FolderFilter,
  type InlineEditState,
  type LibraryErrorState,
  type LibraryScope,
  type SaveLibraryScope,
} from "./libraryTypes";

const ROOT_FOLDER_VALUE = "__root__";

export type LibraryTreeSidebarProps = {
  scope: LibraryScope;
  folders: Folder[];
  items: AssetItem[];
  prompts: SavedPrompt[];
  directCountMap?: ReadonlyMap<string, number>;
  folderFilter: FolderFilter;
  dropTargetFolderID: string | null;
  editingFolder: {
    kind?: InlineEditState["kind"];
    surface?: InlineEditState["surface"];
    id: string;
    name: string;
  } | null;
  deletingID?: string;
  onSelectFolder: (folderID: FolderFilter) => void;
  onBeginFolderDrag: (folder: Folder, event: PointerEvent<HTMLElement>) => void;
  onCreateSubfolder: (parentID: string) => void;
  onStartRename: (folder: Folder) => void;
  onCommitRename: (nextName: string, folder: Folder) => void;
  onCancelRename: () => void;
  onMoveFolder: (folder: Folder) => void;
  onDeleteFolder: (folder: Folder) => void;
};

type TreeSharedProps = Pick<
  LibraryTreeSidebarProps,
  | "folderFilter"
  | "dropTargetFolderID"
  | "editingFolder"
  | "deletingID"
  | "onSelectFolder"
  | "onBeginFolderDrag"
  | "onCreateSubfolder"
  | "onStartRename"
  | "onCommitRename"
  | "onCancelRename"
  | "onMoveFolder"
  | "onDeleteFolder"
> & {
  directCountMap: ReadonlyMap<string, number>;
  childrenMap: Map<string, Folder[]>;
  expanded: Set<string>;
  onToggleExpand: (folderID: string) => void;
  onExpandFolder: (folderID: string) => void;
};

function LibraryTreeRow({
  folder,
  depth,
  shared,
}: {
  folder: Folder;
  depth: number;
  shared: TreeSharedProps;
}): ReactElement {
  const { messages } = useLocale();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { editingFolder } = shared;
  const renaming =
    editingFolder !== null &&
    (editingFolder.kind === undefined || editingFolder.kind === "folder") &&
    (editingFolder.surface === undefined || editingFolder.surface === "tree") &&
    editingFolder.id === folder.id;
  const inlineEditActiveRef = useRef(renaming);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusReturn = useMenuFocusReturn({
    menuKey: menuAnchor,
    returnFocus: returnFocusRef.current,
    blockReturn: () => inlineEditActiveRef.current,
  });

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const childFolders = shared.childrenMap.get(folder.id) ?? [];
  const hasChildren = childFolders.length > 0;
  const isExpanded = hasChildren && shared.expanded.has(folder.id);
  const isActive = shared.folderFilter === folder.id;
  const count = shared.directCountMap.get(folder.id) ?? 0;

  const handleOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      setConfirmDelete(false);
      setMenuAnchor(null);
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    focusReturn.reset();
    returnFocusRef.current = event.currentTarget;
    setMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || shouldPreserveNativeContextMenuForKeyboard(event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    focusReturn.reset();
    returnFocusRef.current = event.currentTarget;
    setMenuAnchor(menuRectAnchor(event.currentTarget.getBoundingClientRect()));
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const prepareTrigger = (): void => {
    focusReturn.reset();
    returnFocusRef.current = null;
    setMenuAnchor(null);
  };

  return (
    <>
      <div
        className="group flex h-[30px] min-h-[30px] min-w-0 items-center gap-0.5 rounded-xs pr-1 transition-colors duration-150 ease-optical"
        style={{ paddingLeft: `${8 + Math.min(depth, 5) * 14}px` }}
        data-drop-folder-id={folder.id}
        data-drop-active={shared.dropTargetFolderID === folder.id ? "true" : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            className="grid h-[22px] w-4 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-colors hover:bg-interactive-hover hover:text-ink-primary"
            aria-label={
              isExpanded
                ? messages.libraryFolderCollapseAriaLabel(folder.name)
                : messages.libraryFolderExpandAriaLabel(folder.name)
            }
            aria-expanded={isExpanded}
            onClick={(event) => {
              event.stopPropagation();
              shared.onToggleExpand(folder.id);
            }}
          >
            {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        ) : (
          <span
            className="grid h-[22px] w-4 flex-none place-items-center rounded-xs text-ink-muted"
            aria-hidden="true"
          />
        )}
        {renaming ? (
          <InlineNameInput
            className="h-[26px] min-w-0 flex-1 bg-input-hover font-normal"
            initialValue={folder.name}
            testID={`library-folder-rename-${folder.id}`}
            ariaLabel={messages.libraryRenameFolderAriaLabel(folder.name)}
            onCommit={(nextName) => shared.onCommitRename(nextName, folder)}
            onCancel={shared.onCancelRename}
          />
        ) : (
          <button
            type="button"
            data-library-tree-item
            aria-current={isActive ? "location" : undefined}
            className={cn(
              "flex h-[30px] min-h-[30px] w-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-[7px] text-left text-xs transition-colors duration-150 ease-optical",
              isActive
                ? "bg-interactive-active font-semibold text-ink-primary"
                : "text-ink-secondary hover:bg-interactive-rest hover:text-ink-primary",
            )}
            data-testid={`library-folder-${folder.id}`}
            onClick={() => shared.onSelectFolder(folder.id)}
            onDoubleClick={() => {
              if (hasChildren) shared.onToggleExpand(folder.id);
            }}
            onPointerDown={(event) => shared.onBeginFolderDrag(folder, event)}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
          >
            <FolderIcon size={14} className="flex-none" />
            <span className="min-w-0 flex-1 truncate" title={folder.name}>
              {folder.name}
            </span>
            <span
              className={cn(
                "flex-none font-mono text-[11px] tabular-nums",
                isActive ? "text-ink-secondary" : "text-ink-muted",
              )}
            >
              {formatNumber(count)}
            </span>
          </button>
        )}
        <Menu open={menuOpen} onOpenChange={handleOpenChange}>
          <MenuTrigger
            type="button"
            className={cn(
              "grid size-[22px] flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-all duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary aria-expanded:bg-interactive-hover aria-expanded:text-ink-primary aria-expanded:opacity-100",
              isActive
                ? "opacity-100"
                : "library-card-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
            )}
            aria-label={messages.libraryFolderActionsAriaLabel(folder.name)}
            data-testid={`library-folder-menu-${folder.id}`}
            onPointerDown={prepareTrigger}
            onClick={(event) => {
              event.stopPropagation();
              prepareTrigger();
            }}
          >
            <Ellipsis size={14} />
          </MenuTrigger>
          <MenuContent
            open={menuOpen}
            anchor={menuAnchor ?? undefined}
            align={menuAnchor ? "start" : "end"}
            finalFocus={focusReturn.finalFocus}
            data-testid={`library-folder-tree-context-menu-${folder.id}`}
          >
            <MenuItem
              onClick={() => {
                focusReturn.handoff();
                shared.onExpandFolder(folder.id);
                shared.onCreateSubfolder(folder.id);
              }}
            >
              <FolderPlus size={14} />
              {messages.libraryActionNewSubfolder()}
            </MenuItem>
            <MenuItem
              onClick={() => {
                inlineEditActiveRef.current = true;
                focusReturn.handoff();
                shared.onStartRename(folder);
              }}
            >
              <Pencil size={14} />
              {messages.sharedActionRename()}
            </MenuItem>
            <MenuItem
              onClick={() => {
                focusReturn.handoff();
                shared.onMoveFolder(folder);
              }}
            >
              <FolderInput size={14} />
              {messages.libraryActionMoveTo()}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              danger
              confirming={confirmDelete}
              disabled={shared.deletingID === folder.id}
              closeOnClick={confirmDelete}
              onClick={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                shared.onDeleteFolder(folder);
              }}
            >
              <Trash2 size={14} />
              {confirmDelete
                ? messages.libraryConfirmDelete()
                : messages.libraryActionDeleteEmptyFolder()}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
      {isExpanded
        ? childFolders.map((child) => (
            <LibraryTreeRow key={child.id} folder={child} depth={depth + 1} shared={shared} />
          ))
        : null}
    </>
  );
}

export function LibraryTreeSidebar(props: LibraryTreeSidebarProps): ReactElement {
  const { messages, locale } = useLocale();
  const { scope, folders, items, prompts, folderFilter, dropTargetFolderID, onSelectFolder } =
    props;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const seenFolderIDsRef = useRef<Set<string>>(new Set());
  const prevFilterRef = useRef<FolderFilter | null>(null);
  const childrenMap = useMemo(() => buildFolderChildrenMap(folders), [folders, locale]);
  const fallbackDirectCountMap = useMemo(
    () => (props.directCountMap ? null : buildDirectFolderCountMap(items, prompts)),
    [items, prompts, props.directCountMap],
  );
  const directCountMap = props.directCountMap ?? fallbackDirectCountMap!;

  useEffect(() => {
    const toExpand: string[] = [];

    if (prevFilterRef.current !== folderFilter) {
      prevFilterRef.current = folderFilter;
      if (folderFilter && folderFilter !== "all") {
        toExpand.push(folderFilter, ...collectAncestorFolderIDs(folders, folderFilter));
      }
    }

    const seen = seenFolderIDsRef.current;
    const nextSeen = new Set<string>();
    for (const folder of folders) {
      nextSeen.add(folder.id);
      if (!seen.has(folder.id) && folder.parent_id) {
        toExpand.push(folder.parent_id, ...collectAncestorFolderIDs(folders, folder.id));
      }
    }
    seenFolderIDsRef.current = nextSeen;

    if (toExpand.length === 0) return;
    setExpanded((prev) => {
      if (toExpand.every((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of toExpand) next.add(id);
      return next;
    });
  }, [folderFilter, folders]);

  const onToggleExpand = (folderID: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(folderID)) next.delete(folderID);
      else next.add(folderID);
      return next;
    });
  };

  const onExpandFolder = (folderID: string) => {
    setExpanded((prev) => {
      if (prev.has(folderID)) return prev;
      const next = new Set(prev);
      next.add(folderID);
      return next;
    });
  };

  const shared: TreeSharedProps = {
    ...props,
    directCountMap,
    childrenMap,
    expanded,
    onToggleExpand,
    onExpandFolder,
  };

  const allActive = folderFilter === "all";
  const rootActive = folderFilter === "";
  const treeItemClass = (active: boolean) =>
    cn(
      "flex h-[30px] min-h-[30px] w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-[7px] text-left text-xs transition-colors duration-150 ease-optical",
      active
        ? "bg-interactive-active font-semibold text-ink-primary"
        : "text-ink-secondary hover:bg-interactive-rest hover:text-ink-primary",
    );

  return (
    <Surface
      as="aside"
      variant="sunken"
      rim="none"
      radius="md"
      className="flex w-36 flex-none flex-col gap-[3px] overflow-hidden bg-input p-2 md:w-[200px]"
      aria-label={
        scope === "global-library"
          ? messages.libraryTreeGlobalAriaLabel()
          : messages.libraryTreeProjectAriaLabel()
      }
    >
      <div className="library-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        <button
          type="button"
          data-library-tree-item
          aria-current={allActive ? "location" : undefined}
          className={treeItemClass(allActive)}
          data-testid="library-folder-all"
          onClick={() => onSelectFolder("all")}
        >
          <Library size={14} className="flex-none" />
          <span className="min-w-0 flex-1 truncate" title={messages.libraryAllItems()}>
            {messages.libraryAllItems()}
          </span>
          <span
            className={cn(
              "flex-none font-mono text-[11px] tabular-nums",
              allActive ? "text-ink-secondary" : "text-ink-muted",
            )}
          >
            {formatNumber(items.length + prompts.length)}
          </span>
        </button>
        <button
          type="button"
          data-library-tree-item
          aria-current={rootActive ? "location" : undefined}
          className={treeItemClass(rootActive)}
          data-testid="library-folder-root"
          data-drop-folder-id=""
          data-drop-active={dropTargetFolderID === "" ? "true" : undefined}
          onClick={() => onSelectFolder("")}
        >
          <FolderOpen size={14} className="flex-none" />
          <span className="min-w-0 flex-1 truncate" title={messages.libraryRootFolder()}>
            {messages.libraryRootFolder()}
          </span>
          <span
            className={cn(
              "flex-none font-mono text-[11px] tabular-nums",
              rootActive ? "text-ink-secondary" : "text-ink-muted",
            )}
          >
            {formatNumber(directCountMap.get("") ?? 0)}
          </span>
        </button>
        {(childrenMap.get("") ?? []).map((folder) => (
          <LibraryTreeRow key={folder.id} folder={folder} depth={0} shared={shared} />
        ))}
      </div>
    </Surface>
  );
}

export interface FolderMoveDialogProps {
  open: boolean;
  title: string;
  targetName: string;
  folders: Folder[];
  excludedFolderIDs?: Set<string>;
  currentFolderID: string;
  busy?: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: (folderID: string) => Promise<void>;
}

export function FolderMoveDialog({
  open,
  title,
  targetName,
  folders,
  excludedFolderIDs,
  currentFolderID,
  busy = false,
  error = "",
  onOpenChange,
  onConfirm,
}: FolderMoveDialogProps): ReactElement {
  const { messages } = useLocale();
  const [selectedFolderID, setSelectedFolderID] = useState(currentFolderID);
  const listboxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedFolderID(currentFolderID);
  }, [currentFolderID, open]);

  const options = useMemo(
    () =>
      flattenFolders(
        excludedFolderIDs ? folders.filter((folder) => !excludedFolderIDs.has(folder.id)) : folders,
      ),
    [excludedFolderIDs, folders],
  );

  const optionIDs = useMemo(() => ["", ...options.map((entry) => entry.folder.id)], [options]);

  const selectAndFocusIndex = (index: number) => {
    const clamped = Math.max(0, Math.min(optionIDs.length - 1, index));
    const nextID = optionIDs[clamped];
    if (nextID === undefined) return;
    setSelectedFolderID(nextID);
    const buttons = listboxRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    buttons?.[clamped]?.focus();
  };

  const handleListboxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (busy) return;
    const currentIndex = Math.max(0, optionIDs.indexOf(selectedFolderID));
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        selectAndFocusIndex(currentIndex + 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        selectAndFocusIndex(currentIndex - 1);
        return;
      case "Home":
        event.preventDefault();
        selectAndFocusIndex(0);
        return;
      case "End":
        event.preventDefault();
        selectAndFocusIndex(optionIDs.length - 1);
        return;
      case "Enter":
        if (selectedFolderID !== currentFolderID) {
          event.preventDefault();
          event.stopPropagation();
          void onConfirm(selectedFolderID);
        }
        return;
      default:
        return;
    }
  };

  const handleOptionDoubleClick = (targetFolderID: string) => {
    if (busy || targetFolderID === currentFolderID) return;
    void onConfirm(targetFolderID);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="flex max-h-[min(720px,calc(100vh-48px))]! w-[min(440px,100%)]! flex-col gap-[13px] overflow-y-auto! rounded-xl! p-[18px]!"
        data-testid="library-move-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (busy) return;
            onOpenChange(false);
          }
        }}
      >
        <header className="flex items-start justify-between gap-3.5">
          <div>
            <DialogTitle className="m-0 text-[15px] font-semibold">{title}</DialogTitle>
            <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
              {messages.libraryMoveDialogDescription(targetName)}
            </DialogDescription>
          </div>
          <Button
            variant="icon"
            size="sm"
            className="h-[30px]! w-[30px]! flex-none bg-interactive-rest text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
            aria-label={messages.libraryMoveDialogCloseAriaLabel()}
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={16} />
          </Button>
        </header>
        <div
          ref={listboxRef}
          className="library-scroll flex max-h-[260px] flex-col gap-0.5 overflow-y-auto rounded-sm border border-border-subtle bg-input p-[5px]"
          role="listbox"
          aria-label={messages.libraryMoveTargetListAriaLabel()}
          onKeyDown={handleListboxKeyDown}
        >
          <button
            type="button"
            role="option"
            aria-selected={selectedFolderID === ""}
            disabled={busy}
            className={cn(
              "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-xs border-0 px-3 py-1.5 text-left text-xs transition-colors duration-150 ease-optical disabled:cursor-not-allowed disabled:opacity-55",
              selectedFolderID === ""
                ? "bg-interactive-active font-semibold text-ink-primary"
                : "bg-transparent text-ink-secondary hover:bg-interactive-rest hover:text-ink-primary",
            )}
            data-testid="library-move-option-root"
            onClick={() => setSelectedFolderID("")}
            onDoubleClick={() => handleOptionDoubleClick("")}
          >
            <FolderIcon size={14} />
            <span className="min-w-0 flex-1 truncate" title={messages.libraryRootFolder()}>
              {messages.libraryRootFolder()}
            </span>
            {currentFolderID === "" ? (
              <small className="flex-none text-[11px] text-ink-muted">
                {messages.libraryMoveCurrentBadge()}
              </small>
            ) : null}
          </button>
          {options.map(({ folder, depth }) => (
            <button
              key={folder.id}
              type="button"
              role="option"
              aria-selected={selectedFolderID === folder.id}
              disabled={busy}
              className={cn(
                "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-xs border-0 px-3 py-1.5 text-left text-xs transition-colors duration-150 ease-optical disabled:cursor-not-allowed disabled:opacity-55",
                selectedFolderID === folder.id
                  ? "bg-interactive-active font-semibold text-ink-primary"
                  : "bg-transparent text-ink-secondary hover:bg-interactive-rest hover:text-ink-primary",
              )}
              data-testid={`library-move-option-${folder.id}`}
              style={{ paddingLeft: `${12 + Math.min(depth, 5) * 16}px` }}
              onClick={() => setSelectedFolderID(folder.id)}
              onDoubleClick={() => handleOptionDoubleClick(folder.id)}
            >
              <FolderIcon size={14} />
              <span className="min-w-0 flex-1 truncate" title={folder.name}>
                {folder.name}
              </span>
              {currentFolderID === folder.id ? (
                <small className="flex-none text-[11px] text-ink-muted">
                  {messages.libraryMoveCurrentBadge()}
                </small>
              ) : null}
            </button>
          ))}
        </div>
        {error ? (
          <p
            className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-0.5">
          <Button variant="secondary" size="md" disabled={busy} onClick={() => onOpenChange(false)}>
            {messages.sharedActionCancel()}
          </Button>
          <Button
            variant="primary"
            size="md"
            data-testid="library-move-confirm"
            disabled={busy || selectedFolderID === currentFolderID}
            onClick={() => void onConfirm(selectedFolderID)}
          >
            {busy ? <LoaderCircle className="spin" size={14} /> : null}
            {messages.libraryMoveConfirm()}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface ScopeSwitchProps {
  prefix: string;
  scope: SaveLibraryScope;
  onChange: (scope: SaveLibraryScope) => void;
  disabled?: boolean;
}

export function ScopeSwitch({
  prefix,
  scope,
  onChange,
  disabled = false,
}: ScopeSwitchProps): ReactElement {
  const { messages } = useLocale();
  const scopeButtonClass = (active: boolean) =>
    cn(
      "h-7 flex-none cursor-pointer rounded-xs border-0 px-3 text-xs whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45",
      active
        ? "bg-interactive-active font-semibold text-ink-primary"
        : "bg-transparent text-ink-muted hover:text-ink-primary",
    );

  return (
    <div
      className="flex w-fit max-w-full flex-wrap gap-[3px] rounded-sm bg-input p-[3px]"
      role="group"
      aria-label={messages.librarySaveScopeAriaLabel()}
    >
      <button
        type="button"
        className={scopeButtonClass(scope === "project")}
        aria-pressed={scope === "project"}
        data-testid={`${prefix}-scope-project`}
        disabled={disabled}
        onClick={() => onChange("project")}
      >
        {messages.libraryScopeProject()}
      </button>
      <button
        type="button"
        className={scopeButtonClass(scope === "global")}
        aria-pressed={scope === "global"}
        data-testid={`${prefix}-scope-global`}
        disabled={disabled}
        onClick={() => onChange("global")}
      >
        {messages.libraryScopeGlobal()}
      </button>
    </div>
  );
}

export interface FolderSelectProps {
  testID: string;
  folders: Folder[];
  value: string;
  onChange: (folderID: string) => void;
  onCreateFolder?: (name: string) => Promise<void>;
  label?: string;
  disabled?: boolean;
  resetKey?: string;
}

export function FolderSelect({
  testID,
  folders,
  value,
  onChange,
  onCreateFolder,
  label,
  disabled = false,
  resetKey = "",
}: FolderSelectProps): ReactElement {
  const { messages, locale } = useLocale();
  const resolvedLabel = label ?? messages.libraryFieldFolder();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState<LibraryErrorState>(null);
  const createSessionRef = useRef(0);
  const composingRef = useRef(false);

  useEffect(() => {
    createSessionRef.current += 1;
    setCreating(false);
    setNewName("");
    setCreatingBusy(false);
    setCreateError(null);
  }, [resetKey]);

  const options = useMemo(() => flattenFolders(folders), [folders, locale]);
  const { labelMap, selectItems } = useMemo(() => {
    const byID = new Map(folders.map((folder) => [folder.id, folder]));
    const pathCache = new Map<string, string>();
    const resolvePath = (folderID: string): string => {
      const cached = pathCache.get(folderID);
      if (cached !== undefined) return cached;
      const chain: string[] = [];
      const visited = new Set<string>();
      let cursor = byID.get(folderID);
      while (cursor && !visited.has(cursor.id)) {
        const parentCached = pathCache.get(cursor.id);
        if (parentCached !== undefined) {
          chain.unshift(parentCached);
          break;
        }
        visited.add(cursor.id);
        chain.unshift(cursor.name);
        cursor = cursor.parent_id ? byID.get(cursor.parent_id) : undefined;
      }
      const path = chain.length > 0 ? chain.join(" / ") : messages.libraryRootFolder();
      pathCache.set(folderID, path);
      return path;
    };

    const rootLabel = messages.libraryRootFolder();
    const nextLabelMap = new Map<string, string>([[ROOT_FOLDER_VALUE, rootLabel]]);
    const nextSelectItems: { value: string; label: string }[] = [
      { value: ROOT_FOLDER_VALUE, label: rootLabel },
    ];
    for (const { folder } of options) {
      const path = resolvePath(folder.id);
      nextLabelMap.set(folder.id, path);
      nextSelectItems.push({ value: folder.id, label: path });
    }
    return { labelMap: nextLabelMap, selectItems: nextSelectItems };
  }, [folders, messages, options]);

  const commitInlineFolder = async () => {
    const trimmed = newName.trim();
    if (disabled || !trimmed || !onCreateFolder || creatingBusy) return;
    const session = createSessionRef.current;
    setCreatingBusy(true);
    setCreateError(null);
    try {
      await onCreateFolder(trimmed);
      if (session !== createSessionRef.current) return;
      setNewName("");
      setCreating(false);
    } catch (cause) {
      if (session === createSessionRef.current) {
        setCreateError({ kind: "cause", cause });
      }
    } finally {
      if (session === createSessionRef.current) {
        setCreatingBusy(false);
      }
    }
  };

  const createErrorText = libraryErrorText(createError);

  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-ink-secondary">{resolvedLabel}</span>
        {onCreateFolder && !creating ? (
          <Chip
            interactive
            size="sm"
            variant="status"
            className="flex-none gap-[5px] border border-border-subtle bg-interactive-subtle px-[9px] text-[11px] font-semibold text-ink-secondary ring-0 hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary"
            data-testid={`${testID}-create-toggle`}
            disabled={disabled}
            onClick={() => {
              setCreateError(null);
              setNewName("");
              setCreating(true);
            }}
          >
            <FolderPlus size={12} />
            <span>{messages.libraryActionNewFolder()}</span>
          </Chip>
        ) : null}
      </div>
      <Select
        items={selectItems}
        value={value || ROOT_FOLDER_VALUE}
        disabled={disabled}
        onValueChange={(nextValue) => {
          if (typeof nextValue === "string") {
            onChange(nextValue === ROOT_FOLDER_VALUE ? "" : nextValue);
          }
        }}
      >
        <SelectTrigger
          type="button"
          className="w-full! rounded-sm! px-[11px]!"
          data-testid={testID}
        >
          <SelectValue>
            {(current) =>
              labelMap.get(String(current ?? ROOT_FOLDER_VALUE)) ?? messages.libraryRootFolder()
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ROOT_FOLDER_VALUE} data-testid={`${testID}-option-root`}>
            {messages.libraryRootFolder()}
          </SelectItem>
          {options.map(({ folder, depth }) => (
            <SelectItem
              key={folder.id}
              value={folder.id}
              data-testid={`${testID}-option-${folder.id}`}
            >
              {depth > 0 ? `${"· ".repeat(depth)}${folder.name}` : folder.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {creating ? (
        <div className="flex items-center gap-1.5">
          <InputWell
            autoFocus
            radius="sm"
            size="sm"
            className="min-w-0 flex-1 border-border-strong text-xs"
            data-testid={`${testID}-create-input`}
            disabled={disabled || creatingBusy}
            placeholder={
              value
                ? messages.libraryNewFolderInParentPlaceholder(labelMap.get(value) ?? "")
                : messages.libraryNewFolderInRootPlaceholder()
            }
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              if (isImeComposingKeyEvent(event.nativeEvent, null) || composingRef.current) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (creatingBusy) return;
                setCreating(false);
                setCreateError(null);
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                void commitInlineFolder();
              }
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            className="h-8! w-8! flex-none rounded-xs! border border-border-subtle bg-interactive-rest! p-0! text-ink-secondary! ring-0! shadow-none! hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
            aria-label={messages.libraryConfirmNewFolderAriaLabel()}
            data-testid={`${testID}-create-submit`}
            disabled={disabled || creatingBusy || !newName.trim()}
            onClick={() => void commitInlineFolder()}
          >
            {creatingBusy ? <LoaderCircle className="spin" size={12} /> : <Check size={12} />}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="h-8! w-8! flex-none rounded-xs! border border-border-subtle bg-interactive-rest! p-0! text-ink-secondary! ring-0! shadow-none! hover:not-disabled:border-border-strong hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
            aria-label={messages.libraryCancelNewFolderAriaLabel()}
            disabled={disabled || creatingBusy}
            onClick={() => {
              setCreating(false);
              setCreateError(null);
            }}
          >
            <XIcon size={12} />
          </Button>
        </div>
      ) : null}
      {createErrorText ? (
        <p
          className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
          role="alert"
        >
          {createErrorText}
        </p>
      ) : null}
    </div>
  );
}

export function formatSaveDestination(
  scope: SaveLibraryScope,
  folders: Folder[],
  folderID: string,
): string {
  const messages = activeMessages();
  const scopeLabel =
    scope === "global" ? messages.libraryScopeGlobal() : messages.libraryScopeProject();
  const folderLabel = folderID
    ? folderBreadcrumbPath(folders, folderID)
    : messages.libraryRootFolder();
  return messages.librarySaveDestination(scopeLabel, folderLabel);
}
