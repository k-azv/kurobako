import type { ReactElement } from "react";
import { Copy, Download, Folder, FolderOpen, Pencil, Trash2 } from "@/components/ui/icons";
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
  memberIDs: string[];
  taskLocked: boolean;
  canExport: boolean;
  runAction: (handoffFocus: boolean, action: () => void) => void;
  onClose: () => void;
  onRenameGroup?: (groupID: string) => void;
  onUpdateGroupColor?: (groupID: string, color: CanvasGroupColorKey) => void;
  onCopyNodes: (nodeIDs: string[]) => void;
  onExportSelection: (nodeIDs: string[]) => void;
  onUngroup?: (groupID: string) => void;
  onDeleteNodes: (nodeIDs: string[]) => void;
}

export function renderGroupContextMenuItems({
  groupID,
  groupColor,
  memberIDs,
  taskLocked,
  canExport,
  runAction,
  onClose,
  onRenameGroup,
  onUpdateGroupColor,
  onCopyNodes,
  onExportSelection,
  onUngroup,
  onDeleteNodes,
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
      <MenuItem
        testID="group-context-copy"
        icon={<Copy size={15} />}
        onClick={() => runAction(false, () => onCopyNodes(memberIDs))}
      >
        {messages.canvasMenuCopyGroup()}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="group-context-export"
        icon={<Download size={15} />}
        disabled={!canExport}
        onClick={() => runAction(true, () => onExportSelection(memberIDs))}
      >
        {messages.canvasMenuExportGroup()}
      </MenuItem>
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
      <MenuSeparator />
      <MenuItem
        testID="group-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked}
        onClick={() => runAction(false, () => onDeleteNodes(memberIDs))}
      >
        {messages.canvasMenuDeleteGroup()}
      </MenuItem>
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
