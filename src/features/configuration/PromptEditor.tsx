import { type Editor, type JSONContent } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { ConfigReferenceAdmission, PromptToken } from "@/api/client";
import { ImeComposition, isImeComposingKeyEvent } from "@/lib/imeComposition";
import { activeMessages, useLocale } from "@/lib/i18n";
import { parseStructuredPromptPasteHTML, promptTokensEqual } from "@/lib/promptTokens";
import { stopLocalUndoRedoEvent } from "@/lib/uiTargets";
import type { ReferenceAssetChoice } from "./canvasReferenceChoices";
import {
  createPendingMentionReplacement,
  dispatchMentionReplacementWithHistoryBoundary,
  freezePendingMentionReplacement,
  mapPendingMentionReplacement,
  replaceMentionInSnapshot,
  type PendingMentionReplacement,
} from "./promptMentionLink";
import {
  PromptMentionMenu,
  resolveMentionAnchorCoords,
  type MentionAnchorCoords,
} from "./PromptMentionMenu";
import {
  buildPromptMentionGroups,
  type PromptMentionGroups,
  type PromptMentionOption,
  type PromptReferenceCatalog,
} from "./promptReferences";
import { PromptRefContext, PromptRefNode, type PromptRefContextValue } from "./PromptRefNode";

const EMPTY_REFERENCE_CATALOG: PromptReferenceCatalog = {
  items: [],
  bySlotID: new Map(),
};

export function promptTextToDocument(text: string): JSONContent {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return {
    type: "doc",
    content: lines.map((line) =>
      line
        ? {
            type: "paragraph",
            content: [{ type: "text", text: line }],
          }
        : { type: "paragraph" },
    ),
  };
}

function promptTokensToDocument(tokens: readonly PromptToken[]): JSONContent {
  const paragraphs: JSONContent[][] = [[]];
  for (const token of tokens) {
    if (token.type === "ref") {
      paragraphs[paragraphs.length - 1]!.push({
        type: "promptRef",
        attrs: {
          slotId: token.slot_id ?? "",
          fallbackLabel: token.fallback_label ?? "",
        },
      });
      continue;
    }
    const text = (token.text ?? "").replace(/\r\n?/g, "\n");
    if (!text) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (index > 0) paragraphs.push([]);
      const line = lines[index]!;
      if (line) {
        paragraphs[paragraphs.length - 1]!.push({ type: "text", text: line });
      }
    }
  }
  return {
    type: "doc",
    content: paragraphs.map((content) =>
      content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" },
    ),
  };
}

// 直接遍历 ProseMirror 文档节点提取纯文本，避免每次按键构造整棵 JSON AST
export function proseMirrorDocToText(doc: ProseMirrorNode): string {
  const count = doc.childCount;
  if (count === 0) return "";
  if (count === 1) return proseMirrorBlockText(doc.firstChild!);
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(proseMirrorBlockText(doc.child(index)));
  }
  return lines.join("\n");
}

function proseMirrorBlockText(node: ProseMirrorNode): string {
  if (node.isText) return node.text ?? "";
  if (node.type.name === "hardBreak") return "\n";
  const count = node.childCount;
  if (count === 0) return "";
  if (count === 1 && node.firstChild?.isText) return node.firstChild.text ?? "";
  let result = "";
  for (let index = 0; index < count; index += 1) {
    result += proseMirrorBlockText(node.child(index));
  }
  return result;
}

function proseMirrorDocToTokens(doc: ProseMirrorNode): PromptToken[] {
  const tokens: PromptToken[] = [];
  let textBuffer = "";
  const flushText = () => {
    if (!textBuffer) return;
    tokens.push({ type: "text", text: textBuffer });
    textBuffer = "";
  };

  for (let blockIndex = 0; blockIndex < doc.childCount; blockIndex += 1) {
    if (blockIndex > 0) textBuffer += "\n";
    const block = doc.child(blockIndex);
    block.forEach((child) => {
      if (child.isText) {
        textBuffer += child.text ?? "";
      } else if (child.type.name === "hardBreak") {
        textBuffer += "\n";
      } else if (child.type.name === "promptRef") {
        flushText();
        tokens.push({
          type: "ref",
          slot_id: String(child.attrs.slotId ?? ""),
          fallback_label: String(child.attrs.fallbackLabel ?? ""),
        });
      }
    });
  }
  flushText();
  return tokens;
}

interface MentionMatch {
  from: number;
  to: number;
  query: string;
}

interface MentionPopoverState extends MentionAnchorCoords {
  match: MentionMatch;
  activeIndex: number;
}

const MENTION_DISALLOWED_PREV_RE = /[A-Za-z0-9._%+-]/;

function detectMentionMatch(state: EditorState): MentionMatch | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\uFFFC", "\uFFFC");
  const atIndex = textBefore.lastIndexOf("@");
  if (atIndex < 0) return null;
  if (atIndex > 0 && MENTION_DISALLOWED_PREV_RE.test(textBefore[atIndex - 1]!)) return null;
  const query = textBefore.slice(atIndex + 1);
  if (/[\s\uFFFC]/.test(query)) return null;
  const from = $from.pos - (textBefore.length - atIndex);
  return { from, to: $from.pos, query };
}

