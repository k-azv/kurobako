import { afterEach, describe, expect, test } from "bun:test";
import { previewSavedPromptConfig, previewVersionConfig } from "@/features/canvas/configOverwritePreview";
import {
  createConfigPreviewChangedError,
  formatCanvasReloadFailedMessage,
  isConfigPreviewConflict,
  toConfigOverwriteDialogPreview,
} from "@/lib/configOverwrite";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { ConfigOverwritePreviewResult } from "@/mygo";

afterEach(() => {
  resetLocaleForTest();
  Reflect.deleteProperty(globalThis, "mygo");
});

const modelSummary = (
  overrides: Partial<ConfigOverwritePreviewResult["before_model"]> = {},
): ConfigOverwritePreviewResult["before_model"] => ({
  provider_id: "provider-a",
  provider_name: "Provider A",
  model_id: "model-a",
  model_display_name: "Model A",
  model_status: "available",
  input_mode: "reference",
  ...overrides,
});

const previewResult = (
  overrides: Partial<ConfigOverwritePreviewResult> = {},
): ConfigOverwritePreviewResult => ({
  needs_confirm: true,
  basis: { revision: 7, wire_signature: "[]" },
  source_kind: "version",
  version_number: 3,
  before_model: modelSummary(),
  after_model: modelSummary({
    provider_id: "provider-b",
    provider_name: "Provider B",
    model_id: "model-b",
    model_display_name: "Model B",
    input_mode: "first-last-frame",
  }),
  model_changed: true,
  prompt_before: [{ type: "text", text: "当前" }],
  prompt_after: [
    { type: "text", text: "应用 " },
    { type: "ref", slot_id: "slot-1", fallback_label: "参考" },
  ],
  prompt_changed: true,
  changed_parameter_keys: ["duration"],
  preserved_wire_count: 2,
  replaced: [
    {
      key: "independent:0:asset-old",
      asset_id: "asset-old",
      blob_id: "blob-old",
      name: "旧独立图.png",
      kind: "image",
      role: "reference",
    },
  ],
  added: [
    {
      key: "metadata:1",
      asset_id: "asset-new",
      blob_id: "blob-new",
      name: "新增图.png",
      kind: "image",
      role: "reference",
    },
  ],
  skipped: [
    {
      key: "metadata:2",
      asset_id: "asset-text",
      blob_id: "",
      name: "未连线.txt",
      kind: "text",
      role: "reference",
      reason: "unwired_text",
    },
  ],
  ...overrides,
});

