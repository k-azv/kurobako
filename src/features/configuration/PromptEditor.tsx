import type { Editor, JSONContent } from "@tiptap/core";
import type { RefObject } from "react";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type Ref,
} from "react";
import type { PromptToken } from "@/api/client";
import { ImeComposition } from "@/lib/imeComposition";
import { promptTokensDisplayText, promptTokensFromText } from "@/lib/promptTokens";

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

export interface PromptEditorHandle {
  flushPendingComposition: () => void;
}

export interface PromptEditorProps {
  nodeID: string;
  resetKey: string;
  value: PromptToken[];
  readOnly: boolean;
  disabled: boolean;
  onChange: (value: PromptToken[]) => void;
  onBlur?: () => void;
}

type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

interface PromptEditorHandlers {
  nodeID: string;
  onChange: (value: PromptToken[]) => void;
  onBlur?: () => void;
  readOnly: boolean;
  disabled: boolean;
}

function createExternalEditorState(instance: EditorInstance, text: string): EditorState {
  return EditorState.create({
    schema: instance.schema,
    doc: instance.schema.nodeFromJSON(promptTextToDocument(text)),
    plugins: instance.state.plugins,
  });
}

function createPreservedSelectionState(instance: EditorInstance, text: string): EditorState {
  const doc = instance.schema.nodeFromJSON(promptTextToDocument(text));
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
    { nodeID, resetKey, value, readOnly, disabled, onChange, onBlur }: PromptEditorProps,
    ref: Ref<PromptEditorHandle>,
  ) {
    const valueText = promptTokensDisplayText(value);
    const handlers = useRef<PromptEditorHandlers>({
      nodeID,
      onChange,
      onBlur,
      readOnly: readOnly || disabled,
      disabled,
    });
    // 暂存近期通过 onUpdate 发出但尚未被 React 回传的值，防止旧 render 覆盖输入与历史
    const emittedQueue = useRef<string[]>([valueText]);
    const lastSyncedText = useRef(valueText);
    const latestProps = useRef({ value: valueText, resetKey, nodeID });
    const lastEditor = useRef<ReturnType<typeof useEditor>>(null);
    const editorRef = useRef<ReturnType<typeof useEditor>>(null);
    const appliedResetKey = useRef(resetKey);
    const appliedNodeID = useRef(nodeID);
    const compositionRef = useRef<ImeComposition | null>(null);
    const preComposeValue = useRef(valueText);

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
    latestProps.current = { value: valueText, resetKey, nodeID };

    const pushEmitted = (text: string) => {
      const queue = emittedQueue.current;
      if (queue[queue.length - 1] === text) return;
      queue.push(text);
      if (queue.length > 32) queue.splice(0, queue.length - 32);
    };

    const applyExternalState = (instance: EditorInstance, text: string, key: string) => {
      instance.view.updateState(createExternalEditorState(instance, text));
      appliedResetKey.current = key;
      lastSyncedText.current = text;
      emittedQueue.current = [text];
    };

    const rebuildHistoryBoundary = (instance: EditorInstance, text: string) => {
      instance.view.updateState(createPreservedSelectionState(instance, text));
      lastSyncedText.current = text;
      emittedQueue.current = [text];
    };

    const emitText = (text: string) => {
      if (lastSyncedText.current === text) return;
      lastSyncedText.current = text;
      pushEmitted(text);
      handlers.current.onChange(promptTokensFromText(text));
    };

    const { settleComposition } = createPromptCompositionSettlement({
      editorRef,
      latestProps,
      appliedResetKey,
      preComposeValue,
      emittedQueue,
      applyExternalState,
      lastSyncedText,
      handlers,
      emitText,
      rebuildHistoryBoundary,
    });

    const { editor } = usePromptEditorInstance({
      readOnly,
      disabled,
      value: valueText,
      handlers,
      compositionRef,
      emitText,
    });
    editorRef.current = editor;

    useImperativeHandle(
      ref,
      () => ({
        flushPendingComposition() {
          compositionRef.current?.flushPending();
        },
      }),
      [],
    );

    usePromptNodeSwitch({
      appliedNodeID,
      appliedResetKey,
      compositionRef,
      disabled,
      editor,
      emittedQueue,
      handlers,
      lastSyncedText,
      nodeID,
      onBlur,
      onChange,
      preComposeValue,
      readOnly,
      resetKey,
      value: valueText,
      applyExternalState,
    });

    usePromptEditableSync(editor, readOnly, disabled);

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
      value: valueText,
      lastSyncedText,
      emittedQueue,
    });

    if (!editor) return null;
    return <EditorContent editor={editor} />;
  }),
);

function usePromptEditableSync(editor: Editor | null, readOnly: boolean, disabled: boolean) {
  useEffect(() => {
    if (!editor) return;
    const nextEditable = !readOnly && !disabled;
    if (editor.isEditable !== nextEditable) {
      editor.setEditable(nextEditable, false);
    }
    const root = editor.view.dom;
    root.setAttribute("aria-readonly", String(readOnly || disabled));
    root.setAttribute("aria-disabled", String(disabled));
  }, [disabled, editor, readOnly]);
}

