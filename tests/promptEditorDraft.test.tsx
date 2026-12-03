import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useSyncExternalStore } from "react";
import type { EditorView } from "@tiptap/pm/view";
import type { NodeDraft, TaskSummary } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";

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
});

describe("PromptEditor and NodeDraftController integration", () => {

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
});

describe("PromptEditor and NodeDraftController integration", () => {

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

    const { container, root } = await mountConfiguration(controller);
    try {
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

async function mountConfiguration(
  controller: NodeDraftController,
  options: {
    retryRequest?: { nodeID: string; requestID: number };
    failureTask?: TaskSummary | null;
  } = {},
) {
  const { createRoot } = await import("react-dom/client");
  const { NodeConfiguration } = await import("@/features/configuration/NodeConfiguration");
  const { ProviderManagerProvider } = await import(
    "@/features/providers/ProviderManagerContext"
  );
  const { nodeID } = controller;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project"
          anchor={{
            nodeID,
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
          failureTask={options.failureTask ?? null}
          retryRequest={options.retryRequest}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );
  });
  return { container, root };
}

test("configuration keeps edits made during initialization and saves them before generation", async () => {
  const capture = captureEditorViews();
  const initialModels = Promise.withResolvers<[]>();
  const firstSave = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<void>();
  const saved: { prompt: string; expectedRevision: number }[] = [];
  const calls: string[] = [];
  let serverDraft = draft(1, "旧提示词");
  const controller = new NodeDraftController("node-initializing", {
    load: async () => serverDraft,
    save: async (_nodeID, request) => {
      saved.push({ prompt: request.prompt, expectedRevision: request.expected_revision });
      if (saved.length === 1) await firstSave.promise;
      const revision = request.expected_revision + 1;
      serverDraft = { ...request, revision, expected_revision: revision };
      calls.push(`saved:${revision}`);
      return serverDraft;
    },
    refreshView: async (_nodeID, value) => value,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
  controller.initialize(serverDraft);

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Nodes.GetNode":
          return { id: controller.nodeID, type: "video", node_references: [] };
        case "Nodes.GetNodeDraft":
          return serverDraft;
        case "Generation.ListModels":
          return initialModels.promise;
        case "Nodes.ValidateNodeDraft": {
          const request = args[1] as { draft: NodeDraft };
          calls.push(`validate:${request.draft.revision}:${request.draft.prompt}`);
          return { valid: true, errors: [], warnings: [] };
        }
        case "Nodes.SubmitNodeTask":
          calls.push("submit");
          submitted.resolve();
          return {};
        default:
          throw new Error(`Unexpected call: ${method}`);
      }
    },
    on: () => () => {},
  };

  const { container, root } = await mountConfiguration(controller);
  try {
    const generate = container.querySelector<HTMLButtonElement>(".configuration-generate");
    const input = container.querySelector<HTMLElement>(".configuration-prompt-input");
    const view = [...capture.views][0];
    if (!input || !view || !generate) throw new Error("配置浮舱控件未创建");
    expect(generate.disabled).toBe(false);
    expect(input.textContent).toBe("旧提示词");

    await act(async () => {
      controller.editDraft({ ...serverDraft, prompt: "在途编辑" });
      initialModels.resolve([]);
    });
    expect(input.textContent).toBe("在途编辑");
    expect(generate.disabled).toBe(false);

    await act(async () => {
      view.dispatch(view.state.tr.insertText("完成", 5));
      generate.click();
    });
    expect(generate.disabled).toBe(true);
    expect(saved).toEqual([{ prompt: "在途编辑", expectedRevision: 1 }]);
    expect(calls).toEqual([]);

    await act(async () => {
      firstSave.resolve();
      await submitted.promise;
    });
    expect(saved).toEqual([
      { prompt: "在途编辑", expectedRevision: 1 },
      { prompt: "在途编辑完成", expectedRevision: 2 },
    ]);
    expect(calls).toEqual(["saved:2", "saved:3", "validate:3:在途编辑完成", "submit"]);
    expect(input.textContent).toBe("在途编辑完成");
  } finally {
    firstSave.resolve();
    await act(async () => root.unmount());
    container.remove();
    controller.dispose();
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
    capture.restore();
  }
});

test("a recovery resubmit request runs the existing save, validation, and submit path once", async () => {
  const calls: string[] = [];
  const initial = draft(1, "失败后重试");
  const controller = new NodeDraftController("node-retry", {
    load: async () => initial,
    save: async (_nodeID, request) => request,
    refreshView: async (_nodeID, value) => value,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
  controller.initialize(initial);

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Nodes.GetNode":
          return { id: controller.nodeID, type: "video", node_references: [] };
        case "Nodes.GetNodeDraft":
          return initial;
        case "Generation.ListModels":
          return [];
        case "Nodes.ValidateNodeDraft": {
          const request = args[1] as { draft: NodeDraft };
          calls.push(`validate:${request.draft.revision}:${request.draft.prompt}`);
          return { valid: true, errors: [], warnings: [] };
        }
        case "Nodes.SubmitNodeTask":
          calls.push("submit");
          return {};
        default:
          throw new Error(`Unexpected call: ${method}`);
      }
    },
    on: () => () => {},
  };

  const { root } = await mountConfiguration(controller, {
    retryRequest: { nodeID: controller.nodeID, requestID: 1 },
  });
  try {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(calls).toEqual(["validate:1:失败后重试", "submit"]);
  } finally {
    await act(async () => root.unmount());
    controller.dispose();
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  }
});
