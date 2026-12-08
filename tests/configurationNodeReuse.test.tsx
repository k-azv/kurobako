import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { resetConfigurationCaches } from "@/features/configuration/configurationOptions";
import { ConfigurationModeRow } from "@/features/configuration/configurationPanelView";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import type { NodeDraft } from "@/mygo";
import { render, waitFor } from "./helpers/dom";
import { createDraftHarness } from "./helpers/draftController";
import { makeNode } from "./helpers/factories";
import { registerCleanup } from "./setup";

function captureEditorViews() {
  const views = new Set<EditorView>();
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), original.apply(this, args));
  };
  registerCleanup(() => {
    proto.updatePluginViews = original;
  });
  return views;
}

describe("NodeConfiguration node reuse and debounced prompt persistence", () => {
  test("reuses one TipTap EditorView across node switches and flushes previous node prompt", async () => {
    resetConfigurationCaches();
    const views = captureEditorViews();
    const hA = createDraftHarness({ nodeID: "node-a", initialDraft: { prompt: "节点A初始" } });
    const hB = createDraftHarness({ nodeID: "node-b", initialDraft: { prompt: "节点B初始" } });
    const drafts: Record<string, NodeDraft> = {
      "node-a": hA.getServerDraft(),
      "node-b": hB.getServerDraft(),
    };

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    let listModelsCalls = 0;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeDraft") return drafts[String(args[0])]!;
        if (method === "Generation.ListModels") return ((listModelsCalls += 1), []);
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      hA.controller.dispose();
      hB.controller.dispose();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const nodeElement = (active: NodeDraftController) => (
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID={active.nodeID}
          projectID="project"
          anchor={{
            nodeID: active.nodeID,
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
          controller={active}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>
    );

    const rendered = await render(nodeElement(hA.controller));
    await waitFor(() => views.size === 1, "initial TipTap EditorView");
    const view = [...views][0]!;
    expect(view.state.doc.textContent).toBe("节点A初始");

    // 快速键入防抖期间不立即落盘，切到节点 B 时同步触发节点 A 落盘并复用同一 EditorView
    await act(async () =>
      view.dispatch(view.state.tr.insertText("!", view.state.doc.content.size - 1)),
    );
    expect(hA.saves).toEqual([]);

    await rendered.rerender(nodeElement(hB.controller));
    await act(async () => hA.controller.flush());
    expect([views.size, view.state.doc.textContent, listModelsCalls]).toEqual([1, "节点B初始", 1]);
    expect(hA.saves.map((req) => req.prompt)).toEqual(["节点A初始!"]);
    expect(hB.saves).toEqual([]);
  });

  test("coalesces debounced prompt edits and only notifies Canvas onChange on failure transitions", async () => {
    let failNextSave = false;
    const hd = createDraftHarness({
      nodeID: "node-debounce",
      initialDraft: { prompt: "" },
      save: async (_id, _req, defaultSave) =>
        failNextSave ? Promise.reject(new Error("保存失败")) : defaultSave(),
    });
    registerCleanup(() => hd.controller.dispose());
    expect(hd.changeCount).toBe(0);

    hd.controller.editPrompt("a");
    hd.controller.editPrompt("ab");
    hd.controller.editPrompt("abc");
    expect([hd.saves, hd.changeCount]).toEqual([[], 0]);

    hd.controller.flushDebounced();
    await hd.controller.flush();
    expect(hd.saves.map((req) => req.prompt)).toEqual(["abc"]);
    expect(hd.changeCount).toBe(0);

    failNextSave = true;
    hd.controller.editPrompt("abcd");
    hd.controller.flushDebounced();
    await hd.waitFor(() => hd.controller.snapshot.hasFailure && !hd.controller.snapshot.saving);
    expect(hd.changeCount).toBe(1);

    failNextSave = false;
    await hd.controller.retry();
    expect(hd.changeCount).toBe(2);
  });

  test("ConfigurationModeRow updates displayed node name when nodeName prop changes under React.memo", async () => {
    const rowFor = (nodeName: string) => (
      <ConfigurationModeRow
        nodeID="node-rename"
        nodeName={nodeName}
        model={undefined}
        inputMode="text-to-image"
        hasDraft
        readOnly={false}
        readiness={{
          state: "incomplete",
          disabled: true,
          reason: "节点草稿尚未加载",
          modelUnavailable: false,
          modelReason: "",
          parameterStates: {},
          moreParametersSeverity: "none",
          warnings: [],
        }}
        changeInputMode={() => {}}
        quotaEntries={[]}
      />
    );
    const view = await render(rowFor("旧名称"));
    expect(view.byTestID("node-name-label-dock-node-rename").textContent).toBe("旧名称");
    await view.rerender(rowFor("新名称"));
    expect(view.byTestID("node-name-label-dock-node-rename").textContent).toBe("新名称");
  });
});
