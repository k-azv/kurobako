import type { MenuFocusReturn } from "@/components/ui/menu";
import type { LucideIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import {
  Download,
  FileText,
  Info,
  Library,
  Pencil,
  Scan,
  Trash2,
  Unplug,
  Upload,
} from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import type { CanvasNode } from "@/mygo";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";
import {
  selectionMenuDeleteLabel,
  type SelectionMenuEdge,
  type SelectionMenuTargets,
} from "./canvasSelectionMenu";

type CanvasMenuBase = {
  anchor: MenuAnchor;
  returnFocus: Element | null;
  fallbackFocus?: Element | null;
};

export type CanvasMenu =
  | (CanvasMenuBase & {
      kind: "pane";
      clientX: number;
      clientY: number;
    })
  | (CanvasMenuBase & {
      kind: "node";
      nodeID: string;
      selectedIDs: string[];
      taskLocked: boolean;
    })
  | (CanvasMenuBase & {
      kind: "edge";
      edgeID: string;
      source: string;
      target: string;
    })
  | (CanvasMenuBase & {
      kind: "selection";
      nodeIDs: string[];
      edges: SelectionMenuEdge[];
      taskLocked: boolean;
    });

export interface CanvasContextMenuProps {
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
  exportBusy?: boolean;
  onSaveLibrary: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onEditText: (nodeID: string) => void;
  onRename: (nodeID: string) => void;
  onDeleteNodes: (nodeIDs: string[]) => void;
  onDeleteSelection: (nodeIDs: string[], edges: SelectionMenuEdge[]) => void;
  onDisconnect: (source: string, target: string) => void;
}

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
  exportBusy = false,
  onSaveLibrary,
  onSavePrompt,
  onEditText,
  onRename,
  onDeleteNodes,
  onDeleteSelection,
  onDisconnect,
}: CanvasContextMenuProps): ReactElement | null {
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
    fallbackFocus: menu.fallbackFocus,
  });

  const runAction = (handoffFocus: boolean, action: () => void) => {
    if (handoffFocus) focusReturn.handoff();
    action();
  };

  const closeProps = {
    open: true,
    onOpenChange: (open: boolean) => {
      if (!open) onClose();
    },
  };
  if (menu.kind === "edge") {
    return renderCanvasEdgeMenu({ closeProps, menu, focusReturn, runAction, onDisconnect });
  }

  if (menu.kind === "pane") {
    return renderPaneMenu({
      closeProps,
      menu,
      focusReturn,
      runAction,
      onAdd,
      onImportLocal,
      onFitView,
    });
  }

  if (menu.kind === "selection") {
    const targets: SelectionMenuTargets = {
      nodeIDs: menu.nodeIDs,
      edges: menu.edges,
    };
    return (
      <CanvasMenuSurface
        {...closeProps}
        menu={menu}
        testID="selection-context-menu"
        finalFocus={focusReturn.finalFocus}
      >
        <MenuItem
          testID="selection-context-delete"
          icon={<Trash2 size={15} />}
          danger
          disabled={menu.taskLocked}
          onClick={() => runAction(false, () => onDeleteSelection(menu.nodeIDs, menu.edges))}
        >
          {selectionMenuDeleteLabel(targets)}
        </MenuItem>
      </CanvasMenuSurface>
    );
  }

  if (!record) return null;
  const { node } = record;
  const taskLocked = menu.taskLocked;
  const deleting = menu.selectedIDs.length > 1;
  const MediaIcon = nodeKinds.find(({ kind }) => kind === node.type)?.Icon ?? nodeKinds[1].Icon;
  const nodeItems = renderNodeMenuItems({
    node,
    runAction,
    onEditText,
    onSaveLibrary,
    MediaIcon,
    onPreview,
    onMetadata,
    taskLocked,
    onReplace,
    onSavePrompt,
    onExport,
    exportBusy,
    onRename,
  });
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="node-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      {nodeItems}
      <MenuSeparator />
      <MenuItem
        testID="node-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked}
        onClick={() => runAction(false, () => onDeleteNodes(menu.selectedIDs))}
      >
        {deleting ? `删除 ${menu.selectedIDs.length} 个节点` : "删除节点"}
      </MenuItem>
    </CanvasMenuSurface>
  );
}