describe("config overwrite dialog adapter", () => {
  test("maps backend preview DTO into the dialog view without local config mirrors", () => {
    const preview = toConfigOverwriteDialogPreview(previewResult());
    expect(preview).toEqual({
      sourceLabel: "Version V3",
      beforeModel: {
        providerID: "provider-a",
        providerLabel: "Provider A",
        modelID: "model-a",
        modelLabel: "Model A",
        inputMode: "reference",
        inputModeLabel: "Reference to Image",
        modelStatus: "available",
      },
      afterModel: {
        providerID: "provider-b",
        providerLabel: "Provider B",
        modelID: "model-b",
        modelLabel: "Model B",
        inputMode: "first-last-frame",
        inputModeLabel: "First & Last Frame",
        modelStatus: "available",
      },
      modelChanged: true,
      promptBefore: "当前",
      promptAfter: "应用 @参考",
      promptChanged: true,
      changedParameterKeys: ["duration"],
      preservedWireCount: 2,
      replaced: [
        {
          key: "independent:0:asset-old",
          assetID: "asset-old",
          blobID: "blob-old",
          name: "旧独立图.png",
          kind: "image",
          role: "reference",
        },
      ],
      added: [
        {
          key: "metadata:1",
          assetID: "asset-new",
          blobID: "blob-new",
          name: "新增图.png",
          kind: "image",
          role: "reference",
        },
      ],
      skipped: [
        {
          key: "metadata:2",
          assetID: "asset-text",
          blobID: "",
          name: "未连线.txt",
          kind: "text",
          role: "reference",
          reason: "unwired_text",
        },
      ],
    });
  });

  test("localizes source, fallback names, and prompt labels live per locale", () => {
    setLocaleForTest("en");
    const unnamed = toConfigOverwriteDialogPreview(
      previewResult({
        source_kind: "saved_prompt",
        version_number: undefined,
        source_name: "Cinematic",
        before_model: modelSummary({ provider_id: "", provider_name: "", model_id: "", model_display_name: "", input_mode: "" }),
        after_model: modelSummary({ model_status: "disabled" }),
        prompt_before: [{ type: "ref", slot_id: "s", fallback_label: "" }],
        prompt_after: [{ type: "ref", slot_id: "s", fallback_label: "" }],
        replaced: [{ key: "independent:0:missing", asset_id: "missing", blob_id: "", name: "", kind: "", role: "reference" }],
        added: [{ key: "attachment:att", asset_id: "", blob_id: "blob", name: "", kind: "image", role: "reference" }],
        skipped: [{ key: "metadata:0", asset_id: "", blob_id: "", name: "", kind: "text", role: "reference", reason: "removed" }],
      }),
    );
    expect(unnamed.sourceLabel).toBe('Prompt "Cinematic"');
    expect(unnamed.beforeModel).toMatchObject({
      providerLabel: "Not recorded",
      modelLabel: "Not recorded",
      inputModeLabel: "Not recorded",
    });
    expect(unnamed.afterModel.modelStatus).toBe("disabled");
    expect(unnamed.promptBefore).toBe("@Reference");
    expect(unnamed.promptAfter).toBe("@Reference");
    expect(unnamed.replaced[0]?.name).toBe("Unnamed asset");
    expect(unnamed.added[0]?.name).toBe("Unnamed attachment");
    expect(unnamed.skipped[0]?.name).toBe("Unnamed input");
    expect(unnamed.skipped[0]?.reason).toBe("removed");

    setLocaleForTest("zh-Hans");
    const zh = toConfigOverwriteDialogPreview(
      previewResult({
        source_kind: "saved_prompt",
        source_name: "镜头",
        before_model: modelSummary({ provider_id: "", provider_name: "", model_id: "", model_display_name: "", input_mode: "" }),
        replaced: [{ key: "independent:0:missing", asset_id: "missing", blob_id: "", name: "", kind: "", role: "reference" }],
        added: [{ key: "attachment:att", asset_id: "", blob_id: "blob", name: "", kind: "image", role: "reference" }],
        skipped: [{ key: "metadata:0", asset_id: "", blob_id: "", name: "", kind: "text", role: "reference", reason: "removed" }],
      }),
    );
    expect(zh.sourceLabel).toBe("提示词「镜头」");
    expect(zh.beforeModel).toMatchObject({
      providerLabel: "未记录",
      modelLabel: "未记录",
      inputModeLabel: "未记录",
    });
    expect(zh.replaced[0]?.name).toBe("未命名素材");
    expect(zh.added[0]?.name).toBe("未命名附件");
    expect(zh.skipped[0]?.name).toBe("未命名输入");
  });
});

describe("config overwrite preview single-hop IPC", () => {
  test("previewVersionConfig and previewSavedPromptConfig call only PreviewConfigOverwrite", async () => {
    const calls: unknown[][] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push([method, ...args]);
          if (method === "Nodes.PreviewConfigOverwrite") {
            const target = args[1] as { kind: string };
            if (target.kind === "version") {
              return previewResult();
            }
            return previewResult({
              needs_confirm: false,
              basis: { revision: 11, wire_signature: '[{"source_node_id":"s","asset_id":"a","role":"reference"}]' },
              source_kind: "saved_prompt",
              version_number: undefined,
              source_name: "保存的提示词",
            });
          }
          throw new Error(`unexpected call ${method}`);
        },
      },
    });
    const versionPlan = await previewVersionConfig("node-1", "version-1");
    expect(versionPlan.basis).toEqual({ revision: 7, wire_signature: "[]" });
    expect(versionPlan.versionNumber).toBe(3);
    expect(versionPlan.preview?.sourceLabel).toBe("Version V3");
    const promptPlan = await previewSavedPromptConfig("node-1", "prompt-1");
    expect(promptPlan.basis).toEqual({
      revision: 11,
      wire_signature: '[{"source_node_id":"s","asset_id":"a","role":"reference"}]',
    });
    expect(promptPlan.preview).toBeNull();
    expect(calls).toEqual([
      ["Nodes.PreviewConfigOverwrite", "node-1", { kind: "version", version_id: "version-1" }],
      ["Nodes.PreviewConfigOverwrite", "node-1", { kind: "saved_prompt", saved_prompt_id: "prompt-1" }],
    ]);
  });
});

describe("config overwrite conflict helpers", () => {
  test("detects structured revision conflicts and localizes messages", () => {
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
