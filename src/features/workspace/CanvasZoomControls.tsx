import { memo, useEffect, type ReactElement } from "react";
import { Panel, useReactFlow, useStore, type ReactFlowState } from "@xyflow/react";
import { Minus, Plus, Scan } from "@/components/ui/icons";
import { Divider } from "@/components/ui/divider";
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

  const iconBtnClass =
    "grid size-[30px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-secondary transition-[background-color,color] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary";

  return (
    <Panel
      position="bottom-left"
      className="canvas-zoom-controls !m-4 flex items-center gap-0.5 rounded-pill border border-border-subtle bg-glass-hud p-1 shadow-hud-pill ring-1 ring-inset ring-rim-resting"
      data-testid="canvas-zoom-controls"
    >
      <button
        className={iconBtnClass}
        type="button"
        data-testid="zoom-out"
        onClick={() => void zoomOut({ duration: 160 })}
        aria-label="缩小"
        title="缩小"
      >
        <Minus size={15} />
      </button>
      <button
        className="grid h-[30px] w-[50px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-[11px] font-semibold text-ink-secondary tabular-nums transition-[background-color,color] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
        type="button"
        data-testid="zoom-level"
        onClick={() => void zoomTo(1, { duration: 160 })}
        aria-label="重置为 100%"
        title="重置为 100%"
      >
        {zoomPercent}%
      </button>
      <button
        className={iconBtnClass}
        type="button"
        data-testid="zoom-in"
        onClick={() => void zoomIn({ duration: 160 })}
        aria-label="放大"
        title="放大"
      >
        <Plus size={15} />
      </button>
      <Divider orientation="vertical" className="mx-[3px]" />
      <button
        className={iconBtnClass}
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
