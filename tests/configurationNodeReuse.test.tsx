import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { EditorView } from "@tiptap/pm/view";
import type { NodeDraft } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { resetConfigurationCaches } from "@/features/configuration/configurationOptions";

let viewModule: typeof import("@tiptap/pm/view");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  viewModule = await import("@tiptap/pm/view");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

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

function captureEditorViews() {
  const views = new Set<EditorView>();
  const prototype = viewModule.EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const originalPluginViews = prototype.updatePluginViews;
  prototype.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    views.add(this);
    return originalPluginViews.apply(this, args);
  };
  return {
    views,
    restore: () => {
      prototype.updatePluginViews = originalPluginViews;
    },
  };
}

function makeController(
  nodeID: string,
  drafts: Record<string, NodeDraft>,
  saved: Record<string, string[]>,
) {
  const controller = new NodeDraftController(nodeID, {
    load: async () => drafts[nodeID]!,
    save: async (_id, request) => {
      const next = {
        ...request,
        revision: request.expected_revision + 1,
        expected_revision: request.expected_revision + 1,
      };
      drafts[nodeID] = next;
      saved[nodeID]!.push(next.prompt);
      return next;
    },
    refreshView: async (_id, value) => value,
    deleteAsset: async () => {},
    onChange: () => {},
    isLive: () => true,
  });
  controller.initialize(drafts[nodeID]!);
  return controller;
}

describe("NodeConfiguration node reuse and debounced prompt persistence", () => {
  test("reuses one TipTap EditorView across node switches and flushes previous node prompt", async () => {
    resetConfigurationCaches();
    const capture = captureEditorViews();
    const saved: Record<string, string[]> = { "node-a": [], "node-b": [] };
    const drafts: Record<string, NodeDraft> = {
      "node-a": draft(1, "节点A初始"),
      "node-b": draft(1, "节点B初始"),
    };
    const controllerA = makeController("node-a", drafts, saved);
    const controllerB = makeController("node-b", drafts, saved);

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    let listModelsCalls = 0;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") {
          return { id: String(args[0]), type: "video", node_references: [] };
        }
        if (method === "Nodes.GetNodeDraft") return drafts[String(args[0])]!;
        if (method === "Generation.ListModels") {
          listModelsCalls += 1;
          return [];
        }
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
    const renderNode = (activeController: NodeDraftController) =>
      act(async () => {
        root.render(
          <ProviderManagerProvider>
            <NodeConfiguration
              nodeID={activeController.nodeID}
              projectID="project"
              anchor={{
                nodeID: activeController.nodeID,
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
              controller={activeController}
              suspended={false}
              failureTask={null}
              enqueue={(work) => work()}
              close={() => {}}
              closeCanvasLayer={() => {}}
            />
          </ProviderManagerProvider>,
        );
      });

    try {
      await renderNode(controllerA);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(capture.views.size).toBe(1);
      const view = [...capture.views][0]!;
      expect(view.state.doc.textContent).toBe("节点A初始");

      // 快速键入防抖期间不立即落盘，切到节点 B 时同步触发节点 A 落盘并复用同一 EditorView
      await act(async () => {
        view.dispatch(view.state.tr.insertText("!", view.state.doc.content.size - 1));
      });
      expect(saved["node-a"]).toEqual([]);

      await renderNode(controllerB);
      await act(async () => {
        await controllerA.flush();
      });
      expect(capture.views.size).toBe(1);
      expect(view.state.doc.textContent).toBe("节点B初始");
      expect(saved["node-a"]).toEqual(["节点A初始!"]);
      expect(saved["node-b"]).toEqual([]);
      expect(listModelsCalls).toBe(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      controllerA.dispose();
      controllerB.dispose();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
      capture.restore();
    }
  });
});

describe("NodeDraftController debounced prompt persistence", () => {
  test("coalesces debounced prompt edits and only notifies Canvas onChange on failure transitions", async () => {
    let externalNotifications = 0;
    let failNextSave = false;
    const savedPrompts: string[] = [];
    let serverDraft = draft(1, "");
    const controller = new NodeDraftController("node-debounce", {
      load: async () => serverDraft,
      save: async (_nodeID, request) => {
        if (failNextSave) throw new Error("保存失败");
        savedPrompts.push(request.prompt);
        serverDraft = {
          ...request,
          revision: request.expected_revision + 1,
          expected_revision: request.expected_revision + 1,
        };
        return serverDraft;
      },
      refreshView: async (_nodeID, value) => value,
      deleteAsset: async () => {},
      onChange: () => {
        externalNotifications += 1;
      },
      isLive: () => true,
    });
    controller.initialize(serverDraft);
    expect(externalNotifications).toBe(0);

    controller.editPrompt("a");
    controller.editPrompt("ab");
    controller.editPrompt("abc");
    expect(savedPrompts).toEqual([]);
    expect(externalNotifications).toBe(0);

    controller.flushDebounced();
    await controller.flush();
    expect(savedPrompts).toEqual(["abc"]);
    expect(externalNotifications).toBe(0);

    failNextSave = true;
    controller.editPrompt("abcd");
    controller.flushDebounced();
    await new Promise<void>((resolve) => {
      if (controller.snapshot.hasFailure && !controller.snapshot.saving) {
        resolve();
        return;
      }
      const unsubscribe = controller.subscribe(() => {
        if (controller.snapshot.hasFailure && !controller.snapshot.saving) {
          unsubscribe();
          resolve();
        }
      });
    });
    expect(externalNotifications).toBe(1);

    failNextSave = false;
    await controller.retry();
    expect(externalNotifications).toBe(2);
    controller.dispose();
  });

  test("ConfigurationModeRow updates displayed node name when nodeName prop changes under React.memo", async () => {
    const { createRoot } = await import("react-dom/client");
    const { ConfigurationModeRow } = await import(
      "@/features/configuration/configurationPanelView"
    );
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const changeInputMode = () => {};
    const quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[] = [];
    try {
      await act(async () =>
        root.render(
          <ConfigurationModeRow
            nodeID="node-rename"
            nodeName="旧名称"
            model={undefined}
            inputMode="text-to-image"
            hasDraft
            readOnly={false}
            changeInputMode={changeInputMode}
            quotaEntries={quotaEntries}
          />,
        ),
      );
      expect(
        container.querySelector('[data-testid="node-name-label-dock-node-rename"]')?.textContent,
      ).toBe("旧名称");

      await act(async () =>
        root.render(
          <ConfigurationModeRow
            nodeID="node-rename"
            nodeName="新名称"
            model={undefined}
            inputMode="text-to-image"
            hasDraft
            readOnly={false}
            changeInputMode={changeInputMode}
            quotaEntries={quotaEntries}
          />,
        ),
      );
      expect(
        container.querySelector('[data-testid="node-name-label-dock-node-rename"]')?.textContent,
      ).toBe("新名称");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
