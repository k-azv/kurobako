import type { ReactElement } from "react";
import { Eye, RotateCcw, SlidersHorizontal, Trash2 } from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import type { NodeVersion } from "@/mygo";

export interface VersionContextMenuState {
  version: NodeVersion;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
  fallbackFocus: HTMLElement | null;
}

export interface VersionContextMenuProps {
  menu: VersionContextMenuState;
  selected: boolean;
  taskLocked: boolean;
  onClose: () => void;
  onPreview: (version: NodeVersion) => void;
  onSwitch: (version: NodeVersion) => void;
  onApply: (version: NodeVersion) => void;
  onDelete: (version: NodeVersion) => void;
}

export function VersionContextMenu({
  menu,
  selected,
  taskLocked,
  onClose,
  onPreview,
  onSwitch,
  onApply,
  onDelete,
}: VersionContextMenuProps): ReactElement {
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
    fallbackFocus: menu.fallbackFocus,
  });

  const runAction = (handoffFocus: boolean, action: () => void) => {
    if (handoffFocus) focusReturn.handoff();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      side="bottom"
      align="start"
      sideOffset={6}
      finalFocus={focusReturn.finalFocus}
      className="version-context-menu"
      testID="version-context-menu"
      ariaLabel={`版本 V${menu.version.version_number} 菜单`}
    >
      <MenuItem
        testID="version-context-preview"
        icon={<Eye size={15} />}
        disabled={!menu.version.media?.media_url}
        onClick={() => runAction(true, () => onPreview(menu.version))}
      >
        预览此版本
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-switch"
        icon={<RotateCcw size={15} />}
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onSwitch(menu.version))}
      >
        切换到此版本
      </MenuItem>
      <MenuItem
        testID="version-context-apply"
        icon={<SlidersHorizontal size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(false, () => onApply(menu.version))}
      >
        应用配置到草稿
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onDelete(menu.version))}
      >
        删除版本
      </MenuItem>
    </ContextMenu>
  );
}
