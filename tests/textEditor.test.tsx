import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act, createRef } from "react";
import { createResourceEventHub } from "@/api/events";
import { createCanvasStore, createTextSaver, type CanvasTextSaver } from "@/features/canvas/canvasStore";
import { TextEditor, textEditorMotion, type TextEditorHandle } from "@/features/canvas/TextEditor";
import { createExternalTextBodySync } from "@/features/canvas/useCanvasProjectRuntime";
import { SerialQueue } from "@/lib/asyncQueue";
import { setLocaleForTest } from "@/lib/i18n";
import type { Change } from "@/mygo";
import { composeIME, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const ime = (dom: HTMLElement, type: "compositionstart" | "compositionend") =>
  dom.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
const blur = (dom: HTMLElement) => dom.dispatchEvent(new FocusEvent("blur"));
const esc = (extra: { isComposing?: boolean; keyCode?: number }) =>
  Object.assign(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...extra }),
    extra.keyCode ? { keyCode: extra.keyCode } : {},
  );

async function renderTextEditor(initialBody = "正文", readOnly = false) {
  const views = new Set<EditorView>();
  const updateStates: EditorView[] = [];
  const proto = EditorView.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const [origPlugin, origState] = [proto.updatePluginViews!, proto.updateState!];
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    views.add(this);
    return origPlugin.apply(this, args);
  };
  proto.updateState = function (this: EditorView, state: unknown) {
    updateStates.push(this);
    return origState.call(this, state);
  };
  registerCleanup(() => {
    Object.assign(proto, { updatePluginViews: origPlugin, updateState: origState });
  });

  const ref = createRef<TextEditorHandle>();
  const events: string[] = [];
  const props = {
    ref,
    nodeID: "node",
    initialBody,
    sourceRect: null,
    readOnly,
    onChange: (val: string) => events.push(`change:${val}`),
    onFlush: () => events.push("flush"),
    onClose: () => events.push("close"),
  };
  const rendered = await render(<TextEditor {...props} />);
  await waitFor(() => Boolean(rendered.queryRole("textbox")) && views.size > 0, "editor mount");
  // 等待 TextEditor 挂载期 requestAnimationFrame 聚焦完成，避免混入后续 rerender 断言
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await flushMicrotasks();
  const dom = rendered.byRole("textbox");
  const view = [...views][0]!;
  const insert = (text: string, from = view.state.doc.content.size - 1, to?: number) =>
    view.dispatch(view.state.tr.insertText(text, from, to));
  const rerender = () => rendered.rerender(<TextEditor {...props} />);
  const closeBtn = () => rendered.byTestID<HTMLButtonElement>("close-text-editor");
  return { ref, events, dom, view, updateStates, rerender, closeBtn, insert };
}

