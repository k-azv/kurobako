import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type {
  ProviderModelView,
  ProviderSummary,
  ResolveTextModelInput,
  TextCapabilities,
  TextCapabilitiesView,
  TextModelResolution,
  TextModelView,
  UpdateProviderInput,
} from "@/mygo";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { installBackend, unlinkedView } from "./helpers/modelCatalogBackend";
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

function linkedView(
  sameAs: string,
  baseline: TextCapabilities,
  effective: TextCapabilitiesView,
): TextModelView {
  return {
    same_as: sameAs,
    same_as_status: "resolved",
    baseline: structuredClone(baseline),
    effective: structuredClone(effective),
  };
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

const CLAUDE_RESOLUTION = resolutionOf(
  linkedView("claude-sonnet", CLAUDE_BASELINE, CLAUDE_EFFECTIVE),
  { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
);
const QWEN_RESOLUTION = resolutionOf(
  linkedView("qwen3", QWEN_BASELINE, QWEN_EFFECTIVE),
  { defaultProtocol: "llm/openai_chat", displayName: "writer-alias" },
);
const UNLINKED_RESOLUTION = resolutionOf(unlinkedView(undefined), {
  displayName: "relay-claude",
});

interface PendingResolve {
  input: ResolveTextModelInput;
  resolve: (resolution: TextModelResolution) => void;
}

function installControlledBackend(
  providers: ProviderSummary[],
  respond?: (input: ResolveTextModelInput) => TextModelResolution | undefined,
) {
  const requests: ResolveTextModelInput[] = [];
  const pending: PendingResolve[] = [];
  const backend = installBackend(
    { status: "ready", providers },
    {
      resolveTextModel: (input) => {
        requests.push(structuredClone(input));
        const immediate = respond?.(input);
        if (immediate) return Promise.resolve(structuredClone(immediate));
        return new Promise<TextModelResolution>((resolve) => {
          pending.push({ input: structuredClone(input), resolve });
        });
      },
    },
  );
  return { backend, requests, pending };
}

async function resolvePendingAt(
  pending: PendingResolve[],
  index: number,
  resolution: TextModelResolution,
): Promise<void> {
  const [target] = pending.splice(index, 1);
  if (!target) throw new Error(`missing pending resolve at ${index}`);
  await act(async () => {
    target.resolve(structuredClone(resolution));
    await Promise.resolve();
  });
  await flushMicrotasks(2);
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

function customProvider(models: ProviderModelView[] = []): ProviderSummary {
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

async function pasteInput(element: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new Event("paste", { bubbles: true }));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function blurInput(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

async function chooseProtocol(
  view: Awaited<ReturnType<typeof mountHost>>,
  binding: string,
  label: string,
): Promise<void> {
  await click(view.byTestID("provider-model-modal-binding-select"));
  await waitFor(
    () => document.querySelector('[data-testid="provider-model-modal-binding-popup"]') !== null,
    "protocol popup",
  );
  await click(view.byTestID(`provider-model-modal-binding-option-${binding}`));
  await waitFor(
    () =>
      view.byTestID("provider-model-modal-binding-select").textContent?.includes(label) === true,
    `protocol ${label}`,
  );
}

async function chooseSameAsOption(
  view: Awaited<ReturnType<typeof mountHost>>,
  optionID: string,
  search = "",
): Promise<void> {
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

async function saveProvider(
  view: Awaited<ReturnType<typeof mountHost>>,
  backend: ReturnType<typeof installControlledBackend>["backend"],
): Promise<UpdateProviderInput> {
  await click(view.byTestID("providers-save-button"));
  await waitFor(
    () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
    "provider saved",
  );
  const matches = backend.calls.filter(
    (entry) => entry.method === "Generation.UpdateProvider",
  );
  return matches.at(-1)!.args[0] as UpdateProviderInput;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("settings text model live match", () => {
  test("add mode debounces model ID matching by 220ms before resolving", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay");
    await clock.advance(150);
    await setInput(idInput, "relay-claude");
    await clock.advance(219);
    expect(requests).toHaveLength(0);

    await clock.advance(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });
    expect(requests[0]?.text).toBeUndefined();

    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "Anthropic Messages",
    );
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("true");
    clock.restore();
  });

  test("unmatched model ID leaves same-as empty", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "unknown-alias");
    await clock.advance(220);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, UNLINKED_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("false");
    clock.restore();
  });

  test("IME composition skips matching until compositionend resolves current input", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await act(async () => {
      idInput.focus();
      idInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await setInput(idInput, "relay-claude");
    await clock.advance(600);
    expect(requests).toHaveLength(0);

    await act(async () => {
      idInput.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "relay-claude" }),
      );
    });
    await clock.advance(219);
    expect(requests).toHaveLength(0);
    await clock.advance(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });

    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    clock.restore();
  });

  test("paste triggers immediate matching without waiting for debounce", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await pasteInput(idInput, "relay-claude");
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });

    await clock.advance(500);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    clock.restore();
  });

  test("blur triggers immediate matching for a pending model input", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await blurInput(idInput);
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });

    await clock.advance(500);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    clock.restore();
  });

  test("confirm settles pending debounce and preselected protocol before submitting", async () => {
    const { backend, requests, pending } = installControlledBackend(
      [customProvider()],
      (input) => (input.text ? CLAUDE_RESOLUTION : undefined),
    );
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });
    expect(requests[0]?.text).toBeUndefined();
    expect(view.queryTestID("provider-model-modal")).not.toBeNull();

    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({ same_as: "claude-sonnet" });
    expect(view.queryTestID("provider-model-modal")).toBeNull();
    clock.restore();

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({ same_as: "claude-sonnet" });
    expect(model.binding).toBe("llm/anthropic_messages");
  });

  test("confirm awaits an in-flight auto match without sending a duplicate request", async () => {
    const { requests, pending } = installControlledBackend(
      [customProvider()],
      (input) => (input.text ? CLAUDE_RESOLUTION : undefined),
    );
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    expect(requests).toHaveLength(1);

    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    expect(view.queryTestID("provider-model-modal")).not.toBeNull();

    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({ same_as: "claude-sonnet" });
    expect(view.queryTestID("provider-model-modal")).toBeNull();
    clock.restore();
  });

  test("late response for input A is dropped while input B is still debouncing", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    expect(requests).toHaveLength(1);
    await setInput(idInput, "qwen-alias");
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );

    await clock.advance(220);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ model_id: "qwen-alias" });
    await resolvePendingAt(pending, 0, QWEN_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
    clock.restore();
  });

  test("late response for input A cannot overwrite input B after B resolves", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    await setInput(idInput, "qwen-alias");
    await clock.advance(220);
    expect(requests).toHaveLength(2);

    await resolvePendingAt(pending, 1, QWEN_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
    expect(view.queryTestID("provider-model-modal-effort-low")).toBeNull();
    clock.restore();
  });

  test("manual same-as selection preempts an in-flight auto match", async () => {
    const { requests, pending } = installControlledBackend(
      [customProvider()],
      (input) => (input.text?.same_as === "qwen3" ? QWEN_RESOLUTION : undefined),
    );
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    expect(requests).toHaveLength(1);
    clock.restore();

    await chooseSameAsOption(view, "qwen3");
    await waitFor(
      () =>
        view
          .byTestID("provider-model-modal-same-as-select")
          .textContent?.includes("Qwen 3") === true,
      "manual same-as selected",
    );
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
    expect(view.queryTestID("provider-model-modal-effort-low")).toBeNull();
  });

  test("clearing same-as preempts an in-flight same-as selection", async () => {
    const { requests, pending } = installControlledBackend([customProvider()], (input) => {
      if (input.text && Object.keys(input.text).length === 0) return UNLINKED_RESOLUTION;
      return undefined;
    });
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    clock.restore();
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );

    await chooseSameAsOption(view, "qwen3");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({ same_as: "qwen3" });
    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await flushMicrotasks(2);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(requests).toHaveLength(3);
    expect(requests[2]?.text).toEqual({});

    await resolvePendingAt(pending, 0, QWEN_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(view.queryTestID("provider-model-modal-efforts")).toBeNull();
  });

  test("manual protocol choice survives an in-flight auto match response", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    expect(requests).toHaveLength(1);
    clock.restore();

    await chooseProtocol(view, "llm/openai_responses", "OpenAI Responses");
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("true");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Responses",
    );
  });

  test("clearing same-as then blurring and confirming keeps manual text config", async () => {
    const { backend, requests, pending } = installControlledBackend(
      [customProvider()],
      (input) => {
        if (input.text && Object.keys(input.text).length === 0) return UNLINKED_RESOLUTION;
        return undefined;
      },
    );
    const view = await mountHost();
    await openAddTextModal(view);
    const clock = installFakeClock();
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await setInput(idInput, "relay-claude");
    await clock.advance(220);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );

    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await flushMicrotasks(2);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");
    expect(requests).toHaveLength(2);

    await blurInput(idInput);
    await clock.advance(500);
    expect(requests).toHaveLength(2);

    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(2);
    expect(view.queryTestID("provider-model-modal")).toBeNull();
    expect(requests).toHaveLength(3);
    expect(requests[2]?.text).toEqual({});
    clock.restore();

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({});
  });

  test("edit mode never auto matches by model ID", async () => {
    const provider = customProvider([
      textModelView({
        text: linkedView("qwen3", QWEN_BASELINE, QWEN_EFFECTIVE),
      }),
    ]);
    const { requests } = installControlledBackend([provider]);
    const view = await mountHost();
    await openEditModal(view, "writer-alias");
    await flushMicrotasks(2);
    expect(requests).toHaveLength(0);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("Qwen 3");
    expect(view.byTestID("provider-model-modal-binding-select").textContent).toContain(
      "OpenAI Chat",
    );
  });

  test("switching from video to text with a typed model ID starts live matching", async () => {
    const { requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await click(view.byTestID("providers-add-model-button"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "model modal");
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");
    await setInput(idInput, "relay-claude");
    await flushMicrotasks(1);
    expect(requests).toHaveLength(0);

    await click(view.byTestID("provider-model-modal-kind-text"));
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model_id: "relay-claude" });
    expect(requests[0]?.text).toBeUndefined();

    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("true");
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      view
        .byTestID<HTMLInputElement>("provider-model-modal-max-output")
        .getAttribute("placeholder"),
    ).toBe("64000");
  });

  test("rapid vision and reasoning clicks before resolution keep both overrides", async () => {
    const plainBaseline: TextCapabilities = {
      vision: false,
      reasoning: false,
      supported_efforts: ["high"],
      default_effort: "high",
      max_output_tokens: 64000,
    };
    const plainEffective: TextCapabilitiesView = {
      vision: false,
      reasoning: false,
      available_efforts: ["high"],
      enabled_efforts: ["high"],
      default_effort: "high",
      max_output_tokens: 64000,
    };
    const plainResolution = resolutionOf(
      linkedView("claude-sonnet", plainBaseline, plainEffective),
      { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
    );
    const bothResolution = resolutionOf(
      {
        ...linkedView("claude-sonnet", plainBaseline, {
          ...plainEffective,
          vision: true,
          reasoning: true,
        }),
        overrides: { vision: true, reasoning: true },
      },
      { defaultProtocol: "llm/anthropic_messages", displayName: "writer-alias" },
    );
    let deferExplicit = true;
    const { backend, requests, pending } = installControlledBackend(
      [customProvider()],
      (input) => {
        if (!input.text) return undefined;
        return deferExplicit ? undefined : bothResolution;
      },
    );
    const view = await mountHost();
    await openAddTextModal(view);
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await pasteInput(idInput, "relay-claude");
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, plainResolution);
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(view.byTestID("provider-model-modal-reasoning").getAttribute("aria-checked")).toBe(
      "false",
    );

    await click(view.byTestID("provider-model-modal-vision"));
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({ same_as: "claude-sonnet", overrides: { vision: true } });

    await click(view.byTestID("provider-model-modal-reasoning"));
    expect(requests).toHaveLength(3);
    expect(requests[2]?.text).toEqual({
      same_as: "claude-sonnet",
      overrides: { vision: true, reasoning: true },
    });

    await resolvePendingAt(pending, 1, bothResolution);
    deferExplicit = false;
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    expect(requests).toHaveLength(4);
    expect(requests[3]?.model_id).toBe("relay-claude");
    expect(requests[3]?.text).toEqual({
      same_as: "claude-sonnet",
      overrides: { vision: true, reasoning: true },
    });

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({
      same_as: "claude-sonnet",
      overrides: { vision: true, reasoning: true },
    });
  });

  test("clearing same-as then editing before response keeps overrides against old baseline", async () => {
    const clearedResolution = resolutionOf(
      unlinkedView(
        { max_output_tokens: 64000, vision: true },
        { vision: true, max_output_tokens: 64000 },
      ),
      { displayName: "relay-claude" },
    );
    const { backend, requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await pasteInput(idInput, "relay-claude");
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );

    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await flushMicrotasks(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({});

    await setInput(view.byTestID<HTMLInputElement>("provider-model-modal-max-output"), "64000");
    await click(view.byTestID("provider-model-modal-vision"));
    await flushMicrotasks(1);
    expect(requests).toHaveLength(4);
    expect(requests[2]?.text).toEqual({ overrides: { max_output_tokens: 64000 } });
    expect(requests[3]?.text).toEqual({
      overrides: { max_output_tokens: 64000, vision: true },
    });

    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(1);
    await resolvePendingAt(pending, 2, clearedResolution);
    await waitFor(() => requests.length === 5, "submit resolve");
    await resolvePendingAt(pending, 2, clearedResolution);
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    expect(requests[3]?.text).toEqual({
      overrides: { max_output_tokens: 64000, vision: true },
    });
    expect(requests[4]?.model_id).toBe("relay-claude");
    expect(requests[4]?.text).toEqual({
      overrides: { max_output_tokens: 64000, vision: true },
    });

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({
      overrides: { max_output_tokens: 64000, vision: true },
    });
    expect(model.text?.same_as).toBeUndefined();
  });

  test("turning off vision while switching same-as is pending keeps the override", async () => {
    const qwenNoVisionResolution = resolutionOf(
      {
        ...linkedView("qwen3", QWEN_BASELINE, { ...QWEN_EFFECTIVE, vision: false }),
        overrides: { vision: false },
      },
      { defaultProtocol: "llm/openai_chat", displayName: "writer-alias" },
    );
    const { backend, requests, pending } = installControlledBackend([customProvider()]);
    const view = await mountHost();
    await openAddTextModal(view);
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await pasteInput(idInput, "relay-claude");
    await flushMicrotasks(1);
    expect(requests).toHaveLength(1);
    await resolvePendingAt(pending, 0, CLAUDE_RESOLUTION);
    expect(view.byTestID("provider-model-modal-vision").getAttribute("aria-checked")).toBe("true");

    await chooseSameAsOption(view, "qwen3");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({ same_as: "qwen3" });

    await click(view.byTestID("provider-model-modal-vision"));
    expect(requests).toHaveLength(3);
    expect(requests[2]?.text).toEqual({
      same_as: "qwen3",
      overrides: { vision: false },
    });

    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(1);
    await resolvePendingAt(pending, 1, qwenNoVisionResolution);
    await waitFor(() => requests.length === 4, "confirm resolve");
    expect(requests[3]?.text).toEqual({
      same_as: "qwen3",
      overrides: { vision: false },
    });
    await resolvePendingAt(pending, 1, qwenNoVisionResolution);
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    await resolvePendingAt(pending, 0, qwenNoVisionResolution);

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({
      same_as: "qwen3",
      overrides: { vision: false },
    });
  });

  test("failed same-as clear then confirm sends explicit empty text instead of auto matching", async () => {
    let failClear = true;
    const { backend, requests } = installControlledBackend([customProvider()], (input) => {
      if (!input.text) return CLAUDE_RESOLUTION;
      if (Object.keys(input.text).length === 0) {
        if (failClear) {
          failClear = false;
          throw new Error("clear resolve failed");
        }
        return UNLINKED_RESOLUTION;
      }
      return undefined;
    });
    const view = await mountHost();
    await openAddTextModal(view);
    const idInput = view.byTestID<HTMLInputElement>("provider-model-modal-id");

    await pasteInput(idInput, "relay-claude");
    await flushMicrotasks(2);
    expect(requests).toHaveLength(1);
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain(
      "Claude Sonnet",
    );

    await click(view.byTestID("provider-model-modal-same-as-clear"));
    await flushMicrotasks(2);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.text).toEqual({});
    expect(view.byTestID("provider-model-modal-same-as-select").textContent).toContain("无");

    await click(view.byTestID("provider-model-modal-confirm"));
    await flushMicrotasks(2);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.model_id).toBe("relay-claude");
    expect(requests[2]?.text).toEqual({});
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");

    const saved = await saveProvider(view, backend);
    const model = saved.models.find((entry) => entry.model_id === "relay-claude")!;
    expect(model.text).toEqual({});
  });
});
