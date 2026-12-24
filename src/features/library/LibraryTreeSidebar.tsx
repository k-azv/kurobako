import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Surface } from "@/components/ui/surface";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { TooltipHint } from "@/components/ui/tooltip";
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
import type { AssetItem, DesignSheet, Folder, SavedPrompt } from "@/api/client";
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
  designSheets?: DesignSheet[];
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

function TreeItemTooltipButton({
  icon,
  label,
  count,
  countClassName,
  onPointerEnter,
  onFocus,
  ...props
}: Omit<ComponentPropsWithoutRef<"button">, "children"> & {
  icon: ReactNode;
  label: string;
  count: number;
  countClassName: string;
}): ReactElement {
  const labelRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);

  const checkTruncation = useCallback(() => {
    const el = labelRef.current;
    if (el) setTruncated(el.scrollWidth > el.clientWidth + 1);
  }, []);

  useLayoutEffect(() => {
    const el = labelRef.current;
    checkTruncation();
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(checkTruncation);
    observer.observe(el);
    return () => observer.disconnect();
  }, [checkTruncation, label]);

  return (
    <TooltipHint label={label} side="right" disabled={!truncated}>
      <button
        {...props}
        type="button"
        data-library-tree-item
        onPointerEnter={(event) => {
          checkTruncation();
          onPointerEnter?.(event);
        }}
        onFocus={(event) => {
          checkTruncation();
          onFocus?.(event);
        }}
      >
        {icon}
        <span ref={labelRef} className="min-w-0 flex-1 truncate">
          {label}
        </span>
        <span className={countClassName}>{formatNumber(count)}</span>
      </button>
    </TooltipHint>
  );
}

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
        style={{ paddingLeft: `${6 + Math.min(depth, 5) * 10}px` }}
        data-drop-folder-id={folder.id}
        data-drop-active={shared.dropTargetFolderID === folder.id ? "true" : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            className="grid h-[22px] w-3.5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-colors duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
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
            className="grid h-[22px] w-3.5 flex-none place-items-center rounded-xs text-ink-muted"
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
          <TreeItemTooltipButton
            aria-current={isActive ? "location" : undefined}
            className={cn(
              "flex h-[30px] min-h-[30px] w-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-1.5 text-left text-xs transition-colors duration-150 ease-optical",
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
            icon={<FolderIcon size={14} className="flex-none" />}
            label={folder.name}
            count={count}
            countClassName={cn(
              "flex-none font-mono text-[11px] tabular-nums",
              isActive ? "text-ink-secondary" : "text-ink-muted",
            )}
          />
        )}
        <Menu open={menuOpen} onOpenChange={handleOpenChange}>
          <MenuTrigger
            type="button"
            className={cn(
              "grid size-[22px] flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-[background-color,color,opacity] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary aria-expanded:bg-interactive-hover aria-expanded:text-ink-primary aria-expanded:opacity-100",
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
  const {
    scope,
    folders,
    items,
    prompts,
    designSheets = [],
    folderFilter,
    dropTargetFolderID,
    onSelectFolder,
  } = props;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const seenFolderIDsRef = useRef<Set<string>>(new Set());
  const prevFilterRef = useRef<FolderFilter | null>(null);
  const childrenMap = useMemo(() => buildFolderChildrenMap(folders), [folders, locale]);
  const fallbackDirectCountMap = useMemo(
    () => (props.directCountMap ? null : buildDirectFolderCountMap(items, prompts, designSheets)),
    [designSheets, items, prompts, props.directCountMap],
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
      className="flex w-44 flex-none flex-col gap-[3px] overflow-hidden bg-input p-2 md:w-[224px]"
      aria-label={
        scope === "global-library"
          ? messages.libraryTreeGlobalAriaLabel()
          : messages.libraryTreeProjectAriaLabel()
      }
    >
      <div className="library-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        <TreeItemTooltipButton
          aria-current={allActive ? "location" : undefined}
          className={treeItemClass(allActive)}
          data-testid="library-folder-all"
          onClick={() => onSelectFolder("all")}
          icon={<Library size={14} className="flex-none" />}
          label={messages.libraryAllItems()}
          count={items.length + prompts.length + designSheets.length}
          countClassName={cn(
            "flex-none font-mono text-[11px] tabular-nums",
            allActive ? "text-ink-secondary" : "text-ink-muted",
          )}
        />
        <TreeItemTooltipButton
          aria-current={rootActive ? "location" : undefined}
          className={treeItemClass(rootActive)}
          data-testid="library-folder-root"
          data-drop-folder-id=""
          data-drop-active={dropTargetFolderID === "" ? "true" : undefined}
          onClick={() => onSelectFolder("")}
          icon={<FolderOpen size={14} className="flex-none" />}
          label={messages.libraryRootFolder()}
          count={directCountMap.get("") ?? 0}
          countClassName={cn(
            "flex-none font-mono text-[11px] tabular-nums",
            rootActive ? "text-ink-secondary" : "text-ink-muted",
          )}
        />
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
        size="compact"
        className="flex flex-col gap-3.5"
        data-testid="library-move-dialog"
        disableEscapeDismiss={busy}
        onEscapeDismiss={() => onOpenChange(false)}
      >
        <DialogHeader
          closeLabel={messages.libraryMoveDialogCloseAriaLabel()}
          closeDisabled={busy}
          onClose={() => onOpenChange(false)}
        >
          <DialogTitle className="m-0 text-[15px] font-semibold">{title}</DialogTitle>
          <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
            {messages.libraryMoveDialogDescription(targetName)}
          </DialogDescription>
        </DialogHeader>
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
  return (
    <Tabs
      value={scope}
      onValueChange={(value) => {
        if (!disabled && (value === "project" || value === "global")) {
          onChange(value);
        }
      }}
      className="gap-0"
    >
      <TabsList
        variant="segmented"
        className="w-fit max-w-full"
        aria-label={messages.librarySaveScopeAriaLabel()}
      >
        <TabsTab
          value="project"
          className="flex-none whitespace-nowrap"
          data-testid={`${prefix}-scope-project`}
          disabled={disabled}
        >
          {messages.libraryScopeProject()}
        </TabsTab>
        <TabsTab
          value="global"
          className="flex-none whitespace-nowrap"
          data-testid={`${prefix}-scope-global`}
          disabled={disabled}
        >
          {messages.libraryScopeGlobal()}
        </TabsTab>
      </TabsList>
    </Tabs>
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
          <Button
            variant="secondary"
            size="xs"
            className="flex-none gap-1 px-2 text-ink-secondary hover:not-disabled:text-ink-primary"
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
          </Button>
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
        <SelectTrigger type="button" className="w-full px-[11px]" data-testid={testID}>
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
            className="size-8 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary"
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
            className="size-8 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary"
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
