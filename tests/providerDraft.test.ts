import { describe, expect, test } from "bun:test";
import type { ProviderModelView, TextModelView } from "@/mygo";
import {
  applyRefreshedTextModel,
  buildUpdateProviderInput,
  cloneDraft,
  draftFromProvider,
  isDraftDirty,
  mergeDraftTextAfterRefresh,
  textOverridesEqual,
} from "@/features/settings/providerDraft";
import { makeProvider } from "./helpers/factories";

function textView(overrides: Partial<TextModelView> = {}): TextModelView {
  return {
    same_as: "MiniMax-M3",
    same_as_status: "resolved",
    baseline: {
      vision: true,
      reasoning: true,
      supported_efforts: ["off", "low", "high", "max"],
      default_effort: "high",
      max_output_tokens: 65536,
    },
    effective: {
      vision: true,
      reasoning: true,
      available_efforts: ["off", "low", "high", "max"],
      enabled_efforts: ["off", "low", "high", "max"],
      default_effort: "high",
      max_output_tokens: 65536,
    },
    ...overrides,
  };
}

function modelView(overrides: Partial<ProviderModelView> = {}): ProviderModelView {
  return {
    model_id: "writer",
    display_name: "主力编剧",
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
    text: textView(),
    ...overrides,
  };
}

