import { memo, useEffect, type ReactElement } from "react";
import { Panel, useReactFlow, useStore, type ReactFlowState } from "@xyflow/react";
import { Minus, Plus, Scan } from "@/components/ui/icons";
import type { Viewport } from "@/api/client";

export interface CanvasZoomControlsProps {
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
}

function selectZoomPercent(state: ReactFlowState): number {
  return Math.round(state.transform[2] * 100);
}

export const CanvasZoomControls = memo(function CanvasZoomControls({
  onRegisterViewportSync,
}: CanvasZoomControlsProps): ReactElement {
  const zoomPercent = useStore(selectZoomPercent);
  const { fitView, setViewport, zoomIn, zoomOut, zoomTo } = useReactFlow();

  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);

  return (
    <Panel
      position="bottom-left"
      className="canvas-zoom-controls"
      data-testid="canvas-zoom-controls"
    >
      <button
        type="button"
        data-testid="zoom-out"
        onClick={() => void zoomOut({ duration: 160 })}
        aria-label="缩小"
        title="缩小"
      >
        <Minus size={15} />
      </button>
      <button
        className="zoom-level"
        type="button"
        data-testid="zoom-level"
        onClick={() => void zoomTo(1, { duration: 160 })}
        aria-label="重置为 100%"
        title="重置为 100%"
      >
        {zoomPercent}%
      </button>
      <button
        type="button"
        data-testid="zoom-in"
        onClick={() => void zoomIn({ duration: 160 })}
        aria-label="放大"
        title="放大"
      >
        <Plus size={15} />
      </button>
      <span className="zoom-divider" aria-hidden="true" />
      <button
        type="button"
        data-testid="zoom-fit"
        onClick={() => void fitView({ padding: 0.2, duration: 220 })}
        aria-label="适应画布"
        title="适应画布"
      >
        <Scan size={15} />
      </button>
    </Panel>
  );
});
