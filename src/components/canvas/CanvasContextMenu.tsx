import { useLayoutEffect, useRef } from "react";
import {
  Download,
  FileText,
  Info,
  Library,
  Pencil,
  Scan,
  Save,
  Trash2,
  Unplug,
  Upload,
} from "../ui/icons";
import type { CanvasNode } from "../../mygo";
import { nodeKinds, type NodeKind } from "./nodeKinds";

export type CanvasMenu =
  | { kind: "pane"; x: number; y: number; clientX: number; clientY: number }
  | {
      kind: "node";
      x: number;
      y: number;
      nodeID: string;
      selectedIDs: string[];
      taskLocked: boolean;
    }
  | { kind: "edge"; x: number; y: number; source: string; target: string };

export function CanvasContextMenu({
  menu,
  record,
  onClose,
  onAdd,
  onImportLocal,
  onFitView,
  onPreview,
  onMetadata,
  onReplace,
  onExport,
  onSaveLibrary,
  onSavePrompt,
  onEditText,
  onDeleteNodes,
  onDisconnect,
}: {
  menu: CanvasMenu;
  record?: CanvasNode;
  onClose: () => void;
  onAdd: (kind: NodeKind) => void;
  onImportLocal: () => void;
  onFitView: () => void;
  onPreview: (nodeID: string) => void;
  onMetadata: (nodeID: string) => void;
  onReplace: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  onSaveLibrary: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onEditText: (nodeID: string) => void;
  onDeleteNodes: (nodeIDs: string[]) => void;
  onDisconnect: (source: string, target: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const container = menuRef.current;
    focusMenuItem(container, 0);
    return () => {
      const active = document.activeElement;
      if (
        previous?.isConnected &&
        (!active ||
          active === document.body ||
          (active instanceof Element &&
            active.classList.contains("canvas-menu-dismiss")) ||
          Boolean(container?.contains(active)))
      ) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [menu]);

  if (menu.kind === "edge") {
    return (
      <MenuShell
        menu={menu}
        menuRef={menuRef}
        onClose={onClose}
        testID="edge-context-menu"
      >
        <MenuItem
          testID="edge-context-disconnect"
          icon={<Unplug size={15} />}
          onClick={() => {
            onDisconnect(menu.source, menu.target);
            onClose();
          }}
        >
          断开连线
        </MenuItem>
      </MenuShell>
    );
  }

  if (menu.kind === "pane") {
    return (
      <MenuShell
        menu={menu}
        menuRef={menuRef}
        onClose={onClose}
        testID="canvas-context-menu"
      >
        <MenuSection>添加节点</MenuSection>
        {nodeKinds.map(({ kind, label, Icon }) => (
          <MenuItem
            key={kind}
            testID={`context-add-${kind}`}
            icon={<Icon size={15} />}
            onClick={() => {
              onAdd(kind);
              onClose();
            }}
          >
            {label}
          </MenuItem>
        ))}
        <span className="canvas-menu-divider" role="separator" />
        <MenuItem
          testID="context-import-media"
          icon={<Upload size={15} />}
          onClick={() => {
            onImportLocal();
            onClose();
          }}
        >
          导入本地媒体
        </MenuItem>
        <MenuItem
          testID="context-fit-view"
          icon={<Scan size={15} />}
          onClick={() => {
            onFitView();
            onClose();
          }}
        >
          适应画布
        </MenuItem>
      </MenuShell>
    );
  }

  if (!record) return null;
  const { node } = record;
  const taskLocked = menu.taskLocked;
  const deleting = menu.selectedIDs.length > 1;
  const MediaIcon = nodeKinds.find(({ kind }) => kind === node.type)?.Icon ?? nodeKinds[1].Icon;
  let nodeItems: React.ReactNode;
  if (node.type === "text") {
    nodeItems = (
      <>
        <MenuItem
          testID="node-context-edit"
          icon={<Pencil size={15} />}
          onClick={() => {
            onEditText(node.id);
            onClose();
          }}
        >
          编辑正文
        </MenuItem>
        <MenuItem
          testID="node-context-save-library"
          icon={<Save size={15} />}
          onClick={() => {
            onSaveLibrary(node.id);
            onClose();
          }}
        >
          保存到资源库
        </MenuItem>
      </>
    );
  } else if (node.media) {
    nodeItems = (
      <>
        <MenuItem
          testID="node-context-preview"
          icon={<MediaIcon size={15} />}
          onClick={() => {
            onPreview(node.id);
            onClose();
          }}
        >
          预览
        </MenuItem>
        {node.media.has_metadata ? (
          <>
            <MenuItem
              testID="node-context-metadata"
              icon={<Info size={15} />}
              onClick={() => {
                onMetadata(node.id);
                onClose();
              }}
            >
              生成信息
            </MenuItem>
          </>
        ) : null}
        <MenuItem
          testID="node-context-replace"
          icon={<Upload size={15} />}
          disabled={taskLocked}
          onClick={() => {
            onReplace(node.id);
            onClose();
          }}
        >
          替换本地媒体
        </MenuItem>
        {node.media.has_metadata ? (
          <MenuItem
            testID="node-context-save-prompt"
            icon={<FileText size={15} />}
            onClick={() => {
              onSavePrompt(node.id);
              onClose();
            }}
          >
            保存提示词
          </MenuItem>
        ) : null}
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => {
            onSaveLibrary(node.id);
            onClose();
          }}
        >
          保存到资源库
        </MenuItem>
        <MenuItem
          testID="node-context-export"
          icon={<Download size={15} />}
          onClick={() => {
            onExport(node.id);
            onClose();
          }}
        >
          另存为
        </MenuItem>
      </>
    );
  } else {
    nodeItems = (
      <MenuItem
        testID="node-context-import"
        icon={<Upload size={15} />}
        disabled={taskLocked}
        onClick={() => {
          onReplace(node.id);
          onClose();
        }}
      >
        导入本地媒体
      </MenuItem>
    );
  }
  return (
    <MenuShell
      menu={menu}
      menuRef={menuRef}
      onClose={onClose}
      testID="node-context-menu"
    >
      {nodeItems}
      <span className="canvas-menu-divider" role="separator" />
      <MenuItem
        testID="node-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked}
        onClick={() => {
          onDeleteNodes(menu.selectedIDs);
          onClose();
        }}
      >
        {deleting ? `删除 ${menu.selectedIDs.length} 个节点` : "删除节点"}
      </MenuItem>
    </MenuShell>
  );
}

function MenuShell({
  menu,
  menuRef,
  onClose,
  testID,
  children,
}: {
  menu: { x: number; y: number };
  menuRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <button
        className="canvas-menu-dismiss"
        type="button"
        aria-label="关闭菜单"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={menuRef}
        className="node-menu canvas-context-menu"
        style={{ left: menu.x, top: menu.y }}
        data-testid={testID}
        role="menu"
        aria-label="画布菜单"
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (
            event.key !== "ArrowDown" &&
            event.key !== "ArrowUp" &&
            event.key !== "Home" &&
            event.key !== "End"
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          moveMenuFocus(event.currentTarget, event.key);
        }}
      >
        {children}
      </div>
    </>
  );
}