function findLastTokensIndex(
  queue: readonly PromptToken[][],
  target: readonly PromptToken[],
): number {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (promptTokensEqual(queue[index]!, target)) return index;
  }
  return -1;
}

export interface MentionCanvasNodeConfig {
  readonly choices: readonly ReferenceAssetChoice[];
  readonly currentNodeID?: string;
  readonly referencedNodeIDs?: readonly string[];
  readonly referenceAdmission?: ConfigReferenceAdmission;
  readonly reservedUploadKinds?: Record<string, number>;
  readonly modelBlockReason?: string;
  readonly loading?: boolean;
}

export type ApplyMentionSlotFn = (
  slotID: string,
  applyDetachedTokens: (tokens: PromptToken[]) => void,
) => boolean;

export interface PromptEditorHandle {
  flushPendingComposition: () => void;
  waitForComposition: () => Promise<void>;
  cancelPendingComposition: () => void;
  freezePendingMentionLinks: () => void;
}

export interface PromptEditorProps {
  nodeID: string;
  resetKey: string;
  value: PromptToken[];
  references?: PromptReferenceCatalog;
  canvasNodes?: MentionCanvasNodeConfig;
  readOnly: boolean;
  disabled: boolean;
  onChange: (value: PromptToken[]) => void;
  onBlur?: () => void;
  onHighlightSlot?: (slotID: string | null) => void;
  onMentionOpenChange?: (open: boolean) => void;
  onLinkCanvasNode?: (
    sourceNodeID: string,
    fallbackLabel: string,
    applySlot: ApplyMentionSlotFn,
  ) => Promise<boolean>;
}

type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

interface PromptEditorHandlers {
  nodeID: string;
  onChange: (value: PromptToken[]) => void;
  onBlur?: () => void;
  readOnly: boolean;
  disabled: boolean;
}

function createExternalEditorState(
  instance: EditorInstance,
  tokens: readonly PromptToken[],
): EditorState {
  return EditorState.create({
    schema: instance.schema,
    doc: instance.schema.nodeFromJSON(promptTokensToDocument(tokens)),
    plugins: instance.state.plugins,
  });
}

function createPreservedSelectionState(
  instance: EditorInstance,
  tokens: readonly PromptToken[],
): EditorState {
  const doc = instance.schema.nodeFromJSON(promptTokensToDocument(tokens));
  const maxPos = doc.content.size;
  const anchor = Math.min(instance.state.selection.anchor, maxPos);
  const head = Math.min(instance.state.selection.head, maxPos);
  return EditorState.create({
    schema: instance.schema,
    doc,
    selection: TextSelection.between(doc.resolve(anchor), doc.resolve(head)),
    plugins: instance.state.plugins,
  });
}

