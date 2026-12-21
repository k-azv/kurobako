import { afterEach, describe, expect, test } from "bun:test";
import type {
  ProviderModelInput,
  ProviderModelView,
  ProviderProtectionInfo,
  ProviderSummary,
  ProvidersState,
  RegistryCatalog,
} from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import {
  buildProtectionAgentPrompt,
  providerOpenConfigTarget,
} from "@/features/settings/providerDraft";
import { setLocaleForTest } from "@/lib/i18n";

useZhLocale();

const baseCatalog: RegistryCatalog = {
  presets: [
    {
      id: "minimax",
      name: "MiniMax",
      default_site_id: "cn",
      sites: [
        { id: "cn", base_url: "https://api.minimaxi.com" },
        { id: "intl", base_url: "https://api.minimax.io" },
      ],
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
      ],
    },
    {
      id: "visual",
      name: "Visual Cloud",
      default_site_id: "cn",
      sites: [{ id: "cn", base_url: "https://visual.example.com" }],
      default_base_url: "",
      supports_discovery: true,
      supported_node_kinds: ["video", "image"],
      builtin_models: [],
    },
    {
      id: "reader",
      name: "Reader Text",
      default_site_id: "",
      sites: [],
      default_base_url: "https://reader.example.com",
      supports_discovery: false,
      supported_node_kinds: ["text"],
      builtin_models: [],
    },
  ],
  builtin_media_models: [],
  media_protocols: [],
  llm_protocols: [
    { binding: "llm/openai_chat", display_name: "OpenAI Chat" },
    { binding: "llm/anthropic_messages", display_name: "Anthropic Messages" },
  ],
};

const baseModel = (overrides: Partial<ProviderModelView> = {}): ProviderModelView => ({
  model_id: "MiniMax-H3",
  display_name: "MiniMax-H3",
  node_kind: "video",
  source: "builtin",
  enabled: true,
  configured: true,
  binding: "model/minimax/MiniMax-H3",
  binding_status: "resolved",
  binding_display_name: "MiniMax Video V2",
  stale: false,
  can_configure: false,
  can_delete: false,
  ...overrides,
});

const providerA = makeProvider({
  id: "prov-a",
  name: "MiniMax 国内主号",
  preset_id: "minimax",
  site_id: "cn",
  base_url: "",
  effective_base_url: "https://api.minimaxi.com",
  has_api_key: true,
  api_key_masked: "sk-m********8a2f",
  active_task_count: 2,
  models: [
    baseModel(),
    baseModel({
      model_id: "MiniMax-H3-Image",
      display_name: "MiniMax-H3-Image",
      node_kind: "image",
      enabled: false,
      binding: "model/minimax/MiniMax-H3-Image",
      binding_display_name: "MiniMax Image H3",
    }),
  ],
});

const providerB = makeProvider({
  id: "prov-b",
  name: "自建中转站",
  preset_id: "",
  site_id: "",
  base_url: "https://relay.studio.local/v1",
  effective_base_url: "https://relay.studio.local/v1",
  has_api_key: false,
  api_key_masked: "",
  active_task_count: 0,
  models: [],
});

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
    binding_display_name: input.binding ?? input.model_id,
    stale: false,
    can_configure: input.node_kind === "text",
    can_delete: input.source !== "builtin",
  };
}

function summaryFromCreate(input: {
  name: string;
  preset_id: string;
  site_id: string;
  base_url: string;
  api_key: string;
  models: ProviderModelInput[];
}, id: string): ProviderSummary {
  return makeProvider({
    id,
    name: input.name,
    preset_id: input.preset_id,
    site_id: input.site_id,
    base_url: input.base_url,
    effective_base_url:
      input.base_url ||
      baseCatalog.presets.find((preset) => preset.id === input.preset_id)?.sites.find(
        (site) => site.id === input.site_id,
      )?.base_url ||
      "https://api.minimaxi.com",
    has_api_key: input.api_key !== "",
    api_key_masked: input.api_key !== "" ? "sk-n********9999" : "",
    active_task_count: 0,
    models: input.models.filter((model) => model.enabled).map(viewFromInput),
  });
}

interface BackendOptions {
  state: ProvidersState;
  onReload?: (state: ProvidersState) => ProvidersState;
  onReset?: (state: ProvidersState) => { backups: { file_id: string; path: string }[]; state: ProvidersState };
}

