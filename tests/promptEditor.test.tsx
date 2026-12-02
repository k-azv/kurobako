import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createRef, useSyncExternalStore } from "react";
import type { Root } from "react-dom/client";
import type { EditorView } from "@tiptap/pm/view";
import type { NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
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

function draft(revision: number, prompt: string): NodeDraft {
  return {
    revision,
    expected_revision: revision,
    provider_id: "provider",
    provider_name: "服务商",
    provider_available: true,
    model_id: "model",
    model_available: true,
    input_mode: "generate",
    prompt,
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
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

describe("PromptEditor and NodeDraftController integration", () => {
  test("server promptEpoch churn during composition preserves the composed text and cursor", async () => {
    const capture = captureEditorViews();
    const initial = draft(1, "初始");
    const saveGate = Promise.withResolvers<void>();
    let serverDraft = initial;
    const controller = new NodeDraftController("node", {
      load: async () => serverDraft,
      save: async (_nodeID, request) => {
        await saveGate.promise;
        serverDraft = {
          ...request,
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return serverDraft;
      },
      refreshView: async (_nodeID, value) => value,
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    controller.initialize(initial);
    const changes: string[] = [];

    function Harness() {
      const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
      const value = snapshot.pendingDraft ?? snapshot.confirmedDraft;
      return (
        <promptEditor.PromptEditor
          nodeID="node"
          resetKey={`${snapshot.undoEpoch}:${snapshot.promptEpoch}`}
          value={value?.prompt ?? ""}
          readOnly={false}
          disabled={!value}
          onChange={(prompt) => {
            changes.push(prompt);
            const base = controller.effectiveDraft();
            if (!base) return;
            controller.editDraft({ ...base, prompt });
          }}
        />
      );
    }

    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      const dom = container.querySelector<HTMLElement>('[role="textbox"]');
      const view = [...capture.views][0];
      if (!dom || !view) throw new Error("提示词编辑器未创建");

      await startComposition(dom);
      await act(async () => {
        view.dispatch(view.state.tr.insertText("拼音", view.state.doc.content.size - 1));
      });
      const position = view.state.selection.from;
      const promptEpoch = controller.snapshot.promptEpoch;
      capture.clearUpdateStates();

      await act(async () => {
        await controller.applyServerDraft(async (expectedRevision, base) => ({
          ...base,
          revision: expectedRevision + 1,
          expected_revision: expectedRevision + 1,
          prompt: "初始",
        }));
      });
      expect(controller.snapshot.promptEpoch).toBeGreaterThan(promptEpoch);
      expect(capture.updateStates).toEqual([]);
      expect(view.state.doc.textContent).toBe("初始拼音");
      expect(view.state.selection.from).toBe(position);

      await endComposition(dom);
      await flushMicrotasks();
      expect(changes).toEqual(["初始拼音"]);
      expect(controller.effectiveDraft()?.prompt).toBe("初始拼音");
      expect(capture.updateStates).toEqual([]);
      expect(view.state.selection.from).toBe(position);

      saveGate.resolve();
      await act(async () => {
        await controller.flush();
      });
      expect(controller.effectiveDraft()?.prompt).toBe("初始拼音");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      capture.restore();
    }
  });

  test("a stale server refresh is rejected without rolling back the composed draft or cursor", async () => {
    const capture = captureEditorViews();
    const initial = draft(1, "初始");
    const saveGate = Promise.withResolvers<void>();
    let serverDraft = initial;
    const controller = new NodeDraftController("node", {
      load: async () => serverDraft,
      save: async (_nodeID, request) => {
        await saveGate.promise;
        serverDraft = {
          ...request,
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return serverDraft;
      },
      refreshView: async (_nodeID, value) => value,
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    controller.initialize(initial);
    const staleToken = controller.captureRefreshToken();

    function Harness() {
      const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
      const value = snapshot.pendingDraft ?? snapshot.confirmedDraft;
      return (
        <promptEditor.PromptEditor
          nodeID="node"
          resetKey={`${snapshot.undoEpoch}:${snapshot.promptEpoch}`}
          value={value?.prompt ?? ""}
          readOnly={false}
          disabled={!value}
          onChange={(prompt) => {
            const base = controller.effectiveDraft();
            if (!base) return;
            controller.editDraft({ ...base, prompt });
          }}
        />
      );
    }

    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      const dom = container.querySelector<HTMLElement>('[role="textbox"]');
      const view = [...capture.views][0];
      if (!dom || !view) throw new Error("提示词编辑器未创建");

      await startComposition(dom);
      await act(async () => {
        view.dispatch(view.state.tr.insertText("拼音", view.state.doc.content.size - 1));
      });
      await endComposition(dom);
      await flushMicrotasks();
      const position = view.state.selection.from;
      const promptEpoch = controller.snapshot.promptEpoch;
      capture.clearUpdateStates();

      expect(controller.syncFromServer(draft(1, "初始"), staleToken)).toBe(false);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(controller.effectiveDraft()?.prompt).toBe("初始拼音");
      expect(controller.snapshot.promptEpoch).toBe(promptEpoch);
      expect(capture.updateStates).toEqual([]);
      expect(view.state.doc.textContent).toBe("初始拼音");
      expect(view.state.selection.from).toBe(position);

      saveGate.resolve();
      await act(async () => {
        await controller.flush();
      });
      expect(controller.effectiveDraft()?.prompt).toBe("初始拼音");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      capture.restore();
    }
  });

  test("unmounting NodeConfiguration right after compositionend still persists the confirmed prompt", async () => {
    const capture = captureEditorViews();
    const initial = draft(1, "");
    const savedPrompts: string[] = [];
    let serverDraft = initial;
    const controller = new NodeDraftController("node-unmount", {
      load: async () => serverDraft,
      save: async (_nodeID, request) => {
        serverDraft = {
          ...request,
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        savedPrompts.push(serverDraft.prompt);
        return serverDraft;
      },
      refreshView: async (_nodeID, value) => value,
      deleteAsset: async () => {},
      onChange: () => {},
      isLive: () => true,
    });
    controller.initialize(initial);

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") {
          return {
            id: "node-unmount",
            project_id: "project",
            type: "video",
            type_locked: false,
            text_body: "",
            current_asset_id: "",
            selected_version_id: "",
            version_count: 0,
            node_references: [],
          };
        }
        if (method === "Nodes.GetNodeDraft") return serverDraft;
        if (method === "Generation.ListModels") return [];
        return [];
      },
      on: () => () => {},
    };

    const { createRoot } = await import("react-dom/client");
    const { NodeConfiguration } = await import("@/features/configuration/NodeConfiguration");
    const { ProviderManagerProvider } = await import(
      "@/features/providers/ProviderManagerContext"
    );
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ProviderManagerProvider>
            <NodeConfiguration
              nodeID="node-unmount"
              projectID="project"
              anchor={{
                nodeID: "node-unmount",
                type: "video",
                x: 100,
                y: 100,
                width: 240,
                height: 160,
                right: 340,
                bottom: 260,
                centerX: 220,
                centerY: 180,
              }}
              controller={controller}
              suspended={false}
              failureTask={null}
              enqueue={(work) => work()}
              close={() => {}}
              closeCanvasLayer={() => {}}
            />
          </ProviderManagerProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const dom = container.querySelector<HTMLElement>(".configuration-prompt-input");
      const view = [...capture.views][0];
      if (!dom || !view) throw new Error("配置浮舱提示词编辑器未创建");

      await startComposition(dom);
      // 同一同步帧内确认「基于」并立即卸载浮舱（模拟切节点发生在 compositionend 微任务之前）
      act(() => {
        view.dispatch(view.state.tr.insertText("基于", 1));
        dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        root.unmount();
      });

      await act(async () => {
        await controller.flush();
      });
      expect(controller.effectiveDraft()?.prompt).toBe("基于");
      expect(savedPrompts).toEqual(["基于"]);
    } finally {
      container.remove();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      capture.restore();
    }
  });
});
