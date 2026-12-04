import type { Editor } from "@tiptap/core";
import type { RefObject } from "react";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { motion, useIsPresent, useReducedMotion, type TargetAndTransition } from "motion/react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { Markdown } from "tiptap-markdown";
import { Bold, Heading1, Italic, List, ListOrdered, Quote } from "@/components/ui/icons";
import { ImeComposition } from "@/lib/imeComposition";

export interface TextEditorSourceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type EditorPhase = "idle" | "active" | "releasing";

export interface TextEditorHandle {
  flushPendingComposition: () => void;
}

export interface TextEditorProps {
  nodeID: string;
  initialBody: string;
  sourceRect: TextEditorSourceRect | null;
  readOnly?: boolean;
  onChange: (body: string) => void;
  onFlush: () => void;
  onClose: () => void;
}

type EditorInstance = NonNullable<ReturnType<typeof useEditor>>;

const EDITOR_WINDOW_EASE = [0.22, 1, 0.36, 1] as const;

export interface TextEditorMotion {
  backdropDuration: number;
  windowInitial: false | TargetAndTransition;
  windowExit: TargetAndTransition;
  windowDuration: number;
}

/**
 * Reduced motion keeps both surfaces mounted with zero-duration transitions and skips the
 * source-node transform exit so the dialog settles in its final layout immediately.
 */
export function textEditorMotion(
  reducedMotion: boolean,
  sourceRect: TextEditorSourceRect | null,
): TextEditorMotion {
  const sourceFrame = editorInitialFrame(sourceRect);
  if (reducedMotion) {
    return {
      backdropDuration: 0,
      windowInitial: false,
      windowExit: { opacity: 0 },
      windowDuration: 0,
    };
  }
  return {
    backdropDuration: 0.22,
    windowInitial: sourceFrame,
    windowExit: sourceFrame,
    windowDuration: 0.32,
  };
}

function editorMarkdown(instance: EditorInstance): string {
  const storage = instance.storage as unknown as {
    markdown: { getMarkdown: () => string };
  };
  return storage.markdown.getMarkdown();
}

const activeEditorSessions = new Set<symbol>();
let editorPhase: EditorPhase = "idle";
let editorFocusReturn: HTMLElement | null = null;
let editorReleaseFrame: number | null = null;
let rootInertBeforeEditors = false;