describe("TextEditor IME composition", () => {
  test("suppresses onUpdate during composition and reports final Markdown once", async () => {
    const ed = await renderTextEditor();
    await act(async () => {
      ed.dom.focus();
      ime(ed.dom, "compositionstart");
      ed.insert("pinyin");
    });
    expect(ed.events).toEqual([]);
    act(() => {
      ime(ed.dom, "compositionend");
      ed.insert("拼音", 3, ed.view.state.doc.content.size - 1);
    });
    expect(ed.events).toEqual([]);
    await flushMicrotasks();
    expect(ed.events).toEqual(["change:正文拼音"]);
    expect(ed.view.state.doc.textContent).toBe("正文拼音");
  });

  test("does not rebuild the editor when the parent rerenders with the same node", async () => {
    const ed = await renderTextEditor();
    ed.updateStates.length = 0;
    await ed.rerender();
    expect(ed.updateStates).toHaveLength(0);
  });

  test("ignores Escape while the IME reports composition or keyCode 229", async () => {
    const ed = await renderTextEditor();
    await composeIME(ed.dom, {
      update: () => {
        ed.dom.dispatchEvent(esc({ isComposing: true }));
        ed.dom.dispatchEvent(esc({ keyCode: 229 }));
      },
    });
    expect(ed.events).toEqual([]);
  });

  test("does not report unconfirmed pinyin on flush or rewrite untouched Markdown on close", async () => {
    const ed = await renderTextEditor("正文   ");
    await act(async () => {
      ed.ref.current?.flushPendingComposition();
      blur(ed.dom);
    });
    expect(ed.events).toEqual(["flush"]);

    await composeIME(ed.dom, {
      update: () => {
        ed.insert("jiyu");
        // 即使 ProseMirror 因添加 storedMarks 提前清除了 view.composing，未 compositionend 前仍不得上报拼音
        const bold = ed.view.state.schema.marks.bold;
        if (bold) ed.view.dispatch(ed.view.state.tr.addStoredMark(bold.create()));
        ed.ref.current?.flushPendingComposition();
        expect(ed.events).toEqual(["flush"]);
      },
      commit: () => {
        const end = ed.view.state.doc.content.size - 1;
        ed.view.dispatch(ed.view.state.tr.delete(end - 4, end));
      },
    });

    await act(async () => ed.closeBtn().click());
    expect(ed.events.filter((entry) => entry.startsWith("change:"))).toEqual([]);
    expect(ed.events).toContain("close");
  });

  test.each([
    ["blur", "拼音", "flush"],
    ["close", "更多", "close"],
  ] as const)(
    "reports latest Markdown before %s after compositionend",
    async (mode, text, exit) => {
      const ed = await renderTextEditor();
      await act(async () => {
        ed.dom.focus();
        ime(ed.dom, "compositionstart");
      });
      act(() => {
        ed.insert(text);
        ime(ed.dom, "compositionend");
        if (mode === "blur") blur(ed.dom);
        else ed.closeBtn().click();
      });
      const idx = ed.events.lastIndexOf(`change:正文${text}`);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(ed.events.lastIndexOf(exit)).toBeGreaterThan(idx);
    },
  );
});

