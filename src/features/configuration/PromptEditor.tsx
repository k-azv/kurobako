import type { Editor } from "@tiptap/core";
import type { RefObject } from "react";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Slice } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { forwardRef, useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { ImeComposition } from "@/lib/imeComposition";
import { promptDocumentToText, promptTextToDocument } from "./promptDocument";

export interface PromptEditorHandle {
  flushPendingComposition: () => void;
}

export interface PromptEditorProps {
  nodeID: string;
  resetKey: string;
  value: string;
  readOnly: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

export const PromptEditor = forwardRef<PromptEditorHandle, PromptEditorProps>(function PromptEditor(
  { nodeID, resetKey, value, readOnly, disabled, onChange }: PromptEditorProps,
  ref: Ref<PromptEditorHandle>,
) {
  const handlers = useRef({ onChange, readOnly: false, disabled: false });
  // 记录近期通过 onUpdate 发出但尚未被 React 追平的值，防止快速输入时旧 render 回写覆盖编辑器与历史
  const emittedQueue = useRef<string[]>([value]);
  const lastSyncedText = useRef(value);
  const latestProps = useRef({ value, resetKey });
  const lastEditor = useRef<ReturnType<typeof useEditor>>(null);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const appliedResetKey = useRef(resetKey);
  const compositionRef = useRef<ImeComposition | null>(null);
  const preComposeValue = useRef(value);
  handlers.current = {
    onChange,
    readOnly: readOnly || disabled,
    disabled,
  };
  latestProps.current = { value, resetKey };

  const pushEmitted = (text: string) => {
    const queue = emittedQueue.current;
    if (queue[queue.length - 1] === text) return;
    queue.push(text);
    if (queue.length > 32) queue.splice(0, queue.length - 32);
  };

  const applyExternalState = (instance: EditorInstance, text: string, key: string) => {
    const state = EditorState.create({
      schema: instance.schema,
      doc: instance.schema.nodeFromJSON(promptTextToDocument(text)),
      plugins: instance.state.plugins,
    });
    instance.view.updateState(state);
    appliedResetKey.current = key;
    lastSyncedText.current = text;
    emittedQueue.current = [text];
  };

  const rebuildHistoryBoundary = (instance: EditorInstance, text: string) => {
    const doc = instance.schema.nodeFromJSON(promptTextToDocument(text));
    const maxPos = doc.content.size;
    const anchor = Math.min(instance.state.selection.anchor, maxPos);
    const head = Math.min(instance.state.selection.head, maxPos);
    const state = EditorState.create({
      schema: instance.schema,
      doc,
      selection: TextSelection.between(doc.resolve(anchor), doc.resolve(head)),
      plugins: instance.state.plugins,
    });
    instance.view.updateState(state);
    lastSyncedText.current = text;
    emittedQueue.current = [text];
  };

  const emitText = (text: string) => {
    if (lastSyncedText.current === text) return;
    lastSyncedText.current = text;
    pushEmitted(text);
    handlers.current.onChange(text);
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
    value,
    handlers,
    compositionRef,
    emitText,
    nodeID,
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
    lastSyncedText,
    emittedQueue,
  });

  if (!editor) return null;
  return <EditorContent editor={editor} />;
});

interface UsePromptEditorSyncOptions {
  editor: Editor;
  preComposeValue: RefObject<string>;
  latestProps: RefObject<{ value: string; resetKey: string }>;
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
      const initial = promptDocumentToText(editor.getJSON());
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
      const current = promptDocumentToText(editor.getJSON());
      if (value === current) {
        lastSyncedText.current = value;
        emittedQueue.current = [value];
        return;
      }
      const echoedAt = emittedQueue.current.lastIndexOf(value);
      if (echoedAt >= 0) {
        emittedQueue.current = emittedQueue.current.slice(echoedAt);
        return;
      }
    }
    // 外部覆盖、版本切换/撤销或草稿重置时重新构建 EditorState 以切分独立文本历史边界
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
  handlers: RefObject<{ onChange: (value: string) => void; readOnly: boolean; disabled: boolean }>;
  compositionRef: RefObject<ImeComposition | null>;
  emitText: (text: string) => void;
  nodeID: string;
}

function usePromptEditorInstance({
  readOnly,
  disabled,
  value,
  handlers,
  compositionRef,
  emitText,
  nodeID,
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
          class: "configuration-prompt-input",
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
        emitText(promptDocumentToText(instance.getJSON()));
      },
    },
    [nodeID],
  );
  return { editor };
}

interface CreatePromptCompositionSettlementOptions {
  editorRef: RefObject<Editor | null>;
  latestProps: RefObject<{ value: string; resetKey: string }>;
  appliedResetKey: RefObject<string>;
  preComposeValue: RefObject<string>;
  emittedQueue: RefObject<string[]>;
  applyExternalState: (instance: EditorInstance, text: string, key: string) => void;
  lastSyncedText: RefObject<string>;
  handlers: RefObject<{ onChange: (value: string) => void; readOnly: boolean; disabled: boolean }>;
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
    const { value: latestValue, resetKey: latestResetKey } = latestProps.current;
    const resetChanged = appliedResetKey.current !== latestResetKey;
    const externalValueChanged =
      latestValue !== preComposeValue.current &&
      (resetChanged || !emittedQueue.current.includes(latestValue));
    if (externalValueChanged) {
      applyExternalState(instance, latestValue, latestResetKey);
      return;
    }
    const current = promptDocumentToText(instance.getJSON());
    if (current !== lastSyncedText.current) {
      if (handlers.current.readOnly) return;
      appliedResetKey.current = latestResetKey;
      emitText(current);
      return;
    }
    if (!resetChanged) return;
    appliedResetKey.current = latestResetKey;
    rebuildHistoryBoundary(instance, current);
  };
  return { settleComposition };
}
