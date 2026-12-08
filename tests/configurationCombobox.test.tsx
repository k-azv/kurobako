import { describe, expect, spyOn, test } from "bun:test";
import { act, useState } from "react";
import { ParameterControl } from "@/features/configuration/ConfigurationControls";
import { ConfigurationModelPicker } from "@/features/configuration/configurationFooter";
import { ConfigurationOptionsProvider } from "@/features/configuration/configurationOptions";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import { hasOpenEscapeLayer } from "@/lib/uiTargets";
import {
  events,
  Generation,
  type DynamicOptionsResult,
  type ModelCapabilities,
  type NodeDraft,
  type Parameter,
} from "@/mygo";
import { click, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeDraft, makeInputMode } from "./helpers/factories";
import { registerCleanup } from "./setup";

const model = (
  provider_id: string,
  provider_name: string,
  id: string,
  label: string,
): ModelCapabilities => ({
  id,
  label,
  provider_id,
  provider_name,
  preset_id: "",
  protocol: "",
  node_kind: "video",
  supports_cancel: false,
  modes: [],
  parameters: [],
  constraints: [],
});
const liveText = (selector: string) =>
  (document.querySelector(selector)?.textContent ?? "").replace(/\u2060/g, "");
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
  current = makeDraft({
    revision: 0,
    provider_id: "provider-a",
    provider_name: "",
    model_id: "alpha",
    input_mode: "",
  }),
  providerManager = {
    isOpen: false,
    openProviderManager: () => {},
    closeProviderManager: () => {},
  },
  changeModel = () => {},
}: {
  models: ModelCapabilities[];
  current?: NodeDraft;
  providerManager?: ProviderManagerHandle;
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
      (candidate) =>
        candidate.provider_id === current.provider_id && candidate.id === current.model_id,
    );
    return (
      <ConfigurationModelPicker
        modelPopoverOpen={open}
        setModelPopoverOpen={setOpen}
        readOnly={readOnlyNow}
        modelDisplay={{ name: cur?.label ?? current.model_id, provider: cur?.provider_name ?? "" }}
        modelUnavailable={false}
        modelReason=""
        providerManager={providerManager}
        restoreDockFocus={() => {}}
        models={models}
        draft={current}
        changeModel={changeModel}
        suspended={suspendedNow}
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

describe("configuration comboboxes", () => {
  const sampleModels = [
    model("provider-a", "服务商 A", "alpha", "Alpha"),
    model("provider-a", "服务商 A", "beta", "Beta"),
    model("provider-b", "服务商 B", "alpha", "Alpha"),
  ];

  test("model combobox exposes current model and groups candidates around a pinned entry", async () => {
    const changeModel = spyOn({ changeModel: () => {} }, "changeModel");
    const picker = await renderModelPicker({ models: sampleModels, changeModel });
    expect(picker.byTestID("configuration-model-trigger").getAttribute("aria-label")).toBe(
      "模型 Alpha · 服务商 A",
    );
    await picker.open();
    await waitFor(() => document.activeElement === searchInput(), "search focus");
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
    await checkFilter("服务商 b", ["服务商 B"], ["alpha"], "找到 1 个模型");
    await checkFilter("ALPHA", ["当前使用", "服务商 B"], ["alpha", "alpha"], "找到 2 个模型");
    await checkFilter("不存在", [], [], "找到 0 个模型");
    expect(liveText(".configuration-model-empty")).toBe("没有匹配的搜索结果");
    await picker.unmount();

    const emptyCatalog = await renderModelPicker({ models: [] });
    await emptyCatalog.open();
    expect(liveText(".configuration-model-empty")).toBe("还没有可用的模型");
    expect(liveText('[data-testid="configuration-model-status"]')).toBe("没有可用的模型");
  });

  test("model combobox navigates with keyboard, selects with pointer, hands off to provider manager and closes when suspended", async () => {
    const calls: [string, string][] = [];
    const openProviderManager = spyOn({ openProviderManager: () => {} }, "openProviderManager");
    const picker = await renderModelPicker({
      models: sampleModels,
      changeModel: (providerID, modelID) => calls.push([providerID, modelID]),
      providerManager: { isOpen: false, openProviderManager, closeProviderManager: () => {} },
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

  test("voice combobox filters, announces status, selects by keyboard and preserves refresh fallback", async () => {
    const voice: Parameter = {
      key: "voice_id",
      label: "音色",
      kind: "dynamic_option",
      default: "voice-a",
      options: [],
      advanced: false,
      dynamic_options: true,
    };
    const subscribe = spyOn(events.resourceChanged, "on").mockReturnValue(() => {});
    const firstLoad = Promise.withResolvers<DynamicOptionsResult>();
    const refreshLoad = Promise.withResolvers<DynamicOptionsResult>();
    const listOptions = spyOn(Generation, "listOptions").mockImplementation(
      (_providerID, _key, refresh) => (refresh ? refreshLoad.promise : firstLoad.promise),
    );
    const onChange = spyOn({ onChange: () => {} }, "onChange");
    registerCleanup(() => (listOptions.mockRestore(), subscribe.mockRestore()));
    const voiceMode = makeInputMode();
    const voiceModel: ModelCapabilities = {
      ...model("provider-a", "服务商 A", "model-a", "模型 A"),
      node_kind: "audio",
      modes: [voiceMode],
      parameters: [voice],
    };

    const view = await render(
      <ConfigurationOptionsProvider>
        <ParameterControl
          providerID="provider-a"
          modelID="model-a"
          parameter={voice}
          value="voice-a"
          model={voiceModel}
          mode={voiceMode}
          params={{}}
          parameterState={{ severity: "none" }}
          suspended={false}
          readOnly={false}
          onChange={onChange}
        />
      </ConfigurationOptionsProvider>,
    );

    const openVoice = async () => click(view.byTestID("configuration-dynamic-voice_id"));
    await openVoice();
    await waitFor(() => Boolean(view.queryTestID("dynamic-option-popover")), "voice popover");
    const status = () => liveText(".configuration-dynamic-status");
    const voiceSearch = () => document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!;
    expect(status()).toBe("加载中");

    await act(async () =>
      firstLoad.resolve({
        options: [
          { value: "voice-a", label: "音色 A" },
          { value: "voice-b", label: "音色 B" },
        ],
        from_cache: false,
        cached_at: 0,
      }),
    );
    expect(status()).toBe("2 个可用音色");
    await waitFor(() => document.activeElement === voiceSearch(), "voice search focus");

    await setInput(voiceSearch(), "音色 b");
    expect(document.querySelectorAll(".configuration-dynamic-options [role=option]")).toHaveLength(
      1,
    );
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
    await act(async () =>
      refreshLoad.resolve({
        options: [{ value: "voice-a", label: "音色 A" }],
        from_cache: true,
        cached_at: 0,
        refresh_error: "时间线读取超时",
      }),
    );
    expect(status()).toBe("刷新完成，1 个可用音色");
    expect(document.querySelector(".configuration-option-note")?.textContent).toBe(
      "刷新失败，已使用缓存音色",
    );
    expect(listOptions).toHaveBeenCalledWith("provider-a", "voice_id", true);

    await click(optionRows().find((row) => row.textContent?.includes("音色 A"))!);
    expect(onChange).toHaveBeenLastCalledWith("voice-a");
    await waitClosed(view, "dynamic-option-popover", "voice popover closed after click");

    await openVoice();
    await waitFor(() => Boolean(voiceSearch()), "voice search reopened");
    await pressKey(voiceSearch(), "Escape");
    await waitClosed(view, "dynamic-option-popover", "voice popover closed on Escape");
    expect(document.activeElement).toBe(view.byTestID("configuration-dynamic-voice_id"));
  });
});
