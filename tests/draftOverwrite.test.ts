import { describe, expect, test } from "bun:test";
import {
  loadVersionDraftPreviewPlan,
  prepareStableDraft,
  type DraftPreviewRepository,
} from "@/features/canvas/draftOverwritePreview";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import {
  computeSavedPromptDraftPreview,
  computeVersionDraftPreview,
  defaultDraftSelection,
  isDraftNonEmpty,
  type DraftPreviewAsset,
} from "@/features/configuration/draftOverwrite";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type {
  Asset,
  AssetMetadata,
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  SavedPrompt,
} from "@/mygo";
import { createDraftHarness } from "./helpers/draftController";
import {
  independentReferenceSlot as ir,
  makeAsset,
  makeDraft,
  makeInputMode,
  makeVersion,
  nodeReferenceSlot as nr,
} from "./helpers/factories";

const mode = (id: string, parameter_overrides: InputMode["parameter_overrides"] = {}): InputMode =>
  makeInputMode({
    id,
    label: id,
    roles: { reference: ["text", "image", "video", "audio"] },
    parameter_overrides,
  });
const param = (key: string, def: string): Parameter => ({
  key,
  label: key,
  kind: "select",
  options: [
    { value: def, label: def },
    { value: "alternate", label: "alternate" },
  ],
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
const owDraft = (overrides: Partial<NodeDraft> = {}) =>
  makeDraft({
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
      { id, blobID, name, kind: "image" } satisfies DraftPreviewAsset,
    ]),
  );
const metadata = (inputs: AssetMetadata["inputs"] = [], prompt = "版本提示词"): AssetMetadata => ({
  asset_id: "output-asset",
  project_id: "project",
  provider_id: currentModel.provider_id,
  model_id: currentModel.id,
  input_mode: "reference",
  prompt,
  params_json: JSON.stringify({ duration: "10" }),
  created_at: 0,
  inputs,
});

describe("draft overwrite detection & previews", () => {
  const defaults = defaultDraftSelection([defaultModel])!;
  const allDefaults = defaultDraftSelection([defaultModel, currentModel])!;
  const customSel = {
    provider_id: currentModel.provider_id,
    provider_name: currentModel.provider_name,
    model_id: currentModel.id,
    input_mode: "first-last-frame",
    params: { duration: "10" },
  };

  const nonEmptyCases: Array<[string, Partial<NodeDraft>, boolean]> = [
    ["pristine default", {}, false],
    ["prompt", { prompt: " 镜头推进 " }, true],
    ["parameters", { params: { duration: "10" } }, true],
    ["independent media", { references: [ir("asset-ind")] }, true],
    ["overwritten model", customSel, true],
    ["input mode", { input_mode: "alternate-mode" }, true],
  ];
  test.each(nonEmptyCases)("isDraftNonEmpty for %s", (_l, overrides, expected) => {
    expect(isDraftNonEmpty(owDraft(overrides), defaults)).toBe(expected);
  });

  test("uses mode-scoped defaults and skips empty draft preview", () => {
    const scoped = model(
      "provider",
      "model",
      [mode("text-to-video", { duration: { disabled: false, options: [], default: "8" } })],
      [param("duration", "5")],
    );
    expect(defaultDraftSelection([scoped])).toEqual({
      providerID: "provider",
      modelID: "model",
      inputMode: "text-to-video",
      params: { duration: "8" },
    });
    expect(
      computeVersionDraftPreview({
        draft: owDraft(),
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
    const draft = owDraft({
      revision: 12,
      ...customSel,
      input_mode: "reference",
      prompt: "旧提示词",
      params: { duration: "5" },
      references: [nr("source-wire", "asset-wire"), ir("asset-old")],
    });
    const meta = metadata([
      inp(0, "reference", "image", "同一连线素材", "asset-wire-copy", "blob-wire"),
      inp(1, "first_frame", "image", "新增首帧", "asset-new", "blob-new"),
      inp(2, "reference", "text", "已连线文本", "asset-wire", ""),
      inp(3, "reference", "text", "未连线文本", "asset-text-unwired", ""),
      inp(4, "reference", "video", "已删除视频", "", "", true),
    ]);
    const assets = assetMap([
      ["asset-wire", "blob-wire", "连线图"],
      ["asset-wire-copy", "blob-wire", "同一 Blob 图"],
      ["asset-new", "blob-new", "新增图"],
      ["asset-old", "blob-old", "旧独立图"],
    ]);
    const preview = computeVersionDraftPreview({
      draft,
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
      promptAfter: "版本提示词",
      changedParameterKeys: ["duration"],
      preservedWireCount: 1,
    });
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => item.name)).toEqual(["新增首帧"]);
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
      prompt: "已保存提示词",
      params_json: JSON.stringify({ duration: "10" }),
      attachments: [
        att("a1", 0, "first_frame", "image", "复用连线", "blob-wire"),
        att("a2", 1, "last_frame", "image", "新增尾帧", "blob-wire"),
        att("a3", 2, "reference", "video", "新增视频", "blob-video"),
      ],
      created_at: 0,
      updated_at: 0,
    };
    const draft = owDraft({
      prompt: "当前提示词",
      references: [nr("source-wire", "asset-wire", "first_frame"), ir("asset-old")],
    });
    const assets = assetMap([
      ["asset-wire", "blob-wire", "连线图"],
      ["asset-old", "blob-old", "旧独立图"],
    ]);
    const preview = computeSavedPromptDraftPreview({
      draft,
      defaults: allDefaults,
      currentModel,
      incomingModel: currentModel,
      prompt,
      assets,
    });
    expect(preview).toMatchObject({
      promptBefore: "当前提示词",
      promptAfter: "已保存提示词",
      preservedWireCount: 1,
      skipped: [],
    });
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => [item.name, item.role])).toEqual([
      ["新增尾帧", "last_frame"],
      ["新增视频", "reference"],
    ]);
  });
});

