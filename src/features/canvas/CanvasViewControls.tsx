import { memo, useEffect, type ReactElement } from "react";
import { Panel, useReactFlow, useStore, type ReactFlowState } from "@xyflow/react";
import { Divider } from "@/components/ui/divider";
import { Hand, Minus, MousePointer2, Plus, Scan } from "@/components/ui/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Viewport } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import { canvasStore, useCanvasStore } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";

export interface CanvasViewControlsProps {
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
}

function selectZoomPercent(state: ReactFlowState): number {
  return Math.round(state.transform[2] * 100);
}

function selectToolMode(state: { toolMode: CanvasToolMode; spacePanActive: boolean }) {
  return effectiveCanvasToolMode(state);
}

const iconBtnClass =
  "grid size-[30px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-secondary transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94]";

const toolBtnBaseClass =
  "grid size-[30px] cursor-pointer place-items-center rounded-pill border-0 transition-[background-color,color,box-shadow,transform] duration-150 ease-optical active:scale-[0.94]";

const toolBtnRestingClass =
  "bg-transparent text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary";

const toolBtnActiveClass =
  "bg-interactive-strong text-ink-primary shadow-rim-highlight ring-1 ring-inset ring-rim-focused";

export const CanvasViewControls = memo(function CanvasViewControls({
  onRegisterViewportSync,
}: CanvasViewControlsProps): ReactElement {
  const { messages } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const zoomPercent = useStore(selectZoomPercent);
  const toolMode = useCanvasStore(selectToolMode);
  const { fitView, setViewport, zoomIn, zoomOut, zoomTo } = useReactFlow();

  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);

  const setToolMode = (mode: CanvasToolMode) => canvasStore.getState().setToolMode(mode);

  return (
    <Panel
      position="bottom-center"
      className="canvas-view-controls ui-surface-hud !m-4 flex items-center gap-0.5 rounded-pill border border-border-subtle bg-glass-hud p-1"
      data-testid="canvas-view-controls"
    >
      <div
        className="flex items-center gap-0.5"
        role="group"
        aria-label={messages.canvasToolModeGroupAriaLabel()}
        data-tool-mode={toolMode}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                className={cn(
                  toolBtnBaseClass,
                  toolMode === "select" ? toolBtnActiveClass : toolBtnRestingClass,
                )}
                type="button"
                data-testid="canvas-tool-select"
                aria-pressed={toolMode === "select"}
                aria-label={messages.canvasToolSelectAriaLabel()}
                onClick={() => setToolMode("select")}
              />
            }
          >
            <MousePointer2 size={15} />
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={10}>
            {messages.canvasToolSelectTitle()}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                className={cn(
                  toolBtnBaseClass,
                  toolMode === "hand" ? toolBtnActiveClass : toolBtnRestingClass,
                )}
                type="button"
                data-testid="canvas-tool-hand"
                aria-pressed={toolMode === "hand"}
                aria-label={messages.canvasToolHandAriaLabel()}
                onClick={() => setToolMode("hand")}
              />
            }
          >
            <Hand size={15} />
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={10}>
            {messages.canvasToolHandTitle()}
          </TooltipContent>
        </Tooltip>
      </div>

      <Divider orientation="vertical" className="mx-1 h-4 bg-border-strong" aria-hidden="true" />

      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className={iconBtnClass}
              type="button"
              data-testid="zoom-out"
              onClick={() => void zoomOut({ duration: reducedMotion ? 0 : 150 })}
              aria-label={messages.canvasZoomOut()}
            />
          }
        >
          <Minus size={15} />
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={10}>
          {messages.canvasZoomOut()}
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className="grid h-[30px] w-[52px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-[12px] font-semibold text-ink-primary/90 tabular-nums transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.95]"
              type="button"
              data-testid="zoom-level"
              onClick={() => void zoomTo(1, { duration: reducedMotion ? 0 : 150 })}
              aria-label={messages.canvasZoomReset()}
            />
          }
        >
          {zoomPercent}%
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={10}>
          {messages.canvasZoomReset()}
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className={iconBtnClass}
              type="button"
              data-testid="zoom-in"
              onClick={() => void zoomIn({ duration: reducedMotion ? 0 : 150 })}
              aria-label={messages.canvasZoomIn()}
            />
          }
        >
          <Plus size={15} />
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={10}>
          {messages.canvasZoomIn()}
        </TooltipContent>
      </Tooltip>

      <Divider orientation="vertical" className="mx-1 h-4 bg-border-strong" aria-hidden="true" />

      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className={iconBtnClass}
              type="button"
              data-testid="zoom-fit"
              onClick={() => void fitView({ padding: 0.2, duration: reducedMotion ? 0 : 200 })}
              aria-label={messages.canvasFitView()}
            />
          }
        >
          <Scan size={15} />
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={10}>
          {messages.canvasFitView()}
        </TooltipContent>
      </Tooltip>
    </Panel>
  );
});
