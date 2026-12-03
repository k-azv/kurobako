import { describe, expect, test } from "bun:test";
import {
  computeSavedPromptDraftPreview,
  computeVersionDraftPreview,
  defaultDraftSelection,
  isDraftNonEmpty,
  type DraftPreviewAsset,
} from "@/features/configuration/draftOverwrite";
import type {
  AssetMetadata,
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  ReferenceSlot,
  SavedPrompt,
} from "@/mygo";

function mode(id: string, overrides: InputMode["parameter_overrides"] = {}): InputMode {
  return {
    id,
    label: id,
    roles: { reference: ["text", "image", "video", "audio"] },
    role_rules: {},
    limits: {},
    parameter_overrides: overrides,
  };
}

function parameter(key: string, defaultValue: string): Parameter {
  return {
    key,
    label: key,
    kind: "select",
    options: [
      { value: defaultValue, label: defaultValue },
      { value: "alternate", label: "alternate" },
    ],
    default: defaultValue,
    advanced: false,
    dynamic_options: false,
  };
}

function model(
  providerID: string,
  modelID: string,
  inputModes: InputMode[],
  parameters: Parameter[] = [],
): ModelCapabilities {
  return {
    id: modelID,
    label: modelID,
    provider_id: providerID,
    provider_name: providerID,
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: inputModes,
    parameters,
    constraints: [],
  };
}

const defaultModel = model("provider-default", "model-default", [mode("text-to-video")], [
  parameter("duration", "5"),
]);
const currentModel = model(
  "provider-current",
  "model-current",
  [mode("first-last-frame"), mode("reference")],
  [parameter("duration", "10")],
);

function draft(overrides: Partial<NodeDraft> = {}): NodeDraft {
  return {
    revision: 7,
    expected_revision: 7,
    provider_id: defaultModel.provider_id,
    provider_name: defaultModel.provider_name,
    provider_available: true,
    model_id: defaultModel.id,
    model_available: true,
    input_mode: defaultModel.modes[0]!.id,
    prompt: "",
    params: { duration: "5" },
    param_stash: {},
    references: [],
    errors: [],
    warnings: [],
    ...overrides,
  };
}

function wire(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "node_reference",
    source_node_id: `source-${assetID}`,
    asset_id: assetID,
    role,
  };
}

function independent(assetID: string, role = "reference"): ReferenceSlot {
  return {
    kind: "independent_asset",
    source_node_id: "",
    asset_id: assetID,
    role,
  };
}

function previewAsset(
  id: string,
  blobID: string,
  name: string,
  kind = "image",
): DraftPreviewAsset {
  return { id, blobID, name, kind };
}

function metadata(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
  return {
    asset_id: "output-asset",
    project_id: "project",
    provider_id: currentModel.provider_id,
    model_id: currentModel.id,
    input_mode: "reference",
    prompt: "版本提示词",
    params_json: JSON.stringify({ duration: "10" }),
    created_at: 0,
    inputs: [],
    ...overrides,
  };
}

