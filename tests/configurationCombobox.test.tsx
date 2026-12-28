import { describe, expect, spyOn, test } from "bun:test";
import { act, useState } from "react";
import { ParameterControl } from "@/features/configuration/ConfigurationControls";
import { ModelPicker, modelKey } from "@/components/shared/ModelPicker";
import { EnsureQueryClientProvider } from "@/api/queries";
import { hasOpenEscapeLayer } from "@/lib/uiTargets";
import { Generation, type DynamicOptionsResult, type EvaluatedParam, type ModelSummary } from "@/mygo";
import { click, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeEvaluatedParam, makeModelSummary } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const model = (
  provider_id: string,
  provider_name: string,
  model_id: string,
  display_name: string,
): ModelSummary =>
  makeModelSummary({
    provider_id,
    provider_name,
    model_id,
    display_name,
    node_kind: "video",
  });

const liveText = (selector: string) =>
  (document.querySelector(selector)?.textContent ?? "").replace(/⁠/g, "");
const optionRows = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const groupLabels = () =>
  [...document.querySelectorAll<HTMLElement>('[role="group"]')].map(
    (group) =>
      document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent ?? "",
  );
const searchInput = () => document.querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!;
const waitClosed = (
  view: { queryTestID: (id: string) => Element | null },
  id: string,
  msg: string,
) => waitFor(() => !view.queryTestID(id), msg);

async function renderModelPicker({
  models,
  providerID = "provider-a",
  modelID = "alpha",
  modelStatus,
  modelUnavailable = false,
  modelReason = "",
  modelDisplay,
  onOpenProviders = () => {},
  changeModel = () => {},
}: {
  models: ModelSummary[];
  providerID?: string;
  modelID?: string;
  modelStatus?: string;
  modelUnavailable?: boolean;
  modelReason?: string;
  modelDisplay?: { name: string; provider: string };
  onOpenProviders?: () => void;
  changeModel?: (providerID: string, modelID: string) => void;
}) {
  let setSuspended!: (value: boolean) => void;
  let setReadOnly!: (value: boolean) => void;
  function Harness() {
    const [open, setOpen] = useState(false);
    const [suspendedNow, setSuspendedState] = useState(false);
    const [readOnlyNow, setReadOnlyState] = useState(false);
    setSuspended = setSuspendedState;
    setReadOnly = setReadOnlyState;
    const cur = models.find(
      (candidate) => candidate.provider_id === providerID && candidate.model_id === modelID,
    );
    return (
      <ModelPicker
        open={open}
        onOpenChange={setOpen}
        disabled={readOnlyNow}
        suspended={suspendedNow}
        modelDisplay={
          modelDisplay ?? {
            name: cur?.display_name ?? modelID,
            provider: cur?.provider_name ?? "",
          }
        }
        modelStatus={modelStatus}
        modelUnavailable={modelUnavailable}
        modelReason={modelReason}
        onOpenProviders={onOpenProviders}
        models={models}
        providerID={providerID}
        modelID={modelID}
        onChangeModel={changeModel}
        triggerTestID="configuration-model-trigger"
        popoverTestID="configuration-model-popover"
        statusTestID="configuration-model-status"
        manageProvidersTestID="config-manage-providers"
      />
    );
  }
  const view = await render(<Harness />);
  const open = async () => {
    await click(view.byTestID("configuration-model-trigger"));
    await waitFor(() => Boolean(view.queryTestID("configuration-model-popover")), "model popover");
  };
  return { ...view, open, setSuspended, setReadOnly };
}

function dynamicOptions(
  options: { value: string; label?: string; fallback_label?: string }[],
  overrides: Partial<DynamicOptionsResult> = {},
): DynamicOptionsResult {
  return {
    options,
    source: "remote",
    cached_at: 1,
    allow_custom_value: true,
    ...overrides,
  };
}

