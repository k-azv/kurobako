import { expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import {
  events,
  Generation,
  type DynamicOptionsResult,
  type ModelCapabilities,
  type NodeDraft,
  type Parameter,
} from "@/mygo";

function model(
  providerID: string,
  providerName: string,
  id: string,
  label: string,
): ModelCapabilities {
  return {
    id,
    label,
    provider_id: providerID,
    provider_name: providerName,
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: [],
    parameters: [],
    constraints: [],
  };
}

function draft(providerID: string, modelID: string): NodeDraft {
  return {
    revision: 0,
    expected_revision: 0,
    provider_id: providerID,
    provider_name: "",
    provider_available: true,
    model_id: modelID,
    model_available: true,
    input_mode: "",
    prompt: "",
    params: {},
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function element(testID: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  if (!found) throw new Error(`missing ${testID}`);
  return found;
}

function searchInput(): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>('[aria-label="搜索模型"]');
  if (!found) throw new Error("missing model search input");
  return found;
}

function liveText(selector: string): string {
  return (document.querySelector(selector)?.textContent ?? "").replace(/\u2060/g, "");
}

function optionRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

function groupLabels(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[role="group"]')].map((group) => {
    const label = document.getElementById(group.getAttribute("aria-labelledby") ?? "");
    return label?.textContent ?? "";
  });
}

async function renderModelPicker({
  models,
  current = draft("provider-a", "alpha"),
  providerManager = {
    isOpen: false,
    openProviderManager: () => {},
    closeProviderManager: () => {},
  },
  changeModel = () => {},
  suspended = false,
  readOnly = false,
}: {
  models: ModelCapabilities[];
  current?: NodeDraft;
  providerManager?: ProviderManagerHandle;
  changeModel?: (providerID: string, modelID: string) => void;
  suspended?: boolean;
  readOnly?: boolean;
}) {
  const { createRoot } = await import("react-dom/client");
  const { ConfigurationModelPicker } = await import(
    "@/features/configuration/configurationFooter"
  );
  let setSuspended: ((value: boolean) => void) | undefined;
  let setReadOnlyNow: ((value: boolean) => void) | undefined;
  function Harness() {
    const [open, setOpen] = useState(false);
    const [suspendedNow, setSuspendedNow] = useState(suspended);
    const [readOnlyNow, setReadOnly] = useState(readOnly);
    setSuspended = setSuspendedNow;
    setReadOnlyNow = setReadOnly;
    const currentModel = models.find(
      (candidate) =>
        candidate.provider_id === current.provider_id && candidate.id === current.model_id,
    );
    return (
      <ConfigurationModelPicker
        modelPopoverOpen={open}
        setModelPopoverOpen={setOpen}
        readOnly={readOnlyNow}
        modelDisplay={{
          name: currentModel?.label ?? current.model_id,
          provider: currentModel?.provider_name ?? "",
        }}
        width={undefined}
        providerManager={providerManager}
        restoreDockFocus={() => {}}
        models={models}
        draft={current}
        changeModel={changeModel}
        suspended={suspendedNow}
      />
    );
  }
  const container = document.body.appendChild(document.createElement("div"));
  const testRoot = createRoot(container);
  await act(async () => testRoot.render(<Harness />));
  await settle();
  return {
    container,
    setSuspended: (value: boolean) => {
      setSuspended?.(value);
    },
    setReadOnly: (value: boolean) => {
      setReadOnlyNow?.(value);
    },
    unmount: async () => {
      await act(async () => testRoot.unmount());
      container.remove();
    },
  };
}

async function openModelPicker() {
  await act(async () => element("configuration-model-trigger").click());
  await settle();
}