export const PromptEditor = memo(
  forwardRef<PromptEditorHandle, PromptEditorProps>(function PromptEditor(
    {
      nodeID,
      resetKey,
      value,
      references = EMPTY_REFERENCE_CATALOG,
      canvasNodes,
      readOnly,
      disabled,
      onChange,
      onBlur,
      onHighlightSlot,
      onMentionOpenChange,
      onLinkCanvasNode,
    }: PromptEditorProps,
    ref: Ref<PromptEditorHandle>,
  ) {
    const handlers = useRef<PromptEditorHandlers>({
      nodeID,
      onChange,
      onBlur,
      readOnly: readOnly || disabled,
      disabled,
    });
    // 暂存近期通过 onUpdate 发出但尚未被 React 回传的值，防止旧 render 覆盖输入与历史
    const emittedQueue = useRef<PromptToken[][]>([value]);
    const lastSyncedTokens = useRef<PromptToken[]>(value);
    const latestProps = useRef({ value, resetKey, nodeID });
    const lastEditor = useRef<ReturnType<typeof useEditor>>(null);
    const editorRef = useRef<ReturnType<typeof useEditor>>(null);
    const editorHostRef = useRef<HTMLDivElement>(null);
    const appliedResetKey = useRef(resetKey);
    const appliedNodeID = useRef(nodeID);
    const compositionRef = useRef<ImeComposition | null>(null);
    const preComposeValue = useRef<PromptToken[]>(value);
    const lastValidLabelsRef = useRef<Map<string, string>>(new Map());
    const referencesRef = useRef(references);
    referencesRef.current = references;
    const canvasNodesRef = useRef(canvasNodes);
    canvasNodesRef.current = canvasNodes;
    const onLinkCanvasNodeRef = useRef(onLinkCanvasNode);
    onLinkCanvasNodeRef.current = onLinkCanvasNode;
    const pendingMentionLinksRef = useRef<Set<PendingMentionReplacement>>(new Set());

    const [mentionState, setMentionState] = useState<MentionPopoverState | null>(null);
    const mentionStateRef = useRef<MentionPopoverState | null>(null);
    const dismissedAtPosRef = useRef<number | null>(null);
    const wasMentionOpenRef = useRef(false);
    const mentionMenuID = useId();

    if (appliedNodeID.current !== nodeID) {
      lastValidLabelsRef.current = new Map();
    }
    for (const item of references.items) {
      if (item.valid && item.slotID) {
        lastValidLabelsRef.current.set(item.slotID, item.displayName);
      }
    }

    // 跨节点切换时保留旧节点回调，待 useLayoutEffect 冲刷完旧节点组合态后再切换
    if (handlers.current.nodeID === nodeID) {
      handlers.current = {
        nodeID,
        onChange,
        onBlur,
        readOnly: readOnly || disabled,
        disabled,
      };
    }
    latestProps.current = { value, resetKey, nodeID };

    const closeMention = useCallback(() => {
      mentionStateRef.current = null;
      setMentionState((current) => (current ? null : current));
    }, []);

    const buildMentionGroupsForQuery = useCallback((query: string): PromptMentionGroups => {
      const canvas = canvasNodesRef.current;
      return buildPromptMentionGroups({
        attachedItems: referencesRef.current.items,
        canvasChoices: canvas?.choices,
        query,
        currentNodeID: canvas?.currentNodeID,
        referencedNodeIDs: canvas?.referencedNodeIDs,
        referenceAdmission: canvas?.referenceAdmission,
        reservedUploadKinds: canvas?.reservedUploadKinds,
        modelBlockReason: canvas?.modelBlockReason,
        canvasLoading: canvas?.loading,
      });
    }, []);

    const freezePendingMentionLinks = useCallback(() => {
      const instance = editorRef.current;
      if (!instance || instance.isDestroyed) return;
      for (const pending of pendingMentionLinksRef.current) {
        freezePendingMentionReplacement(pending, instance.state.doc, proseMirrorDocToTokens);
      }
    }, []);

    const syncMentionFromEditor = useCallback(
      (instance: EditorInstance, transaction?: Transaction) => {
        if (
          handlers.current.readOnly ||
          compositionRef.current?.isActive ||
          (instance.view.composing && instance.view.hasFocus())
        ) {
          closeMention();
          return;
        }
        const match = detectMentionMatch(instance.state);
        if (!match) {
          dismissedAtPosRef.current = null;
          closeMention();
          return;
        }
        if (dismissedAtPosRef.current === match.from) {
          const touchedTrigger =
            transaction?.docChanged &&
            transaction.steps.some((step) => {
              const range = step as { from?: number; to?: number };
              return (
                typeof range.from === "number" &&
                typeof range.to === "number" &&
                range.from <= match.from &&
                range.to >= match.from
              );
            });
          if (!touchedTrigger) {
            closeMention();
            return;
          }
          dismissedAtPosRef.current = null;
        }
        dismissedAtPosRef.current = null;
        const coords = resolveMentionAnchorCoords(instance, match.to);
        const groups = buildMentionGroupsForQuery(match.query);
        const previous = mentionStateRef.current;
        const sameTrigger =
          previous && previous.match.from === match.from && previous.match.query === match.query;
        const nextIndex = sameTrigger
          ? Math.min(previous.activeIndex, Math.max(0, groups.selectableOptions.length - 1))
          : 0;
        const next: MentionPopoverState = {
          match,
          activeIndex: nextIndex,
          ...coords,
        };
        mentionStateRef.current = next;
        setMentionState(next);
      },
      [buildMentionGroupsForQuery, closeMention],
    );

    const selectMentionOption = useCallback((option: PromptMentionOption) => {
      const instance = editorRef.current;
      const activeMention = mentionStateRef.current;
      if (!instance || instance.isDestroyed || !activeMention || handlers.current.readOnly) {
        return;
      }
      const { from, to } = activeMention.match;
      if (option.source === "attached") {
        const refNode = instance.schema.nodes.promptRef?.create({
          slotId: option.item.slotID,
          fallbackLabel: option.item.displayName,
        });
        if (!refNode) return;
        dismissedAtPosRef.current = null;
        mentionStateRef.current = null;
        setMentionState(null);
        instance.view.dispatch(instance.state.tr.replaceWith(from, to, refNode).scrollIntoView());
        instance.view.focus();
        return;
      }
      const linkCanvasNode = onLinkCanvasNodeRef.current;
      if (!linkCanvasNode) return;
      const originNodeID = handlers.current.nodeID;
      for (const existing of pendingMentionLinksRef.current) {
        if (existing.originNodeID === originNodeID && existing.detachedSnapshot === null) {
          return;
        }
      }
      const fallbackLabel = option.choice.name;
      const pending = createPendingMentionReplacement(
        originNodeID,
        option.nodeID,
        fallbackLabel,
        from,
        to,
      );
      dismissedAtPosRef.current = null;
      mentionStateRef.current = null;
      setMentionState(null);
      pendingMentionLinksRef.current.add(pending);
      const applySlot: ApplyMentionSlotFn = (slotID, applyDetachedTokens) => {
        if (pending.detachedSnapshot !== null) {
          const detachedTokens = replaceMentionInSnapshot(pending.detachedSnapshot, slotID);
          if (!detachedTokens) return false;
          applyDetachedTokens(detachedTokens);
          return true;
        }
        const currentEditor = editorRef.current;
        if (
          !currentEditor ||
          currentEditor.isDestroyed ||
          appliedNodeID.current !== pending.originNodeID ||
          handlers.current.readOnly
        ) {
          return false;
        }
        return dispatchMentionReplacementWithHistoryBoundary(currentEditor.view, pending, slotID);
      };
      void linkCanvasNode(option.nodeID, fallbackLabel, applySlot).finally(() => {
        pendingMentionLinksRef.current.delete(pending);
      });
    }, []);

    const pushEmitted = (tokens: PromptToken[]) => {
      const queue = emittedQueue.current;
      if (queue.length > 0 && promptTokensEqual(queue[queue.length - 1]!, tokens)) return;
      queue.push(tokens);
      if (queue.length > 32) queue.splice(0, queue.length - 32);
    };

    const applyExternalState = (instance: EditorInstance, tokens: PromptToken[], key: string) => {
      instance.view.updateState(createExternalEditorState(instance, tokens));
      appliedResetKey.current = key;
      lastSyncedTokens.current = tokens;
      emittedQueue.current = [tokens];
      dismissedAtPosRef.current = null;
      closeMention();
    };

    const rebuildHistoryBoundary = (instance: EditorInstance, tokens: PromptToken[]) => {
      instance.view.updateState(createPreservedSelectionState(instance, tokens));
      lastSyncedTokens.current = tokens;
      emittedQueue.current = [tokens];
    };

    const emitTokens = (tokens: PromptToken[]) => {
      if (promptTokensEqual(lastSyncedTokens.current, tokens)) return;
      lastSyncedTokens.current = tokens;
      pushEmitted(tokens);
      handlers.current.onChange(tokens);
    };

    const { settleComposition } = createPromptCompositionSettlement({
      editorRef,
      latestProps,
      appliedResetKey,
      preComposeValue,
      emittedQueue,
      applyExternalState,
      lastSyncedTokens,
      handlers,
      emitTokens,
      rebuildHistoryBoundary,
    });

    const { editor } = usePromptEditorInstance({
      readOnly,
      disabled,
      value,
      handlers,
      compositionRef,
      emitTokens,
      syncMentionFromEditor,
      closeMention,
      mentionStateRef,
      dismissedAtPosRef,
      buildMentionGroupsForQuery,
      selectMentionOption,
      setMentionState,
      pendingMentionLinksRef,
    });
    editorRef.current = editor;

    useImperativeHandle(
      ref,
      () => ({
        flushPendingComposition() {
          closeMention();
          compositionRef.current?.flushPending();
        },
        waitForComposition() {
          closeMention();
          return compositionRef.current?.waitForSettle() ?? Promise.resolve();
        },
        cancelPendingComposition() {
          compositionRef.current?.cancel();
        },
        freezePendingMentionLinks,
      }),
      [closeMention, freezePendingMentionLinks],
    );

    usePromptNodeSwitch({
      appliedNodeID,
      appliedResetKey,
      compositionRef,
      disabled,
      editor,
      emittedQueue,
      handlers,
      lastSyncedTokens,
      nodeID,
      onBlur,
      onChange,
      preComposeValue,
      readOnly,
      resetKey,
      value,
      applyExternalState,
      closeMention,
      freezePendingMentionLinks,
    });

    usePromptEditableSync(editor, readOnly, disabled, closeMention, compositionRef);

    usePromptEditorSync({
      editor,
      preComposeValue,
      latestProps,
      pushEmitted,
      settleComposition,
      compositionRef,
      lastEditor,
      appliedResetKey,
      resetKey,
      value,
      lastSyncedTokens,
      emittedQueue,
    });

    const refContextValue = useMemo<PromptRefContextValue>(
      () => ({
        bySlotID: references.bySlotID,
        lastValidLabels: lastValidLabelsRef.current,
        readOnly: readOnly || disabled,
        onHighlightSlot,
      }),
      [disabled, onHighlightSlot, readOnly, references],
    );

    const { locale } = useLocale();
    const mentionGroups = useMemo<PromptMentionGroups>(
      () =>
        mentionState
          ? buildPromptMentionGroups({
              attachedItems: references.items,
              canvasChoices: canvasNodes?.choices,
              query: mentionState.match.query,
              currentNodeID: canvasNodes?.currentNodeID,
              referencedNodeIDs: canvasNodes?.referencedNodeIDs,
              referenceAdmission: canvasNodes?.referenceAdmission,
              reservedUploadKinds: canvasNodes?.reservedUploadKinds,
              modelBlockReason: canvasNodes?.modelBlockReason,
              canvasLoading: canvasNodes?.loading,
            })
          : {
              attached: [],
              canvasNodes: [],
              selectableOptions: [],
              hasCanvasContent: false,
              showGroupHeaders: false,
              canvasLoading: false,
            },
      [canvasNodes, locale, mentionState, references.items],
    );
    const hasAnyMentionOptions = useMemo(() => {
      if (!mentionState) return false;
      if (references.items.length > 0) return true;
      const base = buildPromptMentionGroups({
        attachedItems: references.items,
        canvasChoices: canvasNodes?.choices,
        query: "",
        currentNodeID: canvasNodes?.currentNodeID,
        referencedNodeIDs: canvasNodes?.referencedNodeIDs,
        referenceAdmission: canvasNodes?.referenceAdmission,
        reservedUploadKinds: canvasNodes?.reservedUploadKinds,
        modelBlockReason: canvasNodes?.modelBlockReason,
        canvasLoading: canvasNodes?.loading,
      });
      return base.canvasNodes.length > 0;
    }, [canvasNodes, mentionState, references.items]);
    const isMentionOpen = Boolean(mentionState && !readOnly && !disabled);
    const selectableCount = mentionGroups.selectableOptions.length;
    const clampedMentionIndex = Math.min(
      mentionState?.activeIndex ?? 0,
      Math.max(0, selectableCount - 1),
    );
    const activeMentionOptionID =
      isMentionOpen && selectableCount > 0
        ? `${mentionMenuID}-option-${clampedMentionIndex}`
        : undefined;

    useEffect(() => {
      if (wasMentionOpenRef.current !== isMentionOpen) {
        wasMentionOpenRef.current = isMentionOpen;
        onMentionOpenChange?.(isMentionOpen);
      }
    }, [isMentionOpen, onMentionOpenChange]);

    useEffect(
      () => () => {
        freezePendingMentionLinks();
        if (wasMentionOpenRef.current) {
          wasMentionOpenRef.current = false;
          onMentionOpenChange?.(false);
        }
      },
      [freezePendingMentionLinks, onMentionOpenChange],
    );

    useEffect(() => {
      if (!editor || editor.isDestroyed) return;
      const root = editor.view.dom;
      if (isMentionOpen) {
        root.setAttribute("aria-expanded", "true");
        root.setAttribute("aria-controls", mentionMenuID);
      } else {
        root.removeAttribute("aria-expanded");
        root.removeAttribute("aria-controls");
      }
      if (activeMentionOptionID) {
        root.setAttribute("aria-activedescendant", activeMentionOptionID);
      } else {
        root.removeAttribute("aria-activedescendant");
      }
    }, [activeMentionOptionID, editor, isMentionOpen, mentionMenuID]);

    useEffect(() => {
      if (!isMentionOpen || !editor || editor.isDestroyed) return;
      let frame = 0;
      const reposition = () => {
        frame = 0;
        const current = mentionStateRef.current;
        if (!current || editor.isDestroyed) return;
        const coords = resolveMentionAnchorCoords(editor, current.match.to);
        if (
          Math.abs(current.anchorLeft - coords.anchorLeft) < 0.5 &&
          Math.abs(current.anchorTop - coords.anchorTop) < 0.5 &&
          Math.abs(current.anchorBottom - coords.anchorBottom) < 0.5
        ) {
          return;
        }
        const next = { ...current, ...coords };
        mentionStateRef.current = next;
        setMentionState(next);
      };
      const scheduleReposition = (event?: Event) => {
        const target = event?.type === "scroll" ? event.target : null;
        if (target instanceof Element && target.closest('[data-testid="prompt-mention-menu"]')) {
          return;
        }
        if (frame === 0) frame = window.requestAnimationFrame(reposition);
      };
      document.addEventListener("scroll", scheduleReposition, true);
      window.addEventListener("resize", scheduleReposition);
      return () => {
        if (frame !== 0) window.cancelAnimationFrame(frame);
        document.removeEventListener("scroll", scheduleReposition, true);
        window.removeEventListener("resize", scheduleReposition);
      };
    }, [editor, isMentionOpen]);

    useEffect(() => {
      const host = editorHostRef.current;
      if (!host) return;
      const handleKeyDown = (event: KeyboardEvent) => {
        stopLocalUndoRedoEvent(event, isImeComposingKeyEvent(event, compositionRef.current));
      };
      host.addEventListener("keydown", handleKeyDown);
      return () => host.removeEventListener("keydown", handleKeyDown);
    }, [editor]);

    if (!editor) return null;
    return (
      <PromptRefContext.Provider value={refContextValue}>
        <div ref={editorHostRef} className="w-full min-w-0">
          <EditorContent editor={editor} />
        </div>
        {isMentionOpen && mentionState
          ? createPortal(
              <PromptMentionMenu
                id={mentionMenuID}
                groups={mentionGroups}
                hasAnyOptions={hasAnyMentionOptions}
                activeIndex={clampedMentionIndex}
                anchorLeft={mentionState.anchorLeft}
                anchorTop={mentionState.anchorTop}
                anchorBottom={mentionState.anchorBottom}
                onHoverIndex={(index) => {
                  const next = mentionStateRef.current
                    ? { ...mentionStateRef.current, activeIndex: index }
                    : null;
                  mentionStateRef.current = next;
                  setMentionState(next);
                }}
                onSelect={selectMentionOption}
              />,
              document.body,
            )
          : null}
      </PromptRefContext.Provider>
    );
  }),
);