interface UsePromptNodeSwitchOptions {
  appliedNodeID: RefObject<string>;
  appliedResetKey: RefObject<string>;
  compositionRef: RefObject<ImeComposition | null>;
  disabled: boolean;
  editor: Editor | null;
  emittedQueue: RefObject<string[]>;
  handlers: RefObject<PromptEditorHandlers>;
  lastSyncedText: RefObject<string>;
  nodeID: string;
  onBlur?: () => void;
  onChange: (value: PromptToken[]) => void;
  preComposeValue: RefObject<string>;
  readOnly: boolean;
  resetKey: string;
  value: string;
  applyExternalState: (instance: EditorInstance, text: string, key: string) => void;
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
    lastSyncedText,
    nodeID,
    onBlur,
    onChange,
    preComposeValue,
    readOnly,
    resetKey,
    value,
    applyExternalState,
  } = options;
  useLayoutEffect(() => {
    if (appliedNodeID.current === nodeID) return;
    compositionRef.current?.flushPending();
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
      lastSyncedText.current = value;
      emittedQueue.current = [value];
    }
  }, [disabled, editor, nodeID, onBlur, onChange, readOnly, resetKey, value]);
}

interface UsePromptEditorSyncOptions {
  editor: Editor;
  preComposeValue: RefObject<string>;
  latestProps: RefObject<{ value: string; resetKey: string; nodeID: string }>;
  pushEmitted: (text: string) => void;
  settleComposition: () => void;
  compositionRef: RefObject<ImeComposition | null>;
  lastEditor: RefObject<Editor | null>;
  appliedResetKey: RefObject<string>;
  resetKey: string;
  value: string;
  lastSyncedText: RefObject<string>;
  emittedQueue: RefObject<string[]>;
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
  lastSyncedText,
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
      gate.flushPending();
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
      const initial = proseMirrorDocToText(editor.state.doc);
      lastSyncedText.current = initial;
      emittedQueue.current = [initial];
      if (value === initial) return;
    }
    if (compositionRef.current?.isActive || (editor.view.composing && editor.view.hasFocus())) {
      return;
    }
    const resetChanged = appliedResetKey.current !== resetKey;
    if (resetChanged) {
      appliedResetKey.current = resetKey;
    } else {
      if (value === lastSyncedText.current) {
        emittedQueue.current = [value];
        return;
      }
      const echoedAt = emittedQueue.current.lastIndexOf(value);
      if (echoedAt >= 0) {
        emittedQueue.current = emittedQueue.current.slice(echoedAt);
        return;
      }
      const current = proseMirrorDocToText(editor.state.doc);
      if (value === current) {
        lastSyncedText.current = value;
        emittedQueue.current = [value];
        return;
      }
    }
    const state = EditorState.create({
      schema: editor.schema,
      doc: editor.schema.nodeFromJSON(promptTextToDocument(value)),
      plugins: editor.state.plugins,
    });
    editor.view.updateState(state);
    lastSyncedText.current = value;
    emittedQueue.current = [value];
  }, [editor, resetKey, value]);
}

interface UsePromptEditorInstanceOptions {
  readOnly: boolean;
  disabled: boolean;
  value: string;
  handlers: RefObject<PromptEditorHandlers>;
  compositionRef: RefObject<ImeComposition | null>;
  emitText: (text: string) => void;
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
  emitText,
}: UsePromptEditorInstanceOptions) {
  const editor = useEditor(
    {
      editable: !readOnly && !disabled,
      content: promptTextToDocument(value),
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
        Placeholder.configure({ placeholder: "描述希望生成的内容" }),
      ],
      editorProps: {
        attributes: {
          class:
            "configuration-prompt-input w-full min-h-12 p-0 border-0 outline-none bg-transparent text-ink-primary text-[13px] leading-[1.55] wrap-anywhere whitespace-pre-wrap aria-disabled:cursor-not-allowed [&[contenteditable=false][aria-disabled=false]]:cursor-text [&[contenteditable=false]]:select-text",
          "data-testid": "configuration-prompt-input",
          role: "textbox",
          "aria-label": "提示词",
          "aria-multiline": "true",
          "aria-readonly": String(readOnly || disabled),
          "aria-disabled": String(disabled),
        },
        handlePaste(view, event) {
          if (handlers.current.readOnly) return false;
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
      onUpdate: ({ editor: instance }) => {
        if (handlers.current.readOnly) return;
        if (
          compositionRef.current?.isActive ||
          (instance.view.composing && instance.view.hasFocus())
        ) {
          return;
        }
        emitText(proseMirrorDocToText(instance.state.doc));
      },
      onBlur: () => {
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
  latestProps: RefObject<{ value: string; resetKey: string; nodeID: string }>;
  appliedResetKey: RefObject<string>;
  preComposeValue: RefObject<string>;
  emittedQueue: RefObject<string[]>;
  applyExternalState: (instance: EditorInstance, text: string, key: string) => void;
  lastSyncedText: RefObject<string>;
  handlers: RefObject<PromptEditorHandlers>;
  emitText: (text: string) => void;
  rebuildHistoryBoundary: (instance: EditorInstance, text: string) => void;
}

function createPromptCompositionSettlement({
  editorRef,
  latestProps,
  appliedResetKey,
  preComposeValue,
  emittedQueue,
  applyExternalState,
  lastSyncedText,
  handlers,
  emitText,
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
      latestValue !== preComposeValue.current &&
      (resetChanged || !emittedQueue.current.includes(latestValue));
    if (externalValueChanged) {
      applyExternalState(instance, latestValue, latestResetKey);
      return;
    }
    const current = proseMirrorDocToText(instance.state.doc);
    if (current !== lastSyncedText.current) {
      if (handlers.current.readOnly) return;
      appliedResetKey.current = latestResetKey;
      emitText(current);
      return;
    }
    if (!resetChanged || switchedNode) return;
    appliedResetKey.current = latestResetKey;
    rebuildHistoryBoundary(instance, current);
  };
  return { settleComposition };
}
