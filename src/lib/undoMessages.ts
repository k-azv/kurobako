import type { UndoNoticeParams } from "@/api/client";
import { activeLocale, activeMessages } from "@/lib/i18n";

type ActiveMessages = ReturnType<typeof activeMessages>;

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

function listStyle(localeTag: string): "long" | "narrow" {
  return localeTag.toLowerCase().startsWith("zh") ? "narrow" : "long";
}

export function undoNoticeMessage(
  noticeCode: string | undefined,
  noticeParams?: UndoNoticeParams | null,
): string {
  const messages = activeMessages();
  switch (noticeCode) {
    case "already_undone_or_expired":
      return messages.undoNoticeAlreadyUndoneOrExpired();
    case "superseded_by_newer_edit":
      return messages.undoNoticeSupersededByNewerEdit();
    case "create_skipped_has_outputs":
      return messages.undoNoticeCreateSkippedHasOutputs();
    case "content_changed_skipped":
      return messages.undoNoticeContentChangedSkipped();
    case "text_changed_skipped":
      return messages.undoNoticeTextChangedSkipped();
    case "node_type_changed_skipped":
      return messages.undoNoticeNodeTypeChangedSkipped();
    case "prompt_edited_skipped":
      return messages.undoNoticePromptEditedSkipped();
    case "config_unchanged_or_edited_skipped":
      return messages.undoNoticeConfigUnchangedOrEditedSkipped();
    case "version_content_changed_skipped":
      return messages.undoNoticeVersionContentChangedSkipped();
    case "version_restored_config_skipped":
      return messages.undoNoticeVersionRestoredConfigSkipped();
    case "restored_with_skipped": {
      const fragments = skippedFragments(messages, noticeParams);
      if (fragments.length === 0) return "";
      const localeTag = activeLocale();
      const details = new Intl.ListFormat(localeTag, {
        type: "conjunction",
        style: listStyle(localeTag),
      }).format(fragments);
      return messages.undoNoticeRestoredWithSkipped(details);
    }
    default:
      return "";
  }
}

export function undoSummaryMessage(kind: string | undefined, nodeName?: string): string {
  const messages = activeMessages();
  const action = undoKindLabel(kind);
  return nodeName
    ? messages.canvasUndidNodeAction(nodeName, action)
    : messages.canvasUndidAction(action);
}
