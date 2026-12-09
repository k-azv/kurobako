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
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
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
import { formatApiError, type AssetItem, type Folder, type SavedPrompt } from "@/api/client";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { InlineNameInput } from "./InlineNameInput";
import {
  buildDirectFolderCountMap,
  buildFolderChildrenMap,
  collectAncestorFolderIDs,
  flattenFolders,
  folderBreadcrumbPath,
  type FolderFilter,
  type InlineEditState,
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
        className="library-tree-row"
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        data-drop-folder-id={folder.id}
        data-drop-active={shared.dropTargetFolderID === folder.id ? "true" : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            className="library-tree-chevron"
            aria-label={isExpanded ? `收起 ${folder.name}` : `展开 ${folder.name}`}
            aria-expanded={isExpanded}
            onClick={(event) => {
              event.stopPropagation();
              shared.onToggleExpand(folder.id);
            }}
          >
            {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        ) : (
          <span className="library-tree-chevron" aria-hidden="true" />
        )}
        {renaming ? (
          <InlineNameInput
            className="library-tree-rename"
            initialValue={folder.name}
            testID={`library-folder-rename-${folder.id}`}
            ariaLabel={`重命名文件夹 ${folder.name}`}
            onCommit={(nextName) => shared.onCommitRename(nextName, folder)}
            onCancel={shared.onCancelRename}
          />
        ) : (
          <button
            type="button"
            className={`library-tree-item${shared.folderFilter === folder.id ? " is-active" : ""}`}
            data-testid={`library-folder-${folder.id}`}
            onClick={() => shared.onSelectFolder(folder.id)}
            onDoubleClick={() => {
              if (hasChildren) shared.onToggleExpand(folder.id);
            }}
            onPointerDown={(event) => shared.onBeginFolderDrag(folder, event)}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
          >
            <FolderIcon size={14} />
            <span>{folder.name}</span>
            <span className="library-tree-count">{count}</span>
          </button>
        )}
        <Menu open={menuOpen} onOpenChange={handleOpenChange}>
          <MenuTrigger
            type="button"
            className="library-tree-action"
            aria-label={`文件夹操作 ${folder.name}`}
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
              新建子文件夹
            </MenuItem>
            <MenuItem
              onClick={() => {
                inlineEditActiveRef.current = true;
                focusReturn.handoff();
                shared.onStartRename(folder);
              }}
            >
              <Pencil size={14} />
              重命名
            </MenuItem>
            <MenuItem
              onClick={() => {
                focusReturn.handoff();
                shared.onMoveFolder(folder);
              }}
            >
              <FolderInput size={14} />
              移动到…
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
              {confirmDelete ? "确认删除" : "删除空目录"}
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
  const { scope, folders, items, prompts, folderFilter, dropTargetFolderID, onSelectFolder } =
    props;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const seenFolderIDsRef = useRef<Set<string>>(new Set());
  const prevFilterRef = useRef<FolderFilter | null>(null);
  const childrenMap = useMemo(() => buildFolderChildrenMap(folders), [folders]);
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

  return (
    <aside
      className="library-tree"
      aria-label={scope === "global-library" ? "全局资源库文件树" : "项目资源库文件树"}
    >
      <div className="library-tree-scroll">
        <button
          type="button"
          className={`library-tree-item${folderFilter === "all" ? " is-active" : ""}`}
          data-testid="library-folder-all"
          onClick={() => onSelectFolder("all")}
        >
          <Library size={14} />
          <span>全部内容</span>
          <span className="library-tree-count">{items.length + prompts.length}</span>
        </button>
        <button
          type="button"
          className={`library-tree-item${folderFilter === "" ? " is-active" : ""}`}
          data-testid="library-folder-root"
          data-drop-folder-id=""
          data-drop-active={dropTargetFolderID === "" ? "true" : undefined}
          onClick={() => onSelectFolder("")}
        >
          <FolderOpen size={14} />
          <span>根目录</span>
          <span className="library-tree-count">{directCountMap.get("") ?? 0}</span>
        </button>
        {(childrenMap.get("") ?? []).map((folder) => (
          <LibraryTreeRow key={folder.id} folder={folder} depth={0} shared={shared} />
        ))}
      </div>
    </aside>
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
  const [selectedFolderID, setSelectedFolderID] = useState(currentFolderID);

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

  const handleOptionDoubleClick = (targetFolderID: string) => {
    if (busy || targetFolderID === currentFolderID) return;
    void onConfirm(targetFolderID);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog library-move-dialog"
        data-testid="library-move-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>为「{targetName}」选择目标位置</DialogDescription>
          </div>
          <button type="button" aria-label="关闭移动窗口" onClick={() => onOpenChange(false)}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="library-move-list" role="listbox" aria-label="目标文件夹">
          <button
            type="button"
            role="option"
            aria-selected={selectedFolderID === ""}
            className={`library-move-option${selectedFolderID === "" ? " is-selected" : ""}`}
            data-testid="library-move-option-root"
            onClick={() => setSelectedFolderID("")}
            onDoubleClick={() => handleOptionDoubleClick("")}
          >
            <FolderIcon size={14} />
            <span>根目录</span>
            {currentFolderID === "" ? <small>当前位置</small> : null}
          </button>
          {options.map(({ folder, depth }) => (
            <button
              key={folder.id}
              type="button"
              role="option"
              aria-selected={selectedFolderID === folder.id}
              className={`library-move-option${
                selectedFolderID === folder.id ? " is-selected" : ""
              }`}
              data-testid={`library-move-option-${folder.id}`}
              style={{ paddingLeft: `${12 + depth * 16}px` }}
              onClick={() => setSelectedFolderID(folder.id)}
              onDoubleClick={() => handleOptionDoubleClick(folder.id)}
            >
              <FolderIcon size={14} />
              <span>{folder.name}</span>
              {currentFolderID === folder.id ? <small>当前位置</small> : null}
            </button>
          ))}
        </div>
        {error ? (
          <p className="library-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="library-form-actions">
          <button type="button" onClick={() => onOpenChange(false)}>
            取消
          </button>
          <button
            className="is-primary"
            type="button"
            data-testid="library-move-confirm"
            disabled={busy || selectedFolderID === currentFolderID}
            onClick={() => void onConfirm(selectedFolderID)}
          >
            {busy ? <LoaderCircle className="spin" size={14} /> : null}
            确认移动
          </button>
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
  return (
    <div className="library-scope-switch" aria-label="保存范围">
      <button
        type="button"
        aria-pressed={scope === "project"}
        data-testid={`${prefix}-scope-project`}
        disabled={disabled}
        onClick={() => onChange("project")}
      >
        项目资源库
      </button>
      <button
        type="button"
        aria-pressed={scope === "global"}
        data-testid={`${prefix}-scope-global`}
        disabled={disabled}
        onClick={() => onChange("global")}
      >
        全局资源库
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
  label = "文件夹",
  disabled = false,
  resetKey = "",
}: FolderSelectProps): ReactElement {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const createSessionRef = useRef(0);

  useEffect(() => {
    createSessionRef.current += 1;
    setCreating(false);
    setNewName("");
    setCreatingBusy(false);
    setCreateError("");
  }, [resetKey]);

  const options = useMemo(() => flattenFolders(folders), [folders]);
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
      const path = chain.length > 0 ? chain.join(" / ") : "根目录";
      pathCache.set(folderID, path);
      return path;
    };

    const nextLabelMap = new Map<string, string>([[ROOT_FOLDER_VALUE, "根目录"]]);
    const nextSelectItems: { value: string; label: string }[] = [
      { value: ROOT_FOLDER_VALUE, label: "根目录" },
    ];
    for (const { folder } of options) {
      const path = resolvePath(folder.id);
      nextLabelMap.set(folder.id, path);
      nextSelectItems.push({ value: folder.id, label: path });
    }
    return { labelMap: nextLabelMap, selectItems: nextSelectItems };
  }, [folders, options]);

  const commitInlineFolder = async () => {
    const trimmed = newName.trim();
    if (disabled || !trimmed || !onCreateFolder || creatingBusy) return;
    const session = createSessionRef.current;
    setCreatingBusy(true);
    setCreateError("");
    try {
      await onCreateFolder(trimmed);
      if (session !== createSessionRef.current) return;
      setNewName("");
      setCreating(false);
    } catch (cause) {
      if (session === createSessionRef.current) {
        setCreateError(formatApiError(cause, "library"));
      }
    } finally {
      if (session === createSessionRef.current) {
        setCreatingBusy(false);
      }
    }
  };

  return (
    <div className="library-form-field">
      <div className="library-folder-field-head">
        <span>{label}</span>
        {onCreateFolder && !creating ? (
          <button
            type="button"
            className="library-inline-create-trigger"
            data-testid={`${testID}-create-toggle`}
            disabled={disabled}
            onClick={() => {
              setCreateError("");
              setNewName("");
              setCreating(true);
            }}
          >
            <FolderPlus size={12} />
            <span>新建文件夹</span>
          </button>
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
        <SelectTrigger type="button" className="library-folder-select-trigger" data-testid={testID}>
          <SelectValue>
            {(current) => labelMap.get(String(current ?? ROOT_FOLDER_VALUE)) ?? "根目录"}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ROOT_FOLDER_VALUE} data-testid={`${testID}-option-root`}>
            根目录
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
        <div className="library-inline-folder-create">
          <input
            autoFocus
            data-testid={`${testID}-create-input`}
            disabled={disabled || creatingBusy}
            placeholder={
              value ? `在「${labelMap.get(value) ?? ""}」中新建文件夹` : "在根目录新建文件夹"
            }
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setCreating(false);
                setCreateError("");
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                void commitInlineFolder();
              }
            }}
          />
          <button
            type="button"
            aria-label="确认新建文件夹"
            data-testid={`${testID}-create-submit`}
            disabled={disabled || creatingBusy || !newName.trim()}
            onClick={() => void commitInlineFolder()}
          >
            {creatingBusy ? <LoaderCircle className="spin" size={12} /> : <Check size={12} />}
          </button>
          <button
            type="button"
            aria-label="取消新建文件夹"
            onClick={() => {
              setCreating(false);
              setCreateError("");
            }}
          >
            <XIcon size={12} />
          </button>
        </div>
      ) : null}
      {createError ? (
        <p className="library-form-error" role="alert">
          {createError}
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
  const scopeLabel = scope === "global" ? "全局资源库" : "项目资源库";
  const folderLabel = folderID ? folderBreadcrumbPath(folders, folderID) : "根目录";
  return `${scopeLabel} · ${folderLabel}`;
}
