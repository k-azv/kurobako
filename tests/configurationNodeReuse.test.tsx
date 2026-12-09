import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { resetConfigurationCaches } from "@/features/configuration/ConfigurationControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ConfigurationModeRow } from "@/features/configuration/configurationPanelView";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import type { NodeConfigPatch, NodeDraft } from "@/mygo";
import { click, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeAsset,
  makeDraft,
  makeInputMode,
  makeMediaPreview,
  makeNode,
} from "./helpers/factories";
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
    const drafts: Record<string, NodeDraft> = {
      "node-a": makeDraft({ prompt: "节点A初始" }),
      "node-b": makeDraft({ prompt: "节点B初始" }),
    };
    const saves: Array<{ nodeID: string; patch: NodeConfigPatch }> = [];

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    let listModelsCalls = 0;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeDraft") return structuredClone(drafts[String(args[0])]!);
        if (method === "Nodes.UpdateNodeConfig") {
          const nodeID = String(args[0]);
          const patch = args[1] as NodeConfigPatch;
          saves.push({ nodeID, patch });
          const next = {
            ...drafts[nodeID]!,
            revision: drafts[nodeID]!.revision + 1,
            expected_revision: drafts[nodeID]!.revision + 1,
            ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          };
          drafts[nodeID] = next;
          return structuredClone(next);
        }
        if (method === "Generation.ListModels") return ((listModelsCalls += 1), []);
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const nodeElement = (nodeID: string) => (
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
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>
    );

    const rendered = await render(nodeElement("node-a"));
    await waitFor(() => views.size === 1, "initial TipTap EditorView");
    const view = [...views][0]!;
    await waitFor(() => view.state.doc.textContent === "节点A初始", "initial node-a prompt");

    // 快速键入防抖期间不立即落盘，切到节点 B 时同步触发节点 A 落盘并复用同一 EditorView
    await act(async () =>
      view.dispatch(view.state.tr.insertText("!", view.state.doc.content.size - 1)),
    );
    expect(saves).toEqual([]);

    await rendered.rerender(nodeElement("node-b"));
    await act(async () => flushAllEntityWriters());
    await waitFor(() => view.state.doc.textContent === "节点B初始", "node-b prompt loaded");
    expect([views.size, listModelsCalls]).toEqual([1, 1]);
    expect(saves).toEqual([{ nodeID: "node-a", patch: { prompt: "节点A初始!" } }]);
  });

  test("retains local prompt on save failure and recovers via in-place retry", async () => {
    resetConfigurationCaches();
    const views = captureEditorViews();
    let draft = makeDraft({ prompt: "初始" });
    let failNextSave = true;
    const savedPrompts: string[] = [];
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-retry", type: "video" });
        if (method === "Nodes.GetNodeDraft") return structuredClone(draft);
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          if (failNextSave) {
            throw new Error("保存失败");
          }
          savedPrompts.push(patch.prompt ?? "");
          draft = {
            ...draft,
            revision: draft.revision + 1,
            expected_revision: draft.revision + 1,
            prompt: patch.prompt ?? draft.prompt,
          };
          return structuredClone(draft);
        }
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const rendered = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-retry"
          projectID="project"
          anchor={{
            nodeID: "node-retry",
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
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );
    await waitFor(() => views.size === 1, "editor ready");
    const view = [...views][0]!;
    await waitFor(() => view.state.doc.textContent === "初始", "loaded prompt");

    await act(async () =>
      view.dispatch(view.state.tr.insertText("未保存文本", view.state.doc.content.size - 1)),
    );
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
    });

    await waitFor(() => Boolean(rendered.queryTestID("retry-draft-save")), "retry button shown");
    expect(view.state.doc.textContent).toBe("初始未保存文本");

    failNextSave = false;
    await click(rendered.byTestID("retry-draft-save"));
    await waitFor(() => !rendered.queryTestID("retry-draft-save"), "retry recovered");
    expect(savedPrompts).toEqual(["初始未保存文本"]);
    expect(view.state.doc.textContent).toBe("初始未保存文本");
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

  test("passes latest expected_revision when replacing references via slot edit or asset picker", async () => {
    resetConfigurationCaches();
    const refSlot = independentReferenceSlot("asset-1", "reference", makeMediaPreview());
    const addedSlot = independentReferenceSlot("asset-2", "reference", makeMediaPreview());
    let draft = makeDraft({
      revision: 7,
      expected_revision: 7,
      input_mode: "reference",
      references: [refSlot],
      reference_admission: {
        ready: true,
        kinds: {
          image: {
            accepted: true,
            used: 1,
            has_limit: false,
            limit: 0,
            role_available: true,
            default_role: "reference",
          },
        },
      },
    });
    const model = {
      id: "model",
      label: "模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [makeInputMode({ id: "reference", label: "参考", roles: { reference: ["image"] } })],
      parameters: [],
      constraints: [],
    };
    const patches: NodeConfigPatch[] = [];
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-ref", type: "video" });
        if (method === "Nodes.GetNodeDraft") return structuredClone(draft);
        if (method === "Nodes.ListProjectNodeSummaries") return [];
        if (method === "Generation.ListModels") return [model];
        if (method === "Assets.ListProjectAssets") {
          return [makeAsset({ id: "asset-2", kind: "image", name: "候选图.png" })];
        }
        if (method === "Library.ListMediaItems") return [];
        if (method === "Nodes.PlanNodeDraftEdit") {
          const req = args[1] as { operation: string };
          return structuredClone({
            ...draft,
            references: req.operation === "remove_reference" ? [] : [addedSlot],
          });
        }
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          patches.push(structuredClone(patch));
          draft = {
            ...draft,
            revision: draft.revision + 1,
            expected_revision: draft.revision + 1,
            references: patch.references ?? draft.references,
          };
          return structuredClone(draft);
        }
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const rendered = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-ref"
          projectID="project"
          anchor={{
            nodeID: "node-ref",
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
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );

    await waitFor(() => Boolean(rendered.queryTestID("reference-slot-1")), "reference slot rendered");
    await click(document.querySelector<HTMLButtonElement>('[aria-label="移除参考素材 1"]')!);
    await waitFor(() => patches.length === 1, "remove reference saved");
    expect(patches[0]).toEqual({ expected_revision: 7, references: [] });

    await click(document.querySelector<HTMLButtonElement>('[aria-label="添加参考素材"]')!);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="reference-tab-project"]')),
      "picker opened",
    );
    await click(document.querySelector<HTMLButtonElement>('[data-testid="reference-tab-project"]')!);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="reference-asset-asset-2"]')),
      "picker asset listed",
    );
    await click(
      document.querySelector<HTMLButtonElement>('[data-testid="reference-asset-asset-2"]')!,
    );
    await waitFor(() => patches.length === 2, "add asset reference saved");
    expect(patches[1]).toEqual({ expected_revision: 8, references: [addedSlot] });
  });
});
