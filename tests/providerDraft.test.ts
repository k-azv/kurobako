import { describe, expect, test } from "bun:test";
import type { ProviderModelView, TextModelView } from "@/mygo";
import {
  buildUpdateProviderInput,
  cloneDraft,
  draftFromProvider,
  isDraftDirty,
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
});
