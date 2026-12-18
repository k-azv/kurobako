import { afterEach, describe, expect, test } from "bun:test";
import type {
  DiscoverModelsResult,
  DiscoverProviderModelsInput,
  PingProviderInput,
  PingResult,
  ProviderModelInput,
  ProviderModelView,
  ProviderSummary,
  ProvidersState,
  RegistryCatalog,
  UpdateProviderInput,
} from "@/mygo";
import { click, render, setInput, waitFor } from "./helpers/dom";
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
      supported_node_kinds: ["video", "text"],
      builtin_models: [
        {
          model_id: "MiniMax-H3",
          display_name: "MiniMax-H3",
          node_kind: "video",
          binding: "protocol/minimax/video",
          binding_display_name: "MiniMax Video V2",
          can_configure: false,
        },
      ],
    },
    {
      id: "visual",
      name: "Visual Cloud",
      default_site_id: "cn",
      sites: [{ id: "cn", base_url: "https://visual.example.com" }],
      default_base_url: "",
      supports_discovery: true,
      supported_node_kinds: ["video"],
      builtin_models: [
        {
          model_id: "visual-builtin",
          display_name: "Visual Builtin",
          node_kind: "video",
          binding: "protocol/visual/video",
          binding_display_name: "Visual Video",
          can_configure: false,
        },
      ],
    },
  ],
  builtin_media_models: [],
  media_protocols: [
    {
      binding: "protocol/visual/video",
      namespace: "visual",
      namespace_name: "Visual",
      protocol_id: "video",
      display_name: "Visual Video",
      node_kind: "video",
      endpoint_path: "/v2/video_generation",
      example_models: ["visual-builtin"],
    },
  ],
  llm_protocols: [{ binding: "llm/openai_chat", display_name: "OpenAI Chat" }],
};

function bindingDisplayName(binding: string): string {
  return (
    catalog.media_protocols.find((item) => item.binding === binding)?.display_name ??
    catalog.llm_protocols.find((item) => item.binding === binding)?.display_name ??
    binding
  );
}

function viewFromInput(input: ProviderModelInput): ProviderModelView {
  return {
    model_id: input.model_id,
    display_name: input.alias || input.model_id,
    ...(input.alias ? { alias: input.alias } : {}),
    node_kind: input.node_kind,
    source: input.source,
    enabled: input.enabled,
    configured: true,
    binding: input.binding ?? "",
    binding_status: "resolved",
    binding_display_name: bindingDisplayName(input.binding ?? ""),
    stale: false,
    can_configure: input.node_kind === "text" || input.source !== "builtin",
    can_delete: input.source !== "builtin",
  };
}

const writerModel: ProviderModelView = {
  model_id: "writer",
  display_name: "主力编剧",
  alias: "主力编剧",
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
};

const customProvider = makeProvider({
  id: "prov-custom",
  name: "自建中转站",
  preset_id: "",
  site_id: "",
  base_url: "https://relay.example.com/v1",
  effective_base_url: "https://relay.example.com/v1",
  has_api_key: true,
  api_key_masked: "sk-r********9999",
  models: [writerModel],
});

const builtinVideoView: ProviderModelView = {
  model_id: "visual-builtin",
  display_name: "Visual Builtin",
  node_kind: "video",
  source: "builtin",
  enabled: true,
  configured: true,
  binding: "protocol/visual/video",
  binding_status: "resolved",
  binding_display_name: "Visual Video",
  stale: false,
  can_configure: false,
  can_delete: false,
};

const missingRemoteView: ProviderModelView = {
  model_id: "missing-remote",
  display_name: "已下线远端",
  alias: "已下线远端",
  node_kind: "video",
  source: "remote",
  enabled: true,
  configured: true,
  binding: "protocol/visual/video",
  binding_status: "resolved",
  binding_display_name: "Visual Video",
  stale: false,
  can_configure: true,
  can_delete: true,
};

const visualProvider = makeProvider({
  id: "prov-visual",
  name: "Visual 主号",
  preset_id: "visual",
  site_id: "cn",
  base_url: "",
  effective_base_url: "https://visual.example.com",
  has_api_key: true,
  api_key_masked: "sk-v********1234",
  supports_discovery: true,
  models: [builtinVideoView, missingRemoteView],
});