describe("draft overwrite controller guard & receipt", () => {
  test("rejects stale preview and manages application receipt token and revert", async () => {
    const stale = createDraftHarness({ initialDraft: { revision: 4, prompt: "预览时的草稿" } });
    const bad = stale.controller.applyVersionConfig(
      async (rev, base) => ({
        draft: { ...structuredClone(base), revision: rev + 1, prompt: "不应写入" },
        notice: "不应写入",
      }),
      { expectedRevision: 3 },
    );
    await expect(bad).rejects.toBeInstanceOf(DraftPreviewChangedError);
    expect(stale.saves).toHaveLength(0);
    expect(stale.controller.snapshot.canUndo).toBe(false);
    expect(stale.controller.snapshot.undoableApplicationToken).toBeUndefined();

    const { controller: dc } = createDraftHarness({
      initialDraft: { prompt: "旧草稿", references: [ir("old-asset")] },
    });
    const apply = (
      prompt: string,
      coupledToken: string,
      expectedRevision: number,
      references?: NodeDraft["references"],
    ) =>
      dc.applyVersionConfig(
        async (rev, base) => ({
          draft: {
            ...structuredClone(base),
            revision: rev + 1,
            expected_revision: rev + 1,
            prompt,
            ...(references ? { references } : {}),
          },
          notice: "已应用",
        }),
        { coupledToken, expectedRevision },
      );

    expect(
      (await apply("提示词应用", "prompt-application", 1, [ir("new-asset")])).coupledTracked,
    ).toBe(true);
    expect(dc.snapshot.undoableApplicationToken).toBe("prompt-application");
    expect(dc.snapshot.canUndo).toBe(true);
    await expect(dc.tryUndoCoupledApply("prompt-application")).resolves.toEqual({
      reverted: true,
      skippedDueToIndependentEdit: false,
    });
    expect(dc.snapshot.pendingDraft).toMatchObject({
      prompt: "旧草稿",
      references: [ir("old-asset")],
    });
    expect(dc.snapshot.undoableApplicationToken).toBeUndefined();

    await apply("应用后的草稿", "application-token", 3);
    const live = dc.effectiveDraft()!;
    dc.recordLocalEdit(live, { ...structuredClone(live), prompt: "后续编辑" });
    expect(dc.snapshot.undoableApplicationToken).toBeUndefined();
    await expect(dc.tryUndoCoupledApply("application-token")).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: true,
    });
  });
});

describe("draft overwrite preview plan & asset freshness", () => {
  const liveDraft = makeDraft({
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
  const repo = (getOptionalAsset: () => Promise<Asset>): DraftPreviewRepository => ({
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

  test("flushes then reloads live draft, records basis wires, and handles asset errors", async () => {
    let loaded = 0;
    let initialized: NodeDraft | undefined;
    const controller = {
      flush: async () => {},
      effectiveDraft: () =>
        makeDraft({ revision: 4, references: [nr("source", "old-upstream-asset")] }),
      initialize: (value: NodeDraft) => ((initialized = value), true),
    } as unknown as NodeDraftController;
    await expect(
      prepareStableDraft("node", controller, async () => ((loaded += 1), liveDraft)),
    ).resolves.toEqual(liveDraft);
    expect(loaded).toBe(1);
    expect(initialized?.references[0]?.asset_id).toBe("asset-wire");

    const draftWithExtra = {
      ...liveDraft,
      references: [...liveDraft.references, nr("source-2", "asset-wire-2", "first_frame")],
    };
    const plan = await loadVersionDraftPreviewPlan({
      nodeKind: "video",
      draft: draftWithExtra,
      version,
      repository: repo(async () => makeAsset({ id: "asset-history", blob_id: "blob-history" })),
    });
    expect(plan.basis).toEqual({
      revision: 4,
      wires: [
        "source\u0000asset-wire\u0000reference",
        "source-2\u0000asset-wire-2\u0000first_frame",
      ],
    });

    const run = (getAsset: () => Promise<Asset>) =>
      loadVersionDraftPreviewPlan({
        nodeKind: "video",
        draft: liveDraft,
        version,
        repository: repo(getAsset),
      });
    await expect(
      run(async () => {
        throw new Error("asset service is unavailable");
      }),
    ).rejects.toThrow("asset service is unavailable");
    const notFoundPlan = await run(async () => {
      throw new Error("asset: not found: asset-history");
    });
    expect(notFoundPlan.preview?.skipped).toEqual([
      expect.objectContaining({ name: "历史参考", reason: "removed" }),
    ]);
  });
});
