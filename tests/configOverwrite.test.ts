import { afterEach, describe, expect, test } from "bun:test";
import {
  assertConfigPreviewCurrent,
  loadVersionConfigPreviewPlan,
  prepareStableConfig,
  type ConfigPreviewRepository,
} from "@/features/canvas/configOverwritePreview";
import {
  computeSavedPromptConfigPreview,
  computeVersionConfigPreview,
  createConfigPreviewChangedError,
  defaultConfigSelection,
  formatCanvasReloadFailedMessage,
  isConfigNonEmpty,
  isConfigPreviewConflict,
  type ConfigPreviewAsset,
} from "@/lib/configOverwrite";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { archivedPromptTokensFromText } from "@/lib/promptTokens";
import type {
  Asset,
  AssetMetadata,
  InputMode,
  ModelCapabilities,
  Parameter,
  SavedPrompt,
} from "@/mygo";
import {
  independentReferenceSlot as ir,
  makeAsset,
  makeConfig,
  makeInputMode,
  makeVersion,
  nodeReferenceSlot as nr,
  type NodeConfigOverrides,
} from "./helpers/factories";

afterEach(() => {
  resetLocaleForTest();
});

const mode = (id: string, parameter_overrides: InputMode["parameter_overrides"] = {}): InputMode =>
  makeInputMode({
    id,
    roles: { reference: ["text", "image", "video", "audio"] },
    parameter_overrides,
  });
const param = (key: string, def: string): Parameter => ({
  key,
  kind: "select",
  options: [{ value: def }, { value: "alternate" }],
  default: def,
  advanced: false,
  dynamic_options: false,
});
const model = (
  provider_id: string,
  id: string,
  modes: InputMode[],
  parameters: Parameter[] = [],
): ModelCapabilities => ({
  id,
  label: id,
  provider_id,
  provider_name: provider_id,
  preset_id: "",
  protocol: "",
  node_kind: "video",
  supports_cancel: false,
  modes,
  parameters,
  constraints: [],
});

const defaultModel = model(
  "provider-default",
  "model-default",
  [mode("text-to-video")],
  [param("duration", "5")],
);
const currentModel = model(
  "provider-current",
  "model-current",
  [mode("first-last-frame"), mode("reference")],
  [param("duration", "10")],
);
const owConfig = (overrides: NodeConfigOverrides = {}) =>
  makeConfig({
    revision: 7,
    provider_id: defaultModel.provider_id,
    provider_name: defaultModel.provider_name,
    model_id: defaultModel.id,
    input_mode: defaultModel.modes[0]!.id,
    params: { duration: "5" },
    ...overrides,
  });
const assetMap = (entries: Array<[string, string, string]>) =>
  Object.fromEntries(
    entries.map(([id, blobID, name]) => [
      id,
      { id, blobID, name, kind: "image" } satisfies ConfigPreviewAsset,
    ]),
  );
const metadata = (
  inputs: AssetMetadata["inputs"] = [],
  prompt: string | AssetMetadata["prompt"] = "版本提示词",
): AssetMetadata => ({
  asset_id: "output-asset",
  project_id: "project",
  provider_id: currentModel.provider_id,
  model_id: currentModel.id,
  input_mode: "reference",
  prompt: typeof prompt === "string" ? archivedPromptTokensFromText(prompt) : prompt,
  params_json: JSON.stringify({ duration: "10" }),
  created_at: 0,
  inputs,
});