function usePromptEditableSync(
  editor: Editor | null,
  readOnly: boolean,
  disabled: boolean,
  closeMention: () => void,
  compositionRef: RefObject<ImeComposition | null>,
) {
  const { messages } = useLocale();
  const lastPlaceholderRef = useRef<string | null>(null);
  useEffect(() => {
    if (!editor) return;
    const nextEditable = !readOnly && !disabled;
    if (editor.isEditable !== nextEditable) {
      editor.setEditable(nextEditable, false);
    }
    if (!nextEditable) {
      closeMention();
    }
    const root = editor.view.dom;
    root.setAttribute("tabindex", disabled ? "-1" : "0");
    root.setAttribute("aria-readonly", String(readOnly || disabled));
    root.setAttribute("aria-disabled", String(disabled));
    root.setAttribute("aria-label", messages.panelPromptInputAriaLabel());
    const nextPlaceholder = messages.panelPromptPlaceholder();
    const isComposing =
      compositionRef.current?.isActive || (editor.view.composing && editor.view.hasFocus());
    if (lastPlaceholderRef.current === null) {
      lastPlaceholderRef.current = nextPlaceholder;
    } else if (!isComposing && lastPlaceholderRef.current !== nextPlaceholder) {
      // 空文档占位符由 Placeholder 装饰函数按当前语言重算，仅在非 IME 且文案真变化时刷新视图
      lastPlaceholderRef.current = nextPlaceholder;
      editor.view.updateState(editor.state);
    }
  }, [closeMention, compositionRef, disabled, editor, messages, readOnly]);
}

