import { Button } from "@/components/ui/button";
import { Maximize, ZoomIn, ZoomOut } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatPercent } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { ImageZoomControlsState } from "./imageViewport";

export interface ImageZoomControlsProps {
  readonly controls: ImageZoomControlsState;
  readonly readoutTestID?: string;
  readonly className?: string;
}

export function ImageZoomControls({
  controls,
  readoutTestID = "image-editor-zoom",
  className,
}: ImageZoomControlsProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <div className={cn("flex flex-none items-center gap-1", className)}>
      <TooltipHint label={messages.imageEditorZoomOut()} delay={300} sideOffset={6}>
        <Button
          variant="icon"
          size="xs"
          aria-label={messages.imageEditorZoomOut()}
          disabled={!controls.canZoomOut}
          onClick={controls.zoomOut}
        >
          <ZoomOut size={14} aria-hidden="true" />
        </Button>
      </TooltipHint>
      <span data-testid={readoutTestID} className="image-editor-readout min-w-[40px] text-center">
        {formatPercent(controls.zoom, { maximumFractionDigits: 0 })}
      </span>
      <TooltipHint label={messages.imageEditorZoomIn()} delay={300} sideOffset={6}>
        <Button
          variant="icon"
          size="xs"
          aria-label={messages.imageEditorZoomIn()}
          disabled={!controls.canZoomIn}
          onClick={controls.zoomIn}
        >
          <ZoomIn size={14} aria-hidden="true" />
        </Button>
      </TooltipHint>
      <TooltipHint label={messages.imageEditorFitToView()} delay={300} sideOffset={6}>
        <Button
          variant="ghost"
          size="xs"
          aria-label={messages.imageEditorFitToView()}
          disabled={!controls.ready}
          onClick={controls.fitToView}
        >
          <Maximize size={13} aria-hidden="true" />
        </Button>
      </TooltipHint>
      <Button variant="ghost" size="xs" disabled={!controls.ready} onClick={controls.setActualSize}>
        {messages.imageEditorActualSize()}
      </Button>
    </div>
  );
}
