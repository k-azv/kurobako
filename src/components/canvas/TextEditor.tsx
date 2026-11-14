import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { motion } from "motion/react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Markdown } from "tiptap-markdown";
import { Bold, Heading1, Italic, List, ListOrdered, Quote, X } from "../ui/icons";

export function TextEditor({
  nodeID,
  initialBody,
  readOnly = false,
  onChange,
  onFlush,
  onClose,
}: {
  nodeID: string;
  initialBody: string;
  readOnly?: boolean;
  onChange: (body: string) => void;
  onFlush: () => void;
  onClose: () => void;
}) {
  const handlers = useRef({ onChange, onFlush, onClose, nodeID });
  handlers.current = { onChange, onFlush, onClose, nodeID };
  const editor = useEditor({
    editable: !readOnly,
    content: initialBody,
    extensions: [
      StarterKit,
      Markdown.configure({
        html: false,
        linkify: true,
        breaks: false,
        transformPastedText: true,
        transformCopiedText: true,
      }),
      Placeholder.configure({ placeholder: "编写剧本正文" }),
    ],
    editorProps: {
      attributes: {
        class: "markdown-editor-content",
        role: "textbox",
        "aria-label": "文本正文",
        "aria-multiline": "true",
      },
    },
    onUpdate: ({ editor: instance }) => {
      const storage = instance.storage as unknown as {
        markdown: { getMarkdown: () => string };
      };
      handlers.current.onChange(storage.markdown.getMarkdown());
    },
    onBlur: () => {
      handlers.current.onFlush();
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  useEffect(() => {
    if (!editor) return;
    const frame = requestAnimationFrame(() => {
      editor.commands.focus("end");
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  if (!editor) return null;

  return createPortal(
    <motion.div
      className="text-editor-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.22 }}
      onPointerDown={onClose}
    >
      <motion.section
        className="text-editor-window"
        layoutId={`text-node-${nodeID}`}
        transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
        role="dialog"
        aria-modal="true"
        aria-label="编辑文本正文"
        data-node-id={nodeID}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="text-editor-toolbar">
          <div className="text-editor-format">
            <FormatButton
              label="标题"
              active={editor.isActive("heading", { level: 1 })}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
            >
              <Heading1 size={15} />
            </FormatButton>
            <FormatButton
              label="加粗"
              active={editor.isActive("bold")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleBold().run()}
            >
              <Bold size={15} />
            </FormatButton>
            <FormatButton
              label="斜体"
              active={editor.isActive("italic")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleItalic().run()}
            >
              <Italic size={15} />
            </FormatButton>
            <FormatButton
              label="项目列表"
              active={editor.isActive("bulletList")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleBulletList().run()}
            >
              <List size={15} />
            </FormatButton>
            <FormatButton
              label="有序列表"
              active={editor.isActive("orderedList")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleOrderedList().run()}
            >
              <ListOrdered size={15} />
            </FormatButton>
            <FormatButton
              label="引用"
              active={editor.isActive("blockquote")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleBlockquote().run()}
            >
              <Quote size={15} />
            </FormatButton>
          </div>
          <button
            className="text-editor-close"
            type="button"
            aria-label="关闭正文编辑器"
            data-testid="close-text-editor"
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>
        <div
          className="text-editor-body"
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
              event.stopPropagation();
            }
          }}
        >
          <EditorContent editor={editor} />
        </div>
      </motion.section>
    </motion.div>,
    document.body,
  );
}

function FormatButton({
  label,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      className="text-editor-format-button"
      type="button"
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