interface UsePromptNodeSwitchOptions {
  appliedNodeID: RefObject<string>;
  appliedResetKey: RefObject<string>;
  compositionRef: RefObject<ImeComposition | null>;
  disabled: boolean;
  editor: Editor | null;
  emittedQueue: RefObject<PromptToken[][]>;
  handlers: RefObject<PromptEditorHandlers>;
  lastSyncedTokens: RefObject<PromptToken[]>;
  nodeID: string;
  onBlur?: () => void;
  onChange: (value: PromptToken[]) => void;
  preComposeValue: RefObject<PromptToken[]>;
  readOnly: boolean;
  resetKey: string;
  value: PromptToken[];
  applyExternalState: (instance: EditorInstance, tokens: PromptToken[], key: string) => void;
  closeMention: () => void;
  freezePendingMentionLinks: () => void;
}

function usePromptNodeSwitch(options: UsePromptNodeSwitchOptions) {
  const {
    appliedNodeID,
    appliedResetKey,
    compositionRef,
    disabled,
    editor,
    emittedQueue,
    handlers,
    lastSyncedTokens,
    nodeID,
    onBlur,
    onChange,
    preComposeValue,
    readOnly,
    resetKey,
    value,
    applyExternalState,
    closeMention,
    freezePendingMentionLinks,
  } = options;
  useLayoutEffect(() => {
    if (appliedNodeID.current === nodeID) return;
    closeMention();
    if (compositionRef.current?.isComposing) {
      compositionRef.current.cancel();
    } else {
      compositionRef.current?.flushPending();
    }
    freezePendingMentionLinks();
    handlers.current.onBlur?.();
    handlers.current = {
      nodeID,
      onChange,
      onBlur,
      readOnly: readOnly || disabled,
      disabled,
    };
    appliedNodeID.current = nodeID;
    preComposeValue.current = value;
    if (editor && !editor.isDestroyed) {
      applyExternalState(editor, value, resetKey);
    } else {
      appliedResetKey.current = resetKey;
      lastSyncedTokens.current = value;
      emittedQueue.current = [value];
    }
  }, [closeMention, disabled, editor, nodeID, onBlur, onChange, readOnly, resetKey, value]);
}