describe("TextEditor local undo isolation", () => {
  test("handles local Ctrl+Z and redo inside TextEditor and stops penetration after history is exhausted", async () => {
    const ed = await renderTextEditor("正文");
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    window.addEventListener("keydown", listener);
    registerCleanup(() => window.removeEventListener("keydown", listener));
    const press = async (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      await act(async () => {
        ed.dom.dispatchEvent(event);
      });
      return event;
    };

    await act(async () => {
      ed.dom.focus();
      ed.insert("改");
    });
    expect(ed.view.state.doc.textContent).toBe("正文改");

    const undoEvent = await press("z", { ctrlKey: true });
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("正文");
    expect(outerKeys).toEqual([]);

    const exhaustedEvent = await press("z", { ctrlKey: true });
    expect(exhaustedEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("正文");
    expect(outerKeys).toEqual([]);

    const redoShiftEvent = await press("z", { ctrlKey: true, shiftKey: true });
    expect(redoShiftEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("正文改");
    expect(outerKeys).toEqual([]);

    await press("z", { ctrlKey: true });
    expect(ed.view.state.doc.textContent).toBe("正文");
    const redoYEvent = await press("y", { ctrlKey: true });
    expect(redoYEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("正文改");
    expect(outerKeys).toEqual([]);
  });

  test("keeps Ctrl+Z inside TextEditor without preventing default during active IME composition", async () => {
    const ed = await renderTextEditor("正文");
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    window.addEventListener("keydown", listener);
    registerCleanup(() => window.removeEventListener("keydown", listener));
    await act(async () => {
      ed.dom.focus();
      ime(ed.dom, "compositionstart");
    });
    const event = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      ed.dom.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(outerKeys).toEqual([]);
  });

  test("keeps focus and isolates undo/redo shortcuts in read-only TextEditor from window", async () => {
    const ed = await renderTextEditor("只读正文", true);
    expect(ed.dom.getAttribute("contenteditable")).toBe("false");
    expect(ed.dom.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(ed.dom);
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    window.addEventListener("keydown", listener);
    registerCleanup(() => window.removeEventListener("keydown", listener));
    const press = async (target: HTMLElement, key: string, options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      await act(async () => {
        target.dispatchEvent(event);
      });
      return event;
    };

    await act(async () => ed.dom.focus());
    expect(document.activeElement).toBe(ed.dom);
    await act(async () => ed.closeBtn().focus());
    expect(document.activeElement).toBe(ed.closeBtn());

    for (const options of [
      { key: "z", ctrlKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
    ]) {
      const bodyEvent = await press(ed.dom, options.key, options);
      expect(bodyEvent.defaultPrevented).toBe(true);
      expect(outerKeys).toEqual([]);
      const buttonEvent = await press(ed.closeBtn(), options.key, options);
      expect(buttonEvent.defaultPrevented).toBe(true);
      expect(outerKeys).toEqual([]);
    }
  });
});

describe("TextEditor format toolbar", () => {
  test("groups inline formatting before paragraph formatting with a divider", async () => {
    await renderTextEditor();
    const attr = (sel: string, name: string) =>
      [...document.querySelectorAll(sel)].map((el) => el.getAttribute(name)).join(",");
    expect(attr('[data-testid="text-editor-format"] [role="group"]', "aria-label")).toBe(
      "行内格式,段落格式",
    );
    expect(attr('[data-testid="text-editor-format"] [role="group"]', "role")).toBe("group,group");
    const labels = "加粗,斜体,标题,引用,项目列表,有序列表";
    expect(attr('[data-testid="text-editor-format"] button', "aria-label")).toBe(labels);
    const divider = document.querySelector('[data-testid="text-editor-format"] > [role="separator"]');
    expect(divider).not.toBeNull();
    expect(document.querySelector('[data-testid="text-editor-format"] [data-testid="close-text-editor"]')).toBeNull();
    const closeBtn = document.querySelector('[data-testid="text-editor-toolbar"] [data-testid="close-text-editor"]');
    expect(closeBtn?.textContent).toBe("完成");
  });

  test("tracks active formatting state via useEditorState and debounces typing until blur", async () => {
    const ed = await renderTextEditor();
    const boldBtn = document.querySelector<HTMLButtonElement>('[aria-label="加粗"]')!;
    expect(boldBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => boldBtn.click());
    expect(boldBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => ed.insert("补充"));
    // 普通键入先防抖，未到阈值前不立即序列化上报
    expect(ed.events).toEqual([]);
    await act(async () => void blur(ed.dom));
    expect(ed.events).toEqual(["change:正文**补充**", "flush"]);
  });
  test("localizes toolbar, placeholder, and aria labels on live locale switch without rebuilding the editor", async () => {
    const ed = await renderTextEditor("");
    expect(ed.dom.getAttribute("aria-label")).toBe("文本正文");
    expect(ed.dom.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe(
      "编写剧本正文",
    );
    ed.updateStates.length = 0;
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(ed.dom.getAttribute("aria-label")).toBe("Text body");
    expect(ed.dom.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe(
      "Write script content...",
    );
    expect(ed.events).toEqual([]);
    const labels = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="text-editor-format"] button'),
    ).map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["Bold", "Italic", "Heading", "Quote", "Bulleted list", "Numbered list"]);
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid="text-editor-format"] [role="group"]')).map(
        (group) => group.getAttribute("aria-label"),
      ),
    ).toEqual(["Inline formatting", "Block formatting"]);
    expect(document.querySelector('[data-testid="close-text-editor"]')?.textContent).toBe("Done");

    await act(async () => ed.insert("草稿"));
    ed.updateStates.length = 0;
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(ed.dom.getAttribute("aria-label")).toBe("文本正文");
    expect(ed.view.state.doc.textContent).toBe("草稿");
    expect(document.querySelector('[data-testid="close-text-editor"]')?.textContent).toBe("完成");
  });
});

test("textEditorMotion skips source transform under reduced motion and keeps transition otherwise", () => {
  const rect = { left: 100, top: 50, width: 224, height: 126 };
  const reduced = textEditorMotion(true, rect);
  const full = textEditorMotion(false, rect);
  const rVals = [reduced.backdropDuration, reduced.windowDuration, reduced.windowInitial];
  expect(rVals).toEqual([0, 0, false]);
  expect(reduced.windowExit).toEqual({ opacity: 0 });
  expect([full.backdropDuration, full.windowDuration]).toEqual([0.15, 0.2]);
  expect(full.windowInitial).toMatchObject({ opacity: 0.35 });
  expect(full.windowExit).toEqual(full.windowInitial);
});

describe("TextEditor external node content hot sync", () => {
  async function setupExternalSyncChain(initialBody: string) {
    let remoteBody = initialBody;
    let shouldFailSave = false;
    const savedBodies: string[] = [];
    const globals = Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Nodes.GetNode") {
            const [id] = args as [string];
            return makeCanvasNode({ node: { id, type: "text", text_body: remoteBody } }).node;
          }
          if (method === "Nodes.UpdateTextNodeBody") {
            const [id, body] = args as [string, string];
            if (shouldFailSave) throw new Error("save failed");
            savedBodies.push(body);
            remoteBody = body;
            return makeCanvasNode({ node: { id, type: "text", text_body: body } }).node;
          }
          throw new Error(`unexpected ${method}`);
        },
        on: () => () => {},
      },
    });
    registerCleanup(() => {
      Reflect.deleteProperty(globals, "mygo");
    });

    const store = createCanvasStore();
    const record = makeCanvasNode({ node: { id: "node-1", type: "text", text_body: initialBody } });
    store.getState().applySnapshot({ project: makeProject({ id: "proj-1" }), nodes: [record], groups: [] }, 1);
    const queue = new SerialQueue();
    let emit: ((change: Change) => void) | null = null;
    const hub = createResourceEventHub((listener) => {
      emit = listener;
      return () => {
        emit = null;
      };
    });

    const ref = createRef<TextEditorHandle>();
    const editingID = { current: "node-1" as string | null };
    const editorRequest = { current: 1 };
    let textSaver: CanvasTextSaver | null = null;
    const handleExternalInvalidated = createExternalTextBodySync({
      queue,
      getTextSaver: () => textSaver,
      editingID,
      editorRequest,
      textEditorRef: ref,
    });
    const saver = createTextSaver({
      queue,
      isTaskLocked: () => false,
      onError: () => {},
      clearErrorIfCurrent: () => {},
      onRevisionChange: () => {},
      onExternalBodyInvalidated: handleExternalInvalidated,
    });
    textSaver = saver;
    saver.setTextBodySnapshot("node-1", initialBody);

    const sync = store.getState().startProjectSync({
      projectID: "proj-1",
      queue,
      getNextZIndex: () => 1,
      setNextZIndex: () => {},
      invalidateCleanTextBody: (id) => saver.invalidateCleanTextBody(id),
      discardTextState: (id) => saver.discardTextState(id),
      discardNode: () => {},
      onNodeDeleted: () => {},
      pruneNodeUI: () => {},
      fetchCanvas: async () => ({
        project: makeProject({ id: "proj-1" }),
        nodes: [makeCanvasNode({ node: { id: "node-1", type: "text", text_body: remoteBody } })],
        groups: [],
      }),
      subscribe: hub.subscribe,
    });
    registerCleanup(() => {
      sync.dispose();
      saver.clearTimers();
    });

    const views = new Set<EditorView>();
    const proto = EditorView.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const origPlugin = proto.updatePluginViews!;
    proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
      views.add(this);
      return origPlugin.apply(this, args);
    };
    registerCleanup(() => {
      proto.updatePluginViews = origPlugin;
    });

    let closed = false;
    const rendered = await render(
      <TextEditor
        ref={ref}
        nodeID="node-1"
        initialBody={initialBody}
        sourceRect={null}
        onChange={(body) => saver.stageText("node-1", body)}
        onFlush={() => saver.flushText("node-1")}
        onClose={() => {
          closed = true;
          editingID.current = null;
          editorRequest.current += 1;
          saver.flushText("node-1");
        }}
      />,
    );
    await waitFor(() => Boolean(rendered.queryRole("textbox")) && views.size > 0, "editor mount");
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await flushMicrotasks();

    const view = [...views][0]!;
    const dom = rendered.byRole("textbox");
    const insert = (text: string) => view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
    const emitExternalUpdate = async (nextBody: string, revision: number) => {
      remoteBody = nextBody;
      await act(async () => {
        emit?.({ resource: "node", id: "node-1", kind: "updated", revision } as Change);
        await queue.waitTail();
        await flushMicrotasks(4);
      });
    };
    const close = async () => {
      await act(async () => {
        rendered.byTestID<HTMLButtonElement>("close-text-editor").click();
        await queue.waitTail();
        await flushMicrotasks(4);
      });
    };
    return {
      dom,
      view,
      saver,
      savedBodies,
      insert,
      emitExternalUpdate,
      close,
      isClosed: () => closed,
      setFailSave: (value: boolean) => {
        shouldFailSave = value;
      },
    };
  }

  test("hot-syncs external Markdown body when clean and closing never writes back stale text", async () => {
    const chain = await setupExternalSyncChain("旧正文");
    await chain.emitExternalUpdate("外部**新正文**", 2);
    expect(chain.view.state.doc.textContent).toBe("外部新正文");
    expect(chain.saver.getTextBody("node-1")).toBe("外部**新正文**");

    await chain.close();
    expect(chain.isClosed()).toBe(true);
    expect(chain.savedBodies).toEqual([]);
  });

  test("preserves debouncing un-reported edit when external update arrives", async () => {
    const chain = await setupExternalSyncChain("旧正文");
    await act(async () => {
      chain.dom.focus();
      chain.insert("本地");
    });
    await chain.emitExternalUpdate("外部覆盖", 2);
    expect(chain.view.state.doc.textContent).toBe("旧正文本地");
    expect(chain.saver.getTextBody("node-1")).toBeUndefined();

    await chain.close();
    expect(chain.savedBodies).toEqual(["旧正文本地"]);
  });

  test("preserves unsaved staged draft when external update arrives", async () => {
    const staged = await setupExternalSyncChain("旧正文");
    await act(async () => {
      staged.saver.stageText("node-1", "待保存草稿");
    });
    await staged.emitExternalUpdate("外部覆盖", 2);
    expect(staged.view.state.doc.textContent).toBe("旧正文");
    expect(staged.saver.getTextBody("node-1")).toBe("待保存草稿");
  });

  test("preserves failed save draft when external update arrives", async () => {
    const failed = await setupExternalSyncChain("旧正文");
    failed.setFailSave(true);
    await act(async () => {
      failed.saver.stageText("node-1", "失败草稿");
      await expect(failed.saver.flushTextAndWait("node-1")).rejects.toThrow("save failed");
    });
    await failed.emitExternalUpdate("外部覆盖", 2);
    expect(failed.view.state.doc.textContent).toBe("旧正文");
    expect(failed.saver.getTextBody("node-1")).toBe("失败草稿");
  });

  test("preserves active IME composition when external update arrives", async () => {
    const chain = await setupExternalSyncChain("旧正文");
    await act(async () => {
      chain.dom.focus();
      ime(chain.dom, "compositionstart");
      chain.insert("pinyin");
    });
    await chain.emitExternalUpdate("外部覆盖", 2);
    expect(chain.view.state.doc.textContent).toBe("旧正文pinyin");
    expect(chain.saver.getTextBody("node-1")).toBeUndefined();

    await act(async () => {
      ime(chain.dom, "compositionend");
      chain.view.dispatch(chain.view.state.tr.insertText("拼音", 4, chain.view.state.doc.content.size - 1));
    });
    await flushMicrotasks();
    await chain.close();
    expect(chain.savedBodies).toEqual(["旧正文拼音"]);
  });
});
