import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type {
  ProviderModelView,
  TextCapabilities,
  TextCapabilitiesView,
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
  registerTextResolution,
  unlinkedView,
  type Backend,
} from "./helpers/modelCatalogBackend";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";

useZhLocale();

const CLAUDE_BASELINE: TextCapabilities = {
  vision: true,
  reasoning: true,
  supported_efforts: ["low", "medium", "high", "max"],
  default_effort: "high",
  max_output_tokens: 64000,
};
const CLAUDE_EFFECTIVE: TextCapabilitiesView = {
  vision: true,
  reasoning: true,
  available_efforts: ["low", "medium", "high", "max"],
  enabled_efforts: ["low", "medium", "high", "max"],
  default_effort: "high",
  max_output_tokens: 64000,
};
const DEEPSEEK_BASELINE: TextCapabilities = {
  vision: false,
  reasoning: true,
  supported_efforts: ["low", "high", "max"],
  default_effort: "high",
  max_output_tokens: 163840,
};
const DEEPSEEK_EFFECTIVE: TextCapabilitiesView = {
  vision: false,
  reasoning: true,
  available_efforts: ["low", "high", "max"],
  enabled_efforts: ["low", "high", "max"],
  default_effort: "high",
  max_output_tokens: 163840,
};
const QWEN_BASELINE: TextCapabilities = {
  vision: true,
  reasoning: true,
  supported_efforts: ["high", "max"],
  default_effort: "high",
  max_output_tokens: 32768,
};
const QWEN_EFFECTIVE: TextCapabilitiesView = {
  vision: true,
  reasoning: true,
  available_efforts: ["high", "max"],
  enabled_efforts: ["high", "max"],
  default_effort: "high",
  max_output_tokens: 32768,
};
const MINIMAX_BASELINE: TextCapabilities = {
  vision: true,
  reasoning: true,
  supported_efforts: ["off", "low", "high", "max"],
  default_effort: "high",
  max_output_tokens: 65536,
};
const MINIMAX_EFFECTIVE: TextCapabilitiesView = {
  vision: true,
  reasoning: true,
  available_efforts: ["off", "low", "high", "max"],
  enabled_efforts: ["off", "low", "high", "max"],
  default_effort: "high",
  max_output_tokens: 65536,
};

function linkedView(
  sameAs: string,
  baseline: TextCapabilities,
  effective: TextCapabilitiesView,
  options: {
    status?: TextModelView["same_as_status"];
    overrides?: TextOverrides;
    effectiveOverrides?: Partial<TextCapabilitiesView>;
  } = {},
): TextModelView {
  const effectiveView = structuredClone(effective);
  if (options.effectiveOverrides) {
    Object.assign(effectiveView, options.effectiveOverrides);
  }
  return {
    same_as: sameAs,
    same_as_status: options.status ?? "resolved",
    baseline: structuredClone(baseline),
    ...(options.overrides ? { overrides: structuredClone(options.overrides) } : {}),
    effective: effectiveView,
  };
}

function claudeView(
  overrides?: TextOverrides,
  effectiveOverrides?: Partial<TextCapabilitiesView>,
): TextModelView {
  return linkedView("claude-sonnet", CLAUDE_BASELINE, CLAUDE_EFFECTIVE, {
    ...(overrides ? { overrides } : {}),
    ...(effectiveOverrides ? { effectiveOverrides } : {}),
  });
}

function deepseekView(
  options: {
    status?: TextModelView["same_as_status"];
    overrides?: TextOverrides;
    effectiveOverrides?: Partial<TextCapabilitiesView>;
  } = {},
): TextModelView {
  return linkedView("deepseek-3.2", DEEPSEEK_BASELINE, DEEPSEEK_EFFECTIVE, options);
}

function qwenView(
  overrides?: TextOverrides,
  effectiveOverrides?: Partial<TextCapabilitiesView>,
): TextModelView {
  return linkedView("qwen3", QWEN_BASELINE, QWEN_EFFECTIVE, {
    ...(overrides ? { overrides } : {}),
    ...(effectiveOverrides ? { effectiveOverrides } : {}),
  });
}