function MenuItem({
  icon,
  children,
  onClick,
  testID,
  disabled = false,
  danger = false,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
  onClick: () => void;
  testID: string;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      className={`canvas-context-item${danger ? " is-danger" : ""}`}
      type="button"
      role="menuitem"
      tabIndex={-1}
      data-testid={testID}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span>{children}</span>
    </button>
  );
}

function MenuSection({ children }: { children: React.ReactNode }) {
  return (
    <span className="canvas-menu-section" role="presentation">
      {children}
    </span>
  );
}

function menuItems(container: HTMLElement | null) {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      "[role='menuitem']:not([disabled])",
    ),
  );
}

function focusMenuItem(container: HTMLElement | null, index: number) {
  const items = menuItems(container);
  if (!items.length) return;
  items[index]?.focus({ preventScroll: true });
}

function moveMenuFocus(
  container: HTMLElement,
  key: "ArrowDown" | "ArrowUp" | "Home" | "End",
) {
  const items = menuItems(container);
  if (!items.length) return;
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (key === "Home") {
    items[0]!.focus({ preventScroll: true });
    return;
  }
  if (key === "End") {
    items[items.length - 1]!.focus({ preventScroll: true });
    return;
  }
  const direction = key === "ArrowDown" ? 1 : -1;
  let next: number;
  if (current < 0) {
    next = direction > 0 ? 0 : items.length - 1;
  } else {
    next = (current + direction + items.length) % items.length;
  }
  items[next]!.focus({ preventScroll: true });
}
