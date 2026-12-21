import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { CreateProviderInput, UpdateProviderInput } from "@/mygo";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import { makeProvider } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import {
  builtinOption,
  installBackend,
  unlinkedView,
  type Backend,
} from "./helpers/modelCatalogBackend";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";

useZhLocale();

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
          configured: true,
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
          configured: true,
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
          configured: true,
          binding: "llm/openai_chat",
          binding_status: "resolved",
          binding_display_name: "OpenAI Chat",
          stale: false,
          can_configure: true,
          can_delete: true,
          text: unlinkedView(undefined, { vision: true, reasoning: true }),
        },
        {
          model_id: "bad-audio",
          display_name: "坏音频",
          node_kind: "audio",
          source: "manual",
          enabled: true,
          configured: true,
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
          configured: true,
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
    expect(view.byTestID("provider-model-modal-mode-builtin").textContent).toBe("等同于");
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

  test("text modal resolves catalog defaults, edits blacklist overrides and clears fields on re-save", async () => {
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
    expect(view.byTestID("provider-model-modal-same-as-label").textContent).toBe("等同于");
    const sameAsHelp = view.byTestID("provider-model-modal-same-as-help");
    expect(sameAsHelp.textContent).toBe("?");
    await act(async () => {
      sameAsHelp.focus();
    });
    await waitFor(
      () =>
        document.querySelector(".ui-tooltip-popup")?.textContent?.trim() ===
        "复用所选标准模型的能力并随 models.dev 自动更新，不会改动当前模型的 ID、名称和 API 协议",
      "same-as tooltip",
    );
    const reasoningHelp = view.byTestID("provider-model-modal-reasoning-help");
    expect(reasoningHelp.textContent).toBe("?");
    await act(async () => {
      reasoningHelp.focus();
    });
    await waitFor(
      () =>
        document.querySelector(".ui-tooltip-popup")?.textContent?.trim() ===
        "开启后，启用思考调节并在下方筛选开放的档位；关闭则不传思考参数，使用模型默认行为",
      "reasoning tooltip",
    );
    const maxHelp = view.byTestID("provider-model-modal-max-output-help");
    await act(async () => {
      maxHelp.focus();
    });
    await waitFor(
      () => {
        const text = document.querySelector(".ui-tooltip-popup")?.textContent ?? "";
        return text.includes("最大") && text.includes("0") && text.includes("API 默认");
      },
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
    await waitFor(() => vision.getAttribute("aria-checked") === "false", "vision override applied");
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
    expect(firstModel.text).toEqual({
      same_as: "MiniMax-M3",
      overrides: { vision: false, max_output_tokens: 32768 },
    });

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
    expect(secondModel.text).toEqual({
      same_as: "MiniMax-M3",
      overrides: { vision: false },
    });
    expect(secondModel.text?.overrides && "reasoning" in secondModel.text.overrides).toBe(false);
    expect(secondModel.text?.overrides && "max_output_tokens" in secondModel.text.overrides).toBe(
      false,
    );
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
          configured: true,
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
          configured: true,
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
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-off").getAttribute("aria-pressed") === "false",
      "off disabled",
    );
    await click(view.byTestID("provider-model-modal-effort-low"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-low").getAttribute("aria-pressed") === "false",
      "low disabled",
    );
    await click(view.byTestID("provider-model-modal-effort-high"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-high").getAttribute("aria-pressed") === "false",
      "high disabled",
    );
    await click(view.byTestID("provider-model-modal-effort-max"));
    expect(view.byTestID("provider-model-modal-effort-max").getAttribute("aria-pressed")).toBe(
      "true",
    );
    // Re-enable High so saved blacklist is ["off", "low"]
    await click(view.byTestID("provider-model-modal-effort-high"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-high").getAttribute("aria-pressed") === "true",
      "high re-enabled",
    );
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
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-minimal").getAttribute("aria-pressed") === "false",
      "minimal disabled",
    );
    await click(view.byTestID("provider-model-modal-effort-xhigh"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-xhigh").getAttribute("aria-pressed") === "false",
      "xhigh disabled",
    );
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
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-minimal").getAttribute("aria-pressed") === "true",
      "minimal temporarily enabled",
    );
    await click(view.byTestID("provider-model-modal-effort-minimal"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-minimal").getAttribute("aria-pressed") === "false",
      "minimal disabled again",
    );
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
    expect(known.text?.same_as).toBe("MiniMax-M3");
    expect(known.text?.overrides).toEqual({ disabled_efforts: ["off", "low"] });
    expect(unknown.text?.same_as).toBeUndefined();
    expect(unknown.text?.overrides).toEqual({
      reasoning: true,
      disabled_efforts: ["minimal", "xhigh"],
    });

    // Re-open known model and restore all 4 levels -> disabled_efforts omitted from overrides
    await openRowMenu(view, "MiniMax-M3");
    await click(view.byTestID("provider-model-configure-MiniMax-M3"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "edit known modal");
    await click(view.byTestID("provider-model-modal-effort-off"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-off").getAttribute("aria-pressed") === "true",
      "off re-enabled",
    );
    await click(view.byTestID("provider-model-modal-effort-low"));
    await waitFor(
      () => view.byTestID("provider-model-modal-effort-low").getAttribute("aria-pressed") === "true",
      "low re-enabled",
    );
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "edit known modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length >= 2,
      "second save after restoring defaults",
    );
    const secondSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const restoredKnown = secondSave.models.find((item) => item.model_id === "MiniMax-M3")!;
    expect(restoredKnown.text?.same_as).toBe("MiniMax-M3");
    expect(restoredKnown.text?.overrides).toBeUndefined();
  });

  test("maxOutput allows 0 as API default, rejects negative/decimal/non-numeric, empty efforts fall back to all 7, and submit resolve failure shows role=alert", async () => {
    const provider = makeProvider({
      id: "prov-err",
      name: "Error Provider",
      preset_id: "minimax",
      site_id: "cn",
      base_url: "",
      effective_base_url: "https://api.minimaxi.com",
      has_api_key: true,
      api_key_masked: "sk-1********2222",
      active_task_count: 0,
      models: [],
    });
    let shouldFailResolve = false;
    installBackend(
      { status: "ready", providers: [provider] },
      {
        resolveTextModel: (req) => {
          if (shouldFailResolve) {
            throw new Error("resolve boom");
          }
          return {
            display_name: "Custom Edge",
            default_protocol: "llm/openai_chat",
            text: {
              same_as_status: "",
              effective: {
                vision: false,
                reasoning: Boolean(req.text?.overrides?.reasoning),
                available_efforts: [],
                enabled_efforts: [],
                default_effort: "medium",
                max_output_tokens: req.text?.overrides?.max_output_tokens ?? 0,
              },
              ...(req.text?.overrides ? { overrides: req.text.overrides } : {}),
            },
          };
        },
      },
    );

    const view = await mountHost();
    await openAddModal(view);
    await click(view.byTestID("provider-model-modal-kind-text"));
    await setInput(view.byTestID("provider-model-modal-id"), "custom-edge");
    await click(view.byTestID("provider-model-modal-reasoning"));
    await waitFor(
      () => view.queryTestID("provider-model-modal-effort-max") !== null,
      "fallback 7 efforts shown",
    );
    expect(view.queryTestID("provider-model-modal-efforts")?.querySelectorAll("button").length).toBe(7);

    const maxInput = view.byTestID<HTMLInputElement>("provider-model-modal-max-output");
    const confirmButton = view.byTestID<HTMLButtonElement>("provider-model-modal-confirm");

    // 0 表示走 API 默认值，无底板时也允许保存且不报错
    await setInput(maxInput, "0");
    await flushMicrotasks(2);
    expect(view.queryTestID("provider-model-modal-max-output-error")).toBeNull();
    expect(maxInput.getAttribute("aria-invalid")).toBeNull();
    expect(confirmButton.disabled).toBe(false);

    for (const invalidValue of ["-1", "1.5", "abc"]) {
      await setInput(maxInput, invalidValue);
      await waitFor(
        () => view.queryTestID("provider-model-modal-max-output-error") !== null,
        `max output inline error for ${invalidValue}`,
      );
      expect(maxInput.value).toBe(invalidValue);
      expect(maxInput.getAttribute("aria-invalid")).toBe("true");
      expect(view.byTestID("provider-model-modal-max-output-error").getAttribute("role")).toBe(
        "alert",
      );
      expect(confirmButton.disabled).toBe(true);
    }

    await setInput(maxInput, "8192");
    await waitFor(
      () => view.queryTestID("provider-model-modal-max-output-error") === null,
      "max output error cleared",
    );
    expect(confirmButton.disabled).toBe(false);

    shouldFailResolve = true;
    await click(confirmButton);
    await waitFor(
      () => view.queryTestID("provider-model-modal-error") !== null,
      "resolve failure alert shown",
    );
    expect(view.byTestID("provider-model-modal-error").getAttribute("role")).toBe("alert");
    expect(view.queryTestID("provider-model-modal")).not.toBeNull();
  });

  test("maxOutput 0 overrides non-zero baseline, persists explicit 0, and reopens displaying 0", async () => {
    const provider = makeProvider({
      id: "prov-zero",
      name: "Zero Override Provider",
      preset_id: "",
      site_id: "",
      base_url: "https://relay.example.com/v1",
      effective_base_url: "https://relay.example.com/v1",
      has_api_key: true,
      api_key_masked: "sk-1********2222",
      active_task_count: 0,
      models: [],
    });
    const baseline = {
      vision: true,
      reasoning: true,
      supported_efforts: ["off", "low", "high", "max"] as const,
      default_effort: "high" as const,
      max_output_tokens: 65536,
    };
    const backend = installBackend(
      { status: "ready", providers: [provider] },
      {
        resolveTextModel: (req) => {
          const overrides = req.text?.overrides;
          const maxOutputTokens =
            overrides?.max_output_tokens !== undefined
              ? overrides.max_output_tokens
              : baseline.max_output_tokens;
          return {
            display_name: "MiniMax-M3",
            default_protocol: "llm/openai_chat",
            text: {
              same_as: "MiniMax-M3",
              same_as_status: "resolved",
              baseline: { ...baseline, supported_efforts: [...baseline.supported_efforts] },
              ...(overrides ? { overrides } : {}),
              effective: {
                vision: overrides?.vision ?? baseline.vision,
                reasoning: overrides?.reasoning ?? baseline.reasoning,
                available_efforts: [...baseline.supported_efforts],
                enabled_efforts: [...baseline.supported_efforts],
                default_effort: baseline.default_effort,
                max_output_tokens: maxOutputTokens,
              },
            },
          };
        },
      },
    );

    const view = await mountHost();
    await openAddModal(view);
    await click(view.byTestID("provider-model-modal-kind-text"));
    await setInput(view.byTestID("provider-model-modal-id"), "MiniMax-M3");
    await waitFor(
      () =>
        view.byTestID<HTMLInputElement>("provider-model-modal-max-output").placeholder === "65536",
      "baseline placeholder shown",
    );

    const maxInput = view.byTestID<HTMLInputElement>("provider-model-modal-max-output");
    await setInput(maxInput, "0");
    await flushMicrotasks(2);
    expect(view.queryTestID("provider-model-modal-max-output-error")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("provider-model-modal-confirm").disabled).toBe(false);

    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(
      () => view.queryTestID("provider-model-row-MiniMax-M3") !== null,
      "model added with zero override",
    );
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.UpdateProvider"),
      "save called with zero override",
    );
    const saved = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider");
    const savedModel = saved.models.find((item) => item.model_id === "MiniMax-M3")!;
    expect(savedModel.text).toEqual({
      same_as: "MiniMax-M3",
      overrides: { max_output_tokens: 0 },
    });

    // 重新打开编辑弹窗应回显 "0"；清空则移除覆写恢复沿用底板默认值
    await openRowMenu(view, "MiniMax-M3");
    await click(view.byTestID("provider-model-configure-MiniMax-M3"));
    await waitFor(() => view.queryTestID("provider-model-modal") !== null, "reopen modal");
    const reopenedInput = view.byTestID<HTMLInputElement>("provider-model-modal-max-output");
    expect(reopenedInput.value).toBe("0");
    expect(reopenedInput.placeholder).toBe("65536");

    await setInput(reopenedInput, "");
    await waitFor(() => reopenedInput.value === "", "cleared override");
    await click(view.byTestID("provider-model-modal-confirm"));
    await waitFor(() => view.queryTestID("provider-model-modal") === null, "modal closed");
    await click(view.byTestID("providers-save-button"));
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.UpdateProvider").length >= 2,
      "second save after clearing zero override",
    );
    const secondSave = callArg<UpdateProviderInput>(backend, "Generation.UpdateProvider", 1);
    const clearedModel = secondSave.models.find((item) => item.model_id === "MiniMax-M3")!;
    expect(clearedModel.text).toEqual({ same_as: "MiniMax-M3" });
  });
});
