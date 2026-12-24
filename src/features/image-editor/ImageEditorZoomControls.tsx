import { Button } from "@/components/ui/button";
import { Maximize, ZoomIn, ZoomOut } from "@/components/ui/icons";
import { formatPercent } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import type { ImageEditorToolbarContext } from "./ImageEditorShell";

export interface ImageEditorZoomControlsProps {
  readonly toolbar: ImageEditorToolbarContext;
}

export function ImageEditorZoomControls({
  toolbar,
}: ImageEditorZoomControlsProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <div className="flex flex-none items-center gap-1">
      <Button
        variant="icon"
        size="xs"
        aria-label={messages.imageEditorZoomOut()}
        disabled={!toolbar.canZoomOut}
        onClick={toolbar.zoomOut}
      >
        <ZoomOut size={14} aria-hidden="true" />
      </Button>
      <span
        data-testid="image-editor-zoom"
        className="image-editor-readout min-w-[40px] text-center"
      >
        {formatPercent(toolbar.zoom, { maximumFractionDigits: 0 })}
      </span>
      <Button
        variant="icon"
        size="xs"
        aria-label={messages.imageEditorZoomIn()}
        disabled={!toolbar.canZoomIn}
        onClick={toolbar.zoomIn}
      >
        <ZoomIn size={14} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="xs"
        aria-label={messages.imageEditorFitToView()}
        disabled={!toolbar.ready}
        onClick={toolbar.fitToView}
      >
        <Maximize size={13} aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="xs" disabled={!toolbar.ready} onClick={toolbar.setActualSize}>
        {messages.imageEditorActualSize()}
      </Button>
    </div>
  );
}
