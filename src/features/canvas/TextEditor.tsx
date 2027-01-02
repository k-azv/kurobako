import type { Editor } from "@tiptap/core";
import type { RefObject } from "react";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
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
import { Button } from "@/components/ui/button";
import { Divider } from "@/components/ui/divider";
import { Bold, Heading1, Italic, List, ListOrdered, Quote } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { ImeComposition, isImeComposingKeyEvent } from "@/lib/imeComposition";
import { activeMessages, useLocale } from "@/lib/i18n";
import { stopLocalUndoRedoEvent } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";

export interface TextEditorSourceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type EditorPhase = "idle" | "active" | "releasing";

export interface TextEditorHandle {
  flushPendingComposition: () => void;
  applyExternalBody: (body: string) => boolean;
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
const MARKDOWN_REPORT_DEBOUNCE_MS = 250;

export interface TextEditorMotion {
  backdropDuration: number;
  windowInitial: false | TargetAndTransition;
  windowExit: TargetAndTransition;
  windowDuration: number;
}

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
    backdropDuration: 0.15,
    windowInitial: sourceFrame,
    windowExit: sourceFrame,
    windowDuration: 0.2,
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
  const reportTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastReported = useRef(initialBody);
  const { messages } = useLocale();
  const isPresent = useIsPresent();
  const reducedMotion = useReducedMotion() === true;
  const surfaceMotion = textEditorMotion(reducedMotion, sourceRect);
  handlers.current = { onChange, onFlush, onClose, nodeID };

  const clearScheduledReport = () => {
    if (reportTimerRef.current === undefined) return;
    clearTimeout(reportTimerRef.current);
    reportTimerRef.current = undefined;
  };

  const reportMarkdown = (instance: EditorInstance) => {
    clearScheduledReport();
    const markdown = editorMarkdown(instance);
    if (markdown === lastReported.current) return;
    lastReported.current = markdown;
    handlers.current.onChange(markdown);
  };

  // 防抖序列化 Markdown，避免每次按键全量遍历文档
  const scheduleMarkdownReport = (instance: EditorInstance) => {
    clearScheduledReport();
    reportTimerRef.current = setTimeout(() => {
      reportTimerRef.current = undefined;
      if (!instance.isDestroyed && !compositionRef.current?.isActive) {
        reportMarkdown(instance);
      }
    }, MARKDOWN_REPORT_DEBOUNCE_MS);
  };

