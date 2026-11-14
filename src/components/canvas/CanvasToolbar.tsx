import { Library, Plus, Upload } from "../ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { nodeKinds, type NodeKind } from "./nodeKinds";

export function CanvasToolbar({
  onAdd,
  onImport,
}: {
  onAdd: (kind: NodeKind) => void;
  onImport: () => void;
}) {
  return (
    <div
      className="canvas-toolbar"
      data-testid="canvas-toolbar"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <Popover>
        <PopoverTrigger
          className="canvas-toolbar-button canvas-toolbar-primary"
          data-testid="toolbar-add"
          aria-label="添加节点"
          title="添加节点"
        >
          <Plus size={17} strokeWidth={2.2} />
        </PopoverTrigger>
        <PopoverContent side="right" align="start" sideOffset={10} className="canvas-create-menu">
          <PopoverTitle className="canvas-menu-title">新建节点</PopoverTitle>
          <div className="canvas-create-options">
            {nodeKinds.map(({ kind, label, Icon }) => (
              <PopoverClose
                key={kind}
                className="canvas-create-option"
                data-testid={`add-${kind}`}
                onClick={() => onAdd(kind)}
              >
                <Icon size={16} />
                <span>{label}</span>
              </PopoverClose>
            ))}
          </div>
        </PopoverContent>
      </Popover>

      <Popover>
        <PopoverTrigger
          className="canvas-toolbar-button"
          data-testid="toolbar-library"
          aria-label="资源库"
          title="资源库"
        >
          <Library size={16} />
        </PopoverTrigger>
        <PopoverContent side="right" align="center" sideOffset={10} className="canvas-library-notice">
          <PopoverTitle>资源库</PopoverTitle>
          <PopoverDescription>资源库与素材管理将在后续阶段接入</PopoverDescription>
        </PopoverContent>
      </Popover>

      <button
        className="canvas-toolbar-button"
        data-testid="toolbar-import"
        type="button"
        aria-label="导入本地媒体"
        title="导入本地媒体"
        onClick={onImport}
      >
        <Upload size={16} />
      </button>
    </div>
  );
}
