import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { motion } from "motion/react";
import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Markdown } from "tiptap-markdown";
import { Bold, Heading1, Italic, List, ListOrdered, Quote } from "../ui/icons";

export interface TextEditorSourceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function TextEditor({
  nodeID,
  initialBody,
  sourceRect,
  readOnly = false,
  onChange,
  onFlush,
  onClose,
}: {
  nodeID: string;
  initialBody: string;
  sourceRect: TextEditorSourceRect | null;
  readOnly?: boolean;
  onChange: (body: string) => void;
  onFlush: () => void;
  onClose: () => void;
}) {
  const handlers = useRef({ onChange, onFlush, onClose, nodeID });
  const windowRef = useRef<HTMLElement | null>(null);
  const initialFrame = editorInitialFrame(sourceRect);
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
    editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  useEffect(() => {
    const root = document.getElementById("root");
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const rootWasInert = root?.inert ?? false;
    if (root) root.inert = true;
    const redirectFocus = (event: FocusEvent) => {
      const container = windowRef.current;
      if (!container) return;
      if (event.target instanceof globalThis.Node && container.contains(event.target)) {
        return;
      }
      focusFirst(container)?.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", redirectFocus);
    return () => {
      document.removeEventListener("focusin", redirectFocus);
      if (root) root.inert = rootWasInert;
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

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
        ref={windowRef}
        className="text-editor-window"
        initial={initialFrame}
        animate={{ x: 0, y: 0, scaleX: 1, scaleY: 1, opacity: 1 }}
        transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
        role="dialog"
        aria-modal="true"
        aria-label="编辑文本正文"
        data-node-id={nodeID}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Tab") {
            if (!event.defaultPrevented) {
              trapFocus(event, windowRef.current);
            }
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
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
              label="引用"
              active={editor.isActive("blockquote")}
              disabled={readOnly}
              onClick={() => editor.chain().focus().toggleBlockquote().run()}
            >
              <Quote size={15} />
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
          </div>
          <button
            className="text-editor-close"
            type="button"
            aria-label="完成正文编辑"
            data-testid="close-text-editor"
            onClick={onClose}
          >
            完成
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

function editorInitialFrame(sourceRect: TextEditorSourceRect | null) {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const targetWidth = Math.min(1024, viewportWidth * 0.8);
  const targetHeight = Math.min(620, viewportHeight * 0.72);
  if (!sourceRect) {
    return { opacity: 0, scaleX: 0.985, scaleY: 0.985 };
  }
  const targetLeft = (viewportWidth - targetWidth) / 2;
  const targetTop = (viewportHeight - targetHeight) / 2;
  return {
    x: sourceRect.left - targetLeft,
    y: sourceRect.top - targetTop,
    scaleX: targetWidth > 0 ? sourceRect.width / targetWidth : 0.3,
    scaleY: targetHeight > 0 ? sourceRect.height / targetHeight : 0.3,
    opacity: 0.35,
  };
}

function trapFocus(
  event: ReactKeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
) {
  if (!container) return;
  const focusable = focusableElements(container);
  if (!focusable.length) {
    event.preventDefault();
    return;
  }
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
    return;
  }
  if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function focusFirst(container: HTMLElement) {
  return focusableElements(container)[0] ?? null;
}

function focusableElements(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1']), [contenteditable='true']",
    ),
  ).filter((element) => element.getClientRects().length > 0);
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
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