function installProviderBackend(initial: BackendOptions) {
  let state = structuredClone(initial.state);
  const catalog = structuredClone(baseCatalog);
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const opened: unknown[] = [];
  const clipboard: string[] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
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
      case "Generation.ReloadProviders":
        state = initial.onReload ? initial.onReload(state) : state;
        return structuredClone(state);
      case "Generation.OpenProviderConfigFile":
        opened.push(args[0]);
        return undefined;
      case "Generation.ResetProvidersConfig": {
        const result = initial.onReset
          ? initial.onReset(state)
          : {
              backups: (state.protection?.files ?? [])
                .filter((file) => file.exists)
                .map((file, index) => ({
                  file_id: `backup-${index}`,
                  path: `${file.path}.corrupt.20261217T120000.000Z`,
                })),
              state: { status: "ready", providers: [] } satisfies ProvidersState,
            };
        state = structuredClone(result.state);
        return structuredClone(result);
      }
      case "Generation.CreateProvider": {
        const input = args[0] as Parameters<typeof summaryFromCreate>[0];
        const saved = summaryFromCreate(input, `prov-created-${calls.length}`);
        state = { ...state, providers: [...state.providers, saved] };
        return structuredClone(saved);
      }
      case "Generation.UpdateProvider": {
        const input = args[0] as {
          id: string;
          name: string;
          site_id: string;
          base_url: string;
          api_key_mode: "keep" | "replace" | "clear";
          api_key?: string;
          models: ProviderModelInput[];
        };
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
          api_key_masked: hasKey ? "sk-u********7777" : "",
          models: input.models.filter((model) => model.enabled).map(viewFromInput),
        };
        state = {
          ...state,
          providers: state.providers.map((provider) =>
            provider.id === input.id ? updated : provider,
          ),
        };
        return structuredClone(updated);
      }
      case "Generation.DeleteProvider": {
        const id = String(args[0]);
        state = { ...state, providers: state.providers.filter((provider) => provider.id !== id) };
        return undefined;
      }
      default:
        throw new Error(`unexpected call ${method}`);
    }
  };
  const mygo = {
    call,
    on: (event: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(event) ?? new Set<(payload: unknown) => void>();
      bucket.add(listener);
      listeners.set(event, bucket);
      return () => bucket.delete(listener);
    },
  };
  Object.assign(globalThis, { mygo });
  registerCleanup(() => {
    if ((globalThis as { mygo?: unknown }).mygo === mygo) {
      Reflect.deleteProperty(globalThis, "mygo");
    }
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
  });
  return {
    calls,
    opened,
    clipboard,
    getState: () => state,
    setState: (next: ProvidersState) => {
      state = structuredClone(next);
    },
    emit: (event: string, payload: unknown) => {
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(payload);
    },
  };
}

function SettingsOpenHost({ providerID }: { providerID?: string }) {
  const { openSettings } = useSettingsModalActions();
  return (
    <button
      data-testid="open-provider-settings"
      type="button"
      onClick={() => openSettings({ section: "providers", providerId: providerID })}
    >
      打开设置
    </button>
  );
}

async function mountSettingsHost(providerID?: string) {
  return render(
    <SettingsModalProvider>
      <SettingsOpenHost providerID={providerID} />
    </SettingsModalProvider>,
  );
}

async function openProviders(view: Awaited<ReturnType<typeof mountSettingsHost>>) {
  await click(view.byTestID("open-provider-settings"));
  await waitFor(
    () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
    "providers pane",
  );
  await waitFor(
    () => document.querySelector('[data-testid="provider-detail-form"]') !== null ||
      document.querySelector('[data-testid="providers-empty-state"]') !== null ||
      document.querySelector('[data-testid="providers-protection-banner"]') !== null,
    "providers pane data",
  );
}

const lastCall = (
  backend: ReturnType<typeof installProviderBackend>,
  method: string,
): { method: string; args: unknown[] } | undefined =>
  [...backend.calls].reverse().find((entry) => entry.method === method);

