import type { MenuFocusReturn } from "@/components/ui/menu";
import type { Dispatch, RefObject, SetStateAction } from "react";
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
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Library,
  Pencil,
  Trash2,
} from "@/components/ui/icons";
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
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import type { AssetItem, Folder, SavedPrompt } from "@/mygo";
import { InlineNameInput } from "./InlineNameInput";
import type { FolderFilter, InlineEditState, LibraryScope } from "./libraryTypes";
import { buildFolderChildrenMap, collectAncestorFolderIDs, directFolderCount } from "./libraryTree";

export type LibraryTreeSidebarProps = {
  scope: LibraryScope;
  folders: Folder[];
  items: AssetItem[];
  prompts: SavedPrompt[];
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
  | "items"
  | "prompts"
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
  const count = directFolderCount(folder.id, shared.items, shared.prompts);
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
        {renderLibraryFolderControl({
          renaming,
          folder,
          shared,
          hasChildren,
          handleContextMenu,
          handleKeyDown,
          count,
        })}
        {renderTreeRowMenu({
          menuOpen,
          handleOpenChange,
          folder,
          prepareTrigger,
          menuAnchor,
          focusReturn,
          shared,
          inlineEditActiveRef,
          confirmDelete,
          setConfirmDelete,
        })}
      </div>
      {isExpanded
        ? childFolders.map((child) => (
            <LibraryTreeRow key={child.id} folder={child} depth={depth + 1} shared={shared} />
          ))
        : null}
    </>
  );
}

/** 左侧可折叠资源库文件夹树，支持拖拽放置、右键菜单与内联重命名 */
export function LibraryTreeSidebar(props: LibraryTreeSidebarProps): ReactElement {
  const { scope, folders, items, prompts, folderFilter, dropTargetFolderID, onSelectFolder } =
    props;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const seenFolderIDsRef = useRef<Set<string>>(new Set());
  const prevFilterRef = useRef<FolderFilter | null>(null);
  const childrenMap = useMemo(() => buildFolderChildrenMap(folders), [folders]);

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
          <span className="library-tree-count">{directFolderCount("", items, prompts)}</span>
        </button>
        {(childrenMap.get("") ?? []).map((folder) => (
          <LibraryTreeRow key={folder.id} folder={folder} depth={0} shared={shared} />
        ))}
      </div>
    </aside>
  );
}

interface RenderTreeRowMenuProps {
  menuOpen: boolean;
  handleOpenChange: (open: boolean) => void;
  folder: Folder;
  prepareTrigger: () => void;
  menuAnchor: MenuAnchor | null;
  focusReturn: MenuFocusReturn;
  shared: TreeSharedProps;
  inlineEditActiveRef: RefObject<boolean>;
  confirmDelete: boolean;
  setConfirmDelete: Dispatch<SetStateAction<boolean>>;
}

function renderTreeRowMenu({
  menuOpen,
  handleOpenChange,
  folder,
  prepareTrigger,
  menuAnchor,
  focusReturn,
  shared,
  inlineEditActiveRef,
  confirmDelete,
  setConfirmDelete,
}: RenderTreeRowMenuProps) {
  return (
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
  );
}

interface RenderLibraryFolderControlProps {
  renaming: boolean;
  folder: Folder;
  shared: TreeSharedProps;
  hasChildren: boolean;
  handleContextMenu: (event: MouseEvent<HTMLElement>) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  count: number;
}

function renderLibraryFolderControl({
  renaming,
  folder,
  shared,
  hasChildren,
  handleContextMenu,
  handleKeyDown,
  count,
}: RenderLibraryFolderControlProps) {
  return renaming ? (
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
  );
}
