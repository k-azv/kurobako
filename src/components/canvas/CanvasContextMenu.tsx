import {
  Download,
  Pencil,
  Scan,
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
  onReplace,
  onExport,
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
  onReplace: (nodeID: string) => void;
  onExport: (nodeID: string) => void;
  onEditText: (nodeID: string) => void;
  onDeleteNodes: (nodeIDs: string[]) => void;
  onDisconnect: (source: string, target: string) => void;
}) {
  if (menu.kind === "edge") {
    return (
      <MenuShell menu={menu} onClose={onClose} testID="edge-context-menu">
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
      <MenuShell menu={menu} onClose={onClose} testID="canvas-context-menu">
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
        <span className="canvas-menu-divider" />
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
  return (
    <MenuShell menu={menu} onClose={onClose} testID="node-context-menu">
      {node.type === "text" ? (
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
      ) : node.media ? (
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
      ) : (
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
      )}
      <span className="canvas-menu-divider" />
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
  onClose,
  testID,
  children,
}: {
  menu: { x: number; y: number };
  onClose: () => void;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <button className="canvas-menu-dismiss" type="button" aria-label="关闭菜单" onClick={onClose} />
      <div
        className="node-menu canvas-context-menu"
        style={{ left: menu.x, top: menu.y }}
        data-testid={testID}
        onContextMenu={(event) => event.preventDefault()}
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
  return <span className="canvas-menu-section">{children}</span>;
}
