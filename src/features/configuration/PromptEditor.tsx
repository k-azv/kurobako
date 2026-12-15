import { mergeAttributes, Node as TiptapNode, type Editor, type JSONContent } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import {
  createContext,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { PromptToken } from "@/api/client";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { CircleAlert, XIcon } from "@/components/ui/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ImeComposition, isImeComposingKeyEvent } from "@/lib/imeComposition";
import { activeMessages, useLocale } from "@/lib/i18n";
import { parseStructuredPromptPasteHTML, promptTokensEqual } from "@/lib/promptTokens";
import { isUndoRedoShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import {
  filterPromptReferences,
  resolvePromptRefState,
  type PromptReferenceCatalog,
  type PromptReferenceItem,
} from "./promptReferences";

const EMPTY_REFERENCE_CATALOG: PromptReferenceCatalog = {
  items: [],
  bySlotID: new Map(),
};

interface PromptRefContextValue {
  bySlotID: ReadonlyMap<string, PromptReferenceItem>;
  lastValidLabels: ReadonlyMap<string, string>;
  readOnly: boolean;
  onHighlightSlot?: (slotID: string | null) => void;
}

const PromptRefContext = createContext<PromptRefContextValue>({
  bySlotID: new Map(),
  lastValidLabels: new Map(),
  readOnly: false,
});

function PromptRefNodeView({ node, deleteNode }: NodeViewProps): ReactElement {
  const { messages } = useLocale();
  const ctx = useContext(PromptRefContext);
  const slotID = String(node.attrs.slotId ?? "");
  const fallbackLabel = String(node.attrs.fallbackLabel ?? "");
  const resolved = resolvePromptRefState(
    { slot_id: slotID, fallback_label: fallbackLabel },
    ctx.bySlotID,
    ctx.lastValidLabels,
  );
  const item = resolved.item;

  let tooltipText = "";
  if (!resolved.valid) {
    tooltipText = resolved.reason;
  } else if (item?.kind === "text") {
    tooltipText = item.textBodySummary;
  } else if (item?.fixedRole) {
    tooltipText = item.roleLabel;
  }

  const handleHighlightEnter = () => {
    if (resolved.valid && slotID) {
      ctx.onHighlightSlot?.(slotID);
    }
  };
  const handleHighlightLeave = () => {
    if (resolved.valid && slotID) {
      ctx.onHighlightSlot?.(null);
    }
  };

  let leadingVisual: ReactElement;
  if (!resolved.valid || !item) {
    leadingVisual = (
      <CircleAlert size={12} className="flex-none text-status-failed" aria-hidden="true" />
    );
  } else if (item.kind === "text") {
    leadingVisual = (
      <b
        className="grid size-3.5 flex-none place-items-center rounded-full bg-interactive-strong font-mono text-[11px] leading-none text-ink-secondary"
        aria-hidden="true"
      >
        T
      </b>
    );
  } else {
    leadingVisual = (
      <span
        className="grid size-3.5 flex-none place-items-center overflow-hidden rounded-micro bg-interactive-hover [&_img]:size-full [&_img]:object-cover"
        aria-hidden="true"
      >
        <MediaAssetVisual
          kind={item.kind}
          media={item.slot.media}
          name={item.slot.media?.name}
          mode={item.kind === "image" ? "thumbnail" : "icon"}
        />
      </span>
    );
  }

  const pill = (
    <span
      className={cn(
        "prompt-ref-pill mx-0.5 inline-flex max-w-[200px] items-center gap-1 rounded-xs py-px pr-1.5 pl-1 align-middle text-xs leading-[1.35] font-medium select-none outline-none transition-colors duration-160 ease-optical",
        resolved.valid
          ? "bg-interactive-active text-ink-primary ring-1 ring-inset ring-border-strong hover:bg-interactive-strong"
          : "is-invalid bg-status-failed-soft text-status-failed ring-1 ring-inset ring-status-failed-border",
      )}
      data-testid="prompt-ref-pill"
      data-slot-id={slotID}
      data-valid={resolved.valid ? "true" : "false"}
      tabIndex={0}
      onMouseEnter={handleHighlightEnter}
      onMouseLeave={handleHighlightLeave}
      onFocus={handleHighlightEnter}
      onBlur={handleHighlightLeave}
      onKeyDown={(event) => {
        if (!ctx.readOnly && (event.key === "Backspace" || event.key === "Delete")) {
          event.preventDefault();
          event.stopPropagation();
          ctx.onHighlightSlot?.(null);
          deleteNode();
        }
      }}
    >
      {leadingVisual}
      <span className="truncate">{resolved.label}</span>
      {!ctx.readOnly ? (
        <button
          type="button"
          className="ml-0.5 grid size-3.5 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-current opacity-70 transition-opacity hover:bg-interactive-strong hover:opacity-100"
          data-testid="prompt-ref-remove"
          aria-label={messages.panelRemovePromptRefAriaLabel(resolved.label)}
          tabIndex={-1}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            ctx.onHighlightSlot?.(null);
            deleteNode();
          }}
        >
          <XIcon size={10} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );

  return (
    <NodeViewWrapper
      as="span"
      className="prompt-ref-node inline-flex align-middle"
      contentEditable={false}
    >
      {tooltipText ? (
        <Tooltip>
          <TooltipTrigger delay={0} render={pill} />
          <TooltipContent side="top" align="center">
            {tooltipText}
          </TooltipContent>
        </Tooltip>
      ) : (
        pill
      )}
    </NodeViewWrapper>
  );
}

const PromptRefNode = TiptapNode.create({
  name: "promptRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      slotId: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-slot-id") ?? element.getAttribute("slotid") ?? "",
        renderHTML: (attributes) =>
          attributes.slotId ? { "data-slot-id": String(attributes.slotId) } : {},
      },
      fallbackLabel: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-fallback-label") ??
          element.getAttribute("fallbacklabel") ??
          "",
        renderHTML: (attributes) =>
          attributes.fallbackLabel
            ? { "data-fallback-label": String(attributes.fallbackLabel) }
            : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-prompt-ref]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-prompt-ref": "" })];
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, view } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        const before = $from.nodeBefore;
        if (before && before.type.name === this.name) {
          view.dispatch(state.tr.delete($from.pos - before.nodeSize, $from.pos).scrollIntoView());
          return true;
        }
        return false;
      },
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(PromptRefNodeView, { as: "span" });
  },
});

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

