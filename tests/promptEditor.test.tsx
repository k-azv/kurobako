import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import type { EditorView } from "@tiptap/pm/view";
import type { PromptEditorHandle } from "@/features/configuration/PromptEditor";

let promptEditor: typeof import("@/features/configuration/PromptEditor");
let viewModule: typeof import("@tiptap/pm/view");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  promptEditor = await import("@/features/configuration/PromptEditor");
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

interface PromptSnapshot {
  value: string;
  resetKey: string;
}

async function renderPrompt(initial: PromptSnapshot, capture: EditorCapture) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  const ref = createRef<PromptEditorHandle>();
  const changes: string[] = [];
  let props: PromptSnapshot = initial;
  const render = (next: PromptSnapshot) =>
    act(async () => {
      root.render(
        <promptEditor.PromptEditor
          ref={ref}
          nodeID="node"
          resetKey={next.resetKey}
          value={next.value}
          readOnly={false}
          disabled={false}
          onChange={(text) => changes.push(text)}
        />,
      );
    });
  await render(props);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const dom = container.querySelector<HTMLElement>('[role="textbox"]');
  const view = [...capture.views][0];
  if (!dom || !view) throw new Error("提示词编辑器未创建");
  return {
    container,
    ref,
    changes,
    dom,
    view,
    update: async (next: Partial<PromptSnapshot>) => {
      props = { ...props, ...next };
      await render(props);
    },
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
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

describe("PromptEditor IME composition", () => {
  test("suppresses onUpdate during composition and reports the final Chinese text once", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "", resetKey: "reset-1" }, capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(rendered.view.state.tr.insertText("pinyin", 1));
      });
      expect(rendered.changes).toEqual([]);

      act(() => {
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("拼音", 1, rendered.view.state.doc.content.size - 1),
        );
      });
      expect(rendered.changes).toEqual([]);

      await flushMicrotasks();
      expect(rendered.changes).toEqual(["拼音"]);
      expect(rendered.view.state.doc.textContent).toBe("拼音");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("defers a resetKey change until composition settles and keeps the cursor position", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "A", resetKey: "reset-1" }, capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("pin", rendered.view.state.doc.content.size - 1),
        );
      });
      const position = rendered.view.state.selection.from;
      expect(position).toBeGreaterThan(0);
      capture.clearUpdateStates();

      await rendered.update({ resetKey: "reset-2" });
      expect(capture.updateStates).toEqual([]);
      expect(rendered.view.state.doc.textContent).toBe("Apin");
      expect(rendered.view.state.selection.from).toBe(position);

      await endComposition(rendered.dom);
      await flushMicrotasks();
      expect(rendered.changes).toEqual(["Apin"]);
      expect(capture.updateStates).toEqual([]);
      expect(rendered.view.state.doc.textContent).toBe("Apin");
      expect(rendered.view.state.selection.from).toBe(position);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("applies an external value change only after composition ends", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "A", resetKey: "reset-1" }, capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("pin", rendered.view.state.doc.content.size - 1),
        );
      });
      const position = rendered.view.state.selection.from;
      capture.clearUpdateStates();

      await rendered.update({ value: "外部", resetKey: "reset-2" });
      expect(capture.updateStates).toEqual([]);
      expect(rendered.view.state.doc.textContent).toBe("Apin");
      expect(rendered.view.state.selection.from).toBe(position);

      await endComposition(rendered.dom);
      await flushMicrotasks();
      expect(rendered.changes).toEqual([]);
      expect(capture.updateStates).toHaveLength(1);
      expect(rendered.view.state.doc.textContent).toBe("外部");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("applies an external reset that reverts to a previously emitted value after composition ends", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "A", resetKey: "reset-1" }, capture);
    try {
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("B", rendered.view.state.doc.content.size - 1),
        );
      });
      expect(rendered.changes).toEqual(["AB"]);
      await rendered.update({ value: "AB" });

      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("pin", rendered.view.state.doc.content.size - 1),
        );
      });
      capture.clearUpdateStates();

      // 模拟外部撤销或版本切换在组合期间将值回退到历史值 "A" 并推进 resetKey
      await rendered.update({ value: "A", resetKey: "reset-2" });
      expect(capture.updateStates).toEqual([]);

      await endComposition(rendered.dom);
      await flushMicrotasks();
      expect(rendered.changes).toEqual(["AB"]);
      expect(capture.updateStates).toHaveLength(1);
      expect(rendered.view.state.doc.textContent).toBe("A");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });
});