describe("config overwrite detection & previews", () => {
  const defaults = defaultConfigSelection([defaultModel])!;
  const allDefaults = defaultConfigSelection([defaultModel, currentModel])!;
  const customSel = {
    provider_id: currentModel.provider_id,
    provider_name: currentModel.provider_name,
    model_id: currentModel.id,
    input_mode: "first-last-frame",
    params: { duration: "10" },
  };

  const nonEmptyCases: Array<[string, NodeConfigOverrides, boolean]> = [
    ["pristine default", {}, false],
    ["prompt", { prompt: " 镜头推进 " }, true],
    ["parameters", { params: { duration: "10" } }, true],
    ["independent media", { references: [ir("asset-ind")] }, true],
    ["overwritten model", customSel, true],
    ["input mode", { input_mode: "alternate-mode" }, true],
  ];
  test.each(nonEmptyCases)("isConfigNonEmpty for %s", (_l, overrides, expected) => {
    expect(isConfigNonEmpty(owConfig(overrides), defaults)).toBe(expected);
  });

  test("uses mode-scoped defaults and skips empty config preview", () => {
    const scoped = model(
      "provider",
      "model",
      [mode("text-to-video", { duration: { disabled: false, options: [], default: "8" } })],
      [param("duration", "5")],
    );
    expect(defaultConfigSelection([scoped])).toEqual({
      providerID: "provider",
      modelID: "model",
      inputMode: "text-to-video",
      params: { duration: "8" },
    });
    expect(
      computeVersionConfigPreview({
        config: owConfig(),
        defaults,
        currentModel: defaultModel,
        incomingModel: currentModel,
        versionNumber: 1,
        metadata: metadata([], ""),
        assets: {},
      }),
    ).toBeNull();
  });

  test("mirrors version restore deduplication, replacement and skipped inputs", () => {
    const inp = (
      slot_index: number,
      role: string,
      kind: string,
      name: string,
      input_asset_id: string,
      input_blob_id: string,
      removed = false,
    ) => ({ slot_index, role, kind, name, input_asset_id, input_blob_id, removed });
    const config = owConfig({
      revision: 12,
      ...customSel,
      input_mode: "reference",
      prompt: "旧提示词",
      params: { duration: "5" },
      references: [
        nr("source-wire", "asset-wire"),
        nr("source-text", "asset-text-wired"),
        ir("asset-old"),
      ],
    });
    const meta = metadata(
      [
        inp(0, "reference", "image", "同一连线素材", "asset-wire-copy", "blob-wire"),
        inp(1, "reference", "image", "同素材第二槽", "asset-wire-copy", "blob-wire"),
        inp(2, "first_frame", "image", "新增首帧", "asset-new", "blob-new"),
        inp(3, "reference", "text", "已连线文本", "asset-text-wired", ""),
        inp(4, "reference", "text", "未连线文本", "asset-text-unwired", ""),
        inp(5, "reference", "video", "已删除视频", "", "", true),
      ],
      [
        { type: "text", text: "参考 " },
        { type: "ref", slot_index: 1, fallback_label: "旧名" },
      ],
    );
    const assets = assetMap([
      ["asset-wire", "blob-wire", "连线图"],
      ["asset-wire-copy", "blob-wire", "同一 Blob 图"],
      ["asset-new", "blob-new", "新增图"],
      ["asset-old", "blob-old", "旧独立图"],
    ]);
    const preview = computeVersionConfigPreview({
      config,
      defaults: allDefaults,
      currentModel,
      incomingModel: currentModel,
      versionNumber: 3,
      metadata: meta,
      assets,
    });
    expect(preview).toMatchObject({
      modelChanged: false,
      promptChanged: true,
      promptBefore: "旧提示词",
      promptAfter: "参考 @同素材第二槽",
      changedParameterKeys: ["duration"],
      preservedWireCount: 2,
    });
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => item.name)).toEqual(["同素材第二槽", "新增首帧"]);
    expect(preview?.skipped.map((item) => [item.name, item.reason])).toEqual([
      ["未连线文本", "unwired_text"],
      ["已删除视频", "removed"],
    ]);
  });

  test("saved prompt preview consumes matching wire slots by blob and role, then adds attachments", () => {
    const att = (
      id: string,
      slot_index: number,
      role: string,
      kind: string,
      name: string,
      blob_id: string,
    ) => ({ id, slot_index, role, kind, name, blob_id });
    const prompt: SavedPrompt = {
      id: "prompt",
      scope: "project-library",
      project_id: "project",
      folder_id: "",
      name: "参考配置",
      node_kind: "video",
      provider_id: currentModel.provider_id,
      model_id: currentModel.id,
      input_mode: "reference",
      prompt: [
        { type: "text", text: "合成 " },
        { type: "ref", slot_index: 0, fallback_label: "旧名" },
        { type: "text", text: " 与 " },
        { type: "ref", slot_index: -1, fallback_label: "未勾选背景" },
      ],
      params_json: JSON.stringify({ duration: "10" }),
      attachments: [
        att("a1", 0, "first_frame", "image", "复用连线.png", "blob-wire"),
        att("a2", 1, "last_frame", "image", "新增尾帧.png", "blob-wire"),
        att("a3", 2, "reference", "video", "新增视频.mp4", "blob-video"),
      ],
      created_at: 0,
      updated_at: 0,
    };
    const config = owConfig({
      prompt: "当前提示词",
      references: [nr("source-wire", "asset-wire", "first_frame"), ir("asset-old")],
    });
    const assets = assetMap([
      ["asset-wire", "blob-wire", "连线图"],
      ["asset-old", "blob-old", "旧独立图"],
    ]);
    const preview = computeSavedPromptConfigPreview({
      config,
      defaults: allDefaults,
      currentModel,
      incomingModel: currentModel,
      prompt,
      assets,
    });
    expect(preview).toMatchObject({
      promptBefore: "当前提示词",
      promptAfter: "合成 @复用连线 与 @未勾选背景",
      preservedWireCount: 1,
      skipped: [],
    });
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => [item.name, item.role])).toEqual([
      ["新增尾帧.png", "last_frame"],
      ["新增视频.mp4", "reference"],
    ]);
    const plainPreview = computeSavedPromptConfigPreview({
      config,
      defaults: allDefaults,
      currentModel,
      incomingModel: currentModel,
      prompt: { ...prompt, prompt: archivedPromptTokensFromText("已保存提示词"), attachments: [] },
      assets,
    });
    expect(plainPreview?.promptAfter).toBe("已保存提示词");
  });
});

