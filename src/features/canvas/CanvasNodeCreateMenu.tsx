import type { ReactNode } from "react";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";

interface CanvasNodeCreateMenuProps {
  triggerClassName: string;
  triggerContent: ReactNode;
  triggerTestID: string;
  onAdd: (kind: NodeKind) => void;
}

export function CanvasNodeCreateMenu({
  triggerClassName,
  triggerContent,
  triggerTestID,
  onAdd,
}: CanvasNodeCreateMenuProps): React.JSX.Element {
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={triggerClassName}
        data-testid={triggerTestID}
        aria-label="添加节点"
        title="添加节点"
      >
        {triggerContent}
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
  );
}
