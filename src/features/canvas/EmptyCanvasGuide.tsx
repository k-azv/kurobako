import { Plus, Upload } from "@/components/ui/icons";
import type { NodeKind } from "@/components/nodeKinds";
import { CanvasNodeCreateMenu } from "./CanvasNodeCreateMenu";

interface EmptyCanvasGuideProps {
  onAdd: (kind: NodeKind) => Promise<void> | void;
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
        onAdd={(kind) => {
          void onAdd(kind);
        }}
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
