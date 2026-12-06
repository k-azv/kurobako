import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import type { EditorView } from "@tiptap/pm/view";
import type { TextEditorHandle } from "@/features/canvas/TextEditor";

let textEditor: typeof import("@/features/canvas/TextEditor");
let viewModule: typeof import("@tiptap/pm/view");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  textEditor = await import("@/features/canvas/TextEditor");
  viewModule = await import("@tiptap/pm/view");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

interface EditorCapture {
  views: Set<EditorView>;
  updateStates: EditorView[];
  clearUpdateStates: () => void;
  restore: () => void;
}

function captureEditorViews(): EditorCapture {
  const views = new Set<EditorView>();
  const updateStates: EditorView[] = [];
  const prototype = viewModule.EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
    updateState: (state: unknown) => void;
  };
  const originalPluginViews = prototype.updatePluginViews;
  const originalUpdateState = prototype.updateState;
  prototype.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    views.add(this);
    return originalPluginViews.apply(this, args);
  };
  prototype.updateState = function (this: EditorView, state: unknown) {
    updateStates.push(this);
    return originalUpdateState.call(this, state);
  };
  return {
    views,
    updateStates,
    clearUpdateStates: () => {
      updateStates.length = 0;
    },
    restore: () => {
      prototype.updatePluginViews = originalPluginViews;
      prototype.updateState = originalUpdateState;
    },
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 420));
  });
}

async function renderTextEditor(capture: EditorCapture, initialBody = "正文") {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  const ref = createRef<TextEditorHandle>();
  const events: string[] = [];
  const render = (body: string) =>
    act(async () => {
      root.render(
        <textEditor.TextEditor
          ref={ref}
          nodeID="node"
          initialBody={body}
          sourceRect={null}
          onChange={(value) => events.push(`change:${value}`)}
          onFlush={() => events.push("flush")}
          onClose={() => events.push("close")}
        />,
      );
    });
  await render(initialBody);
  await settle();
  const dom = document.querySelector<HTMLElement>('[role="textbox"]');
  const view = [...capture.views][0];
  if (!dom || !view) throw new Error("正文编辑器未创建");
  return {
    ref,
    events,
    dom,
    view,
    rerender: async () => {
      await render(initialBody);
    },
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      await settle();
    },
  };
}

async function startComposition(dom: HTMLElement) {
  await act(async () => {
    dom.focus();
    dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
}

async function endComposition(dom: HTMLElement) {
  await act(async () => {
    dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("TextEditor IME composition", () => {
  test("suppresses onUpdate during composition and reports final Markdown once", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("pinyin", rendered.view.state.doc.content.size - 1),
        );
      });
      expect(rendered.events).toEqual([]);

      act(() => {
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("拼音", 3, rendered.view.state.doc.content.size - 1),
        );
      });
      expect(rendered.events).toEqual([]);

      await flushMicrotasks();
      expect(rendered.events).toEqual(["change:正文拼音"]);
      expect(rendered.view.state.doc.textContent).toBe("正文拼音");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("does not rebuild the editor when the parent rerenders with the same node", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      capture.clearUpdateStates();
      await rendered.rerender();
      expect(capture.updateStates).toHaveLength(0);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("ignores Escape while the IME reports composition or keyCode 229", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.dom.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            isComposing: true,
          }),
        );
      });
      expect(rendered.events).toEqual([]);

      await act(async () => {
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "keyCode", { value: 229 });
        rendered.dom.dispatchEvent(event);
      });
      expect(rendered.events).toEqual([]);

      await endComposition(rendered.dom);
      await flushMicrotasks();
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("does not report unconfirmed pinyin on flush or rewrite untouched Markdown on close", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture, "正文   ");
    try {
      await act(async () => {
        rendered.ref.current?.flushPendingComposition();
        rendered.dom.dispatchEvent(new FocusEvent("blur"));
      });
      expect(rendered.events).toEqual(["flush"]);

      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("jiyu", rendered.view.state.doc.content.size - 1),
        );
        // 即使 ProseMirror 因添加 storedMarks 提前清除了 view.composing，未 compositionend 前仍不得上报拼音
        const bold = rendered.view.state.schema.marks.bold;
        if (bold) {
          rendered.view.dispatch(rendered.view.state.tr.addStoredMark(bold.create()));
        }
        rendered.ref.current?.flushPendingComposition();
      });
      expect(rendered.events).toEqual(["flush"]);

      await act(async () => {
        const start = rendered.view.state.doc.content.size - 1 - 4;
        rendered.view.dispatch(
          rendered.view.state.tr.delete(start, rendered.view.state.doc.content.size - 1),
        );
      });
      await endComposition(rendered.dom);
      await flushMicrotasks();

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="close-text-editor"]')!.click();
      });
      expect(rendered.events.filter((entry) => entry.startsWith("change:"))).toEqual([]);
      expect(rendered.events).toContain("close");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });
});

