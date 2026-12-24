import type { ReactElement } from "react";
import { Folder, FolderOpen, Pencil } from "@/components/ui/icons";
import { MenuItem, MenuSeparator } from "@/components/ui/menu";
import { activeMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  CANVAS_GROUP_COLOR_KEYS,
  canvasGroupColorLabel,
  type CanvasGroupColorKey,
} from "./canvasGroupColors";

interface GroupContextMenuItemsOptions {
  groupID: string;
  groupColor: CanvasGroupColorKey;
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onClose: () => void;
  onRenameGroup?: (groupID: string) => void;
  onUpdateGroupColor?: (groupID: string, color: CanvasGroupColorKey) => void;
  onUngroup?: (groupID: string) => void;
}

export function renderGroupContextMenuItems({
  groupID,
  groupColor,
  runAction,
  onClose,
  onRenameGroup,
  onUpdateGroupColor,
  onUngroup,
}: GroupContextMenuItemsOptions): ReactElement {
  const messages = activeMessages();
  return (
    <>
      {onRenameGroup ? (
        <MenuItem
          testID="group-context-rename"
          icon={<Pencil size={15} />}
          onClick={() => runAction(true, () => onRenameGroup(groupID))}
        >
          {messages.sharedActionRename()}
        </MenuItem>
      ) : null}
      {onUpdateGroupColor ? (
        <>
          <span className="ui-menu-section" role="presentation">
            {messages.canvasMenuGroupColor()}
          </span>
          <div
            className="flex items-center gap-1.5 px-2.5 py-1.5"
            role="group"
            aria-label={messages.canvasMenuGroupColor()}
          >
            {CANVAS_GROUP_COLOR_KEYS.map((colorKey) => {
              const label = canvasGroupColorLabel(colorKey, messages);
              const selected = colorKey === groupColor;
              return (
                <button
                  key={colorKey}
                  type="button"
                  className={cn("canvas-group-color-swatch", selected && "is-selected")}
                  data-testid={`group-context-color-${colorKey}`}
                  aria-label={messages.canvasGroupColorOptionAriaLabel(label)}
                  aria-pressed={selected}
                  title={label}
                  onClick={() =>
                    runAction(false, () => {
                      onClose();
                      if (!selected) onUpdateGroupColor(groupID, colorKey);
                    })
                  }
                >
                  <span
                    className="canvas-group-color-dot"
                    data-swatch-color={colorKey}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {onUngroup ? (
        <>
          <MenuSeparator />
          <MenuItem
            testID="group-context-ungroup"
            icon={<Folder size={15} />}
            onClick={() => runAction(false, () => onUngroup(groupID))}
          >
            {messages.canvasMenuUngroup()}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

interface GroupMembershipMenuItemOptions {
  ungroupTestID: string;
  groupTestID: string;
  removeTestID: string;
  fullGroupID?: string | null;
  hasGroupedMember?: boolean;
  nodeIDs: string[];
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onUngroup?: (groupID: string) => void;
  onGroupNodes?: (nodeIDs: string[]) => void;
  onRemoveFromGroup?: (nodeIDs: string[]) => void;
}

export function renderGroupMembershipMenuItem({
  ungroupTestID,
  groupTestID,
  removeTestID,
  fullGroupID,
  hasGroupedMember = false,
  nodeIDs,
  runAction,
  onUngroup,
  onGroupNodes,
  onRemoveFromGroup,
}: GroupMembershipMenuItemOptions): ReactElement | null {
  const messages = activeMessages();
  const removeItem =
    hasGroupedMember && onRemoveFromGroup ? (
      <MenuItem
        testID={removeTestID}
        icon={<FolderOpen size={15} />}
        onClick={() => runAction(false, () => onRemoveFromGroup(nodeIDs))}
      >
        {messages.canvasMenuRemoveFromGroup()}
      </MenuItem>
    ) : null;
  let primaryItem: ReactElement | null = null;
  if (fullGroupID && onUngroup) {
    primaryItem = (
      <MenuItem
        testID={ungroupTestID}
        icon={<Folder size={15} />}
        onClick={() => runAction(false, () => onUngroup(fullGroupID))}
      >
        {messages.canvasMenuUngroup()}
      </MenuItem>
    );
  } else if (nodeIDs.length > 0 && onGroupNodes) {
    primaryItem = (
      <MenuItem
        testID={groupTestID}
        icon={<Folder size={15} />}
        onClick={() => runAction(false, () => onGroupNodes(nodeIDs))}
      >
        {messages.canvasMenuGroup()}
      </MenuItem>
    );
  }
  if (!removeItem && !primaryItem) return null;
  return (
    <>
      {removeItem}
      {primaryItem}
    </>
  );
}
