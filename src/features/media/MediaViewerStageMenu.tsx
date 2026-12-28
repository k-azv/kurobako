import type { ReactElement } from "react";
import { Download, Info, Pencil } from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSubmenu,
  MenuSubmenuContent,
  MenuSubmenuTrigger,
  useMenuFocusReturn,
} from "@/components/ui/menu";
import {
  MediaEditMenuItems,
  type MediaEditActionHandlers,
  type MediaEditCapabilities,
} from "@/components/shared/MediaEditMenuItems";
import type { VideoExtractFrameMode } from "@/components/shared/videoFrameExtract";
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
  editCapabilities?: MediaEditCapabilities;
  editHandlers?: MediaEditActionHandlers;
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
  editCapabilities,
  editHandlers,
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

  const wrappedHandlers: MediaEditActionHandlers = {
    onCrop: editHandlers?.onCrop ? () => runAction(editHandlers.onCrop!) : undefined,
    onAnnotate: editHandlers?.onAnnotate ? () => runAction(editHandlers.onAnnotate!) : undefined,
    onInpaint: editHandlers?.onInpaint ? () => runAction(editHandlers.onInpaint!) : undefined,
    onAngle: editHandlers?.onAngle ? () => runAction(editHandlers.onAngle!) : undefined,
    onTrimVideo: editHandlers?.onTrimVideo ? () => runAction(editHandlers.onTrimVideo!) : undefined,
    onSpeedVideo: editHandlers?.onSpeedVideo
      ? () => runAction(editHandlers.onSpeedVideo!)
      : undefined,
    onMuxAudio: editHandlers?.onMuxAudio ? () => runAction(editHandlers.onMuxAudio!) : undefined,
    onOverlayText: editHandlers?.onOverlayText
      ? () => runAction(editHandlers.onOverlayText!)
      : undefined,
    onWatermarkVideo: editHandlers?.onWatermarkVideo
      ? () => runAction(editHandlers.onWatermarkVideo!)
      : undefined,
    onFadeAudio: editHandlers?.onFadeAudio ? () => runAction(editHandlers.onFadeAudio!) : undefined,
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
      {editCapabilities?.hasAny ? (
        <MenuSubmenu>
          <MenuSubmenuTrigger testID="viewer-stage-edit" icon={<Pencil size={15} />}>
            {messages.mediaActionEdit()}
          </MenuSubmenuTrigger>
          <MenuSubmenuContent data-testid="viewer-stage-edit-menu">
            <MediaEditMenuItems
              prefix="viewer-stage"
              capabilities={editCapabilities}
              handlers={wrappedHandlers}
            />
          </MenuSubmenuContent>
        </MenuSubmenu>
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