interface MentionPopoverState {
  match: MentionMatch;
  activeIndex: number;
  left: number;
  top: number;
}

function detectMentionMatch(state: EditorState): MentionMatch | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\uFFFC", "\uFFFC");
  const atIndex = textBefore.lastIndexOf("@");
  if (atIndex < 0) return null;
  const query = textBefore.slice(atIndex + 1);
  if (/[\s\uFFFC]/.test(query)) return null;
  const from = $from.pos - (textBefore.length - atIndex);
  return { from, to: $from.pos, query };
}

function resolveMentionCoords(editor: Editor, pos: number): { left: number; top: number } {
  const menuWidth = 280;
  const menuHeight = 256;
  const margin = 12;
  let rawLeft = margin;
  let rawTop = margin;
  try {
    const coords = editor.view.coordsAtPos(pos);
    if (coords && (coords.left !== 0 || coords.bottom !== 0)) {
      rawLeft = coords.left;
      rawTop = coords.bottom + 6;
    } else {
      const rect = editor.view.dom.getBoundingClientRect();
      rawLeft = rect.left;
      rawTop = rect.bottom + 6;
    }
  } catch {
    const rect = editor.view.dom.getBoundingClientRect();
    rawLeft = rect.left;
    rawTop = rect.bottom + 6;
  }
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 720;
  const left = Math.max(margin, Math.min(rawLeft, viewportWidth - menuWidth - margin));
  const top =
    rawTop + menuHeight > viewportHeight - margin
      ? Math.max(margin, rawTop - menuHeight - 28)
      : Math.max(margin, rawTop);
  return { left, top };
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

export interface PromptEditorHandle {
  flushPendingComposition: () => void;
  waitForComposition: () => Promise<void>;
  cancelPendingComposition: () => void;
}

export interface PromptEditorProps {
  nodeID: string;
  resetKey: string;
  value: PromptToken[];
  references?: PromptReferenceCatalog;
  readOnly: boolean;
  disabled: boolean;
  onChange: (value: PromptToken[]) => void;
  onBlur?: () => void;
  onHighlightSlot?: (slotID: string | null) => void;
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
      readOnly,
      disabled,
      onChange,
      onBlur,
      onHighlightSlot,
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

    const [mentionState, setMentionState] = useState<MentionPopoverState | null>(null);
    const mentionStateRef = useRef<MentionPopoverState | null>(null);
    const dismissedAtPosRef = useRef<number | null>(null);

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
        const coords = resolveMentionCoords(instance, match.to);
        const filtered = filterPromptReferences(referencesRef.current.items, match.query);
        const previous = mentionStateRef.current;
        const sameTrigger =
          previous && previous.match.from === match.from && previous.match.query === match.query;
        const nextIndex = sameTrigger
          ? Math.min(previous.activeIndex, Math.max(0, filtered.length - 1))
          : 0;
        const next: MentionPopoverState = {
          match,
          activeIndex: nextIndex,
          left: coords.left,
          top: coords.top,
        };
        mentionStateRef.current = next;
        setMentionState(next);
      },
      [closeMention],
    );

    const insertMentionItem = useCallback((item: PromptReferenceItem) => {
      const instance = editorRef.current;
      const activeMention = mentionStateRef.current;
      if (!instance || instance.isDestroyed || !activeMention || handlers.current.readOnly) {
        return;
      }
      const { from, to } = activeMention.match;
      const refNode = instance.schema.nodes.promptRef?.create({
        slotId: item.slotID,
        fallbackLabel: item.displayName,
      });
      if (!refNode) return;
      dismissedAtPosRef.current = null;
      mentionStateRef.current = null;
      setMentionState(null);
      instance.view.dispatch(instance.state.tr.replaceWith(from, to, refNode).scrollIntoView());
      instance.view.focus();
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
      referencesRef,
      insertMentionItem,
      setMentionState,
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
      }),
      [closeMention],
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
    });

    usePromptEditableSync(editor, readOnly, disabled, closeMention);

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

    const mentionItems = useMemo(
      () =>
        mentionState ? filterPromptReferences(references.items, mentionState.match.query) : [],
      [mentionState, references.items],
    );

    useEffect(() => {
      const host = editorHostRef.current;
      if (!host) return;
      const handleKeyDown = (event: KeyboardEvent) => {
        if (handlers.current.readOnly || !isUndoRedoShortcut(event)) return;
        event.stopPropagation();
        if (!isImeComposingKeyEvent(event, compositionRef.current)) {
          event.preventDefault();
        }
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
        {mentionState && !readOnly && !disabled
          ? createPortal(
              <PromptMentionMenu
                items={mentionItems}
                hasAnyReferences={references.items.length > 0}
                activeIndex={Math.min(
                  mentionState.activeIndex,
                  Math.max(0, mentionItems.length - 1),
                )}
                left={mentionState.left}
                top={mentionState.top}
                onHoverIndex={(index) => {
                  const next = mentionStateRef.current
                    ? { ...mentionStateRef.current, activeIndex: index }
                    : null;
                  mentionStateRef.current = next;
                  setMentionState(next);
                }}
                onSelect={insertMentionItem}
              />,
              document.body,
            )
          : null}
      </PromptRefContext.Provider>
    );
  }),
);

