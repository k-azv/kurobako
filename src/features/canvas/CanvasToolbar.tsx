import { useRef, useState, type ReactNode } from "react";
import { Library, Plus, Upload } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";
import { focusConnectedElement } from "@/lib/focus";

interface CanvasNodeCreateMenuProps {
  triggerClassName: string;
  triggerContent: ReactNode;
  triggerTestID: string;
  handoffsFocusOnCreate?: boolean;
  onAdd: (kind: NodeKind) => Promise<boolean | void> | boolean | void;
}

function CanvasNodeCreateMenu({
  triggerClassName,
  triggerContent,
  triggerTestID,
  handoffsFocusOnCreate = false,
  onAdd,
}: CanvasNodeCreateMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pickedRef = useRef(false);
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) pickedRef.current = false;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        data-testid={triggerTestID}
        aria-label="添加节点"
        title="添加节点"
      >
        {triggerContent}
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={10}
        className="canvas-create-menu"
        finalFocus={() => !(handoffsFocusOnCreate && pickedRef.current)}
      >
        <PopoverTitle className="canvas-menu-title">新建节点</PopoverTitle>
        <div className="canvas-create-options">
          {nodeKinds.map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              className="canvas-create-option"
              data-testid={`add-${kind}`}
              onClick={() => {
                pickedRef.current = true;
                setOpen(false);
                if (!handoffsFocusOnCreate) {
                  void onAdd(kind);
                  return;
                }
                void Promise.resolve(onAdd(kind))
                  .then((handedOff) => {
                    if (!handedOff) {
                      requestAnimationFrame(() => focusConnectedElement(triggerRef.current));
                    }
                  })
                  .catch(() => {
                    requestAnimationFrame(() => focusConnectedElement(triggerRef.current));
                  });
              }}
            >
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function CanvasToolbar({
  onAdd,
  onImport,
  onOpenLibrary,
}: {
  onAdd: (kind: NodeKind) => void;
  onImport: () => void;
  onOpenLibrary: () => void;
}): React.JSX.Element {
  return (
    <div
      className="canvas-toolbar"
      data-testid="canvas-toolbar"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <CanvasNodeCreateMenu
        triggerClassName="canvas-toolbar-button canvas-toolbar-primary"
        triggerContent={<Plus size={17} strokeWidth={2.2} />}
        triggerTestID="toolbar-add"
        onAdd={onAdd}
      />

      <button
        className="canvas-toolbar-button"
        data-testid="toolbar-library"
        type="button"
        aria-label="资源库"
        title="资源库"
        onClick={onOpenLibrary}
      >
        <Library size={16} />
      </button>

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

interface EmptyCanvasGuideProps {
  onAdd: (kind: NodeKind) => Promise<boolean | void> | boolean | void;
  onImport: () => Promise<void> | void;
}

export function EmptyCanvasGuide({ onAdd, onImport }: EmptyCanvasGuideProps): React.JSX.Element {
  return (
    <section
      className="empty-canvas-guide"
      data-testid="empty-canvas-guide"
      aria-label="空画布起步"
    >
      <CanvasNodeCreateMenu
        triggerClassName="empty-canvas-action empty-canvas-action-primary"
        triggerContent={
          <>
            <Plus size={15} />
            <span>添加节点</span>
          </>
        }
        triggerTestID="empty-canvas-add"
        handoffsFocusOnCreate
        onAdd={(kind) => onAdd(kind)}
      />
      <button
        className="empty-canvas-action"
        data-testid="empty-canvas-import"
        type="button"
        onClick={() => {
          void onImport();
        }}
      >
        <Upload size={15} />
        <span>导入本地媒体</span>
      </button>
    </section>
  );
}