describe("config overwrite basis freshness guard", () => {
  test("rejects when config revision or wire assets changed since preview", async () => {
    await expect(
      assertConfigPreviewCurrent(
        "node",
        { revision: 3, wires: [] },
        async () => makeConfig({ revision: 4 }),
      ).catch((cause) => isConfigPreviewConflict(cause)),
    ).resolves.toBe(true);

    await expect(
      assertConfigPreviewCurrent(
        "node",
        { revision: 4, wires: ["source\u0000asset-a\u0000reference"] },
        async () => makeConfig({ revision: 4, references: [nr("source", "asset-b")] }),
      ).catch((cause) => isConfigPreviewConflict(cause)),
    ).resolves.toBe(true);

    await expect(
      assertConfigPreviewCurrent(
        "node",
        { revision: 4, wires: ["source\u0000asset-a\u0000reference"] },
        async () => makeConfig({ revision: 4, references: [nr("source", "asset-a")] }),
      ),
    ).resolves.toBeUndefined();

    setLocaleForTest("en");
    expect(createConfigPreviewChangedError().message).toBe(
      "Current config has changed; please reconfirm overwrite",
    );
    expect(formatCanvasReloadFailedMessage("timeout")).toBe(
      "Config saved, but canvas reload failed: timeout",
    );
    setLocaleForTest("zh-Hans");
    expect(createConfigPreviewChangedError().message).toBe("当前配置已更新，请重新确认覆盖内容");
    expect(formatCanvasReloadFailedMessage("timeout")).toBe(
      "配置已写入，但画布重读失败：timeout",
    );
    expect(
      isConfigPreviewConflict(new Error('kurobako_err:{"code":"config_revision_conflict"}')),
    ).toBe(true);
    expect(isConfigPreviewConflict(new Error("node: config revision conflict"))).toBe(false);
    expect(isConfigPreviewConflict(new Error('kurobako_err:{"code":"node_not_found"}'))).toBe(
      false,
    );
  });
});

describe("config overwrite preview plan & asset freshness", () => {
  const liveConfig = makeConfig({
    revision: 4,
    provider_id: "provider-default",
    model_id: "model-default",
    input_mode: "reference",
    prompt: "当前草稿",
    references: [nr("source", "asset-wire")],
  });
  const version = makeVersion({
    id: "version",
    task_id: "task",
    version_number: 2,
    output_asset_id: "output",
  });
  const repo = (getOptionalAsset: () => Promise<Asset>): ConfigPreviewRepository => ({
    listModels: async () => [defaultModel, currentModel],
    resolveProviderModel: async () => currentModel,
    getAssetMetadata: async () =>
      metadata([
        {
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "历史参考",
          input_asset_id: "asset-history",
          input_blob_id: "blob-history",
          removed: false,
        },
      ]),
    getAsset: async (id) => {
      if (id.startsWith("asset-wire")) return makeAsset({ id, blob_id: `blob-${id}` });
      if (id === "asset-history") return getOptionalAsset();
      throw new Error(`unexpected asset ${id}`);
    },
  });

  test("flushes then reloads live config, records basis wires, and handles asset errors", async () => {
    const order: string[] = [];
    await expect(
      prepareStableConfig(
        "node",
        async () => {
          order.push("flush");
        },
        async () => {
          order.push("load");
          return liveConfig;
        },
      ),
    ).resolves.toEqual(liveConfig);
    expect(order).toEqual(["flush", "load"]);

    const configWithExtra = {
      ...liveConfig,
      references: [...liveConfig.references, nr("source-2", "asset-wire-2", "first_frame")],
    };
    const plan = await loadVersionConfigPreviewPlan({
      nodeKind: "video",
      config: configWithExtra,
      version,
      repository: repo(async () => makeAsset({ id: "asset-history", blob_id: "blob-history" })),
    });
    expect(plan.versionNumber).toBe(2);
    expect(plan.basis).toEqual({
      revision: 4,
      wires: [
        "source\u0000asset-wire\u0000reference",
        "source-2\u0000asset-wire-2\u0000first_frame",
      ],
    });

    const pristinePlan = await loadVersionConfigPreviewPlan({
      nodeKind: "video",
      config: owConfig({ revision: 9 }),
      version,
      repository: repo(async () => makeAsset({ id: "asset-history", blob_id: "blob-history" })),
    });
    expect(pristinePlan.preview).toBeNull();
    expect(pristinePlan.versionNumber).toBe(2);

    const run = (getAsset: () => Promise<Asset>) =>
      loadVersionConfigPreviewPlan({
        nodeKind: "video",
        config: liveConfig,
        version,
        repository: repo(getAsset),
      });
    await expect(
      run(async () => {
        throw new Error("asset service is unavailable");
      }),
    ).rejects.toThrow("asset service is unavailable");
    const notFoundPlan = await run(async () => {
      throw new Error('kurobako_err:{"code":"asset_not_found"}');
    });
    expect(notFoundPlan.preview?.skipped).toEqual([
      expect.objectContaining({ name: "历史参考", reason: "removed" }),
    ]);
  });
});