describe("providerDraft", () => {
  test("dirty comparison ignores server-side text baseline, effective and status fields", () => {
    const baseline = draftFromProvider(
      makeProvider({
        models: [modelView({ text: textView({ overrides: { disabled_efforts: ["off"] } }) })],
      }),
    );
    const refreshed = cloneDraft(baseline);
    refreshed.models[0]!.text = textView({
      same_as_status: "missing",
      baseline: {
        vision: false,
        reasoning: false,
        supported_efforts: ["high"],
        default_effort: "high",
        max_output_tokens: 8192,
      },
      overrides: { disabled_efforts: ["off"] },
      effective: {
        vision: false,
        reasoning: false,
        available_efforts: ["high"],
        enabled_efforts: ["high"],
        default_effort: "high",
        max_output_tokens: 8192,
      },
    });
    refreshed.models[0]!.configured = false;
    refreshed.models[0]!.display_name = "远端改名";
    expect(isDraftDirty(baseline, refreshed)).toBe(false);

    const overrideEdited = cloneDraft(baseline);
    overrideEdited.models[0]!.text = textView({ overrides: { disabled_efforts: ["low"] } });
    expect(isDraftDirty(baseline, overrideEdited)).toBe(true);

    const referenceEdited = cloneDraft(baseline);
    referenceEdited.models[0]!.text = textView({
      same_as: "other-model",
      overrides: { disabled_efforts: ["off"] },
    });
    expect(isDraftDirty(baseline, referenceEdited)).toBe(true);
  });

  test("save inputs include configured disabled text models and preserve explicit manual text", () => {
    const draft = draftFromProvider(
      makeProvider({
        id: "prov-text",
        models: [
          modelView({
            model_id: "disabled-linked",
            enabled: false,
            configured: true,
            text: textView({ overrides: { disabled_efforts: ["off"] } }),
          }),
          modelView({
            model_id: "manual-text",
            enabled: true,
            configured: true,
            text: textView({ same_as: undefined, same_as_status: "", baseline: undefined }),
          }),
          modelView({
            model_id: "unconfigured-builtin",
            source: "builtin",
            enabled: false,
            configured: false,
          }),
          modelView({
            model_id: "unconfigured-media",
            node_kind: "video",
            source: "builtin",
            enabled: false,
            configured: false,
            text: undefined,
          }),
          modelView({
            model_id: "enabled-media",
            node_kind: "video",
            source: "builtin",
            enabled: true,
            configured: false,
            text: undefined,
          }),
        ],
      }),
    );
    const input = buildUpdateProviderInput(draft);
    expect(input.models.map((model) => model.model_id)).toEqual([
      "disabled-linked",
      "manual-text",
      "enabled-media",
    ]);
    expect(input.models.find((model) => model.model_id === "disabled-linked")?.text).toEqual({
      same_as: "MiniMax-M3",
      overrides: { disabled_efforts: ["off"] },
    });
    expect(input.models.find((model) => model.model_id === "manual-text")?.text).toEqual({});
    expect(input.models.find((model) => model.model_id === "enabled-media")?.text).toBeUndefined();
  });

  test("refresh merge updates matching references atomically and leaves mismatched same_as to the user", () => {
    const draft = draftFromProvider(
      makeProvider({
        models: [
          modelView({ model_id: "clean", alias: "我的别名", text: textView({ same_as: "m1" }) }),
          modelView({
            model_id: "dirty-overrides",
            text: textView({ same_as: "m2", overrides: { vision: false } }),
          }),
          modelView({ model_id: "selected-other", text: textView({ same_as: "other" }) }),
        ],
      }),
    );
    draft.models[0]!.alias = "未保存别名";
    const saved = cloneDraft(draft);
    const refreshedBaseline = {
      vision: false,
      reasoning: true,
      supported_efforts: ["high" as const],
      default_effort: "high" as const,
      max_output_tokens: 999,
    };
    const refreshedEffective = {
      vision: false,
      reasoning: true,
      available_efforts: ["high" as const],
      enabled_efforts: ["high" as const],
      default_effort: "high" as const,
      max_output_tokens: 999,
    };
    saved.models = saved.models.map((model) => {
      let sameAs = "m1";
      if (model.model_id === "dirty-overrides") sameAs = "m2";
      return {
        ...model,
        text: textView({
          same_as: sameAs,
          baseline: refreshedBaseline,
          effective: refreshedEffective,
        }),
      };
    });
    const { draft: merged, requests } = mergeDraftTextAfterRefresh(draft, saved);
    expect(requests).toEqual([{ modelID: "dirty-overrides", sameAs: "m2", overrides: { vision: false } }]);
    expect(merged.models[0]!.alias).toBe("未保存别名");
    expect(merged.models[0]!.text?.baseline?.max_output_tokens).toBe(999);
    expect(merged.models[0]!.text?.effective.max_output_tokens).toBe(999);
    expect(merged.models[1]!.text?.baseline?.max_output_tokens).toBe(65536);
    expect(merged.models[2]!.text?.same_as).toBe("other");
    expect(merged.models[2]!.text?.baseline?.max_output_tokens).toBe(65536);
    expect(draft.models[0]!.text?.baseline?.max_output_tokens).toBe(65536);
  });

  test("refresh response applies only while same_as and overrides still match the request", () => {
    const draft = draftFromProvider(
      makeProvider({
        models: [
          modelView({
            model_id: "writer",
            text: textView({ same_as: "m1", overrides: { vision: false } }),
          }),
        ],
      }),
    );
    const request = {
      modelID: "writer",
      sameAs: "m1",
      overrides: { vision: false as const },
    };
    const resolved = textView({
      same_as: "m1",
      same_as_status: "missing",
      baseline: {
        vision: true,
        reasoning: true,
        supported_efforts: ["low", "high"],
        default_effort: "high",
        max_output_tokens: 2048,
      },
      overrides: { vision: false },
      effective: {
        vision: false,
        reasoning: true,
        available_efforts: ["low", "high"],
        enabled_efforts: ["low", "high"],
        default_effort: "high",
        max_output_tokens: 2048,
      },
    });
    const applied = applyRefreshedTextModel(draft, request, resolved);
    expect(applied.models[0]!.text).toEqual(resolved);
    expect(applied.models[0]!.text?.overrides).toEqual({ vision: false });

    const changedReference = cloneDraft(draft);
    changedReference.models[0]!.text = textView({ same_as: "other", overrides: { vision: false } });
    expect(applyRefreshedTextModel(changedReference, request, resolved)).toBe(changedReference);

    const changedOverrides = cloneDraft(draft);
    changedOverrides.models[0]!.text = textView({ same_as: "m1", overrides: { vision: true } });
    expect(applyRefreshedTextModel(changedOverrides, request, resolved)).toBe(changedOverrides);

    expect(textOverridesEqual(undefined, {})).toBe(true);
    expect(textOverridesEqual({ disabled_efforts: [] }, undefined)).toBe(true);
    expect(
      textOverridesEqual({ disabled_efforts: ["low", "high"] }, { disabled_efforts: ["low", "high"] }),
    ).toBe(true);
    expect(textOverridesEqual({ disabled_efforts: ["low"] }, { disabled_efforts: ["high"] })).toBe(
      false,
    );
  });
});
