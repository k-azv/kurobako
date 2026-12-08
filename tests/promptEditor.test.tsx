import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act, createRef, useSyncExternalStore } from "react";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { PromptEditor, type PromptEditorHandle } from "@/features/configuration/PromptEditor";
import { resetConfigurationCaches } from "@/features/configuration/configurationOptions";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import type { NodeDraft } from "@/mygo";
import { flushMicrotasks, render } from "./helpers/dom";
import { createDraftHarness } from "./helpers/draftController";
import { makeDraft, makeNode } from "./helpers/factories";
import { registerCleanup } from "./setup";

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
const insertEnd = (view: EditorView, text: string) =>
  dispatchTr(view, (tr) => tr.insertText(text, endPos(view)));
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
    resetConfigurationCaches();
  });
}

async function mountPrompt(initial: { value: string; resetKey: string }) {
  const capture = captureViews();
  const ref = createRef<PromptEditorHandle>();
  const changes: string[] = [];
  let props = initial;
  const elem = (next: typeof initial) => (
    <PromptEditor
      ref={ref}
      nodeID="node"
      resetKey={next.resetKey}
      value={next.value}
      readOnly={false}
      disabled={false}
      onChange={(text) => changes.push(text)}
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

async function mountConfiguration(controller: NodeDraftController) {
  const rendered = await render(
    <ProviderManagerProvider>
      <NodeConfiguration
        nodeID={controller.nodeID}
        projectID="project"
        anchor={anchorFor(controller.nodeID)}
        controller={controller}
        failureTask={null}
        suspended={false}
        enqueue={(work) => work()}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </ProviderManagerProvider>,
  );
  registerCleanup(async () => (controller.dispose(), settle()));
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
});

describe("PromptEditor and NodeDraftController integration", () => {
  async function mountHarness(
    controller: NodeDraftController,
    capture: ReturnType<typeof captureViews>,
    onText?: (prompt: string) => void,
  ) {
    function Harness() {
      const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
      const value = snapshot.pendingDraft ?? snapshot.confirmedDraft;
      return (
        <PromptEditor
          nodeID="node"
          resetKey={`${snapshot.undoEpoch}:${snapshot.promptEpoch}`}
          value={value?.prompt ?? ""}
          readOnly={false}
          disabled={!value}
          onChange={(prompt) => {
            onText?.(prompt);
            const base = controller.effectiveDraft();
            if (base) controller.editDraft({ ...base, prompt });
          }}
        />
      );
    }
    const rendered = await render(<Harness />);
    registerCleanup(settle);
    await settle();
    return {
      dom: rendered.container.querySelector<HTMLElement>('[role="textbox"]')!,
      view: [...capture.views].at(-1)!,
      unmount: () => rendered.unmount(),
    };
  }

  test("server promptEpoch churn and stale refresh during composition preserve text and cursor", async () => {
    const capture = captureViews();
    const churn = createDraftHarness({ initialDraft: { prompt: "初始" } });
    const churnSave = churn.blockNextSave();
    const changes: string[] = [];
    const m1 = await mountHarness(churn.controller, capture, (prompt) => changes.push(prompt));
    await startComp(m1.dom);
    await insertEnd(m1.view, "拼音");
    const pos1 = m1.view.state.selection.from;
    const epoch1 = churn.controller.snapshot.promptEpoch;
    capture.clear();
    await act(async () =>
      churn.controller.applyServerDraft(async (rev, base) => ({
        ...base,
        revision: rev + 1,
        expected_revision: rev + 1,
        prompt: "初始",
      })),
    );
    expect(churn.controller.snapshot.promptEpoch).toBeGreaterThan(epoch1);
    expect(capture.updateStates).toEqual([]);
    expect(m1.view.state.doc.textContent).toBe("初始拼音");
    expect(m1.view.state.selection.from).toBe(pos1);
    await finishComp(m1.dom);
    expect(changes).toEqual(["初始拼音"]);
    expect(churn.controller.effectiveDraft()?.prompt).toBe("初始拼音");
    expect(capture.updateStates).toEqual([]);
    expect(m1.view.state.selection.from).toBe(pos1);
    churnSave.release();
    await act(async () => churn.controller.flush());
    expect(churn.controller.effectiveDraft()?.prompt).toBe("初始拼音");
    await m1.unmount();

    const stale = createDraftHarness({ initialDraft: { prompt: "初始" } });
    const staleSave = stale.blockNextSave();
    const staleToken = stale.controller.captureRefreshToken();
    const m2 = await mountHarness(stale.controller, capture);
    await startComp(m2.dom);
    await insertEnd(m2.view, "拼音");
    await finishComp(m2.dom);
    const pos2 = m2.view.state.selection.from;
    const epoch2 = stale.controller.snapshot.promptEpoch;
    capture.clear();
    expect(stale.controller.syncFromServer(makeDraft({ prompt: "初始" }), staleToken)).toBe(false);
    await flushMicrotasks();
    expect(stale.controller.effectiveDraft()?.prompt).toBe("初始拼音");
    expect(stale.controller.snapshot.promptEpoch).toBe(epoch2);
    expect(capture.updateStates).toEqual([]);
    expect(m2.view.state.doc.textContent).toBe("初始拼音");
    expect(m2.view.state.selection.from).toBe(pos2);
    staleSave.release();
    await act(async () => stale.controller.flush());
    expect(stale.controller.effectiveDraft()?.prompt).toBe("初始拼音");
  });

  test("unmounting NodeConfiguration right after compositionend still persists the confirmed prompt", async () => {
    const capture = captureViews();
    const hd = createDraftHarness({ nodeID: "node-unmount", initialDraft: { prompt: "" } });
    installMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-unmount" });
      if (method === "Nodes.GetNodeDraft") return hd.getServerDraft();
      return [];
    });
    const rendered = await mountConfiguration(hd.controller);
    await settle();
    const dom = rendered.container.querySelector<HTMLElement>(".configuration-prompt-input")!;
    const view = [...capture.views][0]!;
    await startComp(dom);
    // 同一同步帧内确认「基于」并立即卸载浮舱（模拟切节点发生在 compositionend 微任务之前）
    await act(async () => {
      view.dispatch(view.state.tr.insertText("基于", 1));
      dom.dispatchEvent(compEvent("compositionend"));
      await rendered.unmount();
    });
    await act(async () => hd.controller.flush());
    expect(hd.controller.effectiveDraft()?.prompt).toBe("基于");
    expect(hd.saves.map((req) => req.prompt)).toEqual(["基于"]);
  });

  test("configuration keeps edits made during initialization and saves them before generation", async () => {
    const capture = captureViews();
    const initialModels = Promise.withResolvers<[]>();
    const calls: string[] = [];
    const submitted = Promise.withResolvers<void>();
    const hd = createDraftHarness({
      nodeID: "node-initializing",
      initialDraft: { prompt: "旧提示词" },
      save: async (_id, _req, defaultSave) => {
        const saved = defaultSave();
        calls.push(`saved:${saved.revision}`);
        return saved;
      },
    });
    const firstSave = hd.blockNextSave();

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: hd.controller.nodeID });
      if (method === "Nodes.GetNodeDraft") return hd.getServerDraft();
      if (method === "Generation.ListModels") return initialModels.promise;
      if (method === "Nodes.ValidateNodeDraft") {
        const req = args[1] as { draft: NodeDraft };
        calls.push(`validate:${req.draft.revision}:${req.draft.prompt}`);
        return { valid: true, errors: [], warnings: [] };
      }
      if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), submitted.resolve(), {});
      throw new Error(`Unexpected call: ${method}`);
    });

    const rendered = await mountConfiguration(hd.controller);
    const generate =
      rendered.container.querySelector<HTMLButtonElement>(".configuration-generate")!;
    const input = rendered.container.querySelector<HTMLElement>(".configuration-prompt-input")!;
    const view = [...capture.views][0]!;
    expect(generate.disabled).toBe(false);
    expect(input.textContent).toBe("旧提示词");

    await act(async () => {
      hd.controller.editDraft({ ...hd.getServerDraft(), prompt: "在途编辑" });
      initialModels.resolve([]);
    });
    expect(input.textContent).toBe("在途编辑");
    expect(generate.disabled).toBe(false);

    await act(async () => {
      view.dispatch(view.state.tr.insertText("完成", 5));
      generate.click();
    });
    const submitting = rendered.container.querySelector<HTMLButtonElement>(".configuration-generate")!;
    expect(submitting.disabled).toBe(true);
    expect(submitting.dataset.generateState).toBe("busy");
    expect(hd.saves.map((req) => [req.prompt, req.expected_revision])).toEqual([["在途编辑", 1]]);
    expect(calls).toEqual([]);

    await act(async () => (firstSave.release(), submitted.promise));
    expect(hd.saves.map((req) => [req.prompt, req.expected_revision])).toEqual([
      ["在途编辑", 1],
      ["在途编辑完成", 2],
    ]);
    expect(calls).toEqual(["saved:2", "saved:3", "validate:3:在途编辑完成", "submit"]);
    expect(input.textContent).toBe("在途编辑完成");
  });
});
