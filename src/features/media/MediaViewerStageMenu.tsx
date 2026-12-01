import { Download, Info } from "@/components/ui/icons";
import type { ReactElement } from "react";
import { ContextMenu, MenuItem, useMenuFocusReturn, type MenuAnchor } from "@/components/ui/menu";

export interface ViewerStageMenuState {
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

export interface MediaViewerStageMenuProps {
  menu: ViewerStageMenuState;
  metadataAvailable: boolean;
  metadataOpen: boolean;
  onClose: () => void;
  onExport: () => void;
  onToggleMetadata: () => void;
}

export function MediaViewerStageMenu({
  menu,
  metadataAvailable,
  metadataOpen,
  onClose,
  onExport,
  onToggleMetadata,
}: MediaViewerStageMenuProps): ReactElement {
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
      ariaLabel="媒体查看器菜单"
    >
      <MenuItem
        testID="viewer-stage-export"
        icon={<Download size={15} />}
        onClick={() => runAction(onExport)}
      >
        另存为
      </MenuItem>
      {metadataAvailable ? (
        <MenuItem
          testID="viewer-stage-metadata"
          icon={<Info size={15} />}
          onClick={() => runAction(onToggleMetadata)}
        >
          {metadataOpen ? "隐藏生成信息" : "显示生成信息"}
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}
