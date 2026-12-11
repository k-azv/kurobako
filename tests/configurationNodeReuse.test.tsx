import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { resetConfigurationCaches } from "@/features/configuration/ConfigurationControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ConfigurationModeRow } from "@/features/configuration/configurationPanelView";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { promptTokensPlainText } from "@/lib/promptTokens";
import type { ModelCapabilities, NodeConfigPatch, NodeConfig } from "@/mygo";
import { click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeAsset,
  makeConfig,
  makeInputMode,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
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
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({ prompt: "节点A初始" }),
      "node-b": makeConfig({ prompt: "节点B初始" }),
    };
    const saves: Array<{ nodeID: string; patch: NodeConfigPatch }> = [];

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    let listModelsCalls = 0;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(configs[String(args[0])]!);
        if (method === "Nodes.UpdateNodeConfig") {
          const nodeID = String(args[0]);
          const patch = args[1] as NodeConfigPatch;
          saves.push({ nodeID, patch });
          const next = {
            ...configs[nodeID]!,
            revision: configs[nodeID]!.revision + 1,
            expected_revision: configs[nodeID]!.revision + 1,
            ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          };
          configs[nodeID] = next;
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
    expect(
      saves.map(({ nodeID, patch }) => [nodeID, promptTokensPlainText(patch.prompt ?? [])]),
    ).toEqual([["node-a", "节点A初始!"]]);
  });

  test("retains local prompt on save failure and recovers via in-place retry", async () => {
    resetConfigurationCaches();
    const views = captureEditorViews();
    let config = makeConfig({ prompt: "初始" });
    let failNextSave = true;
    const savedPrompts: string[] = [];
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-retry", type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          if (failNextSave) {
            throw new Error("保存失败");
          }
          savedPrompts.push(promptTokensPlainText(patch.prompt ?? []));
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: patch.prompt ?? config.prompt,
          };
          return structuredClone(config);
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

    await waitFor(() => Boolean(rendered.queryTestID("retry-config-save")), "retry button shown");
    expect(view.state.doc.textContent).toBe("初始未保存文本");

    failNextSave = false;
    await click(rendered.byTestID("retry-config-save"));
    await waitFor(() => !rendered.queryTestID("retry-config-save"), "retry recovered");
    expect(savedPrompts).toEqual(["初始未保存文本"]);
    expect(view.state.doc.textContent).toBe("初始未保存文本");
  });

  test("ConfigurationModeRow renders mode tabs only when multiple modes exist", async () => {
    const readiness = {
      state: "ready" as const,
      disabled: false,
      reason: "",
      modelUnavailable: false,
      modelReason: "",
      parameterStates: {},
      moreParametersSeverity: "none" as const,
      warnings: [],
    };
    const baseModel: ModelCapabilities = {
      id: "m1",
      label: "模型",
      provider_id: "p1",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [makeInputMode({ id: "text-to-image", label: "文生图" })],
      parameters: [],
      constraints: [],
    };
    const singleModeView = await render(
      <ConfigurationModeRow
        model={baseModel}
        inputMode="text-to-image"
        hasConfig
        readOnly={false}
        readiness={readiness}
        changeInputMode={() => {}}
        quotaEntries={[{ kind: "image", used: 0, maximum: 16 }]}
      />,
    );
    expect(singleModeView.container.innerHTML).toBe("");
    await singleModeView.unmount();

    const multiModeView = await render(
      <ConfigurationModeRow
        model={{
          ...baseModel,
          modes: [...baseModel.modes, makeInputMode({ id: "reference", label: "参考生图" })],
        }}
        inputMode="text-to-image"
        hasConfig
        readOnly={false}
        readiness={readiness}
        changeInputMode={() => {}}
        quotaEntries={[{ kind: "image", used: 0, maximum: 16 }]}
      />,
    );
    expect(multiModeView.container.querySelector(".node-name-control")).toBeNull();
    expect(multiModeView.byTestID("configuration-mode-tabs").textContent).toContain("文生图");
    expect(multiModeView.byTestID("configuration-mode-tabs").textContent).toContain("参考生图");
    expect(multiModeView.byTestID("quota-chip-image").textContent).toContain("0/16");
  });

  test("passes latest expected_revision when replacing references via slot edit or asset picker", async () => {
    resetConfigurationCaches();
    const refSlot = independentReferenceSlot("asset-1", "reference", makeMediaPreview());
    const addedSlot = independentReferenceSlot("asset-2", "reference", makeMediaPreview());
    let config = makeConfig({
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
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Nodes.ListProjectNodeSummaries") return [];
        if (method === "Generation.ListModels") return [model];
        if (method === "Assets.ListProjectAssets") {
          return [makeAsset({ id: "asset-2", kind: "image", name: "候选图.png" })];
        }
        if (method === "Library.ListMediaItems") return [];
        if (method === "Nodes.PlanNodeConfigEdit") {
          const req = args[1] as { operation: string };
          return structuredClone({
            ...config,
            references: req.operation === "remove_reference" ? [] : [addedSlot],
          });
        }
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          patches.push(structuredClone(patch));
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            references: patch.references ?? config.references,
          };
          return structuredClone(config);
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

  test("guards config revision monotonically, lifts deletedSources on restored, and rejects out-of-order loadSources", async () => {
    resetConfigurationCaches();
    let listener: ((change: { resource: string; kind: string; id?: string }) => void) | undefined;
    const staleConfigGate = Promise.withResolvers<NodeConfig>();
    const slowSourceGate = Promise.withResolvers<ReturnType<typeof makeNode>>();
    let configFetches = 0;
    let srcAFetches = 0;
    let config = makeConfig({
      revision: 5,
      prompt: "最新修订提示词",
      references: [nodeReferenceSlot("src-a", "asset-a", "reference")],
    });
    const sourceNodes: Record<string, ReturnType<typeof makeNode>> = {
      "src-a": makeNode({ id: "src-a", type: "text", name: "原始文本A", text_body: "正文A" }),
      "src-b": makeNode({ id: "src-b", type: "text", name: "最新文本B", text_body: "正文B" }),
    };

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") {
          const id = String(args[0]);
          if (id === "node-mono") {
            return makeNode({
              id,
              type: "video",
              node_references: [
                { source_node_id: "src-a", source_type: "text", current_asset_id: "" },
                { source_node_id: "src-b", source_type: "text", current_asset_id: "" },
              ],
            });
          }
          if (id === "src-a") {
            srcAFetches += 1;
            if (srcAFetches === 1) return slowSourceGate.promise;
            return structuredClone(sourceNodes["src-a"]!);
          }
          return structuredClone(sourceNodes[id]!);
        }
        if (method === "Nodes.GetNodeConfig") {
          configFetches += 1;
          if (configFetches === 2) return staleConfigGate.promise;
          return structuredClone(config);
        }
        if (method === "Generation.ListModels") return [];
        throw new Error(`Unexpected call: ${method}`);
      },
      on: (name: string, cb: (change: { resource: string; kind: string; id?: string }) => void) => {
        if (name === "resourceChanged") listener = cb;
        return () => {};
      },
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-mono"
          projectID="project"
          anchor={{
            nodeID: "node-mono",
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

    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "最新修订提示词",
      "initial rev 5 loaded",
    );

    // 触发一次将返回低修订号 (rev 2) 的草稿重读，不应覆写当前 rev 5 的提示词
    await act(async () => listener?.({ resource: "node", kind: "updated", id: "node-mono" }));
    await act(async () =>
      staleConfigGate.resolve(makeConfig({ revision: 2, prompt: "过期低版本" })),
    );
    await flushMicrotasks();
    expect(view.container.querySelector(".ProseMirror")?.textContent).toBe("最新修订提示词");

    // 切换引用到 src-b，再让早先的 src-a 慢响应到达：不得覆盖 src-b
    config = makeConfig({
      revision: 6,
      prompt: "最新修订提示词",
      references: [nodeReferenceSlot("src-b", "asset-b", "reference")],
    });
    await act(async () => listener?.({ resource: "node", kind: "updated", id: "node-mono" }));
    await waitFor(() => view.container.textContent.includes("最新文本B"), "src-b displayed");
    await act(async () =>
      slowSourceGate.resolve(
        makeNode({ id: "src-a", type: "text", name: "迟到文本A", text_body: "迟到正文A" }),
      ),
    );
    await flushMicrotasks();
    expect(view.container.textContent).toContain("最新文本B");
    expect(view.container.textContent).not.toContain("迟到文本A");

    // 恢复指向 src-a，验证重命名事件实时刷新胶囊名称，再验证删除与恢复解除 deletedSources 屏蔽
    config = makeConfig({
      revision: 7,
      prompt: "最新修订提示词",
      references: [nodeReferenceSlot("src-a", "asset-a", "reference")],
    });
    await act(async () => listener?.({ resource: "node", kind: "updated", id: "node-mono" }));
    await waitFor(() => view.container.textContent.includes("原始文本A"), "src-a restored to config");

    sourceNodes["src-a"] = makeNode({
      id: "src-a",
      type: "text",
      name: "重命名文本A",
      text_body: "",
    });
    await act(async () => listener?.({ resource: "node", kind: "renamed", id: "src-a" }));
    await waitFor(() => view.container.textContent.includes("重命名文本A"), "renamed source reflected");
    expect(view.container.textContent).not.toContain("文本节点");

    await act(async () => listener?.({ resource: "node", kind: "deleted", id: "src-a" }));
    await waitFor(() => !view.container.textContent.includes("重命名文本A"), "deleted source masked");

    sourceNodes["src-a"] = makeNode({
      id: "src-a",
      type: "text",
      name: "恢复后文本A",
      text_body: "",
    });
    await act(async () => listener?.({ resource: "node", kind: "restored", id: "src-a" }));
    await waitFor(() => view.container.textContent.includes("恢复后文本A"), "restored source reloaded");
  });

  test("disables old controls during model switch, sends expected provider/model, and blocks generate on mutationError until cleared", async () => {
    resetConfigurationCaches();
    const modelSwitchGate = Promise.withResolvers<void>();
    let failParamWrite = true;
    const patches: NodeConfigPatch[] = [];

    const modelA: ModelCapabilities = {
      id: "model-a",
      label: "模型 A",
      provider_id: "prov-a",
      provider_name: "服务商 A",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [
        makeInputMode({ id: "mode-a", label: "模式 A" }),
        makeInputMode({ id: "mode-a-alt", label: "模式 A2" }),
      ],
      parameters: [
        {
          key: "duration",
          label: "时长",
          kind: "select",
          default: "5",
          options: [
            { value: "5", label: "5" },
            { value: "10", label: "10" },
          ],
          advanced: false,
          dynamic_options: false,
        },
      ],
      constraints: [],
    };
    const modelB: ModelCapabilities = {
      ...modelA,
      id: "model-b",
      label: "模型 B",
      provider_id: "prov-b",
      provider_name: "服务商 B",
      modes: [
        makeInputMode({ id: "mode-b", label: "模式 B" }),
        makeInputMode({ id: "mode-b-alt", label: "模式 B2" }),
      ],
    };

    let config = makeConfig({
      revision: 1,
      provider_id: "prov-a",
      model_id: "model-a",
      input_mode: "mode-a",
      prompt: "提示词",
      params: { duration: "5" },
    });

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-mut", type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [modelA, modelB];
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          patches.push(structuredClone(patch));
          if (patch.model_id === "model-b") {
            await modelSwitchGate.promise;
            config = {
              ...config,
              revision: config.revision + 1,
              provider_id: "prov-b",
              model_id: "model-b",
              input_mode: "mode-b",
            };
            return structuredClone(config);
          }
          if (patch.params && failParamWrite) {
            throw new Error("参数写入失败");
          }
          config = {
            ...config,
            revision: config.revision + 1,
            ...(patch.input_mode ? { input_mode: patch.input_mode } : {}),
            ...(patch.params ? { params: { ...config.params, ...patch.params } } : {}),
          };
          return structuredClone(config);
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

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-mut"
          projectID="project"
          anchor={{
            nodeID: "node-mut",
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

    const dock = () => view.byTestID("node-configuration-dock");
    const generateBtn = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    const modeBtn = () =>
      view.byTestID("configuration-mode-tabs").querySelector<HTMLButtonElement>("button")!;
    const paramTrigger = () =>
      view.container.querySelector<HTMLButtonElement>('[aria-label="时长"]')!;

    await waitFor(() => !generateBtn().disabled, "ready");

    // 模型切换在途期间禁用旧模型的输入模式和参数控件
    await click(view.byTestID("configuration-model-trigger"));
    await waitFor(
      () => Boolean(document.querySelector('[data-model-id="model-b"]')),
      "model popover",
    );
    await click(document.querySelector<HTMLElement>('[data-model-id="model-b"]')!);
    await waitFor(() => modeBtn().disabled && paramTrigger().hasAttribute("data-disabled") || paramTrigger().getAttribute("aria-disabled") === "true" || (paramTrigger() as HTMLButtonElement).disabled, "controls disabled during model switch");
    expect(modeBtn().disabled).toBe(true);

    await act(async () => modelSwitchGate.resolve());
    await waitFor(() => modeBtn().textContent === "模式 B" && !modeBtn().disabled, "model switched");

    // 切换输入模式携带 expected_provider_id / expected_model_id
    await click(modeBtn());
    await waitFor(() => patches.some((patch) => patch.input_mode === "mode-b"), "mode patch sent");
    expect(patches.find((patch) => patch.input_mode === "mode-b")).toMatchObject({
      expected_provider_id: "prov-b",
      expected_model_id: "model-b",
    });

    // 参数写入失败设置 mutationError 阻塞生成，清除/重试恢复
    await act(async () => {
      paramTrigger().click();
    });
    await waitFor(
      () =>
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].some(
          (item) => item.textContent?.includes("10"),
        ),
      "duration options",
    );
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
        item.textContent?.includes("10"),
      )!,
    );
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "mutation error shown");
    expect(patches.at(-1)).toMatchObject({
      params: { duration: "10" },
      expected_provider_id: "prov-b",
      expected_model_id: "model-b",
    });
    expect(dock().dataset.configFailed).toBe("true");
    expect(generateBtn().disabled).toBe(true);
    expect(generateBtn().dataset.generateState).toBe("invalid");

    // 点击重试恢复并解除阻塞
    failParamWrite = false;
    await click(view.byTestID("retry-mutation-error"));
    await waitFor(() => !view.queryTestID("configuration-feedback"), "mutation retry recovered");
    expect(dock().dataset.configFailed).toBe("false");
    expect(generateBtn().disabled).toBe(false);
  });

  test("changeNodeType serializes on entity queue and supports independent partial recovery retry", async () => {
    resetConfigurationCaches();
    let failConfigFetchOnce = true;
    const calls: string[] = [];
    const imageModel: ModelCapabilities = {
      id: "img-m",
      label: "图片模型",
      provider_id: "p",
      provider_name: "P",
      preset_id: "",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [makeInputMode({ id: "t2i", label: "文生图" })],
      parameters: [],
      constraints: [],
    };
    let currentType = "video";
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        calls.push(method);
        if (method === "Nodes.GetNode") return makeNode({ id: "node-type", type: currentType });
        if (method === "Nodes.GetNodeConfig") {
          if (currentType === "image" && failConfigFetchOnce) {
            failConfigFetchOnce = false;
            throw new Error("草稿读取超时");
          }
          return makeConfig({
            revision: currentType === "image" ? 2 : 1,
            provider_id: "p",
            model_id: "img-m",
            input_mode: "t2i",
            prompt: "切换后提示词",
          });
        }
        if (method === "Generation.ListModels") {
          return String(args[0]) === "image" ? [imageModel] : [];
        }
        if (method === "Nodes.ChangeNodeType") {
          currentType = String(args[1]);
          return makeNode({ id: "node-type", type: currentType });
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

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-type"
          projectID="project"
          anchor={{
            nodeID: "node-type",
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

    const typeSelect = () =>
      view.container.querySelector<HTMLButtonElement>('[aria-label="节点类型"]')!;
    await waitFor(() => !typeSelect().disabled, "type select ready");
    await click(typeSelect());
    await waitFor(
      () =>
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].some(
          (item) => item.textContent === "图片",
        ),
      "image type option",
    );
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (item) => item.textContent === "图片",
      )!,
    );

    await waitFor(() => Boolean(view.queryTestID("retry-mutation-error")), "recovery retry shown");
    // 模型目录已独立恢复，无需重复拉取模型
    expect(view.byTestID("configuration-model-trigger").textContent).toContain("选择模型");
    const callsBeforeRetry = calls.length;
    await click(view.byTestID("retry-mutation-error"));
    await waitFor(() => !view.queryTestID("configuration-feedback"), "config recovery completed");
    expect(calls.slice(callsBeforeRetry)).toEqual(["Nodes.GetNodeConfig"]);
    expect(view.byTestID("configuration-model-trigger").textContent).toContain("图片模型");
  });

  test("waits for in-flight uploads before generate and enforces reserved upload quota on rapid drops", async () => {
    resetConfigurationCaches();
    const originalFetch = globalThis.fetch;
    const uploadGate = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    let beginUploads = 0;
    const calls: string[] = [];

    let config = makeConfig({
      revision: 1,
      prompt: "带图生成",
      input_mode: "ref",
      reference_admission: {
        ready: true,
        kinds: {
          image: {
            accepted: true,
            used: 0,
            has_limit: true,
            limit: 1,
            role_available: true,
            default_role: "reference",
          },
        },
      },
    });
    const uploadedSlot = independentReferenceSlot("pending-1", "reference", makeMediaPreview());

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        calls.push(method);
        if (method === "Nodes.GetNode") return makeNode({ id: "node-up", type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
        if (method === "Assets.BeginPendingUpload") {
          beginUploads += 1;
          return makeAsset({ id: "pending-1", kind: "image", name: "a.png" });
        }
        if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:4567/upload";
        if (method === "Nodes.PlanNodeConfigEdit") {
          return structuredClone({ ...config, references: [uploadedSlot] });
        }
        if (method === "Nodes.UpdateNodeConfig") {
          config = {
            ...config,
            revision: 2,
            references: [uploadedSlot],
            reference_admission: {
              ready: true,
              kinds: {
                image: {
                  accepted: true,
                  used: 1,
                  has_limit: true,
                  limit: 1,
                  role_available: false,
                },
              },
            },
          };
          return structuredClone(config);
        }
        if (method === "Nodes.ValidateNodeConfig") return { valid: true, errors: [], warnings: [] };
        if (method === "Nodes.SubmitNodeTask") return (submitted.resolve(), {});
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    globalThis.fetch = (async () => {
      await uploadGate.promise;
      return {
        ok: true,
        json: async () => makeAsset({ id: "pending-1", kind: "image", name: "a.png" }),
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;
    registerCleanup(() => {
      globalThis.fetch = originalFetch;
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-up"
          projectID="project"
          anchor={{
            nodeID: "node-up",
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

    const generateBtn = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => !generateBtn().disabled, "ready");

    const dropZone = view.byTestID("configuration-slots");
    const makeDropEvent = (name: string) => {
      const file = new File(["bytes"], name, { type: "image/png" });
      const event = new Event("drop", { bubbles: true, cancelable: true }) as unknown as {
        dataTransfer: unknown;
      };
      event.dataTransfer = {
        files: [file],
        items: [{ kind: "file", getAsFile: () => file }],
        types: ["Files"],
      };
      return event as unknown as Event;
    };

    // 连续拖入两张图（配额上限为 1）：第二张应被预留配额拦住不启动传输；同期点击生成须等待第一张上传落盘完成后再提交
    await act(async () => {
      dropZone.dispatchEvent(makeDropEvent("first.png"));
      dropZone.dispatchEvent(makeDropEvent("second.png"));
      generateBtn().click();
    });

    expect(beginUploads).toBe(1);
    expect(view.queryTestID("configuration-notice")?.textContent).toContain(
      "该输入模式最多支持 1 个图片参考",
    );
    expect(generateBtn().disabled).toBe(true);
    expect(calls).not.toContain("Nodes.SubmitNodeTask");

    await act(async () => {
      uploadGate.resolve();
      await submitted.promise;
    });
    expect(calls.indexOf("Nodes.UpdateNodeConfig")).toBeLessThan(
      calls.indexOf("Nodes.SubmitNodeTask"),
    );
  });

  test("aborts generate and preserves error when awaited upload fails, then clears via dismiss", async () => {
    resetConfigurationCaches();
    const originalFetch = globalThis.fetch;
    const uploadGate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const config = makeConfig({
      revision: 1,
      prompt: "带图生成",
      input_mode: "ref",
      reference_admission: {
        ready: true,
        kinds: {
          image: {
            accepted: true,
            used: 0,
            has_limit: true,
            limit: 1,
            role_available: true,
            default_role: "reference",
          },
        },
      },
    });

    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        calls.push(method);
        if (method === "Nodes.GetNode") return makeNode({ id: "node-up-fail", type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
        if (method === "Assets.BeginPendingUpload") {
          return makeAsset({ id: "pending-fail", kind: "image", name: "fail.png" });
        }
        if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:4567/upload";
        if (method === "Assets.FailPendingUpload") {
          return makeAsset({ id: "pending-fail", kind: "image", name: "fail.png" });
        }
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    globalThis.fetch = (async () => {
      await uploadGate.promise;
      return {
        ok: false,
        text: async () => "upload failed",
      } as unknown as Response;
    }) as typeof fetch;
    registerCleanup(() => {
      globalThis.fetch = originalFetch;
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
      resetConfigurationCaches();
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-up-fail"
          projectID="project"
          anchor={{
            nodeID: "node-up-fail",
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

    const generateBtn = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => !generateBtn().disabled, "ready");

    const dropZone = view.byTestID("configuration-slots");
    const file = new File(["bytes"], "fail.png", { type: "image/png" });
    const event = new Event("drop", { bubbles: true, cancelable: true }) as unknown as {
      dataTransfer: unknown;
    };
    event.dataTransfer = {
      files: [file],
      items: [{ kind: "file", getAsFile: () => file }],
      types: ["Files"],
    };

    await act(async () => {
      dropZone.dispatchEvent(event as unknown as Event);
      generateBtn().click();
    });
    await act(async () => uploadGate.resolve());

    await waitFor(() => Boolean(view.queryTestID("clear-mutation-error")), "upload failure shown");
    expect(calls).not.toContain("Nodes.ValidateNodeConfig");
    expect(calls).not.toContain("Nodes.SubmitNodeTask");
    expect(generateBtn().disabled).toBe(true);

    await click(view.byTestID("clear-mutation-error"));
    await waitFor(() => !view.queryTestID("configuration-feedback"), "error cleared");
    expect(generateBtn().disabled).toBe(false);
  });
});
