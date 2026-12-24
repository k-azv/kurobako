import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { api, type NodeConfig, type PromptToken } from "@/api/client";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { parseAppError } from "@/lib/errorMessages";

export interface DetachedMentionSnapshot {
  readonly valid: boolean;
  readonly beforeTokens: PromptToken[];
  readonly afterTokens: PromptToken[];
  readonly fallbackLabel: string;
}

export interface PendingMentionReplacement {
  readonly originNodeID: string;
  readonly sourceID: string;
  readonly fallbackLabel: string;
  from: number;
  to: number;
  valid: boolean;
  detachedSnapshot: DetachedMentionSnapshot | null;
}

export function createPendingMentionReplacement(
  originNodeID: string,
  sourceID: string,
  fallbackLabel: string,
  from: number,
  to: number,
): PendingMentionReplacement {
  return {
    originNodeID,
    sourceID,
    fallbackLabel,
    from,
    to,
    valid: from >= 0 && to > from,
    detachedSnapshot: null,
  };
}

function isValidMentionRange(doc: ProseMirrorNode, from: number, to: number): boolean {
  if (from < 0 || to <= from || to > doc.content.size) return false;
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if (!$from.parent.isTextblock || !$from.sameParent($to)) return false;
  const text = doc.textBetween(from, to, "\uFFFC", "\uFFFC");
  return text.startsWith("@") && !text.includes("\uFFFC");
}

export function mapPendingMentionReplacement(
  pending: PendingMentionReplacement,
  transaction: Transaction,
): void {
  if (!pending.valid || !transaction.docChanged || pending.detachedSnapshot !== null) return;
  // assoc=1/assoc=-1 将紧贴区间前缘与后缘的新键入留在待替换 @query 之外，避免在途盲打被胶囊吞没
  const nextFrom = transaction.mapping.map(pending.from, 1);
  const nextTo = transaction.mapping.map(pending.to, -1);
  pending.from = nextFrom;
  pending.to = nextTo;
  if (!isValidMentionRange(transaction.doc, nextFrom, nextTo)) {
    pending.valid = false;
  }
}

export function freezePendingMentionReplacement(
  pending: PendingMentionReplacement,
  doc: ProseMirrorNode,
  extractTokens: (node: ProseMirrorNode) => PromptToken[],
): void {
  if (pending.detachedSnapshot !== null) return;
  if (!pending.valid || !isValidMentionRange(doc, pending.from, pending.to)) {
    pending.detachedSnapshot = {
      valid: false,
      beforeTokens: [],
      afterTokens: [],
      fallbackLabel: pending.fallbackLabel,
    };
    return;
  }
  pending.detachedSnapshot = {
    valid: true,
    beforeTokens: extractTokens(doc.cut(0, pending.from)),
    afterTokens: extractTokens(doc.cut(pending.to, doc.content.size)),
    fallbackLabel: pending.fallbackLabel,
  };
}

export function replaceMentionInSnapshot(
  snapshot: DetachedMentionSnapshot,
  slotID: string,
): PromptToken[] | null {
  if (!snapshot.valid) return null;
  return [
    ...snapshot.beforeTokens,
    { type: "ref", slot_id: slotID, fallback_label: snapshot.fallbackLabel },
    ...snapshot.afterTokens,
  ];
}

export function dispatchMentionReplacementWithHistoryBoundary(
  view: EditorView,
  pending: PendingMentionReplacement,
  slotID: string,
): boolean {
  if (!pending.valid || !isValidMentionRange(view.state.doc, pending.from, pending.to)) {
    return false;
  }
  const refNode = view.state.schema.nodes.promptRef?.create({
    slotId: slotID,
    fallbackLabel: pending.fallbackLabel,
  });
  if (!refNode) return false;
  // ProseMirror closeHistory 在应用当前事务步骤前关闭上一个历史组；
  // 因此替换事务先封存前文 @query 组，紧随其后的空 closeHistory 事务再封存胶囊组，防止与后续快速键入合并
  const replaceTr = closeHistory(
    view.state.tr.replaceWith(pending.from, pending.to, refNode).scrollIntoView(),
  );
  view.dispatch(replaceTr);
  view.dispatch(closeHistory(view.state.tr));
  return true;
}

export interface MentionEditorTarget {
  readonly getView: () => EditorView | null;
  readonly canDispatch: (originNodeID: string) => boolean;
}

export function applyPendingMentionReplacement(
  pending: PendingMentionReplacement,
  slotID: string,
  target: MentionEditorTarget,
  applyDetachedTokens: (tokens: PromptToken[]) => void,
): boolean {
  if (pending.detachedSnapshot !== null) {
    const detachedTokens = replaceMentionInSnapshot(pending.detachedSnapshot, slotID);
    if (!detachedTokens) return false;
    applyDetachedTokens(detachedTokens);
    return true;
  }
  const view = target.getView();
  if (!view || !target.canDispatch(pending.originNodeID)) return false;
  return dispatchMentionReplacementWithHistoryBoundary(view, pending, slotID);
}