describe("configuration comboboxes", () => {
  const sampleModels = [
    model("provider-a", "供应商 A", "alpha", "Alpha"),
    model("provider-a", "供应商 A", "beta", "Beta"),
    model("provider-b", "供应商 B", "alpha", "Alpha"),
  ];

  test("model combobox exposes current model and groups candidates around a pinned entry", async () => {
    const changeModel = spyOn({ changeModel: () => {} }, "changeModel");
    const picker = await renderModelPicker({ models: sampleModels, changeModel });
    expect(picker.byTestID("configuration-model-trigger").getAttribute("aria-label")).toBe(
      "模型 Alpha · 供应商 A",
    );
    await picker.open();
    await waitFor(() => document.activeElement === searchInput(), "search focus");
    expect(hasOpenEscapeLayer(searchInput())).toBe(true);
    expect(groupLabels()).toEqual(["当前使用", "供应商 A", "供应商 B"]);
    expect(optionRows().map((row) => row.textContent)).toEqual([
      "Alpha· 供应商 A",
      "Beta· 供应商 A",
      "Alpha· 供应商 B",
    ]);
    expect(optionRows().filter((row) => row.dataset.modelId === "alpha")).toHaveLength(2);
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("3 个可用模型");
    expect(changeModel).not.toHaveBeenCalled();
  });

  test("model combobox filters by provider or model name and distinguishes empty states", async () => {
    const picker = await renderModelPicker({ models: sampleModels });
    await picker.open();
    const checkFilter = async (query: string, groups: string[], ids: string[], status: string) => {
      await setInput(searchInput(), query);
      expect(groupLabels()).toEqual(groups);
      expect(optionRows().map((row) => row.dataset.modelId)).toEqual(ids);
      expect(liveText('[data-testid="configuration-model-status"]')).toBe(status);
    };
    await checkFilter("供应商 b", ["供应商 B"], ["alpha"], "找到 1 个模型");
    await checkFilter("ALPHA", ["当前使用", "供应商 B"], ["alpha", "alpha"], "找到 2 个模型");
    await checkFilter("不存在", [], [], "找到 0 个模型");
    expect(liveText(".configuration-model-empty")).toBe("没有匹配的搜索结果");
    await picker.unmount();

    const emptyCatalog = await renderModelPicker({ models: [], modelID: "" });
    await emptyCatalog.open();
    expect(liveText(".configuration-model-empty")).toBe("还没有可用的模型");
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("没有可用的模型");
    await emptyCatalog.unmount();

    const single = [sampleModels[0]!];
    expect(modelKey(single[0]!)).toBe("provider-a\u0000alpha");
    const singleCatalog = await renderModelPicker({ models: single });
    await singleCatalog.open();
    expect(groupLabels()).toEqual(["当前使用"]);
    expect(optionRows()).toHaveLength(1);
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("1 个可用模型");
    await singleCatalog.unmount();

    const protectedCatalog = await renderModelPicker({
      models: [],
      modelStatus: "unavailable",
      modelUnavailable: true,
      modelReason: "供应商配置处于只读保护模式",
      modelDisplay: { name: "选择模型", provider: "只读保护" },
    });
    const protectedTrigger = protectedCatalog.byTestID("configuration-model-trigger");
    expect(protectedTrigger.dataset.modelStatus).toBe("unavailable");
    expect(protectedTrigger.dataset.unavailable).toBe("true");
    expect(protectedTrigger.getAttribute("title")).toBe("供应商配置处于只读保护模式");
    expect(protectedTrigger.textContent).toContain("只读保护");
    await protectedCatalog.open();
    expect(protectedCatalog.queryTestID("config-manage-providers")).not.toBeNull();
  });

  test("model combobox navigates with keyboard, selects with pointer, hands off to provider manager and closes when suspended", async () => {
    const calls: [string, string][] = [];
    const openProviderManager = spyOn({ openProviderManager: () => {} }, "openProviderManager");
    const picker = await renderModelPicker({
      models: sampleModels,
      changeModel: (providerID, modelID) => calls.push([providerID, modelID]),
      onOpenProviders: openProviderManager,
    });
    const runAndWaitClose = async (msg: string, action: () => Promise<void>) => {
      await picker.open();
      await action();
      await waitClosed(picker, "configuration-model-popover", msg);
    };

    await picker.open();
    await pressKey(searchInput(), "ArrowDown");
    const firstHighlight = searchInput().getAttribute("aria-activedescendant");
    expect(firstHighlight).not.toBeNull();
    await pressKey(searchInput(), "ArrowDown");
    const secondHighlight = searchInput().getAttribute("aria-activedescendant");
    expect(secondHighlight).not.toBeNull();
    expect(secondHighlight).not.toBe(firstHighlight);
    const target = document.getElementById(secondHighlight!)!;
    await pressKey(searchInput(), "Enter");
    expect(calls).toEqual([[target.dataset.providerId!, target.dataset.modelId!]]);
    await waitClosed(picker, "configuration-model-popover", "popover closed on Enter");
    expect(document.activeElement).toBe(picker.byTestID("configuration-model-trigger"));

    await runAndWaitClose("closed on Escape", () => pressKey(searchInput(), "Escape"));
    expect(document.activeElement).toBe(picker.byTestID("configuration-model-trigger"));

    await runAndWaitClose("closed on click", () =>
      click(optionRows().find((row) => row.dataset.modelId === "beta")!),
    );
    expect(calls.at(-1)).toEqual(["provider-a", "beta"]);

    await runAndWaitClose("closed on manage providers", () =>
      click(picker.byTestID("config-manage-providers")),
    );
    expect(openProviderManager).toHaveBeenCalledTimes(1);

    await runAndWaitClose("closed on readOnly", () => act(async () => picker.setReadOnly(true)));
    expect(picker.byTestID<HTMLButtonElement>("configuration-model-trigger").disabled).toBe(true);

    await act(async () => picker.setReadOnly(false));
    await runAndWaitClose("closed on suspended", () => act(async () => picker.setSuspended(true)));
    expect(picker.byTestID<HTMLButtonElement>("configuration-model-trigger").disabled).toBe(true);
  });

  test("searchable dynamic parameter filters, refreshes, degrades, accepts custom IDs and preserves unknown values", async () => {
    const voice: EvaluatedParam = makeEvaluatedParam({
      key: "voice_id",
      kind: "searchable_select",
      placement: "primary",
      effective_value: "voice-a",
      default_value: "voice-a",
      dynamic_options: true,
      allow_custom_value: true,
      options: [{ value: "voice-a", label: "内置 A", disabled: false }],
    });
    const firstLoad = Promise.withResolvers<DynamicOptionsResult>();
    const refreshLoad = Promise.withResolvers<DynamicOptionsResult>();
    const listOptions = spyOn(Generation, "listOptions").mockImplementation(
      (_providerID, _modelID, _paramKey, refresh) => (refresh ? refreshLoad.promise : firstLoad.promise),
    );
    const onChange = spyOn({ onChange: () => {} }, "onChange");
    registerCleanup(() => listOptions.mockRestore());

    const view = await render(
      <EnsureQueryClientProvider>
        <ParameterControl
          providerID="provider-a"
          modelID="model-a"
          parameter={voice}
          suspended={false}
          readOnly={false}
          onChange={onChange}
        />
      </EnsureQueryClientProvider>,
    );

    const openVoice = async () => click(view.byTestID("configuration-dynamic-voice_id"));
    await openVoice();
    await waitFor(() => Boolean(view.queryTestID("dynamic-option-popover")), "voice popover");
    const status = () => liveText(".configuration-dynamic-status");
    const voiceSearch = () => document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!;
    expect(status()).toBe("加载中");

    await act(async () =>
      firstLoad.resolve(
        dynamicOptions([
          { value: "voice-a", label: "音色 A" },
          { value: "voice-b", label: "音色 B" },
        ]),
      ),
    );
    expect(status()).toBe("2 个可用音色");
    await waitFor(() => document.activeElement === voiceSearch(), "voice search focus");

    await setInput(voiceSearch(), "音色 b");
    expect(
      document.querySelectorAll('[data-testid="dynamic-option-popover"] [role=option]'),
    ).toHaveLength(1);
    expect(status()).toBe("找到 1 个匹配音色");

    await pressKey(voiceSearch(), "ArrowDown");
    await pressKey(voiceSearch(), "Enter");
    expect(onChange).toHaveBeenCalledWith("voice-b");
    await waitClosed(view, "dynamic-option-popover", "voice popover closed");
    expect(document.activeElement).toBe(view.byTestID("configuration-dynamic-voice_id"));

    await openVoice();
    await waitFor(() => Boolean(view.queryTestID("refresh-options-button")), "refresh button");
    await click(view.byTestID("refresh-options-button"));
    expect(status()).toBe("加载中");
    expect(view.byTestID<HTMLButtonElement>("refresh-options-button").disabled).toBe(true);
    expect(view.byTestID("refresh-options-button").getAttribute("aria-busy")).toBe("true");
    await click(view.byTestID("refresh-options-button"));
    expect(listOptions.mock.calls.filter((call) => call[3] === true)).toHaveLength(1);
    await act(async () =>
      refreshLoad.resolve(
        dynamicOptions([{ value: "voice-a", label: "音色 A" }], {
          source: "cache",
          refresh_error: { code: "request_timeout" },
        }),
      ),
    );
    expect(status()).toBe("刷新完成，1 个可用音色");
    expect(view.byTestID("configuration-option-note").textContent).toBe(
      "刷新失败，已回退使用缓存或内置选项",
    );
    expect(listOptions).toHaveBeenCalledWith("provider-a", "model-a", "voice_id", true);
    expect(listOptions).toHaveBeenCalledWith("provider-a", "model-a", "voice_id", false);

    await setInput(voiceSearch(), "custom-clone-id");
    const customAction = view.byTestID("configuration-use-custom-value");
    expect(customAction.textContent).toBe("使用“custom-clone-id”");
    await click(customAction);
    expect(onChange).toHaveBeenLastCalledWith("custom-clone-id");
    await waitClosed(view, "dynamic-option-popover", "custom value closes popover");

    await openVoice();
    await waitFor(() => Boolean(voiceSearch()), "voice search reopened");
    await pressKey(voiceSearch(), "Escape");
    await waitClosed(view, "dynamic-option-popover", "voice popover closed on Escape");
    expect(document.activeElement).toBe(view.byTestID("configuration-dynamic-voice_id"));
  });

  test("displays unknown selected custom value verbatim and isolates option caches across models", async () => {
    const voice = (value: string): EvaluatedParam =>
      makeEvaluatedParam({
        key: "voice_id",
        kind: "searchable_select",
        placement: "primary",
        effective_value: value,
        default_value: value,
        dynamic_options: true,
        allow_custom_value: true,
        options: [],
      });
    const listOptions = spyOn(Generation, "listOptions").mockImplementation(
      (_providerID, modelID) =>
        Promise.resolve(
          dynamicOptions([{ value: `${modelID}-voice`, label: `${modelID} 音色` }]),
        ),
    );
    registerCleanup(() => listOptions.mockRestore());

    const view = await render(
      <EnsureQueryClientProvider>
        <ParameterControl
          providerID="provider-a"
          modelID="model-a"
          parameter={voice("custom-unknown")}
          suspended={false}
          readOnly={false}
          onChange={() => {}}
        />
      </EnsureQueryClientProvider>,
    );
    await waitFor(
      () =>
        view.container.querySelector("[data-dynamic-value]")?.textContent === "custom-unknown",
      "unknown custom value shown verbatim",
    );
    expect(listOptions).toHaveBeenCalledWith("provider-a", "model-a", "voice_id", false);

    await view.rerender(
      <EnsureQueryClientProvider>
        <ParameterControl
          providerID="provider-a"
          modelID="model-b"
          parameter={voice("model-b-voice")}
          suspended={false}
          readOnly={false}
          onChange={() => {}}
        />
      </EnsureQueryClientProvider>,
    );
    await waitFor(
      () =>
        view.container.querySelector("[data-dynamic-value]")?.textContent === "model-b 音色",
      "second model loaded its own options",
    );
    expect(listOptions.mock.calls).toEqual([
      ["provider-a", "model-a", "voice_id", false],
      ["provider-a", "model-b", "voice_id", false],
    ]);
  });
});