const minimaxProvider = makeProvider({
  id: "prov-minimax",
  name: "MiniMax 账号",
  preset_id: "minimax",
  site_id: "cn",
  base_url: "",
  effective_base_url: "https://api.minimaxi.com",
  has_api_key: true,
  api_key_masked: "sk-m********5678",
  supports_discovery: false,
  models: [
    {
      model_id: "MiniMax-H3",
      display_name: "MiniMax-H3",
      node_kind: "video",
      source: "builtin",
      enabled: true,
      configured: true,
      binding: "protocol/minimax/video",
      binding_status: "resolved",
      binding_display_name: "MiniMax Video V2",
      stale: false,
      can_configure: false,
      can_delete: false,
    },
  ],
});

function remoteView(modelID: string, displayName: string): ProviderModelView {
  return {
    model_id: modelID,
    display_name: displayName,
    node_kind: "video",
    source: "remote",
    enabled: false,
    configured: false,
    binding: "protocol/visual/video",
    binding_status: "resolved",
    binding_display_name: "Visual Video",
    stale: false,
    can_configure: false,
    can_delete: false,
  };
}

interface Backend {
  calls: Array<{ method: string; args: unknown[] }>;
  pingResponses: PingResult[];
  discoverResponses: DiscoverModelsResult[];
}

