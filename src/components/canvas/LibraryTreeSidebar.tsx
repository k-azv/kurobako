import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { ChevronDown, ChevronRight, Ellipsis, Folder as FolderIcon, FolderInput, FolderOpen, FolderPlus, Library, Pencil, Trash2 } from "../ui/icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { AssetItem, Folder, SavedPrompt } from "../../mygo";
import { InlineNameInput, directFolderCount, type FolderFilter, type InlineEditState, type LibraryScope } from "./LibraryParts";

export type LibraryTreeSidebarProps = {
  scope: LibraryScope;
  folders: Folder[];
  items: AssetItem[];
  prompts: SavedPrompt[];
  folderFilter: FolderFilter;
  dropTargetFolderID: string | null;
  editingFolder: { kind?: InlineEditState["kind"]; surface?: InlineEditState["surface"]; id: string; name: string } | null;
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

type MenuPoint = { left: number; top: number };

type TreeSharedProps = Pick<
  LibraryTreeSidebarProps,
  | "items" | "prompts" | "folderFilter" | "dropTargetFolderID" | "editingFolder" | "deletingID"
  | "onSelectFolder" | "onBeginFolderDrag" | "onCreateSubfolder" | "onStartRename"
  | "onCommitRename" | "onCancelRename" | "onMoveFolder" | "onDeleteFolder"
> & {
  childrenMap: Map<string, Folder[]>;
  expanded: Set<string>;
  onToggleExpand: (folderID: string) => void;
  onExpandFolder: (folderID: string) => void;
};

function buildChildrenMap(folders: Folder[]) {
  const children = new Map<string, Folder[]>();
  const ids = new Set(folders.map((folder) => folder.id));
  for (const folder of folders) {
    const parentID = ids.has(folder.parent_id ?? "") ? (folder.parent_id ?? "") : "";
    const siblings = children.get(parentID) ?? [];
    siblings.push(folder);
    children.set(parentID, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  }
  return children;
}

function collectAncestorIDs(folders: Folder[], folderID: FolderFilter) {
  if (!folderID || folderID === "all") return [];
  const byID = new Map(folders.map((folder) => [folder.id, folder]));
  const ancestors: string[] = [];
  const visited = new Set<string>();
  let current = byID.get(folderID)?.parent_id ?? "";
  while (current && byID.has(current) && !visited.has(current)) {
    visited.add(current);
    ancestors.push(current);
    current = byID.get(current)?.parent_id ?? "";
  }
  return ancestors;
}

function LibraryTreeRow({ folder, depth, shared }: { folder: Folder; depth: number; shared: TreeSharedProps }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<MenuPoint | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { editingFolder } = shared;
  const renaming = editingFolder !== null && (editingFolder.kind === undefined || editingFolder.kind === "folder") && (editingFolder.surface === undefined || editingFolder.surface === "tree") && editingFolder.id === folder.id;
  const inlineEditActiveRef = useRef(renaming);

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const childFolders = shared.childrenMap.get(folder.id) ?? [];
  const hasChildren = childFolders.length > 0;
  const isExpanded = hasChildren && shared.expanded.has(folder.id);
  const count = directFolderCount(folder.id, shared.items, shared.prompts);
  const menuAnchor = menuPoint ? { getBoundingClientRect: () => new DOMRect(menuPoint.left, menuPoint.top, 0, 0) } : undefined;

  const handleOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) { setConfirmDelete(false); setMenuPoint(null); }
  };

  const handleContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setMenuPoint({ left: event.clientX, top: event.clientY });
    setConfirmDelete(false);
    setMenuOpen(true);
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
            onClick={(event) => { event.stopPropagation(); shared.onToggleExpand(folder.id); }}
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
            onDoubleClick={() => { if (hasChildren) shared.onToggleExpand(folder.id); }}
            onPointerDown={(event) => shared.onBeginFolderDrag(folder, event)}
            onContextMenu={handleContextMenu}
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
            onPointerDown={() => setMenuPoint(null)}
            onClick={(event) => { event.stopPropagation(); setMenuPoint(null); }}
          >
            <Ellipsis size={14} />
          </MenuTrigger>
          <MenuContent anchor={menuAnchor} align={menuPoint ? "start" : "end"} finalFocus={() => !inlineEditActiveRef.current}>
            <MenuItem onClick={() => { shared.onExpandFolder(folder.id); shared.onCreateSubfolder(folder.id); }}>
              <FolderPlus size={14} />
              新建子文件夹
            </MenuItem>
            <MenuItem onClick={() => { inlineEditActiveRef.current = true; shared.onStartRename(folder); }}>
              <Pencil size={14} />
              重命名
            </MenuItem>
            <MenuItem onClick={() => shared.onMoveFolder(folder)}>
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
                if (!confirmDelete) { setConfirmDelete(true); return; }
                shared.onDeleteFolder(folder);
              }}
            >
              <Trash2 size={14} />
              {confirmDelete ? "确认删除" : "删除空目录"}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
      {isExpanded ? childFolders.map((child) => <LibraryTreeRow key={child.id} folder={child} depth={depth + 1} shared={shared} />) : null}
    </>
  );
}

/** 左侧可折叠资源库文件夹树，支持拖拽放置、右键菜单与内联重命名 */
export function LibraryTreeSidebar(props: LibraryTreeSidebarProps) {
  const { scope, folders, items, prompts, folderFilter, dropTargetFolderID, onSelectFolder } = props;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const seenFolderIDsRef = useRef<Set<string>>(new Set());
  const prevFilterRef = useRef<FolderFilter | null>(null);
  const childrenMap = useMemo(() => buildChildrenMap(folders), [folders]);

  useEffect(() => {
    const toExpand: string[] = [];

    if (prevFilterRef.current !== folderFilter) {
      prevFilterRef.current = folderFilter;
      if (folderFilter && folderFilter !== "all") {
        toExpand.push(folderFilter, ...collectAncestorIDs(folders, folderFilter));
      }
    }

    const seen = seenFolderIDsRef.current;
    const nextSeen = new Set<string>();
    for (const folder of folders) {
      nextSeen.add(folder.id);
      if (!seen.has(folder.id) && folder.parent_id) {
        toExpand.push(folder.parent_id, ...collectAncestorIDs(folders, folder.id));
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

  const shared: TreeSharedProps = { ...props, childrenMap, expanded, onToggleExpand, onExpandFolder };

  return (
    <aside className="library-tree" aria-label={scope === "global-library" ? "全局资源库文件树" : "项目资源库文件树"}>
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
