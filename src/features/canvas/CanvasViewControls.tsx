import { memo, useContext, useEffect, useState, type ReactElement } from "react";
import { Panel, useReactFlow, useStore, type ReactFlowState } from "@xyflow/react";
import { useStore as useZustandStore } from "zustand";
import { Divider } from "@/components/ui/divider";
import {
  Eye,
  EyeOff,
  Hand,
  Link,
  MapIcon,
  Minus,
  MousePointer2,
  Plus,
  Scan,
  Search,
  type IconComponent,
} from "@/components/ui/icons";
import {
  Menu,
  MenuContent,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@/components/ui/menu";
import { TooltipHint } from "@/components/ui/tooltip";
import type { Viewport } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import {
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
} from "./canvasConnectionVisibility";
import { canvasStore, useCanvasStore } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import {
  CanvasConnectionVisibilityContext,
  CanvasMinimapContext,
  CanvasSearchContext,
} from "./contexts";

export interface CanvasViewControlsProps {
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
}

function selectZoomPercent(state: ReactFlowState): number {
  return Math.round(state.transform[2] * 100);
}

function selectToolMode(state: { toolMode: CanvasToolMode; spacePanActive: boolean }) {
  return effectiveCanvasToolMode(state);
}

function selectConnectionVisibilityMode(state: ConnectionVisibilityStoreState) {
  return state.mode;
}

function isConnectionVisibilityMode(value: unknown): value is ConnectionVisibilityMode {
  return value === "all" || value === "focused" || value === "hidden";
}

const iconBtnClass =
  "grid size-[30px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-secondary transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94]";

const toolBtnBaseClass =
  "grid size-[30px] cursor-pointer place-items-center rounded-pill border border-transparent transition-[background-color,color,border-color,transform] duration-150 ease-optical active:scale-[0.94]";

const toolBtnRestingClass =
  "bg-transparent text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary";

const toolBtnActiveClass = "border-rim-focused bg-interactive-strong text-ink-primary";

export const CanvasViewControls = memo(function CanvasViewControls({
  onRegisterViewportSync,
}: CanvasViewControlsProps): ReactElement {
  const { messages } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const searchContext = useContext(CanvasSearchContext);
  const connectionVisibility = useContext(CanvasConnectionVisibilityContext);
  const minimap = useContext(CanvasMinimapContext);
  const zoomPercent = useStore(selectZoomPercent);
  const toolMode = useCanvasStore(selectToolMode);
  const visibilityMode = useZustandStore(
    connectionVisibility.store,
    selectConnectionVisibilityMode,
  );
  const minimapOpen = useZustandStore(minimap.store, (state) => state.open);
  const [visibilityMenuOpen, setVisibilityMenuOpen] = useState(false);
  const [visibilityTooltipOpen, setVisibilityTooltipOpen] = useState(false);
  const { fitView, setViewport, zoomIn, zoomOut, zoomTo } = useReactFlow();

  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);

  const setToolMode = (mode: CanvasToolMode) => canvasStore.getState().setToolMode(mode);

  const visibilityOptions: ReadonlyArray<{
    mode: ConnectionVisibilityMode;
    label: string;
    Icon: IconComponent;
  }> = [
    { mode: "all", label: messages.canvasConnectionVisibilityAll(), Icon: Link },
    { mode: "focused", label: messages.canvasConnectionVisibilityFocused(), Icon: Eye },
    { mode: "hidden", label: messages.canvasConnectionVisibilityHidden(), Icon: EyeOff },
  ];
  const activeVisibility =
    visibilityOptions.find((option) => option.mode === visibilityMode) ?? visibilityOptions[0]!;
  const VisibilityIcon = activeVisibility.Icon;
  const visibilityLabel = messages.canvasConnectionVisibilityTrigger(activeVisibility.label);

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
        <TooltipHint label={messages.canvasToolSelectTitle()} sideOffset={10}>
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
          >
            <MousePointer2 size={15} />
          </button>
        </TooltipHint>
        <TooltipHint label={messages.canvasToolHandTitle()} sideOffset={10}>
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
          >
            <Hand size={15} />
          </button>
        </TooltipHint>
      </div>

      <Divider orientation="vertical" className="mx-1 h-4 bg-border-strong" aria-hidden="true" />

      <TooltipHint label={messages.canvasZoomOut()} sideOffset={10}>
        <button
          className={iconBtnClass}
          type="button"
          data-testid="zoom-out"
          onClick={() => void zoomOut({ duration: reducedMotion ? 0 : 150 })}
          aria-label={messages.canvasZoomOut()}
        >
          <Minus size={15} />
        </button>
      </TooltipHint>
      <TooltipHint label={messages.canvasZoomReset()} sideOffset={10}>
        <button
          className="grid h-[30px] w-[52px] cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-[12px] font-semibold text-ink-primary/90 tabular-nums transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.95]"
          type="button"
          data-testid="zoom-level"
          onClick={() => void zoomTo(1, { duration: reducedMotion ? 0 : 150 })}
          aria-label={messages.canvasZoomReset()}
        >
          {zoomPercent}%
        </button>
      </TooltipHint>
      <TooltipHint label={messages.canvasZoomIn()} sideOffset={10}>
        <button
          className={iconBtnClass}
          type="button"
          data-testid="zoom-in"
          onClick={() => void zoomIn({ duration: reducedMotion ? 0 : 150 })}
          aria-label={messages.canvasZoomIn()}
        >
          <Plus size={15} />
        </button>
      </TooltipHint>

      <Divider orientation="vertical" className="mx-1 h-4 bg-border-strong" aria-hidden="true" />

      <TooltipHint label={messages.canvasFitView()} sideOffset={10}>
        <button
          className={iconBtnClass}
          type="button"
          data-testid="zoom-fit"
          onClick={() => void fitView({ padding: 0.2, duration: reducedMotion ? 0 : 200 })}
          aria-label={messages.canvasFitView()}
        >
          <Scan size={15} />
        </button>
      </TooltipHint>
      <TooltipHint label={messages.canvasSearchTriggerTitle()} sideOffset={10}>
        <button
          className={iconBtnClass}
          type="button"
          data-testid="canvas-search-trigger"
          onClick={() => searchContext.openSearch()}
          aria-label={messages.canvasSearchTriggerAriaLabel()}
        >
          <Search size={15} />
        </button>
      </TooltipHint>
      <Menu
        open={visibilityMenuOpen}
        onOpenChange={(nextOpen) => {
          if (nextOpen) setVisibilityTooltipOpen(false);
          setVisibilityMenuOpen(nextOpen);
        }}
      >
        <TooltipHint
          label={visibilityLabel}
          sideOffset={10}
          open={!visibilityMenuOpen && visibilityTooltipOpen}
          onOpenChange={setVisibilityTooltipOpen}
          disabled={visibilityMenuOpen}
        >
          <MenuTrigger
            type="button"
            className={cn(
              toolBtnBaseClass,
              visibilityMode === "all" ? toolBtnRestingClass : toolBtnActiveClass,
            )}
            data-testid="canvas-connection-visibility-trigger"
            aria-label={visibilityLabel}
          >
            <VisibilityIcon size={15} />
          </MenuTrigger>
        </TooltipHint>
        <MenuContent
          side="top"
          align="center"
          sideOffset={10}
          open={visibilityMenuOpen}
          className="min-w-[172px]"
          data-testid="canvas-connection-visibility-menu"
          aria-label={visibilityLabel}
        >
          <MenuRadioGroup
            value={visibilityMode}
            onValueChange={(value) => {
              if (isConnectionVisibilityMode(value)) connectionVisibility.setMode(value);
            }}
          >
            {visibilityOptions.map(({ mode, label, Icon }) => (
              <MenuRadioItem
                key={mode}
                value={mode}
                testID={`canvas-connection-visibility-${mode}`}
                icon={<Icon size={15} />}
              >
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <TooltipHint label={messages.canvasMinimapToggleTitle()} sideOffset={10}>
        <button
          className={cn(toolBtnBaseClass, minimapOpen ? toolBtnActiveClass : toolBtnRestingClass)}
          type="button"
          data-testid="canvas-minimap-toggle"
          aria-pressed={minimapOpen}
          aria-label={messages.canvasMinimapToggleAriaLabel()}
          onClick={() => minimap.toggle()}
        >
          <MapIcon size={15} />
        </button>
      </TooltipHint>
    </Panel>
  );
});