function installBackend(initial: ProvidersState): Backend {
  let state = structuredClone(initial);
  const pingResponses: PingResult[] = [];
  const discoverResponses: DiscoverModelsResult[] = [];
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
      case "Generation.PingProvider": {
        const response = pingResponses.shift();
        if (!response) throw new Error("missing ping response");
        return structuredClone(response);
      }
      case "Generation.DiscoverProviderModels": {
        const response = discoverResponses.shift();
        if (!response) throw new Error("missing discover response");
        return structuredClone(response);
      }
      case "Generation.UpdateProvider": {
        const input = args[0] as UpdateProviderInput;
        const existing = state.providers.find((provider) => provider.id === input.id);
        if (!existing) throw new Error("provider_not_found");
        let hasKey = existing.has_api_key;
        if (input.api_key_mode === "replace") hasKey = (input.api_key ?? "").trim() !== "";
        else if (input.api_key_mode === "clear") hasKey = false;
        const updated: ProviderSummary = {
          ...existing,
          name: input.name,
          site_id: input.site_id,
          base_url: input.base_url,
          has_api_key: hasKey,
          api_key_masked: hasKey ? "sk-u********0001" : "",
          models: input.models.map(viewFromInput),
        };
        state = {
          ...state,
          providers: state.providers.map((provider) =>
            provider.id === input.id ? updated : provider,
          ),
        };
        return structuredClone(updated);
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
  return { calls, pingResponses, discoverResponses };
}

function SettingsHost() {
  const { openSettings } = useSettingsModalActions();
  return (
    <button
      data-testid="open-provider-settings"
      type="button"
      onClick={() => openSettings({ section: "providers" })}
    >
      打开设置
    </button>
  );
}

async function mountProviders() {
  const view = await render(
    <SettingsModalProvider>
      <SettingsHost />
    </SettingsModalProvider>,
  );
  await click(view.byTestID("open-provider-settings"));
  await waitFor(
    () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
    "providers pane",
  );
  await waitFor(
    () => document.querySelector('[data-testid="provider-detail-form"]') !== null,
    "provider detail form",
  );
  return view;
}

function callsOf(backend: Backend, method: string) {
  return backend.calls.filter((entry) => entry.method === method);
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("settings discovery and ping", () => {
  test("ping capsule renders all states with expandable localized probe items", async () => {
    const backend = installBackend({ status: "ready", providers: [customProvider] });
    backend.pingResponses.push(
      { status: "unsupported", items: [] },
      {
        status: "unsupported",
        items: [{ probe_key: "visual:video", label: "Visual Video", status: "unsupported" }],
      },
      {
        status: "passed",
        items: [
          { probe_key: "minimax:account", label: "MiniMax", status: "passed" },
          { probe_key: "llm:openai_models", label: "OpenAI Models", status: "passed" },
        ],
      },
      {
        status: "passed",
        items: [
          { probe_key: "llm:openai_models", label: "OpenAI Models", status: "passed" },
          { probe_key: "visual:video", label: "Visual Video", status: "unsupported" },
        ],
      },
      {
        status: "partial",
        items: [
          { probe_key: "llm:openai_models", label: "OpenAI Models", status: "passed" },
          {
            probe_key: "llm:anthropic_models",
            label: "Anthropic Messages",
            status: "failed",
            error: { code: "remote_auth_failed" },
          },
          { probe_key: "visual:video", label: "Visual Video", status: "unsupported" },
        ],
      },
      {
        status: "failed",
        items: [
          {
            probe_key: "llm:openai_models",
            label: "OpenAI Models",
            status: "failed",
            error: { code: "remote_timeout" },
          },
        ],
      },
    );
    const view = await mountProviders();

    const runPingAndWait = async (expectedText: string) => {
      const before = callsOf(backend, "Generation.PingProvider").length;
      await click(view.byTestID("providers-ping-button"));
      await waitFor(
        () =>
          callsOf(backend, "Generation.PingProvider").length > before &&
          view.queryTestID("providers-ping-status")?.textContent?.includes(expectedText) === true,
        `ping status ${expectedText}`,
      );
    };

    await runPingAndWait("无可用探测项 · 可直接保存");
    expect(view.byTestID("providers-ping-status").getAttribute("data-status")).toBe(
      "unsupported",
    );
    expect(view.queryTestID("providers-ping-items")).toBeNull();

    await runPingAndWait("1 项不支持探测 · 可直接保存");
    expect(view.byTestID("providers-ping-status").textContent).toContain("1 项不支持探测");
    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") !== null, "probe detail list");
    expect(view.byTestID("providers-ping-item-visual:video").textContent).toContain(
      "Visual Video",
    );
    expect(view.byTestID("providers-ping-item-visual:video").textContent).toContain(
      "不支持探测",
    );
    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") === null, "probe list collapsed");

    await runPingAndWait("已连接");
    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") !== null, "passed items");
    expect(view.byTestID("providers-ping-item-minimax:account").textContent).toContain("MiniMax");
    expect(view.byTestID("providers-ping-item-minimax:account").textContent).toContain("通过");
    expect(view.byTestID("providers-ping-item-llm:openai_models").textContent).toContain(
      "OpenAI Models",
    );
    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") === null, "collapse passed");

    await runPingAndWait("1 项通过 · 1 项不支持");

    await runPingAndWait("1 项通过 · 1 项失败 · 1 项不支持");
    expect(view.byTestID("providers-ping-status").getAttribute("data-status")).toBe("partial");
    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") !== null, "partial items");
    expect(view.byTestID("providers-ping-item-llm:anthropic_models").textContent).toContain(
      "Anthropic Messages",
    );
    expect(view.byTestID("providers-ping-item-llm:anthropic_models").textContent).toContain(
      "鉴权失败，请检查 API Key",
    );
    expect(view.byTestID("providers-ping-item-llm:openai_models").textContent).toContain("通过");

    await runPingAndWait("1 项失败");
    expect(view.byTestID("providers-ping-status").getAttribute("data-status")).toBe("failed");

    const firstPing = callsOf(backend, "Generation.PingProvider")[0]!.args[0] as PingProviderInput;
    expect(firstPing.provider_id).toBe("prov-custom");
    expect(firstPing.preset_id).toBe("");
    expect(firstPing.api_key_mode).toBe("stored");
    expect("api_key" in firstPing).toBe(false);
    expect(firstPing.models).toHaveLength(1);
    expect(firstPing.models[0]).toMatchObject({
      model_id: "writer",
      node_kind: "text",
      binding: "llm/openai_chat",
      enabled: true,
    });
  });

  test("cleared saved key pings with inline empty key and draft edits clear ping result", async () => {
    const backend = installBackend({ status: "ready", providers: [customProvider] });
    backend.pingResponses.push(
      { status: "unsupported", items: [] },
      { status: "failed", items: [{ probe_key: "p", label: "P", status: "failed", error: { code: "remote_timeout" } }] },
    );
    const view = await mountProviders();

    await click(view.byTestID("providers-ping-button"));
    await waitFor(
      () => callsOf(backend, "Generation.PingProvider").length === 1,
      "initial ping",
    );
    const storedInput = callsOf(backend, "Generation.PingProvider")[0]!.args[0] as PingProviderInput;
    expect(storedInput.api_key_mode).toBe("stored");

    await click(view.byTestID("providers-clear-api-key"));
    await waitFor(() => view.queryTestID("providers-ping-status") === null, "cleared key clears ping");
    await waitFor(
      () => view.byTestID<HTMLButtonElement>("providers-save-button").disabled === false,
      "dirty draft save enabled",
    );

    await click(view.byTestID("providers-ping-button"));
    await waitFor(
      () => callsOf(backend, "Generation.PingProvider").length === 2,
      "inline ping",
    );
    const inlineInput = callsOf(backend, "Generation.PingProvider")[1]!.args[0] as PingProviderInput;
    expect(inlineInput.api_key_mode).toBe("inline");
    expect("api_key" in inlineInput).toBe(true);
    expect(inlineInput.api_key).toBe("");
    expect(view.byTestID<HTMLButtonElement>("providers-save-button").disabled).toBe(false);

    await click(view.byTestID("providers-ping-status"));
    await waitFor(() => view.queryTestID("providers-ping-items") !== null, "inline ping expanded");
    expect(view.byTestID("providers-ping-item-p").textContent).toContain("请求超时");

    await setInput(
      view.byTestID<HTMLInputElement>("providers-base-url-input"),
      "https://relay.example.com/v2",
    );
    await waitFor(
      () => view.queryTestID("providers-ping-status") === null,
      "base url change clears ping",
    );

    backend.pingResponses.push({ status: "unsupported", items: [] });
    await click(view.byTestID("providers-ping-button"));
    await waitFor(
      () => callsOf(backend, "Generation.PingProvider").length === 3,
      "ping after base url",
    );
    await waitFor(() => view.queryTestID("providers-ping-status") !== null, "pill visible");
    await click(view.byTestID("provider-model-switch-writer"));
    await waitFor(
      () => view.queryTestID("providers-ping-status") === null,
      "model edit clears ping",
    );
  });

  test("preset discovery refresh merges remote catalog, marks stale, clears on partial, and hides unsupported", async () => {
    const backend = installBackend({
      status: "ready",
      providers: [visualProvider, minimaxProvider],
    });
    backend.discoverResponses.push(
      {
        supported: true,
        complete: true,
        cached_at: 1000,
        models: [builtinVideoView, remoteView("fresh-remote", "Fresh Remote")],
      },
      {
        supported: true,
        complete: false,
        cached_at: 2000,
        models: [remoteView("partial-remote", "Partial Remote")],
      },
      {
        supported: true,
        complete: true,
        cached_at: 3000,
        models: [
          builtinVideoView,
          remoteView("fresh-remote", "Fresh Remote"),
          remoteView("partial-remote", "Partial Remote"),
        ],
      },
    );
    const view = await mountProviders();
    expect(view.queryTestID("providers-discovery-refresh-button")).not.toBeNull();
    expect(view.queryTestID("provider-model-stale-missing-remote")).toBeNull();

    await click(view.byTestID("providers-discovery-refresh-button"));
    await waitFor(
      () => view.queryTestID("provider-model-row-fresh-remote") !== null,
      "discovered remote row added",
    );
    const firstDiscover = callsOf(
      backend,
      "Generation.DiscoverProviderModels",
    )[0]!.args[0] as DiscoverProviderModelsInput;
    expect(firstDiscover).toMatchObject({
      provider_id: "prov-visual",
      preset_id: "visual",
      site_id: "cn",
      base_url: "",
      api_key_mode: "stored",
    });
    expect("api_key" in firstDiscover).toBe(false);
    await waitFor(
      () => view.queryTestID("providers-discovery-notice") !== null,
      "discovery updated notice",
    );
    expect(view.byTestID("providers-discovery-notice").textContent).toContain("模型目录已更新");

    expect(
      view.byTestID("provider-model-switch-fresh-remote").getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      view.byTestID("provider-model-switch-missing-remote").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      view.byTestID("provider-model-switch-visual-builtin").getAttribute("aria-checked"),
    ).toBe("true");
    const staleBadge = view.byTestID("provider-model-stale-missing-remote");
    expect(staleBadge.textContent).toBe("失效");
    expect(staleBadge.getAttribute("title")).toBe("不在最新目录中");
    expect(view.byTestID("provider-model-row-fresh-remote").textContent).toContain(
      "Visual Video",
    );

    // Complete=false 不得误标 stale，同时保留已有勾选与新远端条目
    await click(view.byTestID("providers-discovery-refresh-button"));
    await waitFor(
      () => view.queryTestID("provider-model-row-partial-remote") !== null,
      "partial remote row added",
    );
    await waitFor(
      () => view.queryTestID("provider-model-stale-missing-remote") === null,
      "partial refresh clears stale",
    );
    expect(
      view.byTestID("provider-model-switch-missing-remote").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      view.byTestID("provider-model-switch-fresh-remote").getAttribute("aria-checked"),
    ).toBe("false");

    // 再次完整刷新恢复 stale 判定
    await click(view.byTestID("providers-discovery-refresh-button"));
    await waitFor(
      () => view.queryTestID("provider-model-stale-missing-remote") !== null,
      "complete refresh restores stale",
    );

    // 勾选新发现远端模型后保存，原已启用模型保持勾选，新模型按 remote + binding 提交
    await click(view.byTestID("provider-model-switch-fresh-remote"));
    expect(
      view.byTestID("provider-model-switch-fresh-remote").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      view.byTestID("provider-model-switch-missing-remote").getAttribute("aria-checked"),
    ).toBe("true");
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => callsOf(backend, "Generation.UpdateProvider").length === 1,
      "save updated provider",
    );
    const updateInput = callsOf(
      backend,
      "Generation.UpdateProvider",
    )[0]!.args[0] as UpdateProviderInput;
    const savedModels = new Map(updateInput.models.map((model) => [model.model_id, model]));
    expect(savedModels.get("fresh-remote")).toMatchObject({
      node_kind: "video",
      source: "remote",
      enabled: true,
      binding: "protocol/visual/video",
    });
    expect(savedModels.get("missing-remote")).toMatchObject({
      source: "remote",
      enabled: true,
      binding: "protocol/visual/video",
    });
    expect(savedModels.get("visual-builtin")).toMatchObject({
      source: "builtin",
      enabled: true,
    });

    // 清空已保存 Key 后刷新发现严格发 inline ""
    backend.discoverResponses.push({
      supported: true,
      complete: true,
      cached_at: 4000,
      models: [builtinVideoView],
    });
    await click(view.byTestID("providers-clear-api-key"));
    await click(view.byTestID("providers-discovery-refresh-button"));
    await waitFor(
      () => callsOf(backend, "Generation.DiscoverProviderModels").length === 4,
      "discover after clearing key",
    );
    const clearedDiscover = callsOf(
      backend,
      "Generation.DiscoverProviderModels",
    )[3]!.args[0] as DiscoverProviderModelsInput;
    expect(clearedDiscover.provider_id).toBe("prov-visual");
    expect(clearedDiscover.api_key_mode).toBe("inline");
    expect(clearedDiscover.api_key).toBe("");

    // 不支持发现的预设隐藏刷新入口
    await click(view.byTestID("provider-row-prov-minimax"));
    await waitFor(
      () => view.queryTestID("providers-dirty-dialog") !== null,
      "dirty guard before switching",
    );
    await click(view.byTestID("providers-dirty-discard"));
    await waitFor(
      () => view.byTestID("provider-detail-title").textContent === "MiniMax 账号",
      "switched to minimax provider",
    );
    expect(view.queryTestID("providers-discovery-refresh-button")).toBeNull();
  });
});