interface UsePromptEditorSyncOptions {
  editor: Editor;
  preComposeValue: RefObject<PromptToken[]>;
  latestProps: RefObject<{ value: PromptToken[]; resetKey: string; nodeID: string }>;
  pushEmitted: (tokens: PromptToken[]) => void;
  settleComposition: () => void;
  compositionRef: RefObject<ImeComposition | null>;
  lastEditor: RefObject<Editor | null>;
  appliedResetKey: RefObject<string>;
  resetKey: string;
  value: PromptToken[];
  lastSyncedTokens: RefObject<PromptToken[]>;
  emittedQueue: RefObject<PromptToken[][]>;
}

function usePromptEditorSync({
  editor,
  preComposeValue,
  latestProps,
  pushEmitted,
  settleComposition,
  compositionRef,
  lastEditor,
  appliedResetKey,
  resetKey,
  value,
  lastSyncedTokens,
  emittedQueue,
}: UsePromptEditorSyncOptions) {
  useEffect(() => {
    if (!editor) return;
    const gate = new ImeComposition(editor.view, {
      onStart: () => {
        preComposeValue.current = latestProps.current.value;
        pushEmitted(latestProps.current.value);
      },
      onSettle: settleComposition,
    });
    compositionRef.current = gate;
    gate.attach();
    return () => {
      if (gate.isComposing) {
        gate.cancel();
      } else {
        gate.flushPending();
      }
      gate.dispose();
      if (compositionRef.current === gate) compositionRef.current = null;
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const editorChanged = lastEditor.current !== editor;
    if (editorChanged) {
      lastEditor.current = editor;
      appliedResetKey.current = resetKey;
      preComposeValue.current = value;
      const initial = proseMirrorDocToTokens(editor.state.doc);
      lastSyncedTokens.current = initial;
      emittedQueue.current = [initial];
      if (promptTokensEqual(value, initial)) return;
    }
    if (compositionRef.current?.isActive || (editor.view.composing && editor.view.hasFocus())) {
      return;
    }
    const resetChanged = appliedResetKey.current !== resetKey;
    if (resetChanged) {
      appliedResetKey.current = resetKey;
    } else {
      if (promptTokensEqual(value, lastSyncedTokens.current)) {
        emittedQueue.current = [value];
        return;
      }
      const echoedAt = findLastTokensIndex(emittedQueue.current, value);
      if (echoedAt >= 0) {
        emittedQueue.current = emittedQueue.current.slice(echoedAt);
        return;
      }
      const current = proseMirrorDocToTokens(editor.state.doc);
      if (promptTokensEqual(value, current)) {
        lastSyncedTokens.current = value;
        emittedQueue.current = [value];
        return;
      }
    }
    const state = EditorState.create({
      schema: editor.schema,
      doc: editor.schema.nodeFromJSON(promptTokensToDocument(value)),
      plugins: editor.state.plugins,
    });
    editor.view.updateState(state);
    lastSyncedTokens.current = value;
    emittedQueue.current = [value];
  }, [editor, resetKey, value]);
}

interface UsePromptEditorInstanceOptions {
  readOnly: boolean;
  disabled: boolean;
  value: PromptToken[];
  handlers: RefObject<PromptEditorHandlers>;
  compositionRef: RefObject<ImeComposition | null>;
  emitTokens: (tokens: PromptToken[]) => void;
  syncMentionFromEditor: (instance: EditorInstance, transaction?: Transaction) => void;
  closeMention: () => void;
  mentionStateRef: RefObject<MentionPopoverState | null>;
  dismissedAtPosRef: RefObject<number | null>;
  buildMentionGroupsForQuery: (query: string) => PromptMentionGroups;
  selectMentionOption: (option: PromptMentionOption) => void;
  setMentionState: (next: MentionPopoverState | null) => void;
  pendingMentionLinksRef: RefObject<Set<PendingMentionReplacement>>;
}

// @tiptap/react v3 在 deps 为空数组时每次重渲染都会触发 editor.setOptions -> view.updateState，
// 传入恒定单元素依赖数组可既跨 nodeID 复用实例，又避免重渲染干扰 IME 组合态
const PROMPT_EDITOR_INSTANCE_KEY = "prompt-editor";
const PROMPT_EDITOR_EXTENSIONS = [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    dropcursor: false,
    gapcursor: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    trailingNode: false,
    underline: false,
  }),
  PromptRefNode,
  Placeholder.configure({ placeholder: () => activeMessages().panelPromptPlaceholder() }),
];

