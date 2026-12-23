import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act, createRef } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { isTextEntryTarget } from "@/lib/uiTargets";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { PromptEditor, type PromptEditorHandle } from "@/features/configuration/PromptEditor";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import type { NodeConfigPatch, NodeConfig, PromptToken } from "@/mygo";
import {
  promptTokensDisplayText,
  promptTokensFromText,
  promptTokensPlainText,
} from "@/lib/promptTokens";
import { flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeConfig, makeNode } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 30)));
const compEvent = (type: string) => new CompositionEvent(type, { bubbles: true });
const startComp = (dom: HTMLElement) =>
  act(async () => (dom.focus(), dom.dispatchEvent(compEvent("compositionstart"))));
const endComp = (dom: HTMLElement) =>
  act(async () => dom.dispatchEvent(compEvent("compositionend")));
const finishComp = async (dom: HTMLElement) => (await endComp(dom), await flushMicrotasks());
const dispatchTr = (
  view: EditorView,
  fn: (tr: EditorView["state"]["tr"]) => EditorView["state"]["tr"],
) => act(async () => view.dispatch(fn(view.state.tr)));
const endPos = (view: EditorView) => view.state.doc.content.size - 1;
const viewTextTr = (view: EditorView, text: string) =>
  view.state.tr.insertText(text, 1, endPos(view));
const insertEndSync = (view: EditorView, text: string) =>
  view.dispatch(view.state.tr.insertText(text, endPos(view)));
const insertEnd = (view: EditorView, text: string) =>
  dispatchTr(view, (tr) => tr.insertText(text, endPos(view)));
const pressEditorKey = async (target: HTMLElement, key: string, options: KeyboardEventInit = {}) => {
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
const anchorFor = (nodeID: string) => ({
  nodeID,
  type: "video" as const,
  x: 100,
  y: 100,
  width: 240,
  height: 160,
  right: 340,
  bottom: 260,
  centerX: 220,
  centerY: 180,
});

function captureViews() {
  const views = new Set<EditorView>();
  const updateStates: EditorView[] = [];
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
    updateState: (state: unknown) => void;
  };
  const [origPlugin, origState] = [proto.updatePluginViews, proto.updateState];
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), origPlugin.apply(this, args));
  };
  proto.updateState = function (this: EditorView, state: unknown) {
    return (updateStates.push(this), origState.call(this, state));
  };
  registerCleanup(() => {
    proto.updatePluginViews = origPlugin;
    proto.updateState = origState;
  });
  return {
    views,
    updateStates,
    clear: () => {
      updateStates.length = 0;
    },
  };
}

function installMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = { call, on: () => () => {} };
  registerCleanup(async () => {
    await settle();
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
}

async function mountPrompt(initial: {
  value: string | PromptToken[];
  resetKey: string;
  readOnly?: boolean;
}) {
  const capture = captureViews();
  const ref = createRef<PromptEditorHandle>();
  const changes: string[] = [];
  let props = initial;
  const elem = (next: typeof initial) => (
    <PromptEditor
      ref={ref}
      nodeID="node"
      resetKey={next.resetKey}
      value={typeof next.value === "string" ? promptTokensFromText(next.value) : next.value}
      readOnly={Boolean(next.readOnly)}
      disabled={false}
      onChange={(tokens) => changes.push(promptTokensDisplayText(tokens))}
    />
  );
  const vh = await render(elem(props));
  registerCleanup(settle);
  await settle();
  return {
    capture,
    ref,
    changes,
    dom: vh.container.querySelector<HTMLElement>('[role="textbox"]')!,
    view: [...capture.views][0]!,
    update: async (next: Partial<typeof initial>) => (
      (props = { ...props, ...next }),
      vh.rerender(elem(props))
    ),
    unmount: async () => (await vh.unmount(), settle()),
  };
}

async function mountConfiguration(nodeID: string) {
  const rendered = await render(
    <SettingsModalProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={anchorFor(nodeID)}
        failureTask={null}
        suspended={false}
        enqueue={(work) => work()}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </SettingsModalProvider>,
  );
  registerCleanup(settle);
  return rendered;
}

describe("PromptEditor IME composition", () => {
  test("suppresses onUpdate during composition and reports the final Chinese text once", async () => {
    const { changes, dom, view } = await mountPrompt({ value: "", resetKey: "reset-1" });
    await startComp(dom);
    await dispatchTr(view, (tr) => tr.insertText("pinyin", 1));
    expect(changes).toEqual([]);
    act(() => {
      dom.dispatchEvent(compEvent("compositionend"));
      view.dispatch(view.state.tr.insertText("拼音", 1, endPos(view)));
    });
    expect(changes).toEqual([]);
    await flushMicrotasks();
    expect(changes).toEqual(["拼音"]);
    expect(view.state.doc.textContent).toBe("拼音");
  });

  const deferredCases: Array<
    [string, { value?: string; resetKey: string }, string[], number, string, boolean]
  > = [
    ["resetKey only", { resetKey: "reset-2" }, ["Apin"], 0, "Apin", true],
    ["value and resetKey", { value: "外部", resetKey: "reset-2" }, [], 1, "外部", false],
  ];
  test.each(deferredCases)(
    "defers %s change until composition settles and preserves cursor",
    async (_l, updateProps, expectedChanges, stateLen, finalDoc, keepCursor) => {
      const ed = await mountPrompt({ value: "A", resetKey: "reset-1" });
      await startComp(ed.dom);
      await insertEnd(ed.view, "pin");
      const pos = ed.view.state.selection.from;
      expect(pos).toBeGreaterThan(0);
      ed.capture.clear();
      await ed.update(updateProps);
      expect(ed.capture.updateStates).toEqual([]);
      expect(ed.view.state.doc.textContent).toBe("Apin");
      expect(ed.view.state.selection.from).toBe(pos);
      await finishComp(ed.dom);
      expect(ed.changes).toEqual(expectedChanges);
      expect(ed.capture.updateStates).toHaveLength(stateLen);
      expect(ed.view.state.doc.textContent).toBe(finalDoc);
      if (keepCursor) expect(ed.view.state.selection.from).toBe(pos);
    },
  );

  test("applies an external reset reverting to a previously emitted value after composition ends", async () => {
    const { capture, changes, dom, view, update } = await mountPrompt({
      value: "A",
      resetKey: "reset-1",
    });
    await insertEnd(view, "B");
    expect(changes).toEqual(["AB"]);
    await update({ value: "AB" });
    await startComp(dom);
    await insertEnd(view, "pin");
    capture.clear();
    // 模拟外部撤销或版本切换在组合期间将值回退到历史值 "A" 并推进 resetKey
    await update({ value: "A", resetKey: "reset-2" });
    expect(capture.updateStates).toEqual([]);
    await finishComp(dom);
    expect(changes).toEqual(["AB"]);
    expect(capture.updateStates).toHaveLength(1);
    expect(view.state.doc.textContent).toBe("A");
  });

  test("ignores cancelled composition and keeps cursor across resetKey advance", async () => {
    const basic = await mountPrompt({ value: "初始", resetKey: "reset-1" });
    await startComp(basic.dom);
    await dispatchTr(basic.view, (tr) =>
      tr
        .insertText("pinyin", endPos(basic.view))
        .delete(endPos(basic.view), endPos(basic.view) + 6),
    );
    const stateCount = basic.capture.updateStates.length;
    await finishComp(basic.dom);
    expect(basic.changes).toEqual([]);
    expect(basic.capture.updateStates).toHaveLength(stateCount);
    expect(basic.view.state.doc.textContent).toBe("初始");
    await basic.unmount();

    const reset = await mountPrompt({ value: "初始", resetKey: "reset-1" });
    const start = endPos(reset.view);
    await dispatchTr(reset.view, (tr) =>
      tr.setSelection(TextSelection.create(reset.view.state.doc, start)),
    );
    await startComp(reset.dom);
    await dispatchTr(reset.view, (tr) => tr.insertText("jiyu", start));
    await reset.update({ resetKey: "reset-2" });
    await dispatchTr(reset.view, (tr) => tr.delete(start, endPos(reset.view)));
    expect(reset.view.state.selection.from).toBe(start);
    await finishComp(reset.dom);
    expect(reset.changes).toEqual([]);
    expect(reset.view.state.doc.textContent).toBe("初始");
    expect(reset.view.state.selection.from).toBe(start);
  });

  test("ignores flush while actively composing and flushes confirmed text on compositionend, blur, and unmount", async () => {
    const { changes, dom, view, ref, unmount } = await mountPrompt({
      value: "",
      resetKey: "reset-1",
    });
    await startComp(dom);
    await act(async () => {
      view.dispatch(view.state.tr.insertText("jiyu", 1));
      ref.current?.flushPendingComposition();
    });
    // 仍在组合态且未 compositionend 时不得上报未确认拼音
    expect(changes).toEqual([]);

    act(() => {
      view.dispatch(view.state.tr.insertText("基于", 1, endPos(view)));
      dom.dispatchEvent(compEvent("compositionend"));
      ref.current?.flushPendingComposition();
    });
    expect(changes).toEqual(["基于"]);
    await flushMicrotasks();
    expect(changes).toEqual(["基于"]);

    await startComp(dom);
    act(() => {
      view.dispatch(view.state.tr.insertText("更多", endPos(view)));
      dom.dispatchEvent(compEvent("compositionend"));
      dom.dispatchEvent(new FocusEvent("blur"));
    });
    expect(changes).toEqual(["基于", "基于更多"]);

    await startComp(dom);
    act(() => {
      view.dispatch(view.state.tr.insertText("卸载", endPos(view)));
      dom.dispatchEvent(compEvent("compositionend"));
    });
    await unmount();
    expect(changes).toEqual(["基于", "基于更多", "基于更多卸载"]);
  });

  test("waitForComposition defers until compositionend emits final text and cancel resolves without emitting", async () => {
    const ed = await mountPrompt({ value: "", resetKey: "reset-wait" });
    await startComp(ed.dom);
    await insertEnd(ed.view, "pin");
    let resolved = false;
    const waiting = ed.ref.current!.waitForComposition().then(() => {
      resolved = true;
    });
    await flushMicrotasks();
    expect(resolved).toBe(false);
    expect(ed.changes).toEqual([]);
    act(() => {
      ed.dom.dispatchEvent(compEvent("compositionend"));
      ed.view.dispatch(viewTextTr(ed.view, "拼音"));
    });
    await act(async () => {
      await waiting;
    });
    expect(resolved).toBe(true);
    expect(ed.changes).toEqual(["拼音"]);

    await startComp(ed.dom);
    await insertEnd(ed.view, "pin2");
    const cancelled = ed.ref.current!.waitForComposition();
    await act(async () => {
      ed.ref.current!.cancelPendingComposition();
      await cancelled;
    });
    await flushMicrotasks();
    expect(ed.changes).toEqual(["拼音"]);
  });

  test("handles local Ctrl+Z and redo inside PromptEditor and stops penetration after history is exhausted", async () => {
    const ed = await mountPrompt({ value: "初始", resetKey: "reset-undo" });
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    document.body.addEventListener("keydown", listener);
    registerCleanup(() => document.body.removeEventListener("keydown", listener));
    await act(async () => {
      ed.dom.focus();
      insertEndSync(ed.view, "改");
    });
    await flushMicrotasks();
    expect(ed.view.state.doc.textContent).toBe("初始改");

    const undoEvent = await pressEditorKey(ed.dom, "z", { ctrlKey: true });
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("初始");
    expect(outerKeys).toEqual([]);

    const exhaustedEvent = await pressEditorKey(ed.dom, "z", { ctrlKey: true });
    expect(exhaustedEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("初始");
    expect(outerKeys).toEqual([]);

    const redoShiftEvent = await pressEditorKey(ed.dom, "z", { ctrlKey: true, shiftKey: true });
    expect(redoShiftEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("初始改");
    expect(outerKeys).toEqual([]);

    await pressEditorKey(ed.dom, "z", { ctrlKey: true });
    expect(ed.view.state.doc.textContent).toBe("初始");
    const redoYEvent = await pressEditorKey(ed.dom, "y", { ctrlKey: true });
    expect(redoYEvent.defaultPrevented).toBe(true);
    expect(ed.view.state.doc.textContent).toBe("初始改");
    expect(outerKeys).toEqual([]);
  });

  test("isolates undo and redo shortcuts in read-only PromptEditor while preserving passthrough and IME behavior", async () => {
    const ed = await mountPrompt({
      value: "只读提示词",
      resetKey: "reset-readonly-undo",
      readOnly: true,
    });
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    document.body.addEventListener("keydown", listener);
    registerCleanup(() => document.body.removeEventListener("keydown", listener));
    expect(ed.dom.getAttribute("contenteditable")).toBe("false");
    expect(ed.dom.getAttribute("tabindex")).toBe("0");
    expect(isTextEntryTarget(ed.dom)).toBe(true);
    await act(async () => ed.dom.focus());
    expect(document.activeElement).toBe(ed.dom);

    for (const options of [
      { key: "z", ctrlKey: true },
      { key: "Z", metaKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "Z", metaKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
      { key: "Y", metaKey: true },
    ]) {
      const event = await pressEditorKey(ed.dom, options.key, options);
      expect(event.defaultPrevented).toBe(true);
      expect(outerKeys).toEqual([]);
      expect(document.activeElement).toBe(ed.dom);
    }

    const passthrough = await pressEditorKey(ed.dom, "y", { ctrlKey: true, shiftKey: true });
    expect(passthrough.defaultPrevented).toBe(false);
    expect(outerKeys).toHaveLength(1);
    outerKeys.length = 0;
    const altEvent = await pressEditorKey(ed.dom, "z", { ctrlKey: true, altKey: true });
    expect(altEvent.defaultPrevented).toBe(false);
    expect(outerKeys).toHaveLength(1);
    outerKeys.length = 0;

    await startComp(ed.dom);
    const composingEvent = await pressEditorKey(ed.dom, "z", { ctrlKey: true, shiftKey: true });
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(outerKeys).toEqual([]);
    await endComp(ed.dom);
  });

  test("keeps Ctrl+Z inside PromptEditor without preventing default during active IME composition", async () => {
    const ed = await mountPrompt({ value: "初始", resetKey: "reset-ime-undo" });
    const outerKeys: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => {
      outerKeys.push(event);
    };
    document.body.addEventListener("keydown", listener);
    registerCleanup(() => document.body.removeEventListener("keydown", listener));
    await startComp(ed.dom);
    const event = await pressEditorKey(ed.dom, "z", { ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(outerKeys).toEqual([]);
    await endComp(ed.dom);
  });
});

describe("PromptEditor and NodeConfiguration integration", () => {
  test("unmounting NodeConfiguration right after compositionend still persists the confirmed prompt", async () => {
    const capture = captureViews();
    let config = makeConfig({ prompt: "" });
    const savedPrompts: string[] = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-unmount" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        savedPrompts.push(promptTokensPlainText(patch.prompt ?? []));
        config = { ...config, revision: config.revision + 1, prompt: patch.prompt ?? config.prompt };
        return structuredClone(config);
      }
      if (method === "Nodes.CommitPromptEdit") {
        const finalPrompt = args[3] as PromptToken[];
        savedPrompts.push(promptTokensPlainText(finalPrompt));
        config = { ...config, revision: config.revision + 1, prompt: finalPrompt };
        return structuredClone(config);
      }
      return [];
    });
    const rendered = await mountConfiguration("node-unmount");
    await settle();
    const dom = rendered.byTestID("configuration-prompt-input");
    const view = [...capture.views][0]!;
    await startComp(dom);
    // 同一同步帧内确认「基于」并立即卸载浮舱（模拟切节点发生在 compositionend 微任务之前）
    await act(async () => {
      view.dispatch(view.state.tr.insertText("基于", 1));
      dom.dispatchEvent(compEvent("compositionend"));
      await rendered.unmount();
    });
    await act(async () => flushAllEntityWriters());
    expect(savedPrompts).toEqual(["基于"]);
  });

  test("switching nodeID right after compositionend still flushes confirmed IME text to the previous node", async () => {
    const capture = captureViews();
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({ prompt: "节点A" }),
      "node-b": makeConfig({ prompt: "节点B" }),
    };
    const saves: Array<{ nodeID: string; patch: NodeConfigPatch }> = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]) });
      if (method === "Nodes.GetNodeConfig") return structuredClone(configs[String(args[0])]!);
      if (method === "Nodes.UpdateNodeConfig") {
        const targetNodeID = String(args[0]);
        const patch = args[1] as NodeConfigPatch;
        saves.push({ nodeID: targetNodeID, patch });
        configs[targetNodeID] = {
          ...configs[targetNodeID]!,
          revision: configs[targetNodeID]!.revision + 1,
          prompt: patch.prompt ?? configs[targetNodeID]!.prompt,
        };
        return structuredClone(configs[targetNodeID]!);
      }
      if (method === "Nodes.CommitPromptEdit") {
        const targetNodeID = String(args[0]);
        const finalPrompt = args[3] as PromptToken[];
        saves.push({ nodeID: targetNodeID, patch: { prompt: finalPrompt } });
        configs[targetNodeID] = {
          ...configs[targetNodeID]!,
          revision: configs[targetNodeID]!.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(configs[targetNodeID]!);
      }
      return [];
    });

    const nodeElement = (nodeID: string) => (
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project"
          anchor={anchorFor(nodeID)}
          failureTask={null}
          suspended={false}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>
    );

    const rendered = await render(nodeElement("node-a"));
    registerCleanup(settle);
    await waitFor(() => capture.views.size === 1, "editor ready");
    const dom = rendered.byTestID("configuration-prompt-input");
    const view = [...capture.views][0]!;
    await waitFor(() => view.state.doc.textContent === "节点A", "node-a loaded");

    await startComp(dom);
    // 同步帧内 compositionend 后立即切换节点到 node-b，微任务结算前旧会话写入上下文必须保活
    await act(async () => {
      view.dispatch(view.state.tr.insertText("拼音", endPos(view)));
      dom.dispatchEvent(compEvent("compositionend"));
      await rendered.rerender(nodeElement("node-b"));
    });
    await act(async () => flushAllEntityWriters());
    await waitFor(() => view.state.doc.textContent === "节点B", "node-b loaded");
    expect(
      saves.map(({ nodeID, patch }) => [nodeID, promptTokensPlainText(patch.prompt ?? [])]),
    ).toEqual([["node-a", "节点A拼音"]]);
  });

  test("configuration flushes dirty prompt edits before validation and generation submission", async () => {
    const capture = captureViews();
    let config: NodeConfig = makeConfig({ prompt: "旧提示词" });
    const calls: string[] = [];
    const saveGate = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-submit" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        await saveGate.promise;
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: patch.prompt ?? config.prompt,
        };
        calls.push(`saved:${config.revision}:${promptTokensPlainText(config.prompt)}`);
        return structuredClone(config);
      }
      if (method === "Nodes.CommitPromptEdit") {
        const finalPrompt = args[3] as PromptToken[];
        await saveGate.promise;
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        calls.push(`saved:${config.revision}:${promptTokensPlainText(config.prompt)}`);
        return structuredClone(config);
      }
      if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), submitted.resolve(), {});
      throw new Error(`Unexpected call: ${method}`);
    });

    const rendered = await mountConfiguration("node-submit");
    await waitFor(() => capture.views.size === 1, "editor ready");
    const generate = rendered.byTestID<HTMLButtonElement>("configuration-generate");
    const input = rendered.byTestID("configuration-prompt-input");
    const view = [...capture.views][0]!;
    await waitFor(() => input.textContent === "旧提示词", "initial prompt loaded");
    expect(generate.disabled).toBe(false);

    await act(async () => {
      view.dispatch(view.state.tr.insertText("完成", endPos(view)));
      generate.click();
    });
    const submitting = rendered.byTestID<HTMLButtonElement>("configuration-generate");
    expect(submitting.disabled).toBe(true);
    expect(submitting.dataset.generateState).toBe("busy");
    expect(calls).toEqual([]);

    await act(async () => {
      saveGate.resolve();
      await submitted.promise;
    });
    expect(calls).toEqual(["saved:2:旧提示词完成", "submit"]);
    expect(input.textContent).toBe("旧提示词完成");
  });

  test("restricts readonly text cursor selector to non-disabled PromptEditor", async () => {
    const disabledView = await render(
      <PromptEditor
        nodeID="node-disabled"
        resetKey="k1"
        value={promptTokensFromText("加载中")}
        readOnly={false}
        disabled
        onChange={() => {}}
      />,
    );
    await settle();
    const textbox = disabledView.byTestID("configuration-prompt-input");
    expect(textbox.getAttribute("aria-disabled")).toBe("true");
    expect(textbox.getAttribute("contenteditable")).toBe("false");
    expect(textbox.getAttribute("tabindex")).toBe("-1");
    expect(textbox.className).toContain("[&[contenteditable=false][aria-disabled=false]]:cursor-text");
    expect(textbox.className).not.toContain("[&[contenteditable=false]]:cursor-text");
  });
});