describe("PromptEditor IME composition", () => {

  test("does not report a dirty write when a composition is cancelled", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "初始", resetKey: "reset-1" }, capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        const start = rendered.view.state.doc.content.size - 1;
        rendered.view.dispatch(rendered.view.state.tr.insertText("pinyin", start));
        rendered.view.dispatch(
          rendered.view.state.tr.delete(start, rendered.view.state.doc.content.size - 1),
        );
      });
      const updateStateCount = capture.updateStates.length;
      await endComposition(rendered.dom);
      await flushMicrotasks();

      expect(rendered.changes).toEqual([]);
      expect(capture.updateStates).toHaveLength(updateStateCount);
      expect(rendered.view.state.doc.textContent).toBe("初始");
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("keeps cursor position when a composition is cancelled after resetKey advances", async () => {
    const capture = captureEditorViews();
    const { TextSelection } = await import("@tiptap/pm/state");
    const rendered = await renderPrompt({ value: "初始", resetKey: "reset-1" }, capture);
    try {
      const start = rendered.view.state.doc.content.size - 1;
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.setSelection(TextSelection.create(rendered.view.state.doc, start)),
        );
      });
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(rendered.view.state.tr.insertText("jiyu", start));
      });
      await rendered.update({ resetKey: "reset-2" });
      await act(async () => {
        rendered.view.dispatch(
          rendered.view.state.tr.delete(start, rendered.view.state.doc.content.size - 1),
        );
      });
      expect(rendered.view.state.selection.from).toBe(start);

      await endComposition(rendered.dom);
      await flushMicrotasks();
      expect(rendered.changes).toEqual([]);
      expect(rendered.view.state.doc.textContent).toBe("初始");
      expect(rendered.view.state.selection.from).toBe(start);
    } finally {
      await rendered.unmount();
      capture.restore();
    }
  });

  test("ignores flush while actively composing and flushes confirmed text once compositionend fires", async () => {
    const capture = captureEditorViews();
    const rendered = await renderPrompt({ value: "", resetKey: "reset-1" }, capture);
    try {
      await startComposition(rendered.dom);
      await act(async () => {
        rendered.view.dispatch(rendered.view.state.tr.insertText("jiyu", 1));
        rendered.ref.current?.flushPendingComposition();
      });
      // 仍在组合态且未 compositionend 时不得上报未确认拼音
      expect(rendered.changes).toEqual([]);

      act(() => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("基于", 1, rendered.view.state.doc.content.size - 1),
        );
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        rendered.ref.current?.flushPendingComposition();
      });
      expect(rendered.changes).toEqual(["基于"]);
      await flushMicrotasks();
      expect(rendered.changes).toEqual(["基于"]);

      await startComposition(rendered.dom);
      act(() => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("更多", rendered.view.state.doc.content.size - 1),
        );
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        rendered.dom.dispatchEvent(new FocusEvent("blur"));
      });
      expect(rendered.changes).toEqual(["基于", "基于更多"]);

      await startComposition(rendered.dom);
      act(() => {
        rendered.view.dispatch(
          rendered.view.state.tr.insertText("卸载", rendered.view.state.doc.content.size - 1),
        );
        rendered.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      await rendered.unmount();
      expect(rendered.changes).toEqual(["基于", "基于更多", "基于更多卸载"]);
    } finally {
      capture.restore();
    }
  });
});
