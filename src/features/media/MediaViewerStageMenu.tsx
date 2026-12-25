import type { ReactElement } from "react";
import {
  AudioLines,
  Crop,
  Download,
  Gauge,
  Info,
  Paintbrush,
  PencilLine,
  Rotate3d,
  Scissors,
  SlidersHorizontal,
  Stamp,
  Type,
} from "@/components/ui/icons";
import { ContextMenu, MenuItem, useMenuFocusReturn } from "@/components/ui/menu";
import type { VideoExtractFrameMode } from "@/components/shared/videoFrameExtract";
import type { DerivedImageEditMode } from "@/components/shared/workspaceContracts";
import { useLocale } from "@/lib/i18n";
import type { ViewerStageMenuState } from "./MediaViewerStage";
import { ViewerExtractFrameStageSubmenu } from "./ViewerExtractFrameControls";

export interface MediaViewerStageMenuProps {
  menu: ViewerStageMenuState;
  metadataAvailable: boolean;
  infoMenuLabel: string;
  exportBusy: boolean;
  onClose: () => void;
  onExport: () => void;
  onEditImage?: (mode: DerivedImageEditMode) => void;
  onTrimVideo?: () => void;
  onSpeedVideo?: () => void;
  onFadeAudio?: () => void;
  onMuxAudio?: () => void;
  onOverlayText?: () => void;
  onWatermarkVideo?: () => void;
  extractFrame?: {
    readonly currentTimeMs: number;
    readonly disabled: boolean;
    readonly onSelect: (mode: VideoExtractFrameMode) => void;
  };
  onToggleMetadata: () => void;
}

export function MediaViewerStageMenu({
  menu,
  metadataAvailable,
  infoMenuLabel,
  exportBusy,
  onClose,
  onExport,
  onEditImage,
  onTrimVideo,
  onSpeedVideo,
  onFadeAudio,
  onMuxAudio,
  onOverlayText,
  onWatermarkVideo,
  extractFrame,
  onToggleMetadata,
}: MediaViewerStageMenuProps): ReactElement {
  const { messages } = useLocale();
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
  });
  const runAction = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      align="start"
      side="bottom"
      sideOffset={6}
      finalFocus={focusReturn.finalFocus}
      testID="viewer-stage-menu"
      ariaLabel={messages.viewerStageMenuAriaLabel()}
    >
      <MenuItem
        testID="viewer-stage-export"
        icon={<Download size={15} />}
        disabled={exportBusy}
        onClick={() => runAction(onExport)}
      >
        {exportBusy ? messages.viewerActionSavingMenu() : messages.viewerActionSaveAs()}
      </MenuItem>
      {extractFrame ? (
        <ViewerExtractFrameStageSubmenu
          currentTimeMs={extractFrame.currentTimeMs}
          disabled={extractFrame.disabled}
          onSelect={(mode) => runAction(() => extractFrame.onSelect(mode))}
        />
      ) : null}
      {onTrimVideo ? (
        <MenuItem
          testID="viewer-stage-trim-video"
          icon={<Scissors size={15} />}
          onClick={() => runAction(onTrimVideo)}
        >
          {messages.canvasMenuTrimVideo()}
        </MenuItem>
      ) : null}
      {onSpeedVideo ? (
        <MenuItem
          testID="viewer-stage-speed-video"
          icon={<Gauge size={15} />}
          onClick={() => runAction(onSpeedVideo)}
        >
          {messages.canvasMenuSpeedVideo()}
        </MenuItem>
      ) : null}
      {onFadeAudio ? (
        <MenuItem
          testID="viewer-stage-fade-audio"
          icon={<SlidersHorizontal size={15} />}
          onClick={() => runAction(onFadeAudio)}
        >
          {messages.canvasMenuAudioFade()}
        </MenuItem>
      ) : null}
      {onMuxAudio ? (
        <MenuItem
          testID="viewer-stage-mux-audio"
          icon={<AudioLines size={15} />}
          onClick={() => runAction(onMuxAudio)}
        >
          {messages.canvasMenuMuxAudio()}
        </MenuItem>
      ) : null}
      {onOverlayText ? (
        <MenuItem
          testID="viewer-stage-overlay-text"
          icon={<Type size={15} />}
          onClick={() => runAction(onOverlayText)}
        >
          {messages.canvasMenuOverlayText()}
        </MenuItem>
      ) : null}
      {onWatermarkVideo ? (
        <MenuItem
          testID="viewer-stage-watermark-video"
          icon={<Stamp size={15} />}
          onClick={() => runAction(onWatermarkVideo)}
        >
          {messages.canvasMenuWatermarkVideo()}
        </MenuItem>
      ) : null}
      {onEditImage ? (
        <>
          <MenuItem
            testID="viewer-stage-crop"
            icon={<Crop size={15} />}
            onClick={() => runAction(() => onEditImage("crop"))}
          >
            {messages.canvasMenuCrop()}
          </MenuItem>
          <MenuItem
            testID="viewer-stage-annotate"
            icon={<PencilLine size={15} />}
            onClick={() => runAction(() => onEditImage("annotate"))}
          >
            {messages.canvasMenuAnnotate()}
          </MenuItem>
          <MenuItem
            testID="viewer-stage-inpaint"
            icon={<Paintbrush size={15} />}
            onClick={() => runAction(() => onEditImage("inpaint"))}
          >
            {messages.canvasMenuInpaint()}
          </MenuItem>
          <MenuItem
            testID="viewer-stage-angle"
            icon={<Rotate3d size={15} />}
            onClick={() => runAction(() => onEditImage("angle"))}
          >
            {messages.canvasMenuAngle()}
          </MenuItem>
        </>
      ) : null}
      {metadataAvailable ? (
        <MenuItem
          testID="viewer-stage-metadata"
          icon={<Info size={15} />}
          onClick={() => runAction(onToggleMetadata)}
        >
          {infoMenuLabel}
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}