function savedPrompt(overrides: Partial<SavedPrompt> = {}): SavedPrompt {
  return {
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
    attachments: [],
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

describe("draft overwrite detection", () => {
  const defaults = defaultDraftSelection([defaultModel])!;

  test("treats a pristine default draft as empty", () => {
    expect(isDraftNonEmpty(draft(), defaults)).toBe(false);
  });

  test("detects prompt, parameters, independent media and overwritten model selections", () => {
    expect(isDraftNonEmpty(draft({ prompt: " 镜头推进 " }), defaults)).toBe(true);
    expect(isDraftNonEmpty(draft({ params: { duration: "10" } }), defaults)).toBe(true);
    expect(
      isDraftNonEmpty(draft({ references: [independent("asset-independent")] }), defaults),
    ).toBe(true);
    expect(
      isDraftNonEmpty(
        draft({
          provider_id: currentModel.provider_id,
          provider_name: currentModel.provider_name,
          model_id: currentModel.id,
          input_mode: "first-last-frame",
          params: { duration: "10" },
        }),
        defaults,
      ),
    ).toBe(true);
    expect(isDraftNonEmpty(draft({ input_mode: "alternate-mode" }), defaults)).toBe(true);
  });

  test("uses mode-scoped defaults when deriving the default index", () => {
    const scoped = model("provider", "model", [
      mode("text-to-video", {
        duration: { disabled: false, options: [], default: "8" },
      }),
    ]);
    scoped.parameters = [parameter("duration", "5")];

    expect(defaultDraftSelection([scoped])).toEqual({
      providerID: "provider",
      modelID: "model",
      inputMode: "text-to-video",
      params: { duration: "8" },
    });
  });
});

describe("version draft preview", () => {
  test("mirrors version restore deduplication, replacement and skipped inputs", () => {
    const current = draft({
      revision: 12,
      provider_id: currentModel.provider_id,
      provider_name: currentModel.provider_name,
      model_id: currentModel.id,
      input_mode: "reference",
      prompt: "旧提示词",
      params: { duration: "5" },
      references: [wire("asset-wire"), independent("asset-old")],
    });
    const preview = computeVersionDraftPreview({
      draft: current,
      defaults: defaultDraftSelection([defaultModel, currentModel])!,
      currentModel,
      incomingModel: currentModel,
      versionNumber: 3,
      metadata: metadata({
        inputs: [
          {
            slot_index: 0,
            role: "reference",
            kind: "image",
            name: "同一连线素材",
            input_asset_id: "asset-wire-copy",
            input_blob_id: "blob-wire",
            removed: false,
          },
          {
            slot_index: 1,
            role: "first_frame",
            kind: "image",
            name: "新增首帧",
            input_asset_id: "asset-new",
            input_blob_id: "blob-new",
            removed: false,
          },
          {
            slot_index: 2,
            role: "reference",
            kind: "text",
            name: "已连线文本",
            input_asset_id: "asset-wire",
            input_blob_id: "",
            removed: false,
          },
          {
            slot_index: 3,
            role: "reference",
            kind: "text",
            name: "未连线文本",
            input_asset_id: "asset-text-unwired",
            input_blob_id: "",
            removed: false,
          },
          {
            slot_index: 4,
            role: "reference",
            kind: "video",
            name: "已删除视频",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      }),
      assets: {
        "asset-wire": previewAsset("asset-wire", "blob-wire", "连线图"),
        "asset-wire-copy": previewAsset("asset-wire-copy", "blob-wire", "同一 Blob 图"),
        "asset-new": previewAsset("asset-new", "blob-new", "新增图"),
        "asset-old": previewAsset("asset-old", "blob-old", "旧独立图"),
      },
    });

    expect(preview?.draftRevision).toBe(12);
    expect(preview?.modelChanged).toBe(false);
    expect(preview?.promptChanged).toBe(true);
    expect(preview?.promptBefore).toBe("旧提示词");
    expect(preview?.promptAfter).toBe("版本提示词");
    expect(preview?.changedParameterKeys).toEqual(["duration"]);
    expect(preview?.preservedWireCount).toBe(1);
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => item.name)).toEqual(["新增首帧"]);
    expect(preview?.skipped.map((item) => [item.name, item.reason])).toEqual([
      ["未连线文本", "unwired_text"],
      ["已删除视频", "removed"],
    ]);
  });

  test("returns no preview for an empty draft", () => {
    expect(
      computeVersionDraftPreview({
        draft: draft(),
        defaults: defaultDraftSelection([defaultModel])!,
        currentModel: defaultModel,
        incomingModel: currentModel,
        versionNumber: 1,
        metadata: metadata({ prompt: "" }),
        assets: {},
      }),
    ).toBeNull();
  });
});

describe("saved prompt preview", () => {
  test("consumes matching wire slots by blob and role, then adds independent attachments", () => {
    const current = draft({
      prompt: "当前提示词",
      references: [wire("asset-wire", "first_frame"), independent("asset-old")],
    });
    const preview = computeSavedPromptDraftPreview({
      draft: current,
      defaults: defaultDraftSelection([defaultModel, currentModel])!,
      currentModel,
      incomingModel: currentModel,
      prompt: savedPrompt({
        attachments: [
          {
            id: "attachment-1",
            slot_index: 0,
            role: "first_frame",
            kind: "image",
            name: "复用连线",
            blob_id: "blob-wire",
          },
          {
            id: "attachment-2",
            slot_index: 1,
            role: "last_frame",
            kind: "image",
            name: "新增尾帧",
            blob_id: "blob-wire",
          },
          {
            id: "attachment-3",
            slot_index: 2,
            role: "reference",
            kind: "video",
            name: "新增视频",
            blob_id: "blob-video",
          },
        ],
      }),
      assets: {
        "asset-wire": previewAsset("asset-wire", "blob-wire", "连线图"),
        "asset-old": previewAsset("asset-old", "blob-old", "旧独立图"),
      },
    });

    expect(preview?.promptBefore).toBe("当前提示词");
    expect(preview?.promptAfter).toBe("已保存提示词");
    expect(preview?.replaced.map((item) => item.name)).toEqual(["旧独立图"]);
    expect(preview?.added.map((item) => [item.name, item.role])).toEqual([
      ["新增尾帧", "last_frame"],
      ["新增视频", "reference"],
    ]);
    expect(preview?.skipped).toEqual([]);
    expect(preview?.preservedWireCount).toBe(1);
  });
});