export interface LinkCanvasNodeFromMentionOptions {
  readonly sourceNodeID: string;
  readonly targetNodeID: string;
  readonly expectedSession: number;
  readonly isReadOnly: () => boolean;
  readonly isCurrentSession: (session: number) => boolean;
  readonly acceptOriginRevision: (config: NodeConfig) => boolean;
  readonly applyConfig: (config: NodeConfig) => boolean;
  readonly clearMutationErrorState: () => void;
  readonly reportMutationError: (cause: unknown, expectedSession: number) => void;
  readonly setError: (message: string) => void;
}

// @ 建连不调用 flushEntityWriter 提前结算提示词编辑会话，也不递增 pendingMutations 以保持生成按钮可点击进入等待屏障
export async function linkCanvasNodeFromMention(
  options: LinkCanvasNodeFromMentionOptions,
): Promise<{ ok: boolean; slotID?: string; newlyLinked: boolean }> {
  const {
    sourceNodeID,
    targetNodeID,
    expectedSession,
    isReadOnly,
    isCurrentSession,
    acceptOriginRevision,
    applyConfig,
    clearMutationErrorState,
    reportMutationError,
    setError,
  } = options;
  if (isReadOnly()) return { ok: false, newlyLinked: false };
  if (isCurrentSession(expectedSession)) {
    setError("");
    clearMutationErrorState();
  }
  try {
    return await enqueueEntityWrite(targetNodeID, async () => {
      try {
        const { config: saved, slot_id: slotID } = await api.nodes.addPickerNodeReference(
          sourceNodeID,
          targetNodeID,
        );
        acceptOriginRevision(saved);
        if (isCurrentSession(expectedSession)) {
          applyConfig(saved);
          clearMutationErrorState();
        }
        return { ok: true, slotID, newlyLinked: true };
      } catch (cause) {
        if (parseAppError(cause)?.code !== "node_already_referenced") throw cause;
        const latest = await api.nodes.getNodeConfig(targetNodeID);
        acceptOriginRevision(latest);
        if (isCurrentSession(expectedSession)) {
          applyConfig(latest);
        }
        const existing = latest.references.find(
          (slot) => slot.kind === "node_reference" && slot.source_node_id === sourceNodeID,
        );
        if (!existing?.id) throw cause;
        if (isCurrentSession(expectedSession)) {
          clearMutationErrorState();
        }
        return { ok: true, slotID: existing.id, newlyLinked: false };
      }
    });
  } catch (cause) {
    reportMutationError(cause, expectedSession);
    return { ok: false, newlyLinked: false };
  }
}

export interface AttachDesignSheetFromMentionOptions {
  readonly designSheetID: string;
  readonly targetNodeID: string;
  readonly expectedSession: number;
  readonly isReadOnly: () => boolean;
  readonly isCurrentSession: (session: number) => boolean;
  readonly getExpectedRevision: () => number;
  readonly acceptOriginRevision: (config: NodeConfig) => boolean;
  readonly applyConfig: (config: NodeConfig) => boolean;
  readonly clearMutationErrorState: () => void;
  readonly reportMutationError: (cause: unknown, expectedSession: number) => void;
  readonly setError: (message: string) => void;
}

export async function attachDesignSheetFromMention(
  options: AttachDesignSheetFromMentionOptions,
): Promise<{ ok: boolean; slotID?: string; newlyAttached: boolean }> {
  const {
    designSheetID,
    targetNodeID,
    expectedSession,
    isReadOnly,
    isCurrentSession,
    getExpectedRevision,
    acceptOriginRevision,
    applyConfig,
    clearMutationErrorState,
    reportMutationError,
    setError,
  } = options;
  if (isReadOnly()) return { ok: false, newlyAttached: false };
  if (isCurrentSession(expectedSession)) {
    setError("");
    clearMutationErrorState();
  }
  try {
    return await enqueueEntityWrite(targetNodeID, async () => {
      try {
        const { config: saved, slot_id: slotID } = await api.nodes.addConfigDesignSheetReference(
          targetNodeID,
          designSheetID,
          getExpectedRevision(),
        );
        acceptOriginRevision(saved);
        if (isCurrentSession(expectedSession)) {
          applyConfig(saved);
          clearMutationErrorState();
        }
        return { ok: true, slotID, newlyAttached: true };
      } catch (cause) {
        const code = parseAppError(cause)?.code;
        if (code !== "design_sheet_already_referenced" && code !== "config_revision_conflict") {
          throw cause;
        }
        const latest = await api.nodes.getNodeConfig(targetNodeID);
        const existing = latest.references.find(
          (slot) => slot.kind === "design_sheet" && slot.design_sheet_id === designSheetID,
        );
        if (!existing?.id || !acceptOriginRevision(latest)) throw cause;
        if (isCurrentSession(expectedSession)) {
          applyConfig(latest);
          clearMutationErrorState();
        }
        return { ok: true, slotID: existing.id, newlyAttached: false };
      }
    });
  } catch (cause) {
    reportMutationError(cause, expectedSession);
    return { ok: false, newlyAttached: false };
  }
}