function usePromptEditorInstance({
  readOnly,
  disabled,
  value,
  handlers,
  compositionRef,
  emitTokens,
  syncMentionFromEditor,
  closeMention,
  mentionStateRef,
  dismissedAtPosRef,
  buildMentionGroupsForQuery,
  selectMentionOption,
  setMentionState,
  pendingMentionLinksRef,
}: UsePromptEditorInstanceOptions) {
  const [initialContent] = useState(() => promptTokensToDocument(value));
  const editor = useEditor(
    {
      editable: !readOnly && !disabled,
      content: initialContent,
      extensions: PROMPT_EDITOR_EXTENSIONS,
      editorProps: {
        attributes: {
          class:
            "configuration-prompt-input w-full min-h-12 p-0 border-0 outline-none bg-transparent text-ink-primary text-[13px] leading-[1.55] wrap-anywhere whitespace-pre-wrap aria-disabled:cursor-not-allowed [&[contenteditable=false][aria-disabled=false]]:cursor-text [&[contenteditable=false]]:select-text",
          "data-testid": "configuration-prompt-input",
          role: "textbox",
          "aria-autocomplete": "list",
          "aria-label": activeMessages().panelPromptInputAriaLabel(),
          "aria-multiline": "true",
          "aria-readonly": String(readOnly || disabled),
          "aria-disabled": String(disabled),
          tabindex: disabled ? "-1" : "0",
        },
        handleKeyDown(_view, event) {
          const activeMention = mentionStateRef.current;
          if (
            !activeMention ||
            handlers.current.readOnly ||
            isImeComposingKeyEvent(event, compositionRef.current)
          )
            return false;
          const { selectableOptions } = buildMentionGroupsForQuery(activeMention.match.query);
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismissedAtPosRef.current = activeMention.match.from;
            mentionStateRef.current = null;
            setMentionState(null);
            return true;
          }
          if (
            (event.key === "ArrowDown" || event.key === "ArrowUp") &&
            selectableOptions.length > 0
          ) {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const currentIndex = Math.min(activeMention.activeIndex, selectableOptions.length - 1);
            const next = {
              ...activeMention,
              activeIndex:
                (currentIndex + step + selectableOptions.length) % selectableOptions.length,
            };
            mentionStateRef.current = next;
            setMentionState(next);
            return true;
          }
          if ((event.key === "Enter" || event.key === "Tab") && selectableOptions.length > 0) {
            event.preventDefault();
            const chosen =
              selectableOptions[Math.min(activeMention.activeIndex, selectableOptions.length - 1)];
            if (chosen) selectMentionOption(chosen);
            return true;
          }
          return false;
        },
        handlePaste(view, event) {
          if (handlers.current.readOnly) return false;
          const html = event.clipboardData?.getData("text/html") ?? "";
          if (html.includes("data-prompt-ref")) {
            const tokens = parseStructuredPromptPasteHTML(html);
            if (tokens) {
              event.preventDefault();
              const content = view.state.schema.nodeFromJSON(promptTokensToDocument(tokens));
              view.dispatch(
                view.state.tr.replaceSelection(new Slice(content.content, 1, 1)).scrollIntoView(),
              );
              return true;
            }
          }
          const text = event.clipboardData?.getData("text/plain");
          if (text === undefined) return false;
          event.preventDefault();
          const normalized = text.replace(/\r\n?/g, "\n");
          if (!normalized.includes("\n")) {
            view.dispatch(view.state.tr.insertText(normalized).scrollIntoView());
            return true;
          }
          const content = view.state.schema.nodeFromJSON(promptTextToDocument(normalized));
          // 开放首尾段落深度 (1, 1) 以将换行前后并入光标所在段落，避免额外拆出空行
          view.dispatch(
            view.state.tr.replaceSelection(new Slice(content.content, 1, 1)).scrollIntoView(),
          );
          return true;
        },
      },
      onUpdate: ({ editor: instance, transaction }) => {
        if (transaction.docChanged && pendingMentionLinksRef.current.size > 0) {
          for (const pending of pendingMentionLinksRef.current) {
            mapPendingMentionReplacement(pending, transaction);
          }
        }
        if (handlers.current.readOnly) return;
        if (
          compositionRef.current?.isActive ||
          (instance.view.composing && instance.view.hasFocus())
        ) {
          return;
        }
        emitTokens(proseMirrorDocToTokens(instance.state.doc));
        syncMentionFromEditor(instance, transaction);
      },
      onSelectionUpdate: ({ editor: instance }) => {
        syncMentionFromEditor(instance);
      },
      onBlur: () => {
        closeMention();
        compositionRef.current?.flushPending();
        handlers.current.onBlur?.();
      },
    },
    [PROMPT_EDITOR_INSTANCE_KEY],
  );
  return { editor };
}

