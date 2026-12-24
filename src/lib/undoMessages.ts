import type { UndoNoticeParams } from "@/api/client";
import { formatConjunctionList } from "@/lib/formatters";
import { activeMessages } from "@/lib/i18n";

type ActiveMessages = ReturnType<typeof activeMessages>;

export type HistoryDirection = "undo" | "redo";

export function undoKindLabel(kind: string | undefined): string {
  const messages = activeMessages();
  switch (kind) {
    case "move_nodes":
      return messages.undoKindMoveNodes();
    case "create_node":
      return messages.undoKindCreateNode();
    case "delete_selection":
      return messages.undoKindDeleteSelection();
    case "add_reference":
      return messages.undoKindAddReference();
    case "add_references":
      return messages.undoKindAddReferences();
    case "remove_reference":
      return messages.undoKindRemoveReference();
    case "rewire_references":
      return messages.undoKindRewireReferences();
    case "node_content":
      return messages.undoKindNodeContent();
    case "text_body":
      return messages.undoKindTextBody();
    case "edit_config":
      return messages.undoKindEditConfig();
    case "select_version":
      return messages.undoKindSelectVersion();
    case "select_version_with_config":
      return messages.undoKindSelectVersionWithConfig();
    case "rename_node":
      return messages.undoKindRenameNode();
    case "change_node_type":
      return messages.undoKindChangeNodeType();
    case "resize_node":
      return messages.undoKindResizeNode();
    case "paste_nodes":
      return messages.undoKindPasteNodes();
    case "create_group":
      return messages.undoKindCreateGroup();
    case "ungroup":
      return messages.undoKindUngroup();
    case "update_group_members":
      return messages.undoKindUpdateGroupMembers();
    case "rename_group":
      return messages.undoKindRenameGroup();
    case "recolor_group":
      return messages.undoKindRecolorGroup();
    default:
      return "";
  }
}

function positiveCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function skippedFragments(
  messages: ActiveMessages,
  params: UndoNoticeParams | null | undefined,
): string[] {
  if (!params) return [];
  const fragments: string[] = [];
  const nodes = positiveCount(params.skipped_nodes);
  if (nodes > 0) fragments.push(messages.undoNoticeSkippedNodes(nodes));
  const assets = positiveCount(params.skipped_assets);
  if (assets > 0) fragments.push(messages.undoNoticeSkippedAssets(assets));
  const versions = positiveCount(params.skipped_versions);
  if (versions > 0) fragments.push(messages.undoNoticeSkippedVersions(versions));
  const edges = positiveCount(params.skipped_edges);
  if (edges > 0) fragments.push(messages.undoNoticeSkippedEdges(edges));
  return fragments;
}

export function undoNoticeMessage(
  noticeCode: string | undefined,
  noticeParams?: UndoNoticeParams | null,
  direction: HistoryDirection = "undo",
): string {
  const messages = activeMessages();
  const redo = direction === "redo";
  switch (noticeCode) {
    case "already_undone_or_expired":
      return redo
        ? messages.undoNoticeAlreadyUndoneOrExpiredRedo()
        : messages.undoNoticeAlreadyUndoneOrExpired();
    case "superseded_by_newer_edit":
      return redo
        ? messages.undoNoticeSupersededByNewerEditRedo()
        : messages.undoNoticeSupersededByNewerEdit();
    case "create_skipped_has_outputs":
      return redo
        ? messages.undoNoticeCreateSkippedHasOutputsRedo()
        : messages.undoNoticeCreateSkippedHasOutputs();
    case "content_changed_skipped":
      return redo
        ? messages.undoNoticeContentChangedSkippedRedo()
        : messages.undoNoticeContentChangedSkipped();
    case "text_changed_skipped":
      return redo
        ? messages.undoNoticeTextChangedSkippedRedo()
        : messages.undoNoticeTextChangedSkipped();
    case "node_type_changed_skipped":
      return redo
        ? messages.undoNoticeNodeTypeChangedSkippedRedo()
        : messages.undoNoticeNodeTypeChangedSkipped();
    case "prompt_edited_skipped":
      return redo
        ? messages.undoNoticePromptEditedSkippedRedo()
        : messages.undoNoticePromptEditedSkipped();
    case "config_unchanged_or_edited_skipped":
      return redo
        ? messages.undoNoticeConfigUnchangedOrEditedSkippedRedo()
        : messages.undoNoticeConfigUnchangedOrEditedSkipped();
    case "version_content_changed_skipped":
      return redo
        ? messages.undoNoticeVersionContentChangedSkippedRedo()
        : messages.undoNoticeVersionContentChangedSkipped();
    case "version_restored_config_skipped":
      return redo
        ? messages.undoNoticeVersionRestoredConfigSkippedRedo()
        : messages.undoNoticeVersionRestoredConfigSkipped();
    case "restored_with_skipped": {
      const fragments = skippedFragments(messages, noticeParams);
      if (fragments.length === 0) return "";
      return redo
        ? messages.undoNoticeRestoredWithSkippedRedo(formatConjunctionList(fragments))
        : messages.undoNoticeRestoredWithSkipped(formatConjunctionList(fragments));
    }
    case "targets_unavailable_skipped":
      return redo
        ? messages.undoNoticeTargetsUnavailableSkippedRedo()
        : messages.undoNoticeTargetsUnavailableSkipped();
    case "delete_skipped_new_outputs":
      return redo
        ? messages.undoNoticeDeleteSkippedNewOutputsRedo()
        : messages.undoNoticeDeleteSkippedNewOutputs();
    case "reference_changed_skipped":
      return redo
        ? messages.undoNoticeReferenceChangedSkippedRedo()
        : messages.undoNoticeReferenceChangedSkipped();
    case "node_type_locked_skipped":
      return redo
        ? messages.undoNoticeNodeTypeLockedSkippedRedo()
        : messages.undoNoticeNodeTypeLockedSkipped();
    default:
      return "";
  }
}

export function undoSummaryMessage(
  kind: string | undefined,
  nodeName?: string,
  direction: HistoryDirection = "undo",
): string {
  const messages = activeMessages();
  const action = undoKindLabel(kind);
  if (direction === "redo") {
    return nodeName
      ? messages.canvasRedidNodeAction(nodeName, action)
      : messages.canvasRedidAction(action);
  }
  return nodeName
    ? messages.canvasUndidNodeAction(nodeName, action)
    : messages.canvasUndidAction(action);
}
