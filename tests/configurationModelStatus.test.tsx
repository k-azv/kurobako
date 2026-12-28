import { describe, expect, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ConfigurationModelStatusBanner } from "@/features/configuration/configurationPanelView";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { setLocaleForTest } from "@/lib/i18n";
import type { EvaluatedParam, NodeConfig, NodeConfigPatch } from "@/mygo";
import { click, pressKey, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeEvaluatedParam,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  makeProvider,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

type MockCall = (method: string, ...args: unknown[]) => Promise<unknown>;

function installMockMygo(call: MockCall) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(name) ?? new Set<(payload: unknown) => void>();
      bucket.add(listener);
      listeners.set(name, bucket);
      return () => {
        bucket.delete(listener);
      };
    },
  };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
  return {
    emit: (name: string, payload: unknown) => {
      for (const listener of Array.from(listeners.get(name) ?? [])) listener(payload);
    },
  };
}

const anchorFor = (nodeID: string, type: "video" | "image" = "video") => ({
  nodeID,
  type,
  x: 100,
  y: 100,
  width: 240,
  height: 160,
  right: 340,
  bottom: 260,
  centerX: 220,
  centerY: 180,
});

function renderDock(nodeID: string, onUndo?: () => Promise<void>) {
  return render(
    <SettingsModalProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={anchorFor(nodeID)}
        suspended={false}
        failureTask={null}
        enqueue={(work) => work()}
        onUndo={onUndo}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </SettingsModalProvider>,
  );
}

const durationParam = (value: string): EvaluatedParam =>
  makeEvaluatedParam({
    key: "duration",
    kind: "select",
    placement: "popover",
    group: "output_spec",
    effective_value: value,
    default_value: value,
    options: [
      { value: "5", disabled: false },
      { value: "6", disabled: false },
      { value: "10", disabled: false },
      { value: "15", disabled: false },
    ],
  });

const resolutionParam = (value: string): EvaluatedParam =>
  makeEvaluatedParam({
    key: "resolution",
    kind: "select",
    placement: "popover",
    group: "output_spec",
    effective_value: value,
    default_value: value,
    options: [
      { value: "768P", disabled: false },
      { value: "1080P", disabled: false },
    ],
  });

const videoModes = () => [
  makeInputMode({ id: "first-frame", roles: { first_frame: ["image"], reference: ["text"] } }),
];

function settingsHandlers(method: string): Promise<unknown> | undefined {
  if (method === "Generation.GetProvidersState")
    return Promise.resolve({ status: "ready", providers: [] });
  if (method === "Generation.GetRegistryCatalog") {
    return Promise.resolve({
      presets: [],
      builtin_media_models: [],
      media_protocols: [],
      llm_protocols: [],
    });
  }
  if (method === "App.GetLocaleSettings") {
    return Promise.resolve({
      chosen_locale: "zh-Hans",
      effective_locale: "zh-Hans",
      supported_locales: [{ tag: "zh-Hans", autonym: "简体中文" }],
    });
  }
  if (method === "Generation.GetProjectTasksSnapshot") {
    return Promise.resolve({ list_tasks: [], node_latest_tasks: [] });
  }
  return undefined;
}