describe("TextEditor IME composition", () => {

  test("reports the latest Markdown before onFlush on blur after compositionend", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      await startComposition(rendered.dom);
      act(() => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("拼音", rendered.view.state.doc.content.size - 1),
        );
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        rendered.dom.dispatchEvent(new FocusEvent("blur"));
      });

      expect(rendered.events).toEqual(["change:正文拼音", "flush"]);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("reports the latest Markdown before onClose when the close button is clicked after compositionend", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      await startComposition(rendered.dom);
      act(() => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("更多", rendered.view.state.doc.content.size - 1),
        );
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        document.querySelector<HTMLButtonElement>('[data-testid="close-text-editor"]')!.click();
      });

      const changeIndex = rendered.events.lastIndexOf("change:正文更多");
      const closeIndex = rendered.events.lastIndexOf("close");
      expect(changeIndex).toBeGreaterThanOrEqual(0);
      expect(closeIndex).toBeGreaterThan(changeIndex);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });
});

describe("TextEditor format toolbar", () => {
  test("groups inline formatting before paragraph formatting with a divider", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      const groups = [...document.querySelectorAll<HTMLElement>(".text-editor-format-group")];
      expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual([
        "行内格式",
        "段落格式",
      ]);
      expect(groups.map((group) => group.getAttribute("role"))).toEqual(["group", "group"]);
      expect(
        [...document.querySelectorAll(".text-editor-format-button")].map((button) =>
          button.getAttribute("aria-label"),
        ),
      ).toEqual(["加粗", "斜体", "标题", "引用", "项目列表", "有序列表"]);
      expect(document.querySelector(".text-editor-format > .text-editor-format-divider")).not.toBeNull();
      expect(document.querySelector(".text-editor-format .text-editor-close")).toBeNull();
      expect(document.querySelector(".text-editor-toolbar .text-editor-close")?.textContent).toBe(
        "完成",
      );
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("tracks active formatting state via useEditorState and debounces typing until blur", async () => {
    const capture = captureEditorViews();
    const rendered = await renderTextEditor(capture);
    try {
      const boldButton = document.querySelector<HTMLButtonElement>('[aria-label="加粗"]')!;
      expect(boldButton.getAttribute("aria-pressed")).toBe("false");
      await act(async () => {
        boldButton.click();
      });
      expect(boldButton.getAttribute("aria-pressed")).toBe("true");

      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("补充", rendered.view.state.doc.content.size - 1),
        );
      });
      // 普通键入先防抖，未到阈值前不立即序列化上报
      expect(rendered.events).toEqual([]);

      await act(async () => {
        rendered.dom.dispatchEvent(new FocusEvent("blur"));
      });
      expect(rendered.events).toEqual(["change:正文**补充**", "flush"]);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });
});

describe("textEditorMotion", () => {
  const sourceRect = { left: 100, top: 50, width: 224, height: 126 };

  test("skips the source transform and uses zero-duration transitions under reduced motion", () => {
    const reduced = textEditor.textEditorMotion(true, sourceRect);
    expect(reduced.backdropDuration).toBe(0);
    expect(reduced.windowDuration).toBe(0);
    expect(reduced.windowInitial).toBe(false);
    expect(reduced.windowExit).toEqual({ opacity: 0 });
  });

  test("keeps the source-node transition when motion is allowed", () => {
    const full = textEditor.textEditorMotion(false, sourceRect);
    expect(full.backdropDuration).toBe(0.22);
    expect(full.windowDuration).toBe(0.32);
    expect(full.windowInitial).toMatchObject({ opacity: 0.35 });
    expect(full.windowExit).toEqual(full.windowInitial);
  });
});
