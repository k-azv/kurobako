import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Slice } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { useEffect, useRef } from "react";
import {
  promptDocumentToText,
  promptTextToDocument,
} from "../../promptDocument";

export function PromptEditor({
  nodeID,
  resetKey,
  value,
  readOnly,
  disabled,
  onChange,
}: {
  nodeID: string;
  resetKey: string;
  value: string;
  readOnly: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const handlers = useRef({ onChange, readOnly: false, disabled: false });
  // 记录近期通过 onUpdate 发出但尚未被 React 追平的值，防止快速输入时旧 render 回写覆盖编辑器与历史
  const emittedQueue = useRef<string[]>([value]);
  const lastEditor = useRef<ReturnType<typeof useEditor>>(null);
  const appliedResetKey = useRef(resetKey);
  handlers.current = {
    onChange,
    readOnly: readOnly || disabled,
    disabled,
  };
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
          const content = view.state.schema.nodeFromJSON(
            promptTextToDocument(normalized),
          );
          // 开放首尾段落深度 (1, 1) 以将换行前后并入光标所在段落，避免额外拆出空行
          view.dispatch(
            view.state.tr
              .replaceSelection(new Slice(content.content, 1, 1))
              .scrollIntoView(),
          );
          return true;
        },
      },
      onUpdate: ({ editor: instance }) => {
        if (handlers.current.readOnly) return;
        const text = promptDocumentToText(instance.getJSON());
        const queue = emittedQueue.current;
        if (queue[queue.length - 1] !== text) {
          queue.push(text);
          if (queue.length > 32) queue.splice(0, queue.length - 32);
        }
        handlers.current.onChange(text);
      },
    },
    [nodeID],
  );

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly && !disabled, false);
    const root = editor.view.dom;
    root.setAttribute("aria-readonly", String(readOnly || disabled));
    root.setAttribute("aria-disabled", String(disabled));
  }, [disabled, editor, readOnly]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const editorChanged = lastEditor.current !== editor;
    if (editorChanged) {
      lastEditor.current = editor;
      appliedResetKey.current = resetKey;
      const initial = promptDocumentToText(editor.getJSON());
      emittedQueue.current = [initial];
      if (value === initial) return;
    }
    const resetChanged = appliedResetKey.current !== resetKey;
    if (resetChanged) {
      appliedResetKey.current = resetKey;
    } else {
      const current = promptDocumentToText(editor.getJSON());
      if (value === current) {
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
    emittedQueue.current = [value];
  }, [editor, resetKey, value]);

  if (!editor) return null;
  return <EditorContent editor={editor} />;
}
