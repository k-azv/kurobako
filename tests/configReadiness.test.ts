import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  evaluateConfigReadiness,
  type ConfigReadinessInput,
} from "@/features/configuration/configFormHelpers";
import type { EvaluatedNodeConfig } from "@/mygo";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { makeConfig, makeEvaluatedConfig } from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

function readiness(overrides: Partial<ConfigReadinessInput> = {}) {
  return evaluateConfigReadiness({
    config: "config" in overrides ? overrides.config : makeConfig({ prompt: "提示词" }),
    readOnly: false,
    submitting: false,
    hasConfigFailure: false,
    promptEmpty: false,
    textSlotCount: 0,
    ...overrides,
  });
}

function configWithEvaluated(evaluated: Partial<EvaluatedNodeConfig>) {
  return makeConfig({ prompt: "提示词", evaluated: makeEvaluatedConfig(evaluated) });
}

describe("generate readiness from evaluated config", () => {
  test("ready when evaluated can submit and no transient blockers", () => {
    const result = readiness();
    expect(result.state).toBe("ready");
    expect(result.disabled).toBe(false);
    expect(result.reason).toBe("");
    expect(result.warnings).toEqual([]);
    expect(result.modelUnavailable).toBe(false);
  });

  test("busy outranks every other state while submitting, running, or syncing", () => {
    expect(readiness({ readOnly: true })).toMatchObject({ state: "busy", disabled: true, reason: "任务执行中" });
    expect(readiness({ readOnly: true, submitting: true }).reason).toBe("正在提交生成");
    expect(readiness({ readOnly: true, hasConfigFailure: true }).state).toBe("busy");
    expect(readiness({ hasPendingWrites: true })).toMatchObject({ state: "busy", reason: "正在同步节点配置" });
  });

  test("incomplete while the config has not loaded", () => {
    expect(readiness({ config: undefined })).toMatchObject({ state: "incomplete", reason: "节点配置尚未加载" });
  });

  test("config save failure is invalid with a recovery instruction", () => {
    expect(readiness({ hasConfigFailure: true })).toMatchObject({
      state: "invalid",
      reason: "配置保存失败，请先重试保存",
    });
  });

  test("classifies evaluated submit errors into incomplete and invalid reasons", () => {
    const incomplete = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "prompt_required", field: "prompt" }],
      }),
      promptEmpty: true,
    });
    expect([incomplete.state, incomplete.reason]).toEqual(["incomplete", "提交前需要填写提示词或提供文本参考"]);

    const invalid = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "role_required", field: "references", params: { min: "1", role: "reference" } }],
      }),
    });
    expect(invalid.state).toBe("incomplete");

    const modeInvalid = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "input_mode_invalid", field: "input_mode" }],
      }),
    });
    expect(modeInvalid).toMatchObject({ state: "invalid", reason: "所选模型不支持该输入模式" });
  });

  test("projects disabled, unavailable and protected model states", () => {
    const disabled = readiness({
      config: configWithEvaluated({
        model_status: "disabled",
        can_submit: false,
        submit_errors: [{ severity: "error", code: "model_disabled", field: "model_id" }],
      }),
    });
    expect(disabled).toMatchObject({
      state: "invalid",
      modelUnavailable: true,
      modelReason: "所选模型已停用，请先启用或重新选择模型",
    });

    const unavailable = readiness({
      config: configWithEvaluated({
        model_status: "unavailable",
        can_submit: false,
        submit_errors: [{ severity: "error", code: "provider_unavailable", field: "provider_id" }],
      }),
    });
    expect(unavailable.modelUnavailable).toBe(true);
    expect(unavailable.modelReason).toBe("原供应商不可用，请重新选择模型");

    const protectedMode = readiness({
      config: configWithEvaluated({
        protected_mode: true,
        model_status: "unavailable",
        can_submit: false,
        submit_errors: [{ severity: "error", code: "provider_store_protected", field: "provider_id" }],
      }),
    });
    expect(protectedMode).toMatchObject({
      state: "invalid",
      modelUnavailable: true,
      modelReason: "供应商配置处于只读保护模式，请前往设置处理",
    });
  });

  test("overlays live prompt emptiness over evaluated prompt_required and respects text slots", () => {
    const withEmptyLivePrompt = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "prompt_required", field: "prompt" }],
      }),
      promptEmpty: true,
    });
    expect(withEmptyLivePrompt.state).toBe("incomplete");

    const textSlotSatisfies = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "role_required", field: "references", params: { min: "1", role: "reference" } }],
      }),
      promptEmpty: true,
      textSlotCount: 1,
    });
    expect(textSlotSatisfies.state).toBe("incomplete");

    const livePromptOverridesStaleError = readiness({
      config: configWithEvaluated({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "prompt_required", field: "prompt" }],
      }),
      promptEmpty: false,
    });
    expect(livePromptOverridesStaleError.state).toBe("ready");
  });

  test("surfaces evaluated warnings and invalid prompt ref reasons", () => {
    const result = readiness({
      config: configWithEvaluated({
        warnings: [{ severity: "warning", code: "duration_2k", field: "params.duration" }],
      }),
      invalidPromptRefReason: "引用槽位已失效",
    });
    expect(result.state).toBe("invalid");
    expect(result.reason).toBe("引用槽位已失效");
    expect(result.warnings).toEqual(["2K 分辨率下时长仅支持 5、8、10 秒"]);
  });

  test("blocks when evaluated cannot submit even without submit errors", () => {
    const result = readiness({
      config: configWithEvaluated({ can_submit: false }),
    });
    expect(result.state).toBe("invalid");
    expect(result.reason).toBe("所选模型在当前供应商下不可用");
  });
});