interface CanvasMenuSurfaceProps {
  menu: CanvasMenu;
  testID: string;
  finalFocus: () => boolean | HTMLElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

function CanvasMenuSurface({
  menu,
  testID,
  finalFocus,
  open,
  onOpenChange,
  children,
}: CanvasMenuSurfaceProps): ReactElement {
  return (
    <ContextMenu
      open={open}
      onOpenChange={onOpenChange}
      anchor={menu.anchor}
      side="bottom"
      align="start"
      sideOffset={menu.kind === "pane" ? 0 : 8}
      finalFocus={finalFocus}
      className="canvas-context-menu"
      testID={testID}
      ariaLabel="画布菜单"
    >
      {children}
    </ContextMenu>
  );
}

function MenuSection({ children }: { children: ReactNode }): ReactElement {
  return (
    <span className="ui-menu-section" role="presentation">
      {children}
    </span>
  );
}

interface RenderSelectionMenuProps {
  MediaIcon: LucideIcon;
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onPreview: (nodeID: string) => void;
  node: CanvasNode["node"];
  onMetadata: (nodeID: string) => void;
  taskLocked: boolean;
  onReplace: (nodeID: string) => void;
  onRename: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onSaveLibrary: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  exportBusy: boolean;
}

function renderSelectionMenu({
  MediaIcon,
  runAction,
  onPreview,
  node,
  onMetadata,
  taskLocked,
  onReplace,
  onRename,
  onSavePrompt,
  onSaveLibrary,
  onExport,
  exportBusy,
}: RenderSelectionMenuProps) {
  return (
    <>
      <MenuItem
        testID="node-context-preview"
        icon={<MediaIcon size={15} />}
        onClick={() => runAction(true, () => onPreview(node.id))}
      >
        预览
      </MenuItem>
      {node.media?.has_metadata ? (
        <MenuItem
          testID="node-context-metadata"
          icon={<Info size={15} />}
          onClick={() => runAction(true, () => onMetadata(node.id))}
        >
          生成信息
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        testID="node-context-rename"
        icon={<Pencil size={15} />}
        onClick={() => runAction(true, () => onRename(node.id))}
      >
        重命名
      </MenuItem>
      <MenuItem
        testID="node-context-replace"
        icon={<Upload size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(true, () => onReplace(node.id))}
      >
        替换本地媒体
      </MenuItem>
      <MenuSeparator />
      {node.media?.has_metadata ? (
        <MenuItem
          testID="node-context-save-prompt"
          icon={<FileText size={15} />}
          onClick={() => runAction(true, () => onSavePrompt(node.id))}
        >
          保存提示词
        </MenuItem>
      ) : null}
      <MenuItem
        testID="node-context-save-library"
        icon={<Library size={15} />}
        onClick={() => runAction(true, () => onSaveLibrary(node.id))}
      >
        保存到资源库
      </MenuItem>
      <MenuItem
        testID="node-context-export"
        icon={<Download size={15} />}
        disabled={exportBusy}
        onClick={() => runAction(true, () => onExport(node.id))}
      >
        {exportBusy ? "正在保存…" : "另存为"}
      </MenuItem>
    </>
  );
}

interface RenderPaneMenuProps {
  closeProps: { open: boolean; onOpenChange: (open: boolean) => void };
  menu: CanvasMenu;
  focusReturn: MenuFocusReturn;
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onAdd: (kind: NodeKind) => void;
  onImportLocal: () => void;
  onFitView: () => void;
}

function renderPaneMenu({
  closeProps,
  menu,
  focusReturn,
  runAction,
  onAdd,
  onImportLocal,
  onFitView,
}: RenderPaneMenuProps) {
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="canvas-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      <MenuSection>添加节点</MenuSection>
      {nodeKinds.map(({ kind, label, Icon }) => (
        <MenuItem
          key={kind}
          testID={`context-add-${kind}`}
          icon={<Icon size={15} />}
          onClick={() => runAction(false, () => onAdd(kind))}
        >
          {label}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem
        testID="context-import-media"
        icon={<Upload size={15} />}
        onClick={() => runAction(true, onImportLocal)}
      >
        导入本地媒体
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="context-fit-view"
        icon={<Scan size={15} />}
        onClick={() => runAction(false, onFitView)}
      >
        适应画布
      </MenuItem>
    </CanvasMenuSurface>
  );
}

interface RenderNodeMenuItemsOptions {
  node: CanvasNode["node"];
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onEditText: (nodeID: string) => void;
  onSaveLibrary: (nodeID: string) => void;
  MediaIcon: LucideIcon;
  onPreview: (nodeID: string) => void;
  onMetadata: (nodeID: string) => void;
  taskLocked: boolean;
  onReplace: (nodeID: string) => void;
  onRename: (nodeID: string) => void;
  onSavePrompt: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  exportBusy: boolean;
}

function renderNodeMenuItems({
  node,
  runAction,
  onEditText,
  onSaveLibrary,
  MediaIcon,
  onPreview,
  onMetadata,
  taskLocked,
  onReplace,
  onRename,
  onSavePrompt,
  onExport,
  exportBusy,
}: RenderNodeMenuItemsOptions): ReactNode {
  if (node.type === "text") {
    return (
      <>
        <MenuItem
          testID="node-context-edit"
          icon={<Pencil size={15} />}
          onClick={() => runAction(true, () => onEditText(node.id))}
        >
          编辑正文
        </MenuItem>
        <MenuItem
          testID="node-context-rename"
          icon={<Pencil size={15} />}
          onClick={() => runAction(true, () => onRename(node.id))}
        >
          重命名
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          testID="node-context-save-library"
          icon={<Library size={15} />}
          onClick={() => runAction(true, () => onSaveLibrary(node.id))}
        >
          保存到资源库
        </MenuItem>
      </>
    );
  }
  if (node.media) {
    return renderSelectionMenu({
      MediaIcon,
      runAction,
      onPreview,
      node,
      onMetadata,
      taskLocked,
      onReplace,
      onRename,
      onSavePrompt,
      onSaveLibrary,
      onExport,
      exportBusy,
    });
  }
  return (
    <>
      <MenuItem
        testID="node-context-import"
        icon={<Upload size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(true, () => onReplace(node.id))}
      >
        导入本地媒体
      </MenuItem>
      <MenuItem
        testID="node-context-rename"
        icon={<Pencil size={15} />}
        onClick={() => runAction(true, () => onRename(node.id))}
      >
        重命名
      </MenuItem>
    </>
  );
}

interface RenderCanvasEdgeMenuProps {
  closeProps: { open: boolean; onOpenChange: (open: boolean) => void };
  menu: Extract<CanvasMenu, { kind: "edge" }>;
  focusReturn: MenuFocusReturn;
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onDisconnect: (source: string, target: string) => void;
}

function renderCanvasEdgeMenu({
  closeProps,
  menu,
  focusReturn,
  runAction,
  onDisconnect,
}: RenderCanvasEdgeMenuProps) {
  return (
    <CanvasMenuSurface
      {...closeProps}
      menu={menu}
      testID="edge-context-menu"
      finalFocus={focusReturn.finalFocus}
    >
      <MenuItem
        testID="edge-context-disconnect"
        icon={<Unplug size={15} />}
        onClick={() => runAction(false, () => onDisconnect(menu.source, menu.target))}
      >
        断开连线
      </MenuItem>
    </CanvasMenuSurface>
  );
}
