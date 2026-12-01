import { useEffect, useRef } from "react";
import { RotateCcw, SlidersHorizontal, Trash2 } from "@/components/ui/icons";
import { ContextMenu, MenuItem, type MenuAnchor } from "@/components/ui/menu";
import type { NodeVersion } from "@/mygo";

export interface VersionContextMenuState {
  version: NodeVersion;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
  fallbackFocus: HTMLElement | null;
}

export function VersionContextMenu({
  menu,
  selected,
  taskLocked,
  onClose,
  onSwitch,
  onApply,
  onDelete,
}: {
  menu: VersionContextMenuState;
  selected: boolean;
  taskLocked: boolean;
  onClose: () => void;
  onSwitch: (version: NodeVersion) => void;
  onApply: (version: NodeVersion) => void;
  onDelete: (version: NodeVersion) => void;
}) {
  const suppressFocusReturn = useRef(false);

  useEffect(() => {
    suppressFocusReturn.current = false;
  }, [menu]);

  const runAction = (handoffFocus: boolean, action: () => void) => {
    suppressFocusReturn.current = handoffFocus;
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
      finalFocus={() => {
        if (suppressFocusReturn.current) return false;
        if (menu.returnFocus?.isConnected) return menu.returnFocus;
        return menu.fallbackFocus?.isConnected ? menu.fallbackFocus : true;
      }}
      className="version-context-menu"
      testID="version-context-menu"
      ariaLabel={`版本 V${menu.version.version_number} 菜单`}
    >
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
      <MenuItem
        testID="version-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked || selected}
        onClick={() => runAction(false, () => onDelete(menu.version))}
      >
        删除版本
      </MenuItem>
    </ContextMenu>
  );
}
