import { describe, expect, test } from "bun:test";
import { act } from "react";
import type {
  ProviderModelView,
  ProviderSummary,
  ProvidersState,
  ReasoningEffort,
  ResolveTextModelInput,
  TextModelResolution,
  TextModelView,
  TextOverrides,
  UpdateProviderInput,
} from "@/mygo";
import { click, render, setInput, waitFor } from "./helpers/dom";
import { makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import {
  installBackend,
  unlinkedView,
  type Backend,
  type BackendOptions,
} from "./helpers/modelCatalogBackend";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";

useZhLocale();

interface LinkedViewOptions {
  vision?: boolean;
  reasoning?: boolean;
  efforts?: ReasoningEffort[];
  maxOutput?: number;
  effectiveVision?: boolean;
  effectiveReasoning?: boolean;
  sameAs?: string;
  status?: TextModelView["same_as_status"];
  overrides?: TextOverrides;
}

function linkedView(options: LinkedViewOptions = {}): TextModelView {
  const vision = options.vision ?? false;
  const reasoning = options.reasoning ?? false;
  const efforts = options.efforts ?? ["low", "high"];
  const maxOutput = options.maxOutput ?? 100;
  return {
    same_as: options.sameAs ?? "deepseek-x",
    same_as_status: options.status ?? "resolved",
    baseline: {
      vision,
      reasoning,
      supported_efforts: [...efforts],
      default_effort: "high",
      max_output_tokens: maxOutput,
    },
    ...(options.overrides ? { overrides: structuredClone(options.overrides) } : {}),
    effective: {
      vision: options.effectiveVision ?? vision,
      reasoning: options.effectiveReasoning ?? reasoning,
      available_efforts: [...efforts],
      enabled_efforts: [...efforts],
      default_effort: "high",
      max_output_tokens: maxOutput,
    },
  };
}

function textRow(
  modelID: string,
  text: TextModelView,
  extra: Partial<ProviderModelView> = {},
): ProviderModelView {
  return {
    model_id: modelID,
    display_name: modelID,
    node_kind: "text",
    source: "manual",
    enabled: true,
    configured: true,
    binding: "llm/openai_chat",
    binding_status: "resolved",
    binding_display_name: "OpenAI Chat",
    stale: false,
    can_configure: true,
    can_delete: true,
    text,
    ...extra,
  };
}

function refreshState(models: ProviderModelView[], name = "刷新供应商"): ProvidersState {
  const provider: ProviderSummary = makeProvider({
    id: "prov-refresh",
    name,
    preset_id: "",
    site_id: "",
    base_url: "https://refresh.example.com/v1",
    effective_base_url: "https://refresh.example.com/v1",
    models,
  });
  return { status: "ready", providers: [provider] };
}

function SettingsHost() {
  const { openSettings } = useSettingsModalActions();
  return (
    <button
      data-testid="open-settings"
      type="button"
      onClick={() => openSettings({ section: "providers" })}
    >
      设置
    </button>
  );
}

async function mountProviders(state: ProvidersState, options?: BackendOptions) {
  const backend = installBackend(state, options);
  const view = await render(
    <SettingsModalProvider>
      <SettingsHost />
    </SettingsModalProvider>,
  );
  await click(view.byTestID("open-settings"));
  await waitFor(
    () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
    "providers pane",
  );
  await waitFor(
    () => document.querySelector('[data-testid="provider-detail-form"]') !== null,
    "provider detail",
  );
  return { backend, view };
}

async function pushRefresh(
  backend: Backend,
  next: ProvidersState,
  revision: number,
): Promise<void> {
  backend.setState(next);
  await act(async () => {
    backend.emit("resourceChanged", {
      resource: "provider",
      id: "",
      kind: "models_dev_refreshed",
      revision,
    });
  });
}

function lastCall<Value>(backend: Backend, method: string, index = -1): Value {
  const matches = backend.calls.filter((entry) => entry.method === method);
  const target = index < 0 ? matches.at(index) : matches[index];
  if (!target) throw new Error(`missing call ${method}`);
  return target.args[0] as Value;
}

function resolveCalls(backend: Backend): ResolveTextModelInput[] {
  return backend.calls
    .filter((entry) => entry.method === "Generation.ResolveTextModel")
    .map((entry) => entry.args[0] as ResolveTextModelInput);
}

function textResolution(
  modelID: string,
  text: TextModelView,
): TextModelResolution {
  return { text, default_protocol: "llm/openai_chat", display_name: modelID };
}

async function openEditModal(
  view: Awaited<ReturnType<typeof mountProviders>>["view"],
  modelID: string,
): Promise<void> {
  await click(view.byTestID(`provider-model-menu-${modelID}`));
  await waitFor(
    () => document.querySelector(`[data-testid="provider-model-menu-content-${modelID}"]`) !== null,
    "row menu",
  );
  await click(view.byTestID(`provider-model-configure-${modelID}`));
  await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit modal");
}

describe("settings background baseline refresh", () => {
  test("clean draft replaces saved baselines and keeps dirty state clean", async () => {
    const { backend, view } = await mountProviders(
      refreshState([
        textRow("clean-writer", linkedView({ efforts: ["low", "high"], maxOutput: 100 })),
      ]),
    );
    const row = view.byTestID("provider-model-row-clean-writer");
    expect(row.textContent).not.toContain("图片输入");
    expect(row.textContent).not.toContain("思考");
    expect(view.queryTestID("provider-dirty-dot")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("providers-save-button").disabled).toBe(true);

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "clean-writer",
          linkedView({
            vision: true,
            reasoning: true,
            efforts: ["low", "high", "xhigh"],
            maxOutput: 200,
          }),
        ),
      ]),
      1,
    );
    await waitFor(
      () => view.byTestID("provider-model-row-clean-writer").textContent?.includes("思考") === true,
      "row refreshed",
    );
    const refreshedRow = view.byTestID("provider-model-row-clean-writer");
    expect(refreshedRow.textContent).toContain("图片输入");
    expect(refreshedRow.textContent).toContain("思考");
    expect(view.queryTestID("provider-dirty-dot")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("providers-save-button").disabled).toBe(true);
  });

  test("dirty draft with matching overrides adopts refreshed baseline without extra resolution", async () => {
    const { backend, view } = await mountProviders(
      refreshState([
        textRow("writer", linkedView({ efforts: ["low", "high"], maxOutput: 100 })),
        textRow("manual-writer", unlinkedView(undefined, { reasoning: true })),
      ]),
    );
    await setInput(view.byTestID("providers-name-input"), "未保存改名");
    await waitFor(() => view.queryTestID("provider-dirty-dot") !== null, "dirty dot");

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "writer",
          linkedView({
            vision: true,
            reasoning: true,
            efforts: ["low", "high", "xhigh"],
            maxOutput: 300,
          }),
        ),
        textRow("manual-writer", unlinkedView(undefined, { reasoning: true })),
      ]),
      1,
    );
    await waitFor(
      () => view.byTestID("provider-model-row-writer").textContent?.includes("思考") === true,
      "dirty draft row refreshed",
    );
    expect(view.byTestID("provider-model-row-writer").textContent).toContain("图片输入");
    expect(view.byTestID<HTMLInputElement>("providers-name-input").value).toBe("未保存改名");
    expect(view.queryTestID("provider-dirty-dot")).not.toBeNull();
    expect(view.byTestID<HTMLButtonElement>("providers-save-button").disabled).toBe(false);
    expect(resolveCalls(backend)).toHaveLength(0);

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save called",
    );
    const input = lastCall<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    expect(input.name).toBe("未保存改名");
    const savedWriter = input.models.find((model) => model.model_id === "writer");
    expect(savedWriter?.text).toEqual({ same_as: "deepseek-x" });
    const savedManual = input.models.find((model) => model.model_id === "manual-writer");
    expect(savedManual?.text).toEqual({});
  });

  test("dirty draft with unsaved overrides re-resolves through Go and preserves user overrides", async () => {
    const oldOverrideResolution = textResolution(
      "writer",
      linkedView({
        vision: true,
        efforts: ["low", "high"],
        maxOutput: 100,
        effectiveVision: false,
        overrides: { vision: false },
      }),
    );
    const refreshedResolution = textResolution(
      "writer",
      linkedView({
        vision: true,
        reasoning: true,
        efforts: ["low", "high", "xhigh"],
        maxOutput: 300,
        effectiveVision: false,
        effectiveReasoning: true,
        overrides: { vision: false },
      }),
    );
    const resolutions = [oldOverrideResolution, oldOverrideResolution, refreshedResolution];
    const resolveInputs: ResolveTextModelInput[] = [];
    const { backend, view } = await mountProviders(
      refreshState([
        textRow(
          "writer",
          linkedView({ vision: true, reasoning: false, efforts: ["low", "high"], maxOutput: 100 }),
        ),
      ]),
      {
        resolveTextModel: (input) => {
          resolveInputs.push(structuredClone(input));
          const next = resolutions.shift();
          if (!next) throw new Error("unexpected resolve request");
          return structuredClone(next);
        },
      },
    );

    await openEditModal(view, "writer");
    const visionSwitch = view.byTestID("provider-model-modal-vision");
    expect(visionSwitch.getAttribute("aria-checked")).toBe("true");
    await click(visionSwitch);
    await waitFor(
      () => view.byTestID("provider-model-modal-vision").getAttribute("aria-checked") === "false",
      "vision override applied in modal",
    );
    await waitFor(() => resolveInputs.length === 1, "override resolution");
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    await waitFor(() => resolveInputs.length === 2, "confirm resolution");
    await waitFor(() => view.queryTestID("provider-dirty-dot") !== null, "draft dirty");

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "writer",
          linkedView({
            vision: true,
            reasoning: true,
            efforts: ["low", "high", "xhigh"],
            maxOutput: 300,
          }),
        ),
      ]),
      1,
    );
    await waitFor(() => resolveInputs.length === 3, "background override resolution");
    expect(resolveInputs[2]).toEqual({
      model_id: "writer",
      provider_id: "prov-refresh",
      text: { same_as: "deepseek-x", overrides: { vision: false } },
    });
    await waitFor(
      () => view.byTestID("provider-model-row-writer").textContent?.includes("思考") === true,
      "row refreshed with resolved overrides",
    );
    expect(view.byTestID("provider-model-row-writer").textContent).not.toContain("图片输入");
    expect(view.queryTestID("provider-dirty-dot")).not.toBeNull();

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save called",
    );
    const input = lastCall<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const savedWriter = input.models.find((model) => model.model_id === "writer");
    expect(savedWriter?.text).toEqual({
      same_as: "deepseek-x",
      overrides: { vision: false },
    });
  });

  test("open edit modal syncs refreshed baseline while keeping unsaved modal overrides", async () => {
    const localOverrideResolution = textResolution(
      "modal-writer",
      linkedView({
        vision: true,
        reasoning: true,
        efforts: ["low", "high"],
        maxOutput: 100,
        effectiveVision: false,
        overrides: { vision: false },
      }),
    );
    const refreshedResolution = textResolution(
      "modal-writer",
      linkedView({
        vision: true,
        reasoning: true,
        efforts: ["low", "high", "xhigh"],
        maxOutput: 400,
        effectiveVision: false,
        effectiveReasoning: true,
        overrides: { vision: false },
      }),
    );
    const resolutions = [localOverrideResolution, refreshedResolution];
    const resolveInputs: ResolveTextModelInput[] = [];
    const { backend, view } = await mountProviders(
      refreshState([
        textRow(
          "modal-writer",
          linkedView({ vision: true, reasoning: true, efforts: ["low", "high"], maxOutput: 100 }),
        ),
      ]),
      {
        resolveTextModel: (input) => {
          resolveInputs.push(structuredClone(input));
          const next = resolutions.shift();
          if (!next) throw new Error("unexpected resolve request");
          return structuredClone(next);
        },
      },
    );

    await openEditModal(view, "modal-writer");
    const visionSwitch = view.byTestID("provider-model-modal-vision");
    expect(visionSwitch.getAttribute("aria-checked")).toBe("true");
    await click(visionSwitch);
    await waitFor(
      () => view.byTestID("provider-model-modal-vision").getAttribute("aria-checked") === "false",
      "local override applied",
    );
    await waitFor(() => resolveInputs.length === 1, "local override resolution");
    expect(view.queryTestID("provider-model-modal-effort-xhigh")).toBeNull();

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "modal-writer",
          linkedView({
            vision: true,
            reasoning: true,
            efforts: ["low", "high", "xhigh"],
            maxOutput: 400,
          }),
        ),
      ]),
      1,
    );
    await waitFor(() => resolveInputs.length === 2, "modal refresh resolution");
    expect(resolveInputs[1]).toEqual({
      model_id: "modal-writer",
      provider_id: "prov-refresh",
      text: { same_as: "deepseek-x", overrides: { vision: false } },
    });
    await waitFor(
      () => view.queryTestID("provider-model-modal-effort-xhigh") !== null,
      "modal baseline refreshed",
    );
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("false");
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  test("stale background resolution responses are dropped in favor of the latest refresh", async () => {
    const oldOverrideResolution = textResolution(
      "stale-writer",
      linkedView({
        vision: true,
        reasoning: false,
        efforts: ["low", "high"],
        maxOutput: 100,
        effectiveVision: false,
        overrides: { vision: false },
      }),
    );
    const refreshedV2 = textResolution(
      "stale-writer",
      linkedView({
        vision: true,
        reasoning: false,
        efforts: ["low", "high", "xhigh"],
        maxOutput: 200,
        effectiveVision: false,
        overrides: { vision: false },
      }),
    );
    const refreshedV3 = textResolution(
      "stale-writer",
      linkedView({
        vision: true,
        reasoning: true,
        efforts: ["low", "high", "xhigh", "max"],
        maxOutput: 400,
        effectiveVision: false,
        effectiveReasoning: true,
        overrides: { vision: false },
      }),
    );
    const immediate = [oldOverrideResolution, oldOverrideResolution];
    const deferred: Array<ReturnType<typeof Promise.withResolvers<TextModelResolution>>> = [];
    const resolveInputs: ResolveTextModelInput[] = [];
    const { backend, view } = await mountProviders(
      refreshState([
        textRow(
          "stale-writer",
          linkedView({ vision: true, reasoning: false, efforts: ["low", "high"], maxOutput: 100 }),
        ),
      ]),
      {
        resolveTextModel: (input) => {
          resolveInputs.push(structuredClone(input));
          const next = immediate.shift();
          if (next) return structuredClone(next);
          const pending = Promise.withResolvers<TextModelResolution>();
          deferred.push(pending);
          return pending.promise;
        },
      },
    );

    await openEditModal(view, "stale-writer");
    await click(view.byTestID("provider-model-modal-vision"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-vision").getAttribute("aria-checked") === "false",
      "override applied",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    await waitFor(() => resolveInputs.length === 2, "initial resolution calls");

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "stale-writer",
          linkedView({
            vision: true,
            reasoning: false,
            efforts: ["low", "high", "xhigh"],
            maxOutput: 200,
          }),
        ),
      ]),
      1,
    );
    await waitFor(() => deferred.length === 1, "first background resolution pending");

    await pushRefresh(
      backend,
      refreshState([
        textRow(
          "stale-writer",
          linkedView({
            vision: true,
            reasoning: true,
            efforts: ["low", "high", "xhigh", "max"],
            maxOutput: 400,
          }),
        ),
      ]),
      2,
    );
    await waitFor(() => deferred.length === 2, "second background resolution pending");
    expect(resolveInputs[2]).toEqual({
      model_id: "stale-writer",
      provider_id: "prov-refresh",
      text: { same_as: "deepseek-x", overrides: { vision: false } },
    });
    expect(resolveInputs[3]).toEqual(resolveInputs[2]);

    deferred[1]!.resolve(structuredClone(refreshedV3));
    await waitFor(
      () => view.byTestID("provider-model-row-stale-writer").textContent?.includes("思考") === true,
      "latest response applied",
    );
    deferred[0]!.resolve(structuredClone(refreshedV2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.byTestID("provider-model-row-stale-writer").textContent).toContain("思考");
    expect(view.byTestID("provider-model-row-stale-writer").textContent).not.toContain("图片输入");
  });

  test("background refresh during in-flight same-as reselection preserves the new reference", async () => {
    const pendingResolve = Promise.withResolvers<TextModelResolution>();
    const resolveInputs: ResolveTextModelInput[] = [];
    const { backend, view } = await mountProviders(
      refreshState([textRow("writer", linkedView({ efforts: ["low", "high"], maxOutput: 100 }))]),
      {
        resolveTextModel: (input) => {
          resolveInputs.push(structuredClone(input));
          if (resolveInputs.length === 1) return pendingResolve.promise;
          return textResolution(
            "writer",
            linkedView({
              sameAs: "qwen3",
              vision: true,
              reasoning: true,
              efforts: ["high", "max"],
              maxOutput: 200,
            }),
          );
        },
      },
    );
    await openEditModal(view, "writer");
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "deepseek-x",
    );

    await click(view.byTestID("provider-model-modal-same-as-select"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-same-as-popup") !== null,
      "same-as popup",
    );
    await waitFor(
      () => view.queryTestID("provider-model-modal-same-as-option-qwen3") !== null,
      "qwen option",
    );
    await click(view.byTestID("provider-model-modal-same-as-option-qwen3"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-same-as-popup") === null,
      "same-as popup close",
    );
    await waitFor(() => resolveInputs.length === 1, "reselect resolution");
    expect(resolveInputs[0]).toEqual({
      model_id: "writer",
      provider_id: "prov-refresh",
      text: { same_as: "qwen3" },
    });

    await pushRefresh(
      backend,
      refreshState([
        textRow("writer", linkedView({ efforts: ["low", "high", "xhigh"], maxOutput: 300 })),
      ]),
      1,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(resolveInputs).toHaveLength(1);

    pendingResolve.resolve(
      textResolution(
        "writer",
        linkedView({
          sameAs: "qwen3",
          vision: true,
          reasoning: true,
          efforts: ["high", "max"],
          maxOutput: 200,
        }),
      ),
    );
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-same-as-select").textContent?.includes("Qwen 3") ===
        true,
      "new same-as applied",
    );

    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    expect(resolveInputs).toHaveLength(2);
    expect(resolveInputs[1]).toEqual({
      model_id: "writer",
      provider_id: "prov-refresh",
      text: { same_as: "qwen3" },
    });

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save called",
    );
    const input = lastCall<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const savedWriter = input.models.find((model) => model.model_id === "writer");
    expect(savedWriter?.text).toEqual({ same_as: "qwen3" });
  });
});