interface PromptMentionMenuProps {
  items: PromptReferenceItem[];
  hasAnyReferences: boolean;
  activeIndex: number;
  left: number;
  top: number;
  onHoverIndex: (index: number) => void;
  onSelect: (item: PromptReferenceItem) => void;
}

function PromptMentionMenu({
  items,
  hasAnyReferences,
  activeIndex,
  left,
  top,
  onHoverIndex,
  onSelect,
}: PromptMentionMenuProps): ReactElement {
  const { messages } = useLocale();
  return (
    <div
      className="prompt-mention-menu fixed z-90 flex max-h-[256px] w-[280px] flex-col gap-0.5 overflow-y-auto rounded-md bg-glass-menu p-1.5 shadow-floating-composer ring-1 ring-inset ring-rim-focused"
      style={{ left, top }}
      role="listbox"
      aria-label={messages.panelMentionMenuAriaLabel()}
      data-testid="prompt-mention-menu"
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {items.length === 0 ? (
        <div className="px-2 py-2.5 text-center text-xs text-ink-muted">
          {hasAnyReferences ? messages.panelMentionNoMatches() : messages.panelMentionEmpty()}
        </div>
      ) : (
        items.map((item, index) => {
          const active = index === activeIndex;
          return (
            <button
              key={item.slotID}
              type="button"
              role="option"
              aria-selected={active}
              data-testid="prompt-mention-item"
              data-slot-id={item.slotID}
              data-active={active ? "true" : undefined}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-160 ease-optical",
                active
                  ? "bg-interactive-active text-ink-primary"
                  : "bg-transparent text-ink-primary hover:bg-interactive-hover",
              )}
              onMouseEnter={() => onHoverIndex(index)}
              onClick={() => onSelect(item)}
            >
              <span className="grid size-[26px] flex-none place-items-center overflow-hidden rounded-xs border border-border-subtle bg-interactive-subtle [&_img]:size-full [&_img]:object-cover">
                {item.kind === "text" ? (
                  <b className="font-mono text-xs text-ink-secondary" aria-hidden="true">
                    T
                  </b>
                ) : (
                  <MediaAssetVisual
                    kind={item.kind}
                    media={item.slot.media}
                    name={item.slot.media?.name}
                    mode={item.kind === "image" ? "thumbnail" : "icon"}
                  />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className="truncate text-xs font-medium text-ink-primary">
                  {item.displayName}
                </span>
                <span className="truncate text-[11px] text-ink-muted">
                  {item.disambiguationDetail}
                </span>
              </span>
              <span className="flex-none rounded-pill bg-interactive-rest px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                {item.fixedRole ? item.roleLabel : item.kindLabel}
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}

function usePromptEditableSync(
  editor: Editor | null,
  readOnly: boolean,
  disabled: boolean,
  closeMention: () => void,
) {
  const { messages } = useLocale();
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
    root.setAttribute("aria-readonly", String(readOnly || disabled));
    root.setAttribute("aria-disabled", String(disabled));
    root.setAttribute("aria-label", messages.panelPromptInputAriaLabel());
    // 空文档占位符由 Placeholder 装饰函数按当前语言重算，刷新视图即可替换而不改文档
    editor.view.updateState(editor.state);
  }, [closeMention, disabled, editor, messages, readOnly]);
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
  } = options;
  useLayoutEffect(() => {
    if (appliedNodeID.current === nodeID) return;
    closeMention();
    if (compositionRef.current?.isComposing) {
      compositionRef.current.cancel();
    } else {
      compositionRef.current?.flushPending();
    }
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
  referencesRef: RefObject<PromptReferenceCatalog>;
  insertMentionItem: (item: PromptReferenceItem) => void;
  setMentionState: (next: MentionPopoverState | null) => void;
}

// @tiptap/react v3 在 deps 为空数组时每次重渲染都会触发 editor.setOptions -> view.updateState，
// 传入恒定单元素依赖数组可既跨 nodeID 复用实例，又避免重渲染干扰 IME 组合态
const PROMPT_EDITOR_INSTANCE_KEY = "prompt-editor";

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
  referencesRef,
  insertMentionItem,
  setMentionState,
}: UsePromptEditorInstanceOptions) {
  const editor = useEditor(
    {
      editable: !readOnly && !disabled,
      content: promptTokensToDocument(value),
      extensions: [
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
      ],
      editorProps: {
        attributes: {
          class:
            "configuration-prompt-input w-full min-h-12 p-0 border-0 outline-none bg-transparent text-ink-primary text-[13px] leading-[1.65] wrap-anywhere whitespace-pre-wrap aria-disabled:cursor-not-allowed [&[contenteditable=false][aria-disabled=false]]:cursor-text [&[contenteditable=false]]:select-text",
          "data-testid": "configuration-prompt-input",
          role: "textbox",
          "aria-label": activeMessages().panelPromptInputAriaLabel(),
          "aria-multiline": "true",
          "aria-readonly": String(readOnly || disabled),
          "aria-disabled": String(disabled),
        },
        handleKeyDown(_view, event) {
          const activeMention = mentionStateRef.current;
          if (!activeMention || handlers.current.readOnly) return false;
          const items = filterPromptReferences(
            referencesRef.current.items,
            activeMention.match.query,
          );
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismissedAtPosRef.current = activeMention.match.from;
            mentionStateRef.current = null;
            setMentionState(null);
            return true;
          }
          if (event.key === "ArrowDown" && items.length > 0) {
            event.preventDefault();
            const nextIndex = (activeMention.activeIndex + 1) % items.length;
            const next = { ...activeMention, activeIndex: nextIndex };
            mentionStateRef.current = next;
            setMentionState(next);
            return true;
          }
          if (event.key === "ArrowUp" && items.length > 0) {
            event.preventDefault();
            const nextIndex = (activeMention.activeIndex - 1 + items.length) % items.length;
            const next = { ...activeMention, activeIndex: nextIndex };
            mentionStateRef.current = next;
            setMentionState(next);
            return true;
          }
          if ((event.key === "Enter" || event.key === "Tab") && items.length > 0) {
            event.preventDefault();
            const chosen = items[Math.min(activeMention.activeIndex, items.length - 1)];
            if (chosen) insertMentionItem(chosen);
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