afterEach(() => {
  // clear global surface between tests
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("providers settings pane", () => {
  test("rail shows real facts, task locks guard connection and delete, while rename and API key edits stay allowed", async () => {
    const backend = installProviderBackend({
      state: { status: "ready", providers: [providerA, providerB] },
    });
    const view = await mountSettingsHost();
    await openProviders(view);
    await waitFor(
      () => document.querySelector('[data-testid="provider-row-prov-a"]') !== null,
      "rail rows",
    );

    const rail = view.byTestID("providers-rail-list");
    expect(rail.textContent).not.toContain("已配置");
    expect(rail.textContent).not.toContain("未保存");
    const rowA = view.byTestID("provider-row-prov-a");
    expect(rowA.textContent).toContain("MiniMax 国内主号");
    expect(rowA.textContent).toContain("api.minimaxi.com");
    expect(rowA.textContent).not.toContain("preset");
    expect(view.byTestID("provider-task-lock").getAttribute("aria-label")).toBe(
      "有进行中的生成任务",
    );
    expect(view.queryTestID("providers-dirty-dot")).toBeNull();
    expect(view.byTestID("provider-row-prov-b").textContent).toContain("relay.studio.local");

    expect(view.byTestID("provider-active-tasks-badge").textContent).toContain("2 个任务进行中");
    expect(view.byTestID<HTMLInputElement>("providers-base-url-input").disabled).toBe(true);
    expect(view.byTestID("provider-site-cn").textContent).toBe("国内站");
    expect(view.byTestID("provider-site-intl").textContent).toBe("国际站");
    expect(view.byTestID<HTMLButtonElement>("provider-site-intl").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("providers-delete-button").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("providers-delete-button").title).toContain(
      "2 个任务进行中",
    );
    expect(view.queryTestID("providers-confirm-same-account")).toBeNull();
    expect(view.byTestID<HTMLInputElement>("providers-name-input").disabled).toBe(false);
    expect(view.byTestID<HTMLInputElement>("providers-api-key-input").disabled).toBe(false);
    const clearKeyButton = view.byTestID("providers-clear-api-key");
    expect(clearKeyButton.textContent?.trim()).toBe("清除");
    expect(clearKeyButton.closest(".ui-input-well")).not.toBeNull();
    const keyVisibilityToggle = view.byTestID("providers-toggle-key-visibility");
    expect(keyVisibilityToggle.getAttribute("aria-label")).toBe("显示 API Key");
    await click(keyVisibilityToggle);
    await waitFor(
      () =>
        view.byTestID("providers-toggle-key-visibility").getAttribute("aria-label") ===
        "隐藏 API Key",
      "key visibility toggle label",
    );
    expect(view.byTestID<HTMLInputElement>("providers-api-key-input").type).toBe("text");
    expect(view.byTestID("provider-models-section").textContent).toContain("1 已启用");

    await setInput(view.byTestID("providers-name-input"), "MiniMax 国内改名");
    await setInput(view.byTestID("providers-api-key-input"), "sk-replacement-key");
    await waitFor(() => view.queryTestID("provider-dirty-dot") !== null, "dirty dot");
    const dirtyDot = view.byTestID("provider-dirty-dot");
    expect(dirtyDot.className).toContain("size-[6px]");
    expect(dirtyDot.className).toContain("bg-ink-primary");

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => lastCall(backend, "Generation.UpdateProvider") !== undefined,
      "update called",
    );
    const updateInput = lastCall(backend, "Generation.UpdateProvider")!.args[0] as Record<
      string,
      unknown
    >;
    expect(updateInput.name).toBe("MiniMax 国内改名");
    expect(updateInput.api_key_mode).toBe("replace");
    expect(updateInput.api_key).toBe("sk-replacement-key");
    expect(updateInput.site_id).toBe("cn");
    expect(updateInput.base_url).toBe("");
    expect(view.byTestID("provider-detail-title").textContent).toBe("MiniMax 国内改名");

    await click(view.byTestID("providers-clear-api-key"));
    await waitFor(
      () => view.byTestID<HTMLButtonElement>("providers-save-button").disabled === false,
      "save after clear",
    );
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length >= 2,
      "clear update called",
    );
    const clearInput = lastCall(backend, "Generation.UpdateProvider")!.args[0] as Record<
      string,
      unknown
    >;
    expect(clearInput.api_key_mode).toBe("clear");
    expect(clearInput.api_key).toBeUndefined();

    await click(view.byTestID("provider-row-prov-b"));
    await waitFor(
      () => view.queryTestID("providers-dirty-dialog") === null &&
        view.byTestID("provider-detail-title").textContent === "自建中转站",
      "custom provider selected",
    );
    expect(view.queryTestID("provider-site-cn")).toBeNull();
    const baseURLInput = view.byTestID<HTMLInputElement>("providers-base-url-input");
    expect(baseURLInput.disabled).toBe(false);
    expect(baseURLInput.value).toBe("https://relay.studio.local/v1");
    await setInput(baseURLInput, "https://relay.studio.local/v2");
    await waitFor(() => view.queryTestID("provider-dirty-dot") !== null, "custom dirty");
  });

  test("inline picker searches, filters by kind, prioritizes Escape clearing, and falls back to custom draft", async () => {
    const backend = installProviderBackend({ state: { status: "ready", providers: [] } });
    const view = await mountSettingsHost();
    await openProviders(view);
    expect(view.queryTestID("providers-empty-state")).not.toBeNull();
    expect(view.byTestID("providers-empty-state").textContent).toContain("暂无供应商");

    await click(view.byTestID("providers-add-button"));
    await waitFor(() => view.queryTestID("providers-picker") !== null, "picker open");
    expect(view.queryTestID("providers-rail-list")).toBeNull();
    expect(view.queryTestID("providers-add-button")).toBeNull();
    expect(view.queryTestID("providers-picker-preset-minimax")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-visual")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-reader")).not.toBeNull();

    const search = view.byTestID<HTMLInputElement>("providers-picker-search");
    expect(document.activeElement).toBe(search);
    await setInput(search, "mini");
    await waitFor(() => view.queryTestID("providers-picker-preset-visual") === null, "filter by query");
    expect(view.queryTestID("providers-picker-preset-minimax")).not.toBeNull();
    await pressKey(search, "Escape");
    await waitFor(() => search.value === "", "esc clears search");
    expect(view.queryTestID("providers-picker-preset-visual")).not.toBeNull();
    await pressKey(search, "Escape");
    await waitFor(() => view.queryTestID("providers-picker") === null, "esc returns");
    expect(view.queryTestID("providers-empty-state")).not.toBeNull();

    await click(view.byTestID("providers-add-button"));
    await waitFor(() => view.queryTestID("providers-picker") !== null, "picker reopen");
    await click(view.byTestID("providers-picker-type-video"));
    expect(view.queryTestID("providers-picker-preset-minimax")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-visual")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-reader")).toBeNull();
    await click(view.byTestID("providers-picker-type-audio"));
    expect(view.queryTestID("providers-picker-preset-minimax")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-visual")).toBeNull();
    await click(view.byTestID("providers-picker-type-text"));
    expect(view.queryTestID("providers-picker-preset-minimax")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-reader")).not.toBeNull();
    expect(view.queryTestID("providers-picker-preset-visual")).toBeNull();
    await click(view.byTestID("providers-picker-type-all"));

    await setInput(view.byTestID("providers-picker-search"), "不存在");
    await waitFor(
      () => view.queryTestID("providers-picker-fallback-custom") !== null,
      "fallback custom",
    );
    await click(view.byTestID("providers-picker-fallback-custom"));
    await waitFor(() => view.queryTestID("provider-detail-form") !== null, "custom draft form");
    expect(view.byTestID<HTMLInputElement>("providers-name-input").value).toBe("不存在");
    const draftRow = document.querySelector<HTMLElement>('[data-testid^="provider-row-provider-draft-"]');
    expect(draftRow).not.toBeNull();
    expect(draftRow!.textContent).toContain("不存在");
    expect(view.queryTestID("provider-dirty-dot")).not.toBeNull();
    expect(view.byTestID("provider-models-section").textContent).toContain("暂无模型");

    await click(view.byTestID("providers-add-button"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") !== null, "discard new draft prompt");
    await click(view.byTestID("providers-dirty-discard"));
    await waitFor(() => view.queryTestID("providers-picker") !== null, "picker opened after discard");
    expect(document.querySelector('[data-testid^="provider-row-provider-draft-"]')).toBeNull();

    await click(view.byTestID("providers-picker-preset-minimax"));
    await waitFor(() => view.queryTestID("provider-detail-form") !== null, "preset draft form");
    expect(view.byTestID<HTMLInputElement>("providers-name-input").value).toBe("MiniMax");
    expect(view.byTestID("provider-enabled-model-count").textContent).toBe("0 已启用");
    expect(
      view.byTestID<HTMLButtonElement>("provider-model-switch-MiniMax-H3").getAttribute(
        "aria-checked",
      ),
    ).toBe("false");

    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => lastCall(backend, "Generation.CreateProvider") !== undefined,
      "create provider called",
    );
    const createInput = lastCall(backend, "Generation.CreateProvider")!.args[0] as {
      name: string;
      preset_id: string;
      site_id: string;
      base_url: string;
      models: ProviderModelInput[];
    };
    expect(createInput.name).toBe("MiniMax");
    expect(createInput.preset_id).toBe("minimax");
    expect(createInput.site_id).toBe("cn");
    expect(createInput.base_url).toBe("");
    expect(createInput.models.every((model) => !model.enabled)).toBe(true);
  });

  test("unsaved drafts trigger leave guard across provider switch, section switch, close, and discard new draft", async () => {
    installProviderBackend({ state: { status: "ready", providers: [providerA, providerB] } });
    const view = await mountSettingsHost();
    await openProviders(view);
    await waitFor(() => document.querySelector('[data-testid="provider-row-prov-a"]') !== null, "rows");

    await setInput(view.byTestID("providers-name-input"), "草稿名称");
    await waitFor(() => view.queryTestID("provider-dirty-dot") !== null, "dirty dot");

    await click(view.byTestID("provider-row-prov-b"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") !== null, "switch provider guard");
    await click(view.byTestID("providers-dirty-continue"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") === null, "continue editing");
    expect(view.byTestID<HTMLInputElement>("providers-name-input").value).toBe("草稿名称");

    await click(view.byTestID("settings-close-button"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") !== null, "close guard");
    await click(view.byTestID("providers-dirty-continue"));
    expect(view.queryTestID("settings-modal")).not.toBeNull();

    await click(view.byTestID("settings-nav-general"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") !== null, "section guard");
    await click(view.byTestID("providers-dirty-discard"));
    await waitFor(() => view.queryTestID("settings-providers-pane") === null, "switched to general");

    await click(view.byTestID("settings-nav-providers"));
    await waitFor(() => view.queryTestID("provider-detail-form") !== null, "back to providers");
    expect(view.byTestID<HTMLInputElement>("providers-name-input").value).toBe(
      "MiniMax 国内主号",
    );
    expect(view.queryTestID("provider-dirty-dot")).toBeNull();

    await click(view.byTestID("providers-add-button"));
    await waitFor(() => view.queryTestID("providers-picker") !== null, "picker open");
    await click(view.byTestID("providers-picker-custom"));
    await waitFor(
      () => document.querySelector('[data-testid^="provider-row-provider-draft-"]') !== null,
      "new draft row",
    );
    await click(view.byTestID("settings-close-button"));
    await waitFor(() => view.queryTestID("providers-dirty-dialog") !== null, "new draft close guard");
    await click(view.byTestID("providers-dirty-discard"));
    await waitFor(() => view.queryTestID("settings-modal") === null, "modal closed");

    await click(view.byTestID("open-provider-settings"));
    await waitFor(() => view.queryTestID("provider-detail-form") !== null, "reopened provider form");
    expect(document.querySelector('[data-testid^="provider-row-provider-draft-"]')).toBeNull();
  });

  test("read-only protection banner exposes reload, open config, copy for Agent, reset confirm and backup toast", async () => {
    const clock = installFakeClock();
    const protection: ProviderProtectionInfo = {
      config_path: "/data/kurobako/providers.json",
      backup_path: "/data/kurobako/providers.json.bak",
      files: [
        {
          file_id: "file-primary",
          target: "primary",
          path: "/data/kurobako/providers.json",
          exists: true,
          parse_error: "invalid JSON: unexpected end",
        },
        {
          file_id: "file-backup",
          target: "backup",
          path: "/data/kurobako/providers.json.bak",
          exists: true,
          parse_error: "unsupported schema_version 0",
        },
      ],
    };
    const backend = installProviderBackend({
      state: { status: "read_only_protected", providers: [], protection },
      onReload: () => ({ status: "ready", providers: [providerA] }),
    });
    const view = await mountSettingsHost();
    await openProviders(view);
    await waitFor(
      () => view.queryTestID("providers-protection-banner") !== null,
      "protection banner",
    );
    const banner = view.byTestID("providers-protection-banner");
    expect(view.queryTestID("providers-rail-list")).toBeNull();
    expect(view.queryTestID("providers-add-button")).toBeNull();
    expect(banner.textContent).toContain("无法读取供应商配置 · 只读保护态");
    expect(banner.textContent).toContain("已暂停配置写入与新任务提交");
    expect(banner.textContent).toContain("重新加载");
    expect(banner.textContent).toContain("打开配置文件");
    expect(banner.textContent).toContain("复制给 Agent");
    expect(banner.textContent).toContain("重置配置");
    const protectionDetails = view.byTestID("providers-protection-details");
    expect(protectionDetails.textContent).not.toContain("无法读取供应商配置 · 只读保护态");
    expect(protectionDetails.textContent).toContain("核对以下配置文件与解析错误");
    expect(view.byTestID("providers-protection-file-primary").textContent).toContain(
      "invalid JSON: unexpected end",
    );
    expect(view.byTestID("providers-protection-file-backup").textContent).toContain(
      "unsupported schema_version 0",
    );

    await click(view.byTestID("providers-action-open-config"));
    await waitFor(() => backend.opened.length === 1, "open config called");
    expect(backend.opened[0]).toEqual({ kind: "primary" });

    await click(view.byTestID("providers-action-copy-agent"));
    await waitFor(() => backend.clipboard.length === 1, "agent prompt copied");
    const prompt = backend.clipboard[0]!;
    expect(prompt).toContain("/data/kurobako/providers.json");
    expect(prompt).toContain("/data/kurobako/providers.json.bak");
    expect(prompt).toContain("invalid JSON: unexpected end");
    expect(prompt).toContain("schema_version: 1");
    expect(prompt).toContain("先保留原文件副本");
    expect(view.byTestID("providers-action-copy-agent").textContent).toContain("已复制");
    expect(document.body.textContent).not.toContain("请帮我检查并修复 Kurobako");
    await clock.advance(2000);
    await waitFor(
      () => view.byTestID("providers-action-copy-agent").textContent?.includes("复制给 Agent") === true,
      "copy feedback reset",
    );

    await click(view.byTestID("providers-action-reload"));
    await waitFor(
      () => view.queryTestID("providers-protection-banner") === null &&
        view.queryTestID("provider-row-prov-a") !== null,
      "reload exits protection",
    );
    expect(lastCall(backend, "Generation.ReloadProviders")).toBeDefined();
    backend.setState({ status: "read_only_protected", providers: [], protection });
    backend.emit("resourceChanged", { resource: "provider", kind: "reloaded", revision: 1 });
    await waitFor(
      () => view.queryTestID("providers-protection-banner") !== null,
      "protection banner restored for reset",
    );

    await click(view.byTestID("providers-action-reset-config"));
    await waitFor(() => view.queryTestID("providers-reset-confirm") !== null, "reset confirm");
    expect(view.byTestID("providers-reset-confirm").textContent).toContain("重置供应商配置？");
    expect(view.byTestID("providers-reset-backup-path-0").textContent).toContain(
      ".corrupt.<timestamp>",
    );
    await click(view.byTestID("providers-reset-backup-copy-0"));
    await waitFor(() => backend.clipboard.length === 2, "backup template copied");
    expect(backend.clipboard[1]).toContain("/data/kurobako/providers.json.corrupt.<timestamp>");
    await click(view.byTestID("providers-reset-confirm-accept"));
    await waitFor(() => view.queryTestID("providers-reset-toast") !== null, "reset toast");
    expect(view.queryTestID("providers-protection-banner")).toBeNull();
    const toast = view.byTestID("providers-reset-toast");
    expect(view.byTestID("providers-reset-toast-path-0").textContent).toBe(
      "/data/kurobako/providers.json.corrupt.20261217T120000.000Z",
    );
    expect(toast.textContent).toContain("已重置配置");
    await click(view.byTestID("providers-reset-toast-copy-0"));
    await waitFor(() => backend.clipboard.length === 3, "actual backup path copied");
    expect(backend.clipboard[2]).toBe(
      "/data/kurobako/providers.json.corrupt.20261217T120000.000Z",
    );
    await click(view.byTestID("providers-reset-toast-dismiss"));
    await waitFor(() => view.queryTestID("providers-reset-toast") === null, "toast dismissed");

    expect(
      providerOpenConfigTarget({
        ...protection,
        files: [
          { ...protection.files[0]!, exists: false },
          { ...protection.files[1]!, exists: true },
        ],
      }),
    ).toEqual({ kind: "backup" });
    expect(
      providerOpenConfigTarget({
        ...protection,
        files: [{ file_id: "corrupt-1", target: "corrupt", path: "/x", exists: true }],
      }),
    ).toEqual({ kind: "corrupt", file_id: "corrupt-1" });
  });

  test("root backup recovery notice shows once per event_id and deep-links into provider settings", async () => {
    const stateA: ProvidersState = {
      status: "recovered_from_backup",
      providers: [providerA],
      recovery: {
        event_id: "event-a",
        corrupt_backup_path: "/data/kurobako/providers.json.corrupt.20261217T100000.000Z",
        corrupt_file_id: "corrupt-a",
        recovered_at: 100,
      },
    };
    const backend = installProviderBackend({ state: stateA });
    const view = await mountSettingsHost();
    await waitFor(
      () => view.queryTestID("providers-recovery-notice") !== null,
      "recovery notice",
    );
    expect(view.byTestID("providers-recovery-notice").textContent).toContain(
      "已从备份恢复供应商配置",
    );
    expect(view.byTestID("providers-recovery-notice").textContent).toContain(
      "/data/kurobako/providers.json.corrupt.20261217T100000.000Z",
    );
    await click(view.byTestID("providers-recovery-dismiss"));
    await waitFor(() => view.queryTestID("providers-recovery-notice") === null, "notice dismissed");

    await flushMicrotasks();
    backend.emit("resourceChanged", { resource: "provider", kind: "reloaded", revision: 1 });
    await flushMicrotasks(2);
    expect(view.queryTestID("providers-recovery-notice")).toBeNull();

    backend.setState({
      ...stateA,
      recovery: {
        event_id: "event-b",
        corrupt_backup_path: "/data/kurobako/providers.json.corrupt.20261217T110000.000Z",
        corrupt_file_id: "corrupt-b",
        recovered_at: 200,
      },
    });
    backend.emit("resourceChanged", { resource: "provider", kind: "reloaded", revision: 2 });
    await waitFor(
      () => view.queryTestID("providers-recovery-notice") !== null,
      "new recovery event shown",
    );
    expect(view.byTestID("providers-recovery-notice").textContent).toContain(
      "/data/kurobako/providers.json.corrupt.20261217T110000.000Z",
    );
    await click(view.byTestID("providers-recovery-open-settings"));
    await waitFor(
      () => view.queryTestID("settings-providers-pane") !== null,
      "deep-linked settings providers",
    );
    expect(view.byTestID("settings-nav-providers").getAttribute("aria-current")).toBe("page");
  });

  test("reset failure keeps confirm dialog open with inline alert, retry succeeds, and agent prompt localizes", async () => {
    const protection: ProviderProtectionInfo = {
      config_path: "/data/kurobako/providers.json",
      backup_path: "/data/kurobako/providers.json.bak",
      files: [
        {
          file_id: "primary",
          target: "primary",
          path: "/data/kurobako/providers.json",
          exists: true,
          parse_error: "invalid JSON",
        },
      ],
    };
    setLocaleForTest("en");
    const enPrompt = buildProtectionAgentPrompt(protection);
    expect(enPrompt).toContain("Primary file: /data/kurobako/providers.json");
    expect(enPrompt).toContain("Parse errors:");
    expect(enPrompt).not.toContain("主文件");
    setLocaleForTest("zh-Hans");

    let failOnce = true;
    installProviderBackend({
      state: { status: "read_only_protected", providers: [], protection },
      onReset: () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("disk read-only");
        }
        return {
          backups: [],
          state: { status: "ready", providers: [] },
        };
      },
    });
    const view = await mountSettingsHost();
    await openProviders(view);
    await waitFor(() => view.queryTestID("providers-protection-banner") !== null, "protection banner");

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => Promise.reject(new Error("denied")) },
    });
    await click(view.byTestID("providers-action-copy-agent"));
    await flushMicrotasks(2);
    expect(view.byTestID("providers-action-copy-agent").textContent).toContain("复制给 Agent");

    await click(view.byTestID("providers-action-reset-config"));
    await waitFor(() => view.queryTestID("providers-reset-confirm") !== null, "reset confirm");
    await click(view.byTestID("providers-reset-confirm-accept"));
    await waitFor(
      () => view.queryTestID("providers-reset-confirm-error") !== null,
      "inline reset error",
    );
    expect(view.queryTestID("providers-reset-confirm")).not.toBeNull();
    expect(view.byTestID("providers-reset-confirm-error").getAttribute("role")).toBe("alert");

    await click(view.byTestID("providers-reset-confirm-accept"));
    await waitFor(() => view.queryTestID("providers-reset-confirm") === null, "reset closed on retry");
    expect(view.queryTestID("providers-protection-banner")).toBeNull();
  });
});