  const flushEdits = () => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    compositionRef.current?.flushPending();
    if (reportTimerRef.current !== undefined && !compositionRef.current?.isActive) {
      reportMarkdown(instance);
    }
  };

  const closeEditor = () => {
    flushEdits();
    handlers.current.onClose();
  };

  const editor = useTextEditorInstance({
    nodeID,
    initialBody,
    readOnly,
    compositionRef,
    scheduleMarkdownReport,
    flushEdits,
    handlers,
  });
  editorRef.current = editor;

  const applyExternalBody = (body: string): boolean => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return false;
    if (
      compositionRef.current?.isActive ||
      (instance.view.composing && instance.view.hasFocus()) ||
      reportTimerRef.current !== undefined ||
      editorMarkdown(instance) !== lastReported.current
    ) {
      return false;
    }
    const currentMarkdown = editorMarkdown(instance);
    if (body === currentMarkdown) {
      lastReported.current = currentMarkdown;
      return true;
    }
    instance.chain().setMeta("addToHistory", false).setContent(body, { emitUpdate: false }).run();
    lastReported.current = editorMarkdown(instance);
    return true;
  };

  useImperativeHandle(
    ref,
    () => ({
      flushPendingComposition() {
        flushEdits();
      },
      applyExternalBody(body: string) {
        return applyExternalBody(body);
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
    flushEdits,
    clearScheduledReport,
    compositionRef,
    sessionToken,
    isPresent,
    windowRef,
  });

  useEffect(() => {
    if (!editor) return;
    const frame = requestAnimationFrame(() => {
      if (editor.isEditable) {
        editor.commands.focus("end");
      } else {
        editor.view.dom.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    editor.view.dom.setAttribute("aria-label", messages.editorTextboxAriaLabel());
    // 空文档占位符由 Placeholder 装饰函数按当前语言重算，刷新视图即可替换而不改文档
    editor.view.updateState(editor.state);
  }, [editor, messages]);

  if (!editor) return null;

  return createPortal(
    <TextEditorSurface
      isPresent={isPresent}
      closeEditor={closeEditor}
      windowRef={windowRef}
      surfaceMotion={surfaceMotion}
      nodeID={nodeID}
      editor={editor}
      readOnly={readOnly}
      compositionRef={compositionRef}
    />,
    document.body,
  );
});

interface UseTextEditorInstanceOptions {
  nodeID: string;
  initialBody: string;
  readOnly: boolean;
  compositionRef: RefObject<ImeComposition | null>;
  scheduleMarkdownReport: (instance: EditorInstance) => void;
  flushEdits: () => void;
  handlers: RefObject<{
    onChange: (body: string) => void;
    onFlush: () => void;
    onClose: () => void;
    nodeID: string;
  }>;
}

function useTextEditorInstance({
  nodeID,
  initialBody,
  readOnly,
  compositionRef,
  scheduleMarkdownReport,
  flushEdits,
  handlers,
}: UseTextEditorInstanceOptions) {
  return useEditor(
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
        Placeholder.configure({ placeholder: () => activeMessages().editorPlaceholder() }),
      ],
      editorProps: {
        attributes: {
          class: "markdown-editor-content",
          role: "textbox",
          tabindex: "0",
          "aria-label": activeMessages().editorTextboxAriaLabel(),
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
        scheduleMarkdownReport(instance);
      },
      onBlur: () => {
        flushEdits();
        handlers.current.onFlush();
      },
    },
    [nodeID],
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
    <TooltipHint label={label} side="bottom">
      <Button
        variant="ghost"
        className={cn(
          "h-7 w-[30px] flex-none rounded-xs border p-0 text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical disabled:cursor-default disabled:opacity-[0.42]",
          active
            ? "border-border-strong bg-interactive-active text-ink-primary"
            : "border-transparent bg-transparent hover:border-border-strong hover:bg-interactive-hover hover:text-ink-primary",
        )}
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </Button>
    </TooltipHint>
  );
}

function TextEditorFormatToolbar({
  editor,
  readOnly,
}: {
  editor: Editor;
  readOnly: boolean;
}): React.JSX.Element {
  const { messages } = useLocale();
  const active = useEditorState({
    editor,
    selector: ({ editor: instance }) => ({
      bold: instance.isActive("bold"),
      italic: instance.isActive("italic"),
      heading: instance.isActive("heading", { level: 1 }),
      blockquote: instance.isActive("blockquote"),
      bulletList: instance.isActive("bulletList"),
      orderedList: instance.isActive("orderedList"),
    }),
  });
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]"
      data-testid="text-editor-format"
    >
      <div
        className="inline-flex items-center gap-1"
        role="group"
        aria-label={messages.editorInlineFormatGroupAriaLabel()}
      >
        <FormatButton
          label={messages.editorFormatBold()}
          active={active.bold}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Bold size={15} />
        </FormatButton>
        <FormatButton
          label={messages.editorFormatItalic()}
          active={active.italic}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Italic size={15} />
        </FormatButton>
      </div>
      <Divider orientation="vertical" className="mx-1.5 h-4 bg-border-strong" />
      <div
        className="inline-flex items-center gap-1"
        role="group"
        aria-label={messages.editorBlockFormatGroupAriaLabel()}
      >
        <FormatButton
          label={messages.editorFormatHeading()}
          active={active.heading}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        >
          <Heading1 size={15} />
        </FormatButton>
        <FormatButton
          label={messages.editorFormatQuote()}
          active={active.blockquote}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleBlockquote().run()}
        >
          <Quote size={15} />
        </FormatButton>
        <FormatButton
          label={messages.editorFormatBulletList()}
          active={active.bulletList}
          disabled={readOnly}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          <List size={15} />
        </FormatButton>
        <FormatButton
          label={messages.editorFormatOrderedList()}
          active={active.orderedList}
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
  flushEdits: () => void;
  clearScheduledReport: () => void;
  compositionRef: RefObject<ImeComposition | null>;
  sessionToken: RefObject<symbol>;
  isPresent: boolean;
  windowRef: RefObject<HTMLElement | null>;
}

