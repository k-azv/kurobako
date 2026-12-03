import { Library, Plus, Upload } from "@/components/ui/icons";
import type { NodeKind } from "@/components/nodeKinds";
import { CanvasNodeCreateMenu } from "./CanvasNodeCreateMenu";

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