describe("generation panel model status banner", () => {
  test("disabled model enables in place via EnableProviderModel without losing prompt, params or references", async () => {
    const nodeID = "node-disabled";
    const enabledGate = Promise.withResolvers<void>();
    const enableCalls: unknown[][] = [];
    let configFetches = 0;
    let modelFetches = 0;
    let enabled = false;
    const reference = independentReferenceSlot(
      "asset-ref",
      "reference",
      makeMediaPreview({ name: "参考图.png" }),
    );
    const baseEvaluated = (modelStatus: string, canSubmit: boolean) =>
      makeEvaluatedConfig({
        model_status: modelStatus,
        provider_name: "供应商 X",
        model_display_name: "禁用模型",
        active_mode: "first-frame",
        modes: videoModes(),
        parameters: [resolutionParam("1080P"), durationParam("10")],
        summary_items: [
          { param_key: "resolution", value: "1080P", locked: false },
          { param_key: "duration", value: "10", locked: false },
        ],
        can_submit: canSubmit,
        submit_errors: canSubmit
          ? []
          : [{ severity: "error", code: "model_disabled", field: "model_id" }],
      });
    let config: NodeConfig = makeConfig({
      revision: 1,
      provider_id: "provider-x",
      provider_name: "供应商 X",
      model_id: "disabled-model",
      input_mode: "first-frame",
      prompt: "保留提示词",
      params: { resolution: "1080P", duration: "10" },
      references: [reference],
      evaluated: baseEvaluated("disabled", false),
    });
    const model = makeModelSummary({
      provider_id: "provider-x",
      provider_name: "供应商 X",
      model_id: "disabled-model",
      display_name: "禁用模型",
      node_kind: "video",
    });
    installMockMygo(async (method, ...args) => {
      const settings = settingsHandlers(method);
      if (settings) return settings;
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") {
        configFetches += 1;
        return structuredClone(config);
      }
      if (method === "Generation.ListModels") {
        modelFetches += 1;
        return enabled ? [model] : [];
      }
      if (method === "Generation.EnableProviderModel") {
        enableCalls.push(args);
        await enabledGate.promise;
        enabled = true;
        config = {
          ...config,
          expected_revision: config.revision,
          evaluated: baseEvaluated("available", true),
        };
        return makeProvider({ id: "provider-x", name: "供应商 X" });
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID);
    const banner = () => view.queryTestID("configuration-model-status-banner");
    await waitFor(() => Boolean(banner()), "disabled banner");
    expect(banner()!.textContent).toContain("当前模型已禁用");
    expect(banner()!.dataset.modelStatus).toBe("disabled");
    expect(view.byTestID("configuration-model-trigger").dataset.modelStatus).toBe("disabled");
    expect(view.byTestID("configuration-model-trigger").className).toContain(
      "border-status-warning-border",
    );
    const generateButton = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    expect(generateButton().disabled).toBe(true);
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "保留提示词",
      "initial prompt",
    );
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("1080P");
    expect(view.container.querySelector('[data-slot-asset="asset-ref"]')).not.toBeNull();

    const enableButton = view.byTestID<HTMLButtonElement>("configuration-enable-model");
    expect(enableButton.textContent).toContain("启用");
    await click(enableButton);
    await waitFor(() => enableCalls.length === 1, "enable called");
    expect(enableCalls[0]).toEqual(["provider-x", "disabled-model"]);
    expect(view.byTestID<HTMLButtonElement>("configuration-enable-model").disabled).toBe(true);
    expect(view.byTestID("configuration-enable-model").querySelector(".spin")).not.toBeNull();

    await act(async () => enabledGate.resolve());
    await waitFor(() => !banner(), "banner removed after enable");
    await waitFor(() => !generateButton().disabled, "generate enabled");
    expect(modelFetches).toBeGreaterThanOrEqual(2);
    expect(configFetches).toBeGreaterThanOrEqual(2);
    expect(view.byTestID("configuration-model-trigger").textContent).toContain("禁用模型");
    expect(view.container.querySelector(".ProseMirror")?.textContent).toBe("保留提示词");
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("1080P");
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("10 秒");
    expect(view.container.querySelector('[data-slot-asset="asset-ref"]')).not.toBeNull();
  });

  test("unavailable model reselects through model picker and keeps config when models exist", async () => {
    const nodeID = "node-unavailable";
    const config = makeConfig({
      revision: 1,
      provider_id: "provider-x",
      provider_name: "供应商 X",
      model_id: "removed-model",
      input_mode: "first-frame",
      prompt: "保留提示词",
      params: { duration: "10" },
      references: [
        independentReferenceSlot(
          "asset-ref",
          "reference",
          makeMediaPreview({ name: "参考图.png" }),
        ),
      ],
      evaluated: makeEvaluatedConfig({
        model_status: "unavailable",
        provider_name: "供应商 X",
        model_display_name: "已移除模型",
        modes: [],
        parameters: [],
        can_submit: false,
        submit_errors: [{ severity: "error", code: "model_unavailable", field: "model_id" }],
      }),
    });
    installMockMygo(async (method, ...args) => {
      const settings = settingsHandlers(method);
      if (settings) return settings;
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") {
        return [
          makeModelSummary({
            provider_id: "provider-x",
            provider_name: "供应商 X",
            model_id: "available-model",
            display_name: "可用模型",
            node_kind: "video",
          }),
        ];
      }
      throw new Error(`Unexpected call: ${method} ${String(args[0] ?? "")}`);
    });

    const view = await renderDock(nodeID);
    const banner = () => view.queryTestID("configuration-model-status-banner");
    await waitFor(() => Boolean(banner()), "unavailable banner");
    expect(banner()!.textContent).toContain("当前模型不可用，请重新选择模型");
    expect(banner()!.dataset.modelStatus).toBe("unavailable");
    expect(view.byTestID("configuration-model-trigger").dataset.modelStatus).toBe("unavailable");
    expect(view.byTestID<HTMLButtonElement>("configuration-generate").disabled).toBe(true);
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "保留提示词",
      "prompt kept",
    );
    expect(view.container.querySelector('[data-slot-asset="asset-ref"]')).not.toBeNull();
    const reselect = view.byTestID<HTMLButtonElement>("configuration-reselect-model");
    expect(reselect.textContent).toContain("选择模型");
    await click(reselect);
    await waitFor(() => Boolean(view.queryTestID("configuration-model-popover")), "model popover");
    expect(view.container.querySelector(".ProseMirror")?.textContent).toBe("保留提示词");
  });

  test("unavailable model with no enabled models opens provider settings", async () => {
    const nodeID = "node-unavailable-empty";
    const config = makeConfig({
      revision: 1,
      provider_id: "provider-x",
      provider_name: "供应商 X",
      model_id: "removed-model",
      input_mode: "first-frame",
      prompt: "保留提示词",
      evaluated: makeEvaluatedConfig({
        model_status: "unavailable",
        provider_name: "供应商 X",
        model_display_name: "已移除模型",
        modes: [],
        parameters: [],
        can_submit: false,
        submit_errors: [{ severity: "error", code: "provider_unavailable", field: "provider_id" }],
      }),
    });
    installMockMygo(async (method) => {
      const settings = settingsHandlers(method);
      if (settings) return settings;
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      throw new Error(`Unexpected call: ${method}`);
    });
    const view = await renderDock(nodeID);
    await waitFor(
      () => Boolean(view.queryTestID("configuration-reselect-model")),
      "reselect action",
    );
    await click(view.byTestID("configuration-reselect-model"));
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="settings-modal"]')),
      "settings modal",
    );
    expect(
      document
        .querySelector('[data-testid="settings-nav-providers"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
  });

  test("protected mode keeps prompt and references and opens provider settings", async () => {
    const nodeID = "node-protected";
    const config = makeConfig({
      revision: 1,
      provider_id: "provider-x",
      provider_name: "供应商 X",
      model_id: "protected-model",
      input_mode: "first-frame",
      prompt: "保留提示词",
      params: { duration: "10" },
      references: [
        independentReferenceSlot(
          "asset-ref",
          "reference",
          makeMediaPreview({ name: "参考图.png" }),
        ),
      ],
      evaluated: makeEvaluatedConfig({
        protected_mode: true,
        model_status: "unavailable",
        provider_name: "供应商 X",
        model_display_name: "保护模型",
        modes: [],
        parameters: [],
        can_submit: false,
        submit_errors: [
          { severity: "error", code: "provider_store_protected", field: "provider_id" },
        ],
      }),
    });
    installMockMygo(async (method) => {
      const settings = settingsHandlers(method);
      if (settings) return settings;
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      throw new Error(`Unexpected call: ${method}`);
    });
    const view = await renderDock(nodeID);
    await waitFor(
      () => Boolean(view.queryTestID("configuration-model-status-banner")),
      "protected banner",
    );
    const banner = view.byTestID("configuration-model-status-banner");
    expect(banner.textContent).toContain("供应商配置处于只读保护模式，原有配置与历史版本均已保留");
    expect(banner.dataset.modelStatus).toBe("protected");
    expect(view.byTestID<HTMLButtonElement>("configuration-generate").disabled).toBe(true);
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "保留提示词",
      "prompt kept under protected mode",
    );
    expect(view.container.querySelector('[data-slot-asset="asset-ref"]')).not.toBeNull();
    const action = view.byTestID<HTMLButtonElement>("configuration-open-providers-protected");
    expect(action.textContent).toContain("前往设置 → 供应商");
    await click(action);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="settings-modal"]')),
      "settings modal",
    );
    expect(
      document
        .querySelector('[data-testid="settings-nav-providers"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
  });

  test("bilingual notices and actions render for all model status variants", async () => {
    await act(async () => {
      setLocaleForTest("en");
    });
    let enabledClicks = 0;
    let reselectClicks = 0;
    let providerClicks = 0;
    const disabled = await render(
      <ConfigurationModelStatusBanner
        evaluated={makeEvaluatedConfig({ model_status: "disabled", can_submit: false })}
        hasSelectedModel
        enablingModel={false}
        onOpenProviders={() => {
          providerClicks += 1;
        }}
        onReselectModel={() => {
          reselectClicks += 1;
        }}
        onEnableModel={() => {
          enabledClicks += 1;
        }}
      />,
    );
    expect(disabled.byTestID("configuration-model-status-banner").textContent).toContain(
      "The current model is disabled",
    );
    await click(disabled.byTestID("configuration-enable-model"));
    expect(enabledClicks).toBe(1);
    await disabled.unmount();

    const unavailable = await render(
      <ConfigurationModelStatusBanner
        evaluated={makeEvaluatedConfig({ model_status: "unavailable", can_submit: false })}
        hasSelectedModel
        enablingModel={false}
        onOpenProviders={() => {
          providerClicks += 1;
        }}
        onReselectModel={() => {
          reselectClicks += 1;
        }}
        onEnableModel={() => {
          enabledClicks += 1;
        }}
      />,
    );
    expect(unavailable.byTestID("configuration-model-status-banner").textContent).toContain(
      "The current model is no longer available",
    );
    expect(unavailable.byTestID("configuration-reselect-model").textContent).toContain(
      "Choose model",
    );
    await click(unavailable.byTestID("configuration-reselect-model"));
    expect(reselectClicks).toBe(1);
    await unavailable.unmount();

    const protectedView = await render(
      <ConfigurationModelStatusBanner
        evaluated={makeEvaluatedConfig({
          protected_mode: true,
          model_status: "unavailable",
          can_submit: false,
        })}
        hasSelectedModel
        enablingModel={false}
        onOpenProviders={() => {
          providerClicks += 1;
        }}
        onReselectModel={() => {
          reselectClicks += 1;
        }}
        onEnableModel={() => {
          enabledClicks += 1;
        }}
      />,
    );
    expect(protectedView.byTestID("configuration-model-status-banner").textContent).toContain(
      "Provider configuration is in read-only protected mode. Your config and versions are preserved.",
    );
    expect(protectedView.byTestID("configuration-open-providers-protected").textContent).toContain(
      "Settings → Providers",
    );
    await click(protectedView.byTestID("configuration-open-providers-protected"));
    expect(providerClicks).toBe(1);
    await protectedView.unmount();
  });

  test("switching model sends switch patch and Ctrl+Z restores original model and params", async () => {
    const nodeID = "node-switch-undo";
    const nodeKind = "video";
    let config: NodeConfig = makeConfig({
      revision: 1,
      provider_id: "provider-a",
      provider_name: "供应商 A",
      model_id: "model-a",
      input_mode: "first-frame",
      prompt: "保留提示词",
      params: { resolution: "1080P", duration: "15" },
      evaluated: makeEvaluatedConfig({
        provider_name: "供应商 A",
        model_display_name: "模型 A",
        active_mode: "first-frame",
        modes: videoModes(),
        parameters: [resolutionParam("1080P"), durationParam("15")],
        summary_items: [
          { param_key: "resolution", value: "1080P", locked: false },
          { param_key: "duration", value: "15", locked: false },
        ],
        can_submit: true,
      }),
    });
    const beforeConfig = structuredClone(config);
    const patches: NodeConfigPatch[] = [];
    let undoState = false;
    let undoCalls = 0;
    const mockCall: MockCall = async (method, ...args) => {
      const settings = settingsHandlers(method);
      if (settings) return settings;
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: nodeKind });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") {
        return [
          makeModelSummary({
            provider_id: "provider-a",
            provider_name: "供应商 A",
            model_id: "model-a",
            display_name: "模型 A",
            node_kind: nodeKind,
          }),
          makeModelSummary({
            provider_id: "provider-a",
            provider_name: "供应商 A",
            model_id: "model-b",
            display_name: "模型 B",
            node_kind: nodeKind,
          }),
        ];
      }
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        patches.push(structuredClone(patch));
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          model_id: "model-b",
          params: { resolution: "768P", duration: "6" },
          evaluated: makeEvaluatedConfig({
            provider_name: "供应商 A",
            model_display_name: "模型 B",
            active_mode: "first-frame",
            modes: videoModes(),
            parameters: [resolutionParam("768P"), durationParam("6")],
            summary_items: [
              { param_key: "resolution", value: "768P", locked: false },
              { param_key: "duration", value: "6", locked: false },
            ],
            can_submit: true,
          }),
        };
        return structuredClone(config);
      }
      if (method === "Undo.Undo") {
        undoCalls += 1;
        undoState = true;
        config = {
          ...structuredClone(beforeConfig),
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          evaluated: structuredClone(beforeConfig.evaluated),
        };
        return {
          applied: true,
          kind: "edit_config",
          target_node_id: nodeID,
          opens_config: true,
          state: { project_id: "project", can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
        };
      }
      throw new Error(`Unexpected call: ${method}`);
    };
    const bus = installMockMygo(mockCall);

    const view = await renderDock(nodeID, async () => {
      await mockCall("Undo.Undo", "project");
      bus.emit("resourceChanged", { resource: "node", kind: "updated", id: nodeID });
    });
    await waitFor(
      () => view.byTestID("configuration-model-trigger").textContent?.includes("模型 A") ?? false,
      "initial model A",
    );
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("1080P");
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("15 秒");

    await click(view.byTestID("configuration-model-trigger"));
    await waitFor(
      () => Boolean(document.querySelector('[data-model-id="model-b"]')),
      "model popover",
    );
    await click(document.querySelector<HTMLElement>('[data-model-id="model-b"]')!);
    await waitFor(() => patches.length === 1, "switch patch sent");
    expect(patches[0]).toMatchObject({ provider_id: "provider-a", model_id: "model-b" });
    expect(Object.keys(patches[0] ?? {}).sort()).toEqual(["model_id", "provider_id"]);
    await waitFor(
      () => view.byTestID("configuration-model-trigger").textContent?.includes("模型 B") ?? false,
      "switched to model B",
    );
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("768P");
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("6 秒");

    const dock = view.byTestID("node-configuration-dock");
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => undoCalls === 1 && undoState, "undo called");
    await waitFor(
      () => view.byTestID("configuration-model-trigger").textContent?.includes("模型 A") ?? false,
      "restored model A",
    );
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("1080P");
    expect(view.byTestID("configuration-parameters-trigger").textContent).toContain("15 秒");
    await waitFor(
      () => view.container.querySelector(".ProseMirror")?.textContent === "保留提示词",
      "prompt restored/preserved",
    );
  });
});