function useTextEditorSync({
  editor,
  lastReported,
  reportMarkdown,
  flushEdits,
  clearScheduledReport,
  compositionRef,
  sessionToken,
  isPresent,
  windowRef,
}: UseTextEditorSyncOptions) {
  useEffect(() => {
    if (!editor) return;
    lastReported.current = editorMarkdown(editor);
    const gate = new ImeComposition(editor.view, {
      onStart: () => {
        clearScheduledReport();
      },
      onSettle: () => reportMarkdown(editor),
    });
    compositionRef.current = gate;
    gate.attach();
    return () => {
      flushEdits();
      clearScheduledReport();
      if (gate.isComposing) gate.cancel();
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

interface TextEditorSurfaceProps {
  isPresent: boolean;
  closeEditor: () => void;
  windowRef: RefObject<HTMLElement | null>;
  surfaceMotion: ReturnType<typeof textEditorMotion>;
  nodeID: string;
  editor: Editor;
  readOnly: boolean;
  compositionRef: RefObject<ImeComposition | null>;
}

function TextEditorSurface({
  isPresent,
  closeEditor,
  windowRef,
  surfaceMotion,
  nodeID,
  editor,
  readOnly,
  compositionRef,
}: TextEditorSurfaceProps) {
  const messages = activeMessages();
  useEffect(() => {
    const container = windowRef.current;
    if (!container) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      stopLocalUndoRedoEvent(event, isImeComposingKeyEvent(event, compositionRef.current));
    };
    container.addEventListener("keydown", handleKeyDown);
    return () => container.removeEventListener("keydown", handleKeyDown);
  }, [compositionRef, editor, windowRef]);
  const backdropFilter = surfaceMotion.backdropDuration === 0 ? "none" : "blur(var(--blur-scrim))";
  return (
    <motion.div
      className="fixed inset-0 z-[2000] grid place-items-center bg-scrim p-6 max-[760px]:p-3"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: surfaceMotion.backdropDuration, ease: EDITOR_WINDOW_EASE }}
      style={{
        pointerEvents: isPresent ? "auto" : "none",
        backdropFilter,
        WebkitBackdropFilter: backdropFilter,
      }}
      onPointerDown={closeEditor}
    >
      <motion.section
        ref={windowRef}
        className="text-editor-window flex h-[min(620px,72vh)] w-[min(1024px,80vw)] origin-top-left flex-col overflow-hidden rounded-lg border border-rim-resting bg-panel shadow-floating-composer max-[760px]:h-[min(620px,calc(100vh-24px))] max-[760px]:w-[calc(100vw-24px)]"
        data-testid="text-editor-window"
        initial={surfaceMotion.windowInitial}
        animate={{ x: 0, y: 0, scaleX: 1, scaleY: 1, opacity: 1 }}
        exit={surfaceMotion.windowExit}
        transition={{ duration: surfaceMotion.windowDuration, ease: EDITOR_WINDOW_EASE }}
        style={{ pointerEvents: isPresent ? "auto" : "none" }}
        role="dialog"
        aria-modal="true"
        aria-label={messages.editorDialogAriaLabel()}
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
        <header
          className="flex min-w-0 items-center justify-between gap-2.5 border-b border-border-subtle bg-interactive-subtle px-3 py-2.5"
          data-testid="text-editor-toolbar"
        >
          <TextEditorFormatToolbar editor={editor} readOnly={readOnly} />
          <Button
            variant="primary"
            size="sm"
            className="h-7 flex-none px-3.5 text-[11px] font-bold"
            aria-label={messages.editorDoneAriaLabel()}
            data-testid="close-text-editor"
            onClick={closeEditor}
          >
            {messages.editorDone()}
          </Button>
        </header>
        <div className="text-editor-body min-h-0 flex-1 overflow-auto">
          <EditorContent editor={editor} />
        </div>
      </motion.section>
    </motion.div>
  );
}