interface CreatePromptCompositionSettlementOptions {
  editorRef: RefObject<Editor | null>;
  latestProps: RefObject<{ value: PromptToken[]; resetKey: string; nodeID: string }>;
  appliedResetKey: RefObject<string>;
  preComposeValue: RefObject<PromptToken[]>;
  emittedQueue: RefObject<PromptToken[][]>;
  applyExternalState: (instance: EditorInstance, tokens: PromptToken[], key: string) => void;
  lastSyncedTokens: RefObject<PromptToken[]>;
  handlers: RefObject<PromptEditorHandlers>;
  emitTokens: (tokens: PromptToken[]) => void;
  rebuildHistoryBoundary: (instance: EditorInstance, tokens: PromptToken[]) => void;
}

function createPromptCompositionSettlement({
  editorRef,
  latestProps,
  appliedResetKey,
  preComposeValue,
  emittedQueue,
  applyExternalState,
  lastSyncedTokens,
  handlers,
  emitTokens,
  rebuildHistoryBoundary,
}: CreatePromptCompositionSettlementOptions) {
  const settleComposition = () => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    const {
      value: latestValue,
      resetKey: latestResetKey,
      nodeID: latestNodeID,
    } = latestProps.current;
    const switchedNode = handlers.current.nodeID !== latestNodeID;
    const resetChanged = appliedResetKey.current !== latestResetKey;
    const externalValueChanged =
      !switchedNode &&
      !promptTokensEqual(latestValue, preComposeValue.current) &&
      (resetChanged || findLastTokensIndex(emittedQueue.current, latestValue) < 0);
    if (externalValueChanged) {
      applyExternalState(instance, latestValue, latestResetKey);
      return;
    }
    const current = proseMirrorDocToTokens(instance.state.doc);
    if (!promptTokensEqual(current, lastSyncedTokens.current)) {
      if (handlers.current.readOnly) return;
      appliedResetKey.current = latestResetKey;
      emitTokens(current);
      return;
    }
    if (!resetChanged || switchedNode) return;
    appliedResetKey.current = latestResetKey;
    rebuildHistoryBoundary(instance, current);
  };
  return { settleComposition };
}
