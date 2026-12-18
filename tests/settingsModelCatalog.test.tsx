import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type {
  CreateProviderInput,
  ProviderModelInput,
  ProviderModelView,
  ProviderSummary,
  ProvidersState,
  RegistryCatalog,
  TextOverrides,
  UpdateProviderInput,
} from "@/mygo";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import { makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";

useZhLocale();

const catalog: RegistryCatalog = {
  presets: [
    {
      id: "minimax",
      name: "MiniMax",
      default_site_id: "cn",
      sites: [{ id: "cn", base_url: "https://api.minimaxi.com" }],
      default_base_url: "",
      supports_discovery: false,
      supported_node_kinds: ["video", "image", "audio", "text"],
      builtin_models: [
        {
          model_id: "MiniMax-H3",
          display_name: "MiniMax-H3",
          node_kind: "video",
          binding: "model/minimax/MiniMax-H3",
          binding_display_name: "MiniMax Video V2",
          can_configure: false,
        },
        {
          model_id: "MiniMax-H3-Image",
          display_name: "MiniMax-H3-Image",
          node_kind: "image",
          binding: "model/minimax/MiniMax-H3-Image",
          binding_display_name: "MiniMax Image H3",
          can_configure: false,
        },
        {
          model_id: "speech-2.8-hd",
          display_name: "speech-2.8-hd",
          node_kind: "audio",
          binding: "protocol/minimax/tts",
          binding_display_name: "MiniMax TTS",
          can_configure: false,
        },
        {
          model_id: "MiniMax-M3",
          display_name: "MiniMax-M3",
          node_kind: "text",
          binding: "llm/openai_chat",
          binding_display_name: "OpenAI Chat",
          can_configure: true,
          text_capabilities: {
            vision: true,
            reasoning: true,
            max_output_tokens: 65536,
            available_efforts: ["off", "low", "high", "max"],
            enabled_efforts: ["off", "low", "high", "max"],
            default_effort: "high",
          },
        },
      ],
    },
  ],
  builtin_media_models: [
    {
      binding: "model/minimax/MiniMax-H3",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3",
      display_name: "MiniMax-H3",
      node_kind: "video",
      protocol_binding: "protocol/minimax/video-v2",
      protocol_name: "MiniMax Video V2",
    },
    {
      binding: "model/minimax/MiniMax-H3-Max",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3-Max",
      display_name: "MiniMax-H3-Max",
      node_kind: "video",
      protocol_binding: "protocol/minimax/video-v2",
      protocol_name: "MiniMax Video V2",
    },
    {
      binding: "model/minimax/MiniMax-H3-Image",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3-Image",
      display_name: "MiniMax-H3-Image",
      node_kind: "image",
      protocol_binding: "protocol/minimax/image",
      protocol_name: "MiniMax Image H3",
    },
    {
      binding: "protocol/minimax/tts",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "speech-2.8-hd",
      display_name: "speech-2.8-hd",
      node_kind: "audio",
      protocol_binding: "protocol/minimax/tts",
      protocol_name: "MiniMax TTS",
    },
  ],
  media_protocols: [
    {
      binding: "protocol/minimax/video-v2",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "video-v2",
      display_name: "MiniMax Video V2",
      node_kind: "video",
      endpoint_path: "/v2/video_generation",
      example_models: ["MiniMax-H3", "MiniMax-H3-Max"],
    },
    {
      binding: "protocol/minimax/video-v1",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "video-v1",
      display_name: "MiniMax Video V1",
      node_kind: "video",
      endpoint_path: "/v1/video_generation",
      example_models: ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02"],
    },
    {
      binding: "protocol/minimax/image",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "image",
      display_name: "MiniMax Image H3",
      node_kind: "image",
      endpoint_path: "/v1/images/generations",
      example_models: ["MiniMax-H3-Image"],
    },
    {
      binding: "protocol/minimax/tts",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "tts",
      display_name: "MiniMax TTS",
      node_kind: "audio",
      endpoint_path: "/v1/t2a_v2",
      example_models: ["speech-2.8-hd", "speech-2.8-turbo"],
    },
  ],
  llm_protocols: [
    { binding: "llm/openai_chat", display_name: "OpenAI Chat" },
    { binding: "llm/openai_responses", display_name: "OpenAI Responses" },
    { binding: "llm/anthropic_messages", display_name: "Anthropic Messages" },
    { binding: "llm/google_gemini", display_name: "Google Gemini" },
  ],
};

function bindingDisplayName(binding: string): string {
  return (
    catalog.builtin_media_models.find((item) => item.binding === binding)?.display_name ??
    catalog.media_protocols.find((item) => item.binding === binding)?.display_name ??
    catalog.llm_protocols.find((item) => item.binding === binding)?.display_name ??
    binding
  );
}

function bindingResolved(binding: string): boolean {
  return (
    catalog.builtin_media_models.some((item) => item.binding === binding) ||
    catalog.media_protocols.some((item) => item.binding === binding) ||
    catalog.llm_protocols.some((item) => item.binding === binding)
  );
}

const builtinOption = (
  modelID: string,
  overrides: Partial<ProviderModelView> = {},
): ProviderModelView => {
  const builtin = catalog.presets[0]!.builtin_models.find((item) => item.model_id === modelID)!;
  return {
    model_id: builtin.model_id,
    display_name: builtin.display_name,
    node_kind: builtin.node_kind,
    source: "builtin",
    enabled: false,
    binding: builtin.binding,
    binding_status: "resolved",
    binding_display_name: builtin.binding_display_name,
    stale: false,
    can_configure: builtin.can_configure,
    can_delete: false,
    ...(builtin.text_capabilities ? { text_capabilities: builtin.text_capabilities } : {}),
    ...overrides,
  };
};

function viewFromInput(input: ProviderModelInput): ProviderModelView {
  const resolved = bindingResolved(input.binding ?? "");
  const catalogText = catalog.presets
    .flatMap((preset) => preset.builtin_models)
    .find((model) => model.model_id === input.model_id)?.text_capabilities;
  const enabledEfforts = input.text_overrides?.reasoning_efforts ?? catalogText?.enabled_efforts;
  const capabilities =
    input.node_kind === "text"
      ? {
          vision: input.text_overrides?.vision ?? catalogText?.vision ?? false,
          reasoning: input.text_overrides?.reasoning ?? catalogText?.reasoning ?? false,
          max_output_tokens:
            input.text_overrides?.max_output_tokens ?? catalogText?.max_output_tokens ?? 0,
          ...(catalogText?.available_efforts
            ? { available_efforts: catalogText.available_efforts }
            : {}),
          ...(enabledEfforts ? { enabled_efforts: enabledEfforts } : {}),
          ...(catalogText?.default_effort ? { default_effort: catalogText.default_effort } : {}),
          ...(input.text_overrides ? { overrides: input.text_overrides } : {}),
        }
      : undefined;
  return {
    model_id: input.model_id,
    display_name: input.alias || input.model_id,
    ...(input.alias ? { alias: input.alias } : {}),
    node_kind: input.node_kind,
    source: input.source,
    enabled: input.enabled,
    binding: input.binding ?? "",
    binding_status: resolved ? "resolved" : "unavailable",
    binding_display_name: bindingDisplayName(input.binding ?? ""),
    stale: false,
    can_configure: input.node_kind === "text" || input.source !== "builtin" || !resolved,
    can_delete: input.source !== "builtin",
    ...(capabilities ? { text_capabilities: capabilities } : {}),
  };
}

function applyProviderInput(
  existing: ProviderSummary | undefined,
  input: CreateProviderInput | UpdateProviderInput,
  id: string,
): ProviderSummary {
  const presetID = "preset_id" in input ? input.preset_id : (existing?.preset_id ?? "");
  const siteID = input.site_id;
  const baseURL = input.base_url;
  const hasAPIKey =
    "api_key" in input && typeof input.api_key === "string" ? input.api_key.trim() !== "" : true;
  const savedModels: ProviderModelView[] = [];
  const seen = new Set<string>();
  for (const model of input.models) {
    if (presetID && catalog.presets.find((preset) => preset.id === presetID)?.builtin_models.some((builtin) => builtin.model_id === model.model_id)) {
      const builtin = builtinOption(model.model_id);
      if (!seen.has(model.model_id)) {
        savedModels.push(builtin);
        seen.add(model.model_id);
      }
    }
  }
  for (const model of input.models) {
    if (seen.has(model.model_id)) continue;
    if (!model.enabled && model.source === "remote") continue;
    const view = viewFromInput(model);
    const index = savedModels.findIndex((item) => item.model_id === model.model_id);
    if (index >= 0) savedModels[index] = view;
    else savedModels.push(view);
  }
  return makeProvider({
    id,
    name: input.name,
    preset_id: presetID,
    site_id: siteID,
    base_url: baseURL,
    effective_base_url: baseURL || "https://api.minimaxi.com",
    has_api_key: hasAPIKey,
    api_key_masked: hasAPIKey ? "sk-m********0001" : "",
    active_task_count: existing?.active_task_count ?? 0,
    supports_discovery: false,
    models: savedModels,
  });
}

interface Backend {
  state: ProvidersState;
  calls: Array<{ method: string; args: unknown[] }>;
}

function installBackend(initial: ProvidersState): Backend {
  const state = structuredClone(initial);
  const calls: Backend["calls"] = [];
  const call = async (method: string, ...args: unknown[]): Promise<unknown> => {
    calls.push({ method, args });
    switch (method) {
      case "App.GetLocaleSettings":
        return {
          chosen_locale: "zh-Hans",
          effective_locale: "zh-Hans",
          supported_locales: [{ tag: "zh-Hans", autonym: "简体中文" }],
        };
      case "Generation.GetRegistryCatalog":
        return structuredClone(catalog);
      case "Generation.GetProvidersState":
        return structuredClone(state);
      case "Generation.CreateProvider": {
        const input = args[0] as CreateProviderInput;
        const saved = applyProviderInput(undefined, input, `prov-created-${calls.length}`);
        state.providers = [...state.providers, saved];
        return structuredClone(saved);
      }
      case "Generation.UpdateProvider": {
        const input = args[0] as UpdateProviderInput;
        const existing = state.providers.find((provider) => provider.id === input.id);
        if (!existing) throw new Error("provider_not_found");
        const saved = applyProviderInput(existing, input, input.id);
        state.providers = state.providers.map((provider) =>
          provider.id === input.id ? saved : provider,
        );
        return structuredClone(saved);
      }
      default:
        throw new Error(`unexpected call ${method}`);
    }
  };
  const mygo = {
    call,
    on: () => () => {},
  };
  Object.assign(globalThis, { mygo });
  registerCleanup(() => {
    if ((globalThis as { mygo?: unknown }).mygo === mygo) {
      Reflect.deleteProperty(globalThis, "mygo");
    }
  });
  return { state, calls };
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

async function mountHost() {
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
  return view;
}

async function openAddModal(view: Awaited<ReturnType<typeof mountHost>>) {
  await click(view.byTestID("providers-add-model-button"));
  await waitFor(() => view.queryTestID("provider-model-modal") !== null, "model modal");
}

async function addPresetDraftProvider(view: Awaited<ReturnType<typeof mountHost>>) {
  await click(view.byTestID("providers-add-button"));
  await waitFor(() => view.queryTestID("providers-picker") !== null, "picker");
  await click(view.byTestID("providers-picker-preset-minimax"));
  await waitFor(() => view.queryTestID("provider-detail-form") !== null, "preset draft");
}

async function openRowMenu(view: Awaited<ReturnType<typeof mountHost>>, modelID: string) {
  await click(view.byTestID(`provider-model-menu-${modelID}`));
  await waitFor(
    () => document.querySelector(`[data-testid="provider-model-menu-content-${modelID}"]`) !== null,
    "row menu",
  );
}

function callArg<Value>(backend: Backend, method: string, index = -1): Value {
  const matches = backend.calls.filter((entry) => entry.method === method);
  const target = index < 0 ? matches.at(index) : matches[index];
  if (!target) throw new Error(`missing call ${method}`);
  return target.args[0] as Value;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("settings model catalog", () => {
  test("zero-checked preset draft browses all modalities, fixed filter order and saves enabled builtin", async () => {
    const backend = installBackend({ status: "ready", providers: [] });
    const view = await mountHost();
    await addPresetDraftProvider(view);

    for (const modelID of ["MiniMax-H3", "MiniMax-H3-Image", "speech-2.8-hd", "MiniMax-M3"]) {
      expect(view.queryTestID(`provider-model-row-${modelID}`)).not.toBeNull();
      expect(
        view
          .byTestID(`provider-model-switch-${modelID}`)
          .getAttribute("aria-checked"),
      ).toBe("false");
    }
    expect(view.byTestID("provider-enabled-model-count").textContent).toBe("0 已启用");
    const filters = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="provider-model-filter-"]'),
    );
    expect(filters.map((filter) => filter.textContent)).toEqual([
      "全部",
      "视频",
      "图片",
      "音频",
      "文本",
    ]);
    const section = view.byTestID("provider-models-section");
    expect(section.textContent).not.toContain("内置");
    expect(section.textContent).not.toContain("远端");
    expect(section.textContent).not.toContain("手填");

    await click(view.byTestID("provider-model-filter-video"));
    expect(view.queryTestID("provider-model-row-MiniMax-H3")).not.toBeNull();
    expect(view.queryTestID("provider-model-row-MiniMax-H3-Image")).toBeNull();
    expect(view.queryTestID("provider-model-row-MiniMax-M3")).toBeNull();
    expect(view.queryTestID("provider-model-menu-MiniMax-H3")).toBeNull();

    await click(view.byTestID("provider-model-filter-text"));
    const textRow = view.byTestID("provider-model-row-MiniMax-M3");
    expect(textRow.textContent).toContain("OpenAI Chat");
    expect(textRow.textContent).toContain("图片输入");
    expect(textRow.textContent).toContain("思考");
    expect(view.queryTestID("provider-model-menu-MiniMax-M3")).not.toBeNull();

    await click(view.byTestID("provider-model-filter-all"));
    await click(view.byTestID("provider-model-switch-MiniMax-H3"));
    await waitFor(
      () => view.byTestID("provider-enabled-model-count").textContent === "1 已启用",
      "enabled count",
    );
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.CreateProvider"),
      "create called",
    );
    const input = callArg<CreateProviderInput>(backend, "Generation.CreateProvider");
    expect(input.preset_id).toBe("minimax");
    expect(input.models).toHaveLength(1);
    expect(input.models[0]).toMatchObject({
      model_id: "MiniMax-H3",
      node_kind: "video",
      source: "builtin",
      enabled: true,
    });
  });

  test("rows show unified binding subline, capability and unavailable badges, and overflow actions", async () => {
    const provider = makeProvider({
      id: "prov-rows",
      name: "模型行",
      preset_id: "minimax",
      site_id: "cn",
      effective_base_url: "https://api.minimaxi.com",
      models: [
        {
          model_id: "MiniMax-H3",
          display_name: "MiniMax-H3",
          node_kind: "video",
          source: "builtin",
          enabled: true,
          binding: "protocol/minimax/video-v2",
          binding_status: "resolved",
          binding_display_name: "MiniMax Video V2",
          stale: false,
          can_configure: false,
          can_delete: false,
        },
        {
          model_id: "relay-image",
          display_name: "中转图",
          alias: "中转图",
          node_kind: "image",
          source: "manual",
          enabled: true,
          binding: "model/minimax/MiniMax-H3-Image",
          binding_status: "resolved",
          binding_display_name: "MiniMax-H3-Image",
          stale: false,
          can_configure: true,
          can_delete: true,
        },
        {
          model_id: "writer",
          display_name: "主力编剧",
          alias: "主力编剧",
          node_kind: "text",
          source: "manual",
          enabled: true,
          binding: "llm/openai_chat",
          binding_status: "resolved",
          binding_display_name: "OpenAI Chat",
          stale: false,
          can_configure: true,
          can_delete: true,
          text_capabilities: { vision: true, reasoning: true, max_output_tokens: 0 },
        },
        {
          model_id: "bad-audio",
          display_name: "坏音频",
          node_kind: "audio",
          source: "manual",
          enabled: true,
          binding: "model/ghost/bad-audio",
          binding_status: "unavailable",
          binding_display_name: "model/ghost/bad-audio",
          stale: false,
          can_configure: true,
          can_delete: true,
        },
      ],
    });
    installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    const section = view.byTestID("provider-models-section");
    expect(section.textContent).not.toContain("内置");
    expect(section.textContent).not.toContain("远端");
    expect(section.textContent).not.toContain("手填");
    const h3Row = view.byTestID("provider-model-row-MiniMax-H3");
    expect(h3Row.textContent).toContain("MiniMax Video V2");
    expect(view.queryTestID("provider-model-menu-MiniMax-H3")).toBeNull();
    const imageRow = view.byTestID("provider-model-row-relay-image");
    expect(imageRow.textContent).toContain("中转图");
    expect(imageRow.textContent).toContain("relay-image");
    expect(imageRow.textContent).toContain("MiniMax-H3-Image");
    const writerRow = view.byTestID("provider-model-row-writer");
    expect(writerRow.textContent).toContain("主力编剧");
    expect(writerRow.textContent).toContain("writer");
    expect(writerRow.textContent).toContain("OpenAI Chat");
    expect(writerRow.textContent).toContain("图片输入");
    expect(writerRow.textContent).toContain("思考");
    const badRow = view.byTestID("provider-model-row-bad-audio");
    expect(badRow.textContent).toContain("model/ghost/bad-audio");
    expect(badRow.textContent).toContain("不可用");

    await openRowMenu(view, "bad-audio");
    const menu = view.byTestID("provider-model-menu-content-bad-audio");
    expect(menu.textContent).toContain("配置");
    expect(menu.textContent).toContain("删除");
    await click(view.byTestID("provider-model-configure-bad-audio"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit modal");
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-id").disabled).toBe(true);
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-id").value).toBe("bad-audio");
    expect(view.byTestID("provider-model-modal-kind-audio").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(view.byTestID("provider-model-modal-kind-audio").getAttribute("disabled")).not.toBeNull();
  });

  test("media add modal inherits filter, supports builtin and protocol bindings, and delete restores builtin option", async () => {
    const provider = makeProvider({
      id: "prov-media",
      name: "媒体目录",
      preset_id: "minimax",
      site_id: "cn",
      effective_base_url: "https://api.minimaxi.com",
      models: [
        {
          ...builtinOption("MiniMax-H3"),
          display_name: "我的 H3",
          alias: "我的 H3",
          enabled: true,
          binding_display_name: "MiniMax Video V2",
          can_configure: true,
          can_delete: true,
        },
        builtinOption("MiniMax-H3-Image"),
      ],
    });
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    await openAddModal(view);
    expect(view.byTestID("provider-model-modal-kind-video").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(view.byTestID("provider-model-modal").textContent).toContain("添加模型");
    expect(view.byTestID("provider-model-modal").textContent).not.toContain("（可选）");
    expect(
      view.byTestID<HTMLInputElement>("provider-model-modal-alias").placeholder,
    ).toBe("同模型 ID");
    await click(view.byTestID("provider-model-modal-cancel"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");

    await click(view.byTestID("provider-model-filter-image"));
    await openAddModal(view);
    expect(view.byTestID("provider-model-modal-kind-image").getAttribute("aria-pressed")).toBe(
      "true",
    );
    await click(view.byTestID("provider-model-modal-binding-select"));
    await waitFor(
      () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
      "binding popup",
    );
    await click(
      view.byTestID(
        'provider-model-modal-binding-option-model/minimax/MiniMax-H3-Image',
      ),
    );
    await setInput(view.byTestID("provider-model-modal-id"), "relay-image");
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-relay-image") !== null,
      "image row added",
    );
    expect(view.byTestID("provider-model-row-relay-image").textContent).toContain(
      "MiniMax-H3-Image",
    );

    await click(view.byTestID("provider-model-filter-video"));
    await openAddModal(view);
    expect(view.byTestID("provider-model-modal-mode-builtin").textContent).toBe("等同已有模型");
    expect(view.byTestID("provider-model-modal-mode-protocol").textContent).toBe("按协议绑定");
    await click(view.byTestID("provider-model-modal-mode-protocol"));
    await click(view.byTestID("provider-model-modal-binding-select"));
    await waitFor(
      () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
      "protocol popup",
    );
    const protocolPopup = view.byTestID("provider-model-modal-binding-popup");
    expect(view.byTestID("provider-model-modal-protocol-group-minimax").textContent).toBe(
      "MiniMax",
    );
    expect(protocolPopup.textContent).toContain("/v2/video_generation");
    expect(protocolPopup.textContent).toContain("/v1/video_generation");
    expect(protocolPopup.textContent).toContain("MiniMax-Hailuo-2.3, MiniMax-Hailuo-02");
    expect(protocolPopup.textContent).not.toContain("已有模型：");
    expect(protocolPopup.textContent).not.toContain("·");
    await click(view.byTestID("provider-model-modal-binding-option-protocol/minimax/video-v1"));
    const closedTrigger = view.byTestID("provider-model-modal-binding-select");
    expect(closedTrigger.textContent).toContain("MiniMax");
    expect(closedTrigger.textContent).toContain("/v1/video_generation");
    expect(closedTrigger.textContent).not.toContain("·");
    await setInput(view.byTestID("provider-model-modal-id"), "relay-video");
    await setInput(view.byTestID("provider-model-modal-alias"), "中转视频");
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-relay-video") !== null,
      "video row added",
    );
    const videoRow = view.byTestID("provider-model-row-relay-video");
    expect(videoRow.textContent).toContain("中转视频");
    expect(videoRow.textContent).toContain("MiniMax Video V1");

    expect(view.queryTestID("provider-model-menu-MiniMax-H3-Image")).toBeNull();
    await openRowMenu(view, "MiniMax-H3");
    await click(view.byTestID("provider-model-delete-MiniMax-H3"));
    await waitFor(
      () => view.byTestID("provider-model-row-MiniMax-H3").textContent?.includes("MiniMax-H3") === true,
      "builtin restored",
    );
    expect(view.byTestID("provider-model-row-MiniMax-H3").textContent).not.toContain("我的 H3");
    expect(
      view.byTestID("provider-model-switch-MiniMax-H3").getAttribute("aria-checked"),
    ).toBe("false");
    expect(view.queryTestID("provider-model-menu-MiniMax-H3")).toBeNull();

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "update called",
    );
    const input = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const savedByID = new Map(input.models.map((model) => [model.model_id, model]));
    expect(savedByID.get("relay-image")).toMatchObject({
      node_kind: "image",
      source: "manual",
      enabled: true,
      binding: "model/minimax/MiniMax-H3-Image",
    });
    expect(savedByID.get("relay-video")).toMatchObject({
      node_kind: "video",
      source: "manual",
      enabled: true,
      alias: "中转视频",
      binding: "protocol/minimax/video-v1",
    });
    expect(savedByID.has("MiniMax-H3")).toBe(false);
  });

  test("text modal exposes protocol select and tri-state overrides with catalog defaults and null clear", async () => {
    const provider = makeProvider({
      id: "prov-custom",
      name: "自定义站",
      preset_id: "",
      site_id: "",
      base_url: "https://relay.example.com/v1",
      effective_base_url: "https://relay.example.com/v1",
      models: [],
    });
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    await openAddModal(view);
    await click(view.byTestID("provider-model-modal-kind-text"));
    const vision = view.byTestID("provider-model-modal-vision");
    const reasoning = view.byTestID("provider-model-modal-reasoning");
    expect(vision.getAttribute("aria-checked")).toBe("false");
    expect(reasoning.getAttribute("aria-checked")).toBe("false");
    const llmLabel = view.byTestID("provider-model-modal-binding-select").textContent ?? "";
    expect(llmLabel).toContain("OpenAI Chat");
    const maxInput = view.byTestID<HTMLInputElement>("provider-model-modal-max-output");
    expect(maxInput.type).toBe("text");
    expect(maxInput.getAttribute("inputmode")).toBe("numeric");
    expect(maxInput.placeholder).toBe("默认");
    for (const label of ["8K", "16K", "32K", "64K", "128K"]) {
      expect(view.byTestID("provider-model-modal").textContent).toContain(label);
    }
    expect(view.byTestID("provider-model-modal-vision-label").textContent).toBe("图片输入");
    expect(view.byTestID("provider-model-modal-reasoning-label").textContent).toBe("思考");
    expect(view.byTestID("provider-model-modal-max-output-label").textContent).toBe("最大输出");
    const reasoningHelp = view.byTestID("provider-model-modal-reasoning-help");
    expect(reasoningHelp.textContent).toBe("?");
    await act(async () => {
      reasoningHelp.focus();
    });
    await waitFor(
      () => document.querySelector(".ui-tooltip-popup")?.textContent?.includes("思考档位") === true,
      "reasoning tooltip",
    );
    const maxHelp = view.byTestID("provider-model-modal-max-output-help");
    await act(async () => {
      maxHelp.focus();
    });
    await waitFor(
      () => document.querySelector(".ui-tooltip-popup")?.textContent?.includes("最大") === true,
      "max output tooltip",
    );

    await setInput(view.byTestID("provider-model-modal-id"), "MiniMax-M3");
    await waitFor(
      () => vision.getAttribute("aria-checked") === "true" && reasoning.getAttribute("aria-checked") === "true",
      "models.dev defaults",
    );
    await setInput(view.byTestID("provider-model-modal-id"), "unknown-model");
    await waitFor(
      () => vision.getAttribute("aria-checked") === "false" && reasoning.getAttribute("aria-checked") === "false",
      "unknown defaults off",
    );

    await setInput(view.byTestID("provider-model-modal-id"), "MiniMax-M3");
    await waitFor(() => vision.getAttribute("aria-checked") === "true", "defaults restored");
    await click(vision);
    await click(view.byTestID("provider-model-modal-size-32768"));
    await waitFor(
      () => view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value === "32768",
      "size chip filled",
    );
    await setInput(view.byTestID("provider-model-modal-alias"), "主力编剧");
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-MiniMax-M3") !== null,
      "text row added",
    );
    expect(view.byTestID("provider-model-row-MiniMax-M3").textContent).toContain("主力编剧");
    expect(view.byTestID("provider-model-row-MiniMax-M3").textContent).toContain("MiniMax-M3");
    expect(view.byTestID("provider-model-row-MiniMax-M3").textContent).toContain("OpenAI Chat");
    expect(view.byTestID("provider-model-row-MiniMax-M3").textContent).toContain("思考");
    expect(view.byTestID("provider-model-row-MiniMax-M3").textContent).not.toContain("图片输入");

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save called",
    );
    const firstSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const firstModel = firstSave.models.find((model) => model.model_id === "MiniMax-M3")!;
    expect(firstModel.binding).toBe("llm/openai_chat");
    expect(firstModel.text_overrides).toEqual({
      vision: false,
      max_output_tokens: 32768,
    } as TextOverrides);

    await openRowMenu(view, "MiniMax-M3");
    await click(view.byTestID("provider-model-configure-MiniMax-M3"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit text modal");
    expect(view.byTestID("provider-model-modal").textContent).toContain("配置模型");
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value).toBe(
      "32768",
    );
    await click(view.byTestID("provider-model-modal-size-32768"));
    await waitFor(
      () => view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value === "",
      "size cleared",
    );
    await click(view.byTestID("provider-model-modal-binding-select"));
    await waitFor(
      () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
      "llm popup",
    );
    await click(view.byTestID("provider-model-modal-binding-option-llm/anthropic_messages"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.byTestID("provider-model-row-MiniMax-M3").textContent?.includes("Anthropic Messages") === true,
      "binding display updated",
    );
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length >= 2,
      "second save",
    );
    const secondSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const secondModel = secondSave.models.find((model) => model.model_id === "MiniMax-M3")!;
    expect(secondModel.binding).toBe("llm/anthropic_messages");
    const overrides = secondModel.text_overrides as unknown as Record<string, unknown>;
    expect(overrides).toMatchObject({ vision: false, max_output_tokens: null });
    expect("reasoning" in overrides).toBe(false);
  });

  test("two bad bindings can be repaired one by one and deleted without save deadlock", async () => {
    const provider = makeProvider({
      id: "prov-bad",
      name: "坏绑定",
      preset_id: "",
      site_id: "",
      base_url: "https://relay.example.com/v1",
      effective_base_url: "https://relay.example.com/v1",
      models: [
        {
          model_id: "bad-a",
          display_name: "bad-a",
          node_kind: "video",
          source: "manual",
          enabled: true,
          binding: "model/ghost/a",
          binding_status: "unavailable",
          binding_display_name: "model/ghost/a",
          stale: false,
          can_configure: true,
          can_delete: true,
        },
        {
          model_id: "bad-b",
          display_name: "bad-b",
          node_kind: "image",
          source: "manual",
          enabled: true,
          binding: "model/ghost/b",
          binding_status: "unavailable",
          binding_display_name: "model/ghost/b",
          stale: false,
          can_configure: true,
          can_delete: true,
        },
      ],
    });
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();
    expect(view.byTestID("provider-model-row-bad-a").textContent).toContain("不可用");
    expect(view.byTestID("provider-model-row-bad-b").textContent).toContain("不可用");

    await openRowMenu(view, "bad-a");
    await click(view.byTestID("provider-model-configure-bad-a"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "bad edit modal");
    await click(view.byTestID("provider-model-modal-binding-select"));
    await waitFor(
      () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
      "bad binding popup",
    );
    await click(view.byTestID("provider-model-modal-binding-option-model/minimax/MiniMax-H3"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.byTestID("provider-model-row-bad-a").textContent?.includes("MiniMax-H3") === true,
      "bad-a repaired",
    );
    expect(view.byTestID("provider-model-row-bad-a").textContent).not.toContain("不可用");
    expect(view.byTestID("provider-model-row-bad-b").textContent).toContain("不可用");

    await openRowMenu(view, "bad-b");
    await click(view.byTestID("provider-model-delete-bad-b"));
    await waitFor(() => view.queryTestID("provider-model-row-bad-b") === null, "bad-b deleted");
    await flushMicrotasks(2);
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save after repair and delete",
    );
    const input = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    expect(input.models).toHaveLength(1);
    expect(input.models[0]).toMatchObject({
      model_id: "bad-a",
      node_kind: "video",
      source: "manual",
      enabled: true,
      binding: "model/minimax/MiniMax-H3",
    });
  });

  test("text modal effort pills scope known vs unknown models, enforce min-1, and omit default overrides", async () => {
    const provider = makeProvider({
      id: "prov-efforts",
      name: "推理站",
      preset_id: "",
      site_id: "",
      base_url: "https://relay.example.com/v1",
      effective_base_url: "https://relay.example.com/v1",
      models: [],
    });
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    await openAddModal(view);
    await click(view.byTestID("provider-model-modal-kind-text"));
    await setInput(view.byTestID("provider-model-modal-id"), "MiniMax-M3");
    await waitFor(
      () => view.queryTestID("provider-model-modal-efforts") !== null,
      "known model efforts visible",
    );
    const modal = view.byTestID("provider-model-modal");
    expect(modal.textContent).not.toContain("models.dev");
    expect(modal.textContent).not.toContain("恢复自动");
    expect(view.byTestID("provider-model-modal-effort-off").textContent).toBe("Off");
    expect(view.byTestID("provider-model-modal-effort-low").textContent).toBe("Low");
    expect(view.byTestID("provider-model-modal-effort-high").textContent).toBe("High");
    expect(view.byTestID("provider-model-modal-effort-max").textContent).toBe("Max");
    expect(view.queryTestID("provider-model-modal-effort-minimal")).toBeNull();
    expect(view.queryTestID("provider-model-modal-effort-medium")).toBeNull();
    expect(view.queryTestID("provider-model-modal-effort-xhigh")).toBeNull();

    // Deselect Off, Low, High -> Max stays locked as the last selected pill
    await click(view.byTestID("provider-model-modal-effort-off"));
    await click(view.byTestID("provider-model-modal-effort-low"));
    await click(view.byTestID("provider-model-modal-effort-high"));
    await click(view.byTestID("provider-model-modal-effort-max"));
    expect(view.byTestID("provider-model-modal-effort-max").getAttribute("aria-pressed")).toBe(
      "true",
    );
    // Re-enable High so saved override is ["high", "max"]
    await click(view.byTestID("provider-model-modal-effort-high"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-MiniMax-M3") !== null,
      "known model saved",
    );

    // Add unknown model -> all 7 pure English levels shown when reasoning turned ON
    await openAddModal(view);
    await click(view.byTestID("provider-model-modal-kind-text"));
    await setInput(view.byTestID("provider-model-modal-id"), "custom-thinker");
    await click(view.byTestID("provider-model-modal-reasoning"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-effort-xhigh") !== null,
      "unknown model 7 efforts visible",
    );
    for (const [key, label] of [
      ["off", "Off"],
      ["minimal", "Minimal"],
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "XHigh"],
      ["max", "Max"],
    ] as const) {
      const pill = view.byTestID(`provider-model-modal-effort-${key}`);
      expect(pill.textContent).toBe(label);
      expect(pill.getAttribute("aria-pressed")).toBe("true");
    }
    await click(view.byTestID("provider-model-modal-effort-minimal"));
    await click(view.byTestID("provider-model-modal-effort-xhigh"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-custom-thinker") !== null,
      "unknown model saved",
    );

    // Re-open unsaved unknown-model draft, toggle another pill on & back off -> keeps custom subset
    await openRowMenu(view, "custom-thinker");
    await click(view.byTestID("provider-model-configure-custom-thinker"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "reopen unsaved unknown modal");
    await click(view.byTestID("provider-model-modal-effort-minimal"));
    await click(view.byTestID("provider-model-modal-effort-minimal"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "unsaved unknown modal closed");

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "efforts saved",
    );
    const saved = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const known = saved.models.find((item) => item.model_id === "MiniMax-M3")!;
    const unknown = saved.models.find((item) => item.model_id === "custom-thinker")!;
    expect(known.text_overrides?.reasoning_efforts).toEqual(["high", "max"]);
    expect(unknown.text_overrides?.reasoning_efforts).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "max",
    ]);

    // Re-open known model and restore all 4 levels -> reasoning_efforts omitted from overrides
    await openRowMenu(view, "MiniMax-M3");
    await click(view.byTestID("provider-model-configure-MiniMax-M3"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit known modal");
    await click(view.byTestID("provider-model-modal-effort-off"));
    await click(view.byTestID("provider-model-modal-effort-low"));
    await click(view.byTestID("provider-model-modal-confirm"));
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length >= 2,
      "second save after restoring defaults",
    );
    const secondSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const restoredKnown = secondSave.models.find((item) => item.model_id === "MiniMax-M3")!;
    expect(restoredKnown.text_overrides?.reasoning_efforts).toBeUndefined();
  });
});