function activateEditorSession(token: symbol) {
  if (editorReleaseFrame !== null) {
    cancelAnimationFrame(editorReleaseFrame);
    editorReleaseFrame = null;
  }
  if (editorPhase === "idle") {
    const root = document.getElementById("root");
    rootInertBeforeEditors = root?.inert ?? false;
    editorFocusReturn =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  editorPhase = "active";
  activeEditorSessions.add(token);
  const root = document.getElementById("root");
  if (root) root.inert = true;
}

function releaseEditorSession(token: symbol) {
  activeEditorSessions.delete(token);
  if (activeEditorSessions.size > 0) return;
  const root = document.getElementById("root");
  if (root) root.inert = rootInertBeforeEditors;
  editorPhase = "releasing";
  if (editorReleaseFrame !== null) {
    cancelAnimationFrame(editorReleaseFrame);
  }
  editorReleaseFrame = requestAnimationFrame(() => {
    editorReleaseFrame = null;
    if (activeEditorSessions.size > 0) {
      editorPhase = "active";
      return;
    }
    const previousFocus = editorFocusReturn;
    editorFocusReturn = null;
    editorPhase = "idle";
    if (
      previousFocus?.isConnected &&
      (document.activeElement === null || document.activeElement === document.body)
    ) {
      previousFocus.focus({ preventScroll: true });
    }
  });
}

export const TextEditor = forwardRef<TextEditorHandle, TextEditorProps>(function TextEditor(
  { nodeID, initialBody, sourceRect, readOnly = false, onChange, onFlush, onClose },
  ref: Ref<TextEditorHandle>,
) {
  const handlers = useRef({ onChange, onFlush, onClose, nodeID });
  const windowRef = useRef<HTMLElement | null>(null);
  const sessionToken = useRef(Symbol("text-editor"));
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const compositionRef = useRef<ImeComposition | null>(null);
  const lastReported = useRef(initialBody);
  const isPresent = useIsPresent();
  const reducedMotion = useReducedMotion() === true;
  const surfaceMotion = textEditorMotion(reducedMotion, sourceRect);
  handlers.current = { onChange, onFlush, onClose, nodeID };

  const reportMarkdown = (instance: EditorInstance) => {
    const markdown = editorMarkdown(instance);
    if (markdown === lastReported.current) return;
    lastReported.current = markdown;
    handlers.current.onChange(markdown);
  };

  const flushEdits = () => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    compositionRef.current?.flushPending();
  };

  const closeEditor = () => {
    flushEdits();
    handlers.current.onClose();
  };

  const editor = useEditor(
    {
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
        if (
          compositionRef.current?.isActive ||
          (instance.view.composing && instance.view.hasFocus())
        ) {
          return;
        }
        reportMarkdown(instance);
      },
      onBlur: () => {
        flushEdits();
        handlers.current.onFlush();
      },
    },
    [nodeID],
  );
  editorRef.current = editor;

  useImperativeHandle(
    ref,
    () => ({
      flushPendingComposition() {
        flushEdits();
      },
    }),
    [],
  );

  useEffect(() => {
    if (!editor) return;
    if (editor.isEditable !== !readOnly) {
      editor.setEditable(!readOnly, false);
    }
  }, [editor, readOnly]);

  useTextEditorSync({
    editor,
    lastReported,
    reportMarkdown,
    compositionRef,
    sessionToken,
    isPresent,
    windowRef,
  });

  useEffect(() => {
    if (!editor) return;
    const frame = requestAnimationFrame(() => {
      editor.commands.focus("end");
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  if (!editor) return null;

  return createPortal(
    renderTextEditorSurface({
      isPresent,
      closeEditor,
      windowRef,
      surfaceMotion,
      nodeID,
      editor,
      readOnly,
    }),
    document.body,
  );
});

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

function trapFocus(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement | null) {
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

function renderTextEditorFormatting(editor: Editor, readOnly: boolean) {
  return (
    <div className="text-editor-format">
      <div className="text-editor-format-group" role="group" aria-label="行内格式">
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
      </div>
      <span className="text-editor-format-divider" aria-hidden="true" />
      <div className="text-editor-format-group" role="group" aria-label="段落格式">
        <FormatButton
          label="标题"
          active={editor.isActive("heading", { level: 1 })}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        >
          <Heading1 size={15} />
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
    </div>
  );
}

interface UseTextEditorSyncOptions {
  editor: Editor;
  lastReported: RefObject<string>;
  reportMarkdown: (instance: EditorInstance) => void;
  compositionRef: RefObject<ImeComposition | null>;
  sessionToken: RefObject<symbol>;
  isPresent: boolean;
  windowRef: RefObject<HTMLElement | null>;
}

function useTextEditorSync({
  editor,
  lastReported,
  reportMarkdown,
  compositionRef,
  sessionToken,
  isPresent,
  windowRef,
}: UseTextEditorSyncOptions) {
  useEffect(() => {
    if (!editor) return;
    lastReported.current = editorMarkdown(editor);
    const gate = new ImeComposition(editor.view, {
      onStart: () => {},
      onSettle: () => reportMarkdown(editor),
    });
    compositionRef.current = gate;
    gate.attach();
    return () => {
      gate.dispose();
      if (compositionRef.current === gate) compositionRef.current = null;
    };
  }, [editor]);

  useEffect(() => {
    const token = sessionToken.current;
    if (isPresent) {
      activateEditorSession(token);
      return () => releaseEditorSession(token);
    }
    if (
      document.activeElement instanceof HTMLElement &&
      windowRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
    releaseEditorSession(token);
  }, [isPresent]);

  useEffect(() => {
    if (!isPresent) return;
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
    };
  }, [isPresent]);
}

interface RenderTextEditorSurfaceProps {
  isPresent: boolean;
  closeEditor: () => void;
  windowRef: RefObject<HTMLElement | null>;
  surfaceMotion: ReturnType<typeof textEditorMotion>;
  nodeID: string;
  editor: Editor;
  readOnly: boolean;
}

function renderTextEditorSurface({
  isPresent,
  closeEditor,
  windowRef,
  surfaceMotion,
  nodeID,
  editor,
  readOnly,
}: RenderTextEditorSurfaceProps) {
  return (
    <motion.div
      className="text-editor-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: surfaceMotion.backdropDuration }}
      style={{ pointerEvents: isPresent ? "auto" : "none" }}
      onPointerDown={closeEditor}
    >
      <motion.section
        ref={windowRef}
        className="text-editor-window"
        initial={surfaceMotion.windowInitial}
        animate={{ x: 0, y: 0, scaleX: 1, scaleY: 1, opacity: 1 }}
        exit={surfaceMotion.windowExit}
        transition={{ duration: surfaceMotion.windowDuration, ease: EDITOR_WINDOW_EASE }}
        style={{ pointerEvents: isPresent ? "auto" : "none" }}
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
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            closeEditor();
          }
        }}
      >
        <header className="text-editor-toolbar">
          {renderTextEditorFormatting(editor, readOnly)}
          <button
            className="text-editor-close"
            type="button"
            aria-label="完成正文编辑"
            data-testid="close-text-editor"
            onClick={closeEditor}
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
    </motion.div>
  );
}