test("model combobox exposes the current model and groups candidates around a pinned current entry", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const models = [
    model("provider-a", "服务商 A", "alpha", "Alpha"),
    model("provider-a", "服务商 A", "beta", "Beta"),
    model("provider-b", "服务商 B", "alpha", "Alpha"),
  ];
  const changeModel = spyOn({ changeModel: () => {} }, "changeModel");
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    const { hasOpenEscapeLayer } = await import("@/lib/uiTargets");
    rendered = await renderModelPicker({ models, changeModel });
    expect(element("configuration-model-trigger").getAttribute("aria-label")).toBe(
      "模型 Alpha · 服务商 A",
    );
    await openModelPicker();
    expect(element("configuration-model-popover")).not.toBeNull();
    expect(document.activeElement).toBe(searchInput());
    expect(hasOpenEscapeLayer(searchInput())).toBe(true);
    expect(groupLabels()).toEqual(["当前使用", "服务商 A", "服务商 B"]);
    expect(optionRows().map((row) => row.textContent)).toEqual([
      "Alpha· 服务商 A",
      "Beta· 服务商 A",
      "Alpha· 服务商 B",
    ]);
    expect(optionRows().filter((row) => row.dataset.modelId === "alpha")).toHaveLength(2);
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("3 个可用模型");
    expect(changeModel).not.toHaveBeenCalled();
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

test("model combobox filters by provider or model name and distinguishes empty states", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const models = [
    model("provider-a", "服务商 A", "alpha", "Alpha"),
    model("provider-a", "服务商 A", "beta", "Beta"),
    model("provider-b", "服务商 B", "alpha", "Alpha"),
  ];
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    rendered = await renderModelPicker({ models });
    await openModelPicker();
    await act(async () => setInputValue(searchInput(), "服务商 b"));
    await settle();
    expect(groupLabels()).toEqual(["服务商 B"]);
    expect(optionRows().map((row) => row.dataset.modelId)).toEqual(["alpha"]);
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("找到 1 个模型");

    await act(async () => setInputValue(searchInput(), "ALPHA"));
    await settle();
    expect(groupLabels()).toEqual(["当前使用", "服务商 B"]);
    expect(optionRows().map((row) => row.dataset.modelId)).toEqual(["alpha", "alpha"]);

    await act(async () => setInputValue(searchInput(), "不存在"));
    await settle();
    expect(optionRows()).toHaveLength(0);
    expect(liveText(".configuration-model-empty")).toBe("没有匹配的搜索结果");
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("找到 0 个模型");
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

test("model combobox reports a catalogue without models instead of a failed search", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    rendered = await renderModelPicker({ models: [] });
    await openModelPicker();
    expect(liveText(".configuration-model-empty")).toBe("还没有可用的模型");
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("没有可用的模型");
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

test("model combobox moves the highlight with arrow keys, selects with Enter and returns focus on Escape", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const models = [
    model("provider-a", "服务商 A", "alpha", "Alpha"),
    model("provider-a", "服务商 A", "beta", "Beta"),
    model("provider-b", "服务商 B", "alpha", "Alpha"),
  ];
  const calls: [string, string][] = [];
  const changeModel = (providerID: string, modelID: string) => {
    calls.push([providerID, modelID]);
  };
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    rendered = await renderModelPicker({ models, changeModel });
    await openModelPicker();
    const input = searchInput();
    const press = async (key: string) => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
      await settle();
    };
    await press("ArrowDown");
    const firstHighlight = input.getAttribute("aria-activedescendant");
    expect(firstHighlight).not.toBeNull();
    await press("ArrowDown");
    const secondHighlight = input.getAttribute("aria-activedescendant");
    expect(secondHighlight).not.toBeNull();
    expect(secondHighlight).not.toBe(firstHighlight);
    const target = document.getElementById(secondHighlight!)!;
    await press("Enter");
    expect(calls).toEqual([[target.dataset.providerId!, target.dataset.modelId!]]);
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();
    expect(document.activeElement).toBe(element("configuration-model-trigger"));

    await openModelPicker();
    await act(async () => {
      searchInput().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();
    expect(document.activeElement).toBe(element("configuration-model-trigger"));
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

test("model combobox selects an option with the pointer", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const models = [
    model("provider-a", "服务商 A", "alpha", "Alpha"),
    model("provider-a", "服务商 A", "beta", "Beta"),
  ];
  const calls: [string, string][] = [];
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    rendered = await renderModelPicker({
      models,
      changeModel: (providerID, modelID) => calls.push([providerID, modelID]),
    });
    await openModelPicker();
    const beta = optionRows().find((row) => row.dataset.modelId === "beta")!;
    await act(async () => beta.click());
    await settle();
    expect(calls).toEqual([["provider-a", "beta"]]);
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

test("model combobox hands off to the provider manager and closes when the dock suspends", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const openProviderManager = spyOn({ openProviderManager: () => {} }, "openProviderManager");
  const providerManager: ProviderManagerHandle = {
    isOpen: false,
    openProviderManager,
    closeProviderManager: () => {},
  };
  const models = [model("provider-a", "服务商 A", "alpha", "Alpha")];
  let rendered: Awaited<ReturnType<typeof renderModelPicker>> | undefined;
  try {
    rendered = await renderModelPicker({ models, providerManager });
    await openModelPicker();
    await act(async () => element("config-manage-providers").click());
    await settle();
    expect(openProviderManager).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();

    await openModelPicker();
    await act(async () => rendered!.setReadOnly(true));
    await settle();
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();
    expect((element("configuration-model-trigger") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => rendered!.setReadOnly(false));
    await settle();
    await openModelPicker();
    await act(async () => rendered!.setSuspended(true));
    await settle();
    expect(document.querySelector('[data-testid="configuration-model-popover"]')).toBeNull();
    expect((element("configuration-model-trigger") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    await rendered?.unmount();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});

const voice: Parameter = {
  key: "voice_id",
  label: "音色",
  kind: "dynamic_option",
  default: "voice-a",
  options: [],
  advanced: false,
  dynamic_options: true,
};

async function renderVoiceControl(onChange: (value: string) => void) {
  const { createRoot } = await import("react-dom/client");
  const { ConfigurationOptionsProvider } =
    await import("@/features/configuration/configurationOptions");
  const { ParameterControl } = await import("@/features/configuration/ConfigurationControls");
  const container = document.body.appendChild(document.createElement("div"));
  const testRoot = createRoot(container);
  await act(async () =>
    testRoot.render(
      <ConfigurationOptionsProvider>
        <ParameterControl
          providerID="provider-a"
          modelID="model-a"
          parameter={voice}
          value="voice-a"
          constraints={[]}
          params={{}}
          suspended={false}
          readOnly={false}
          onChange={onChange}
        />
      </ConfigurationOptionsProvider>,
    ),
  );
  return {
    unmount: async () => {
      await act(async () => testRoot.unmount());
      container.remove();
    },
  };
}

test("voice combobox filters, announces status, selects by keyboard and preserves refresh fallback", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const subscribe = spyOn(events.resourceChanged, "on").mockReturnValue(() => {});
  const firstLoad = Promise.withResolvers<DynamicOptionsResult>();
  const refreshLoad = Promise.withResolvers<DynamicOptionsResult>();
  const listOptions = spyOn(Generation, "listOptions").mockImplementation((_providerID, _key, refresh) =>
    refresh ? refreshLoad.promise : firstLoad.promise,
  );
  const onChange = spyOn({ onChange: () => {} }, "onChange");
  let rendered: Awaited<ReturnType<typeof renderVoiceControl>> | undefined;
  try {
    rendered = await renderVoiceControl(onChange);
    const trigger = element("configuration-dynamic-voice_id");
    await act(async () => trigger.click());
    await settle();
    const status = () => liveText(".configuration-dynamic-status");
    expect(status()).toBe("加载中");

    await act(async () =>
      firstLoad.resolve({
        options: [
          { value: "voice-a", label: "音色 A" },
          { value: "voice-b", label: "音色 B" },
        ],
      }),
    );
    expect(status()).toBe("2 个可用音色");
    expect(document.activeElement).toBe(
      document.querySelector('[aria-label="搜索音色"]') as HTMLElement,
    );

    await act(async () =>
      setInputValue(
        document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!,
        "音色 b",
      ),
    );
    await settle();
    expect(document.querySelectorAll(".configuration-dynamic-options [role=option]")).toHaveLength(
      1,
    );
    expect(status()).toBe("找到 1 个匹配音色");

    const input = document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!;
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(onChange).toHaveBeenCalledWith("voice-b");
    expect(document.querySelector('[data-testid="dynamic-option-popover"]')).toBeNull();
    expect(document.activeElement).toBe(element("configuration-dynamic-voice_id"));

    await act(async () => element("configuration-dynamic-voice_id").click());
    await settle();
    await act(async () => element("refresh-options-button").click());
    expect(status()).toBe("加载中");
    await act(async () =>
      refreshLoad.resolve({
        options: [{ value: "voice-a", label: "音色 A" }],
        refresh_error: "时间线读取超时",
      }),
    );
    expect(status()).toBe("刷新完成，1 个可用音色");
    expect(document.querySelector(".configuration-option-note")?.textContent).toBe(
      "刷新失败，已使用缓存音色",
    );
    expect(listOptions).toHaveBeenCalledWith("provider-a", "voice_id", true);

    await act(async () => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (row) => row.textContent?.includes("音色 A"),
      )!;
      option.click();
    });
    await settle();
    expect(onChange).toHaveBeenLastCalledWith("voice-a");
    expect(document.querySelector('[data-testid="dynamic-option-popover"]')).toBeNull();

    await act(async () => element("configuration-dynamic-voice_id").click());
    await settle();
    await act(async () => {
      document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(document.querySelector('[data-testid="dynamic-option-popover"]')).toBeNull();
    expect(document.activeElement).toBe(element("configuration-dynamic-voice_id"));
  } finally {
    await rendered?.unmount();
    listOptions.mockRestore();
    subscribe.mockRestore();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});