function minimaxView(): TextModelView {
  return linkedView("MiniMax-M3", MINIMAX_BASELINE, MINIMAX_EFFECTIVE);
}

function resolutionOf(
  text: TextModelView,
  options: { defaultProtocol?: string; displayName?: string } = {},
): TextModelResolution {
  return {
    text,
    ...(options.defaultProtocol ? { default_protocol: options.defaultProtocol } : {}),
    display_name: options.displayName ?? text.same_as ?? "",
  };
}

function registerWriterFixtures(): void {
  registerTextResolution(
    "writer-alias",
    { same_as: "claude-sonnet" },
    resolutionOf(claudeView(), {
      defaultProtocol: "llm/anthropic_messages",
      displayName: "writer-alias",
    }),
  );
  registerTextResolution(
    "writer-alias",
    { same_as: "claude-sonnet", overrides: { disabled_efforts: ["low"] } },
    resolutionOf(
      claudeView({ disabled_efforts: ["low"] }, { enabled_efforts: ["medium", "high", "max"] }),
      { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
    ),
  );
  registerTextResolution(
    "writer-alias",
    { same_as: "claude-sonnet", overrides: { disabled_efforts: ["low", "medium"] } },
    resolutionOf(
      claudeView({ disabled_efforts: ["low", "medium"] }, { enabled_efforts: ["high", "max"] }),
      { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
    ),
  );
  registerTextResolution(
    "writer-alias",
    {
      same_as: "claude-sonnet",
      overrides: { disabled_efforts: ["low", "medium", "high"] },
    },
    resolutionOf(
      claudeView(
        { disabled_efforts: ["low", "medium", "high"] },
        { enabled_efforts: ["max"], default_effort: "max" },
      ),
      { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
    ),
  );
  registerTextResolution(
    "writer-alias",
    {},
    resolutionOf(unlinkedView(undefined), { displayName: "writer-alias" }),
  );
}

function registerAddModeFixtures(): void {
  registerTextResolution(
    "relay-claude",
    undefined,
    resolutionOf(claudeView(), {
      defaultProtocol: "llm/anthropic_messages",
      displayName: "relay-claude",
    }),
  );
  registerTextResolution(
    "relay-claude",
    { same_as: "deepseek-3.2" },
    resolutionOf(deepseekView(), {
      defaultProtocol: "llm/openai_chat",
      displayName: "relay-claude",
    }),
  );
  registerTextResolution(
    "relay-claude",
    {},
    resolutionOf(unlinkedView(undefined), { displayName: "relay-claude" }),
  );
}

function registerOrphanFixtures(): void {
  registerTextResolution(
    "orphan-writer",
    { same_as: "deepseek-3.2", overrides: { vision: true } },
    resolutionOf(
      deepseekView({
        status: "missing",
        overrides: { vision: true },
        effectiveOverrides: { vision: true },
      }),
      { displayName: "orphan-writer" },
    ),
  );
  registerTextResolution(
    "orphan-writer",
    { same_as: "qwen3" },
    resolutionOf(qwenView(), {
      defaultProtocol: "llm/openai_chat",
      displayName: "orphan-writer",
    }),
  );
}

registerWriterFixtures();
registerAddModeFixtures();
registerOrphanFixtures();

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

function customProvider(models: ProviderModelView[] = []) {
  return makeProvider({
    id: "prov-custom",
    name: "自定义站",
    preset_id: "",
    site_id: "",
    base_url: "https://relay.example.com/v1",
    effective_base_url: "https://relay.example.com/v1",
    models,
  });
}

function textModelView(overrides: Partial<ProviderModelView> = {}): ProviderModelView {
  return {
    model_id: "writer-alias",
    display_name: "别名编剧",
    alias: "别名编剧",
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
    ...overrides,
  };
}

async function openAddTextModal(view: Awaited<ReturnType<typeof mountHost>>) {
  await click(view.byTestID("providers-add-model-button"));
  await waitFor(() => view.queryTestID("provider-model-modal") !== null, "model modal");
  await click(view.byTestID("provider-model-modal-kind-text"));
}

async function openEditModal(view: Awaited<ReturnType<typeof mountHost>>, modelID: string) {
  await click(view.byTestID(`provider-model-menu-${modelID}`));
  await waitFor(
    () => document.querySelector(`[data-testid="provider-model-menu-content-${modelID}"]`) !== null,
    "row menu",
  );
  await click(view.byTestID(`provider-model-configure-${modelID}`));
  await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit modal");
}

async function chooseSameAsOption(
  view: Awaited<ReturnType<typeof mountHost>>,
  optionID: string,
  search: string,
) {
  await click(view.byTestID("provider-model-modal-same-as-select"));
  await waitFor(
    () => view.queryTestID("provider-model-modal-same-as-popup") !== null,
    "same-as popup",
  );
  const searchInput = view.byTestID<HTMLInputElement>("provider-model-modal-same-as-search");
  if (search) await setInput(searchInput, search);
  await waitFor(
    () => view.queryTestID(`provider-model-modal-same-as-option-${optionID}`) !== null,
    `same-as option ${optionID}`,
  );
  await click(view.byTestID(`provider-model-modal-same-as-option-${optionID}`));
  await waitFor(
    () => view.queryTestID("provider-model-modal-same-as-popup") === null,
    "same-as popup close",
  );
}

function callArg<Value>(backend: Backend, method: string, index = -1): Value {
  const matches = backend.calls.filter((entry) => entry.method === method);
  const target = index < 0 ? matches.at(index) : matches[index];
  if (!target) throw new Error(`missing call ${method}`);
  return target.args[0] as Value;
}

function updateCount(backend: Backend): number {
  return backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("settings text model same-as", () => {
  test("editing keeps API protocol, switching same-as resets overrides, and last effort stays selected", async () => {
    const provider = customProvider([
      textModelView({
        text: linkedView("qwen3", QWEN_BASELINE, QWEN_EFFECTIVE, {
          overrides: {
            vision: false,
            disabled_efforts: ["high"],
            max_output_tokens: 16384,
          },
          effectiveOverrides: {
            vision: false,
            available_efforts: ["high", "max"],
            enabled_efforts: ["max"],
            default_effort: "max",
            max_output_tokens: 16384,
          },
        }),
      }),
    ]);
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    await openEditModal(view, "writer-alias");
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("false");
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value).toBe("16384");
    expect(view.byTestID("provider-model-modal-effort-high").getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(view.byTestID("provider-model-modal-effort-max").getAttribute("aria-pressed")).toBe(
      "true",
    );

    await chooseSameAsOption(view, "claude-sonnet", "");
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-effort-low").getAttribute("aria-pressed") === "true",
      "switched model efforts default on",
    );
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("true");
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value).toBe("");
    for (const level of ["low", "medium", "high", "max"]) {
      expect(
        view.byTestID(`provider-model-modal-effort-${level}`).getAttribute("aria-pressed"),
      ).toBe("true");
    }
    for (const level of ["off", "minimal", "xhigh"]) {
      expect(view.queryTestID(`provider-model-modal-effort-${level}`)).toBeNull();
    }
    // Edit mode never rewrites the user's API protocol from default_protocol.
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );

    await click(view.byTestID("provider-model-modal-effort-low"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-effort-low").getAttribute("aria-pressed") === "false",
      "low hidden",
    );
    await click(view.byTestID("provider-model-modal-effort-medium"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-effort-medium").getAttribute("aria-pressed") ===
        "false",
      "medium hidden",
    );
    await click(view.byTestID("provider-model-modal-effort-high"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-effort-high").getAttribute("aria-pressed") === "false",
      "high hidden",
    );
    await click(view.byTestID("provider-model-modal-effort-max"));
    expect(view.byTestID("provider-model-modal-effort-max").getAttribute("aria-pressed")).toBe(
      "true",
    );
    await click(view.byTestID("provider-model-modal-effort-high"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-effort-high").getAttribute("aria-pressed") === "true",
      "high restored",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "edit modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(() => updateCount(backend) === 1, "first save");
    const saved = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const savedModel = saved.models.find((model) => model.model_id === "writer-alias")!;
    expect(savedModel.binding).toBe("llm/openai_chat");
    expect(savedModel.text).toEqual({
      same_as: "claude-sonnet",
      overrides: { disabled_efforts: ["low", "medium"] },
    });

    await openEditModal(view, "writer-alias");
    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-same-as-select").textContent?.includes("无") === true,
      "same-as cleared",
    );
    await waitFor(
      () => view.byTestID("provider-model-modal-vision").getAttribute("aria-checked") === "false",
      "cleared capabilities reset",
    );
    expect(view.byTestID<HTMLInputElement>("provider-model-modal-max-output").value).toBe("");
    expect(view.queryTestID("provider-model-modal-same-as-clear")).toBeNull();
    expect(view.queryTestID("provider-model-modal-efforts")).toBeNull();
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "cleared modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(() => updateCount(backend) === 2, "second save");
    const secondSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const clearedModel = secondSave.models.find((model) => model.model_id === "writer-alias")!;
    expect(clearedModel.text).toEqual({});
    expect(clearedModel.binding).toBe("llm/openai_chat");

    await openEditModal(view, "writer-alias");
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(view.queryTestID("provider-model-modal-same-as-clear")).toBeNull();
    expect(view.queryTestID("provider-model-modal-same-as-missing")).toBeNull();
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("false");
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  test("add mode preselects protocol once, protects manual choice, and searches references by name or ID", async () => {
    const backend = installBackend({ status: "ready", providers: [customProvider()] });
    const view = await mountHost();
    await openAddTextModal(view);

    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    await setInput(view.byTestID("provider-model-modal-id"), "relay-claude");
    await waitFor(
      () =>
        view
          .byTestID("provider-model-modal-same-as-select")
          .textContent?.includes("Claude Sonnet") === true,
      "auto-matched same-as",
    );
    await waitFor(
      () =>
        view
          .byTestID("provider-model-modal-binding-select")
          .textContent?.includes("Anthropic Messages") === true,
      "auto-selected protocol",
    );

    await click(view.byTestID("provider-model-modal-binding-select"));
    await waitFor(
      () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
      "protocol popup",
    );
    await click(view.byTestID("provider-model-modal-binding-option-llm/openai_responses"));
    await waitFor(
      () =>
        view
          .byTestID("provider-model-modal-binding-select")
          .textContent?.includes("OpenAI Responses") === true,
      "manual protocol",
    );

    await click(view.byTestID("provider-model-modal-same-as-select"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-same-as-popup") !== null,
      "same-as popup",
    );
    const searchInput = view.byTestID<HTMLInputElement>("provider-model-modal-same-as-search");
    expect(searchInput.placeholder).toBe("搜索模型名称或 ID");
    await setInput(searchInput, "sonnet");
    await waitFor(
      () =>
        view.queryTestID("provider-model-modal-same-as-option-claude-sonnet") !== null &&
        view.queryTestID("provider-model-modal-same-as-option-qwen3") === null,
      "search by name",
    );
    await setInput(searchInput, "DEEP");
    await waitFor(
      () =>
        view.queryTestID("provider-model-modal-same-as-option-deepseek-3.2") !== null &&
        view.queryTestID("provider-model-modal-same-as-option-claude-sonnet") === null,
      "search by ID",
    );
    await click(view.byTestID("provider-model-modal-same-as-option-deepseek-3.2"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-same-as-popup") === null,
      "same-as popup closed",
    );
    await waitFor(
      () =>
        view
          .byTestID("provider-model-modal-same-as-select")
          .textContent?.includes("DeepSeek 3.2") === true,
      "deepseek selected",
    );
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Responses",
    );

    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-same-as-select").textContent?.includes("无") === true,
      "same-as cleared in add mode",
    );
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Responses",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(() => updateCount(backend) === 1, "provider saved");
    const saved = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.binding).toBe("llm/openai_responses");
    expect(model.text).toEqual({});
  });

  test("missing reference warns in the row, explains in the modal, saves lossless, and repairs in place", async () => {
    const provider = customProvider([
      textModelView({
        model_id: "healthy-writer",
        display_name: "Healthy",
        alias: "Healthy",
        text: minimaxView(),
      }),
      textModelView({
        model_id: "orphan-writer",
        display_name: "orphan-writer",
        alias: undefined,
        text: deepseekView({ status: "missing" }),
      }),
    ]);
    const backend = installBackend({ status: "ready", providers: [provider] });
    const view = await mountHost();

    const healthyRow = view.byTestID("provider-model-row-healthy-writer");
    expect(healthyRow.textContent).not.toContain("关联的");
    expect(healthyRow.textContent).not.toContain("等同于");
    expect(view.queryTestID("provider-model-same-as-missing-healthy-writer")).toBeNull();

    const orphanRow = view.byTestID("provider-model-row-orphan-writer");
    expect(orphanRow.textContent).toContain("OpenAI Chat");
    expect(orphanRow.textContent).toContain("关联的 deepseek-3.2 已不在 models.dev 中");
    const warning = view.byTestID("provider-model-same-as-missing-orphan-writer");
    expect(warning.querySelector("svg")).not.toBeNull();
    await act(async () => {
      warning.focus();
    });
    await waitFor(
      () =>
        document
          .querySelector(".ui-tooltip-popup")
          ?.textContent?.includes(
            "models.dev 中已找不到 deepseek-3.2，现有能力设置仍可正常使用，但不会再自动更新",
          ) === true,
      "missing tooltip",
    );

    await openEditModal(view, "orphan-writer");
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "deepseek-3.2",
    );
    expect(view.queryTestID("provider-model-modal-same-as-missing")?.textContent).toBe("失效");
    expect(view.byTestID("provider-model-modal-same-as-missing-notice").textContent).toBe(
      "models.dev 中已找不到 deepseek-3.2，现有能力设置仍可正常使用，但不会再自动更新",
    );
    for (const level of ["low", "high", "max"]) {
      expect(view.queryTestID(`provider-model-modal-effort-${level}`)).not.toBeNull();
    }

    await click(view.byTestID("provider-model-modal-vision"));
    await waitFor(
      () => view.byTestID("provider-model-modal-vision").getAttribute("aria-checked") === "true",
      "vision override applied",
    );
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "deepseek-3.2",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "missing modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(() => updateCount(backend) === 1, "lossless save");
    const lossless = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const orphanSaved = lossless.models.find((model) => model.model_id === "orphan-writer")!;
    expect(orphanSaved.text).toEqual({
      same_as: "deepseek-3.2",
      overrides: { vision: true },
    });
    expect(view.byTestID("provider-model-row-orphan-writer").textContent).toContain(
      "关联的 deepseek-3.2 已不在 models.dev 中",
    );

    await openEditModal(view, "orphan-writer");
    await chooseSameAsOption(view, "qwen3", "qwen");
    await waitFor(
      () =>
        view.byTestID("provider-model-modal-same-as-select").textContent?.includes("Qwen 3") ===
        true,
      "missing reference repaired",
    );
    expect(view.queryTestID("provider-model-modal-same-as-missing")).toBeNull();
    expect(view.queryTestID("provider-model-modal-same-as-missing-notice")).toBeNull();
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "repaired modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(() => updateCount(backend) === 2, "repaired save");
    const repaired = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const repairedModel = repaired.models.find((model) => model.model_id === "orphan-writer")!;
    expect(repairedModel.text).toEqual({ same_as: "qwen3" });
    expect(view.queryTestID("provider-model-same-as-missing-orphan-writer")).toBeNull();
    expect(view.byTestID("provider-model-row-orphan-writer").textContent).not.toContain("关联的");
  });
});