describe("config overwrite localization and language-independent diff", () => {
  const defaults = defaultConfigSelection([defaultModel])!;

  test("localizes source labels and prompt fallback labels per active locale", () => {
    const config = owConfig({
      prompt: [
        { type: "text", text: "查看 " },
        { type: "ref", slot_id: "slot-1", fallback_label: "" },
      ],
    });
    const meta = metadata(
      [
        {
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "",
          input_asset_id: "",
          input_blob_id: "",
          removed: false,
        },
      ],
      [
        { type: "text", text: "查看 " },
        { type: "ref", slot_index: 0, fallback_label: "参考" },
      ],
    );

    setLocaleForTest("en");
    const unrecordedConfig = owConfig({
      provider_id: "",
      model_id: "",
      input_mode: "",
      prompt: "查看",
    });
    const enPreview = computeVersionConfigPreview({
      config,
      defaults,
      currentModel,
      incomingModel: currentModel,
      versionNumber: 3,
      metadata: meta,
      assets: {},
    });
    expect(enPreview).toMatchObject({
      sourceLabel: "Version V3",
      promptBefore: "查看 @Reference",
      promptAfter: "查看 @参考",
      promptChanged: true,
    });
    expect(
      computeVersionConfigPreview({
        config: unrecordedConfig,
        defaults: null,
        currentModel: null,
        incomingModel: null,
        versionNumber: 1,
        metadata: { ...meta, provider_id: "", model_id: "", input_mode: "" },
        assets: {},
      })?.beforeModel,
    ).toMatchObject({
      providerLabel: "Not recorded",
      modelLabel: "Not recorded",
      inputModeLabel: "Not recorded",
    });

    setLocaleForTest("zh-Hans");
    const zhPreview = computeVersionConfigPreview({
      config,
      defaults,
      currentModel,
      incomingModel: currentModel,
      versionNumber: 3,
      metadata: meta,
      assets: {},
    });
    expect(zhPreview).toMatchObject({
      sourceLabel: "版本 V3",
      promptBefore: "查看 @参考",
      promptAfter: "查看 @参考",
      promptChanged: true,
    });
    expect(
      computeVersionConfigPreview({
        config: unrecordedConfig,
        defaults: null,
        currentModel: null,
        incomingModel: null,
        versionNumber: 1,
        metadata: { ...meta, provider_id: "", model_id: "", input_mode: "" },
        assets: {},
      })?.beforeModel,
    ).toMatchObject({
      providerLabel: "未记录",
      modelLabel: "未记录",
      inputModeLabel: "未记录",
    });
  });

  test("localizes unnamed saved prompt references and attachments", () => {
    const config = owConfig({
      prompt: "当前提示词",
      references: [ir("missing-asset")],
    });
    const prompt: SavedPrompt = {
      id: "prompt",
      scope: "project-library",
      project_id: "project",
      folder_id: "",
      name: "Cinematic",
      node_kind: "video",
      provider_id: currentModel.provider_id,
      model_id: currentModel.id,
      input_mode: "reference",
      prompt: [{ type: "text", text: "已保存提示词" }],
      params_json: "{}",
      attachments: [
        { id: "att", slot_index: 0, role: "reference", kind: "image", name: "", blob_id: "blob" },
      ],
      created_at: 0,
      updated_at: 0,
    };

    setLocaleForTest("en");
    const enPreview = computeSavedPromptConfigPreview({
      config,
      defaults,
      currentModel,
      incomingModel: currentModel,
      prompt,
      assets: {},
    });
    expect(enPreview?.sourceLabel).toBe('Prompt "Cinematic"');
    expect(enPreview?.replaced[0]?.name).toBe("Unnamed asset");
    expect(enPreview?.added[0]?.name).toBe("Unnamed attachment");

    setLocaleForTest("zh-Hans");
    const zhPreview = computeSavedPromptConfigPreview({
      config,
      defaults,
      currentModel,
      incomingModel: currentModel,
      prompt,
      assets: {},
    });
    expect(zhPreview?.sourceLabel).toBe("提示词「Cinematic」");
    expect(zhPreview?.replaced[0]?.name).toBe("未命名素材");
    expect(zhPreview?.added[0]?.name).toBe("未命名附件");
  });
});
