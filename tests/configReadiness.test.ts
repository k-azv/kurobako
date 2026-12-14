import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  effectiveParameterValue,
  evaluateConfigReadiness,
  resolveParameterConstraints,
  type ConfigReadinessInput,
} from "@/features/configuration/configFormHelpers";
import type {
  InputMode,
  ModelCapabilities,
  Parameter,
  ParameterConstraint,
  ValidationIssue,
} from "@/mygo";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { makeConfig, makeInputMode } from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

const EMPTY_VALIDATION = { configKey: "", errors: [], warnings: [] };

function makeModel(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    id: "model",
    label: "模型",
    provider_id: "provider",
    provider_name: "服务商",
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: [],
    parameters: [],
    constraints: [],
    ...overrides,
  };
}

function makeMode(overrides: Partial<InputMode> = {}): InputMode {
  return makeInputMode({ id: "generate", ...overrides });
}

function selectParameter(
  key: string,
  _label: string,
  options: string[],
  def: string,
): Parameter {
  return {
    key,
    kind: "select",
    options: options.map((value) => ({ value })),
    default: def,
    advanced: false,
    dynamic_options: false,
  };
}

function toggleParameter(key: string, _label: string, def: string): Parameter {
  return {
    key,
    kind: "toggle",
    options: [{ value: "true" }, { value: "false" }],
    default: def,
    advanced: true,
    dynamic_options: false,
  };
}

function issue(code: string, params?: Record<string, string>): ValidationIssue {
  return { severity: "error", code, field: "", ...(params ? { params } : {}) };
}

function constraint(overrides: Partial<ParameterConstraint>): ParameterConstraint {
  return {
    when_param: "",
    when_values: [],
    target_param: "",
    allowed_values: [],
    disabled: false,
    code: "",
    severity: "error",
    ...overrides,
  };
}

function readiness(overrides: Partial<ConfigReadinessInput> = {}) {
  const { config: configOverride, mode: modeOverride, ...rest } = overrides;
  return evaluateConfigReadiness({
    config: "config" in overrides ? configOverride : makeConfig({ prompt: "提示词" }),
    model: makeModel(),
    mode: "mode" in overrides ? modeOverride : makeMode(),
    readOnly: false,
    submitting: false,
    hasConfigFailure: false,
    textSlotCount: 0,
    moreParamKeys: [],
    validationIssues: EMPTY_VALIDATION,
    currentConfigKey: "config-key",
    ...rest,
  });
}

describe("generate readiness", () => {
  test("ready when provider, model and mode are usable and nothing blocks submission", () => {
    const result = readiness();
    expect(result.state).toBe("ready");
    expect(result.disabled).toBe(false);
    expect(result.reason).toBe("");
    expect(result.warnings).toEqual([]);
  });

  test("busy outranks every other state while submitting or running a task", () => {
    const running = readiness({ readOnly: true });
    expect([running.state, running.disabled, running.reason]).toEqual([
      "busy",
      true,
      "任务执行中",
    ]);
    expect(readiness({ readOnly: true, submitting: true }).reason).toBe("正在提交生成");
    expect(readiness({ readOnly: true, hasConfigFailure: true }).state).toBe("busy");
  });

  test("incomplete while the config has not loaded", () => {
    const result = readiness({ config: undefined });
    expect([result.state, result.reason]).toEqual(["incomplete", "节点配置尚未加载"]);
  });

  test("config save failure is invalid with a recovery instruction", () => {
    const result = readiness({ hasConfigFailure: true });
    expect([result.state, result.reason]).toEqual(["invalid", "配置保存失败，请先重试保存"]);
  });

  test("classifies missing and unavailable provider or model", () => {
    const missingProvider = readiness({
      config: makeConfig({ prompt: "提示词", provider_id: "", model_id: "" }),
    });
    expect([missingProvider.state, missingProvider.reason]).toEqual([
      "incomplete",
      "尚未选择服务商",
    ]);

    const deletedProvider = readiness({
      config: makeConfig({ prompt: "提示词", provider_available: false }),
    });
    expect(deletedProvider.state).toBe("invalid");
    expect(deletedProvider.reason).toBe("原服务商不可用，请重新选择模型");
    expect(deletedProvider.modelUnavailable).toBe(true);
    expect(deletedProvider.modelReason).toBe("原服务商不可用，请重新选择模型");

    const missingModel = readiness({ config: makeConfig({ prompt: "提示词", model_id: "" }) });
    expect([missingModel.state, missingModel.reason]).toEqual(["incomplete", "尚未选择模型"]);

    const unavailable = readiness({
      config: makeConfig({ prompt: "提示词", model_available: false }),
    });
    expect([unavailable.state, unavailable.reason]).toEqual([
      "invalid",
      "所选模型在当前服务商下不可用",
    ]);
    expect(unavailable.modelUnavailable).toBe(true);
    expect(unavailable.modelReason).toBe("所选模型在当前服务商下不可用");
  });

  test("invalid when the loaded model no longer exposes the config input mode", () => {
    const result = readiness({ mode: undefined });
    expect([result.state, result.reason]).toEqual(["invalid", "所选模型不支持该输入模式"]);
  });

  test("optimistically clears and restores prompt_required without waiting for a save", () => {
    const errors = [issue("prompt_required")];
    const empty = readiness({ config: makeConfig({ prompt: "", submit_errors: errors }) });
    expect([empty.state, empty.reason]).toEqual([
      "incomplete",
      "提交前需要填写提示词或提供文本参考",
    ]);

    const typed = readiness({ config: makeConfig({ prompt: "刚刚输入", submit_errors: errors }) });
    expect(typed.state).toBe("ready");

    const withoutSubmitErrors = readiness({ config: makeConfig({ prompt: "" }) });
    expect(withoutSubmitErrors.state).toBe("incomplete");
  });

  test("a connected text reference prevents a false prompt_required lock", () => {
    expect(readiness({ config: makeConfig({ prompt: "" }), textSlotCount: 1 }).state).toBe("ready");
    const authoritative = readiness({
      config: makeConfig({
        prompt: "",
        submit_errors: [issue("prompt_required")],
      }),
      textSlotCount: 1,
    });
    expect(authoritative.state).toBe("incomplete");
  });

  test("blocks generation on an invalid prompt reference", () => {
    const result = readiness({
      config: makeConfig({
        prompt: "提示词",
        submit_errors: [
          issue("prompt_ref_invalid", { reason: "empty" }),
        ],
      }),
    });
    expect([result.state, result.reason]).toEqual([
      "invalid",
      "提示词引用的参考内容为空，请补全来源内容或移除该引用",
    ]);
  });

  test("a structured prompt reference token counts as prompt content", () => {
    const refOnly = makeConfig({
      prompt: [{ type: "ref", slot_id: "slot-1", fallback_label: "参考" }],
    });
    expect(readiness({ config: refOnly }).state).toBe("ready");
    expect(
      readiness({
        config: makeConfig({
          prompt: [{ type: "ref", slot_id: "slot-1" }],
          submit_errors: [issue("prompt_required")],
        }),
      }).state,
    ).toBe("ready");
  });

  test("honors server submit_errors for parameters while computing parameterStates for control display", () => {
    const model = makeModel({
      parameters: [selectParameter("duration", "时长", ["5", "10", "15"], "5")],
    });
    const serverInvalid = readiness({
      config: makeConfig({
        prompt: "提示词",
        params: { duration: "10" },
        submit_errors: [issue("parameter_value_invalid", { param: "duration", kind: "select" })],
      }),
      model,
    });
    expect([serverInvalid.state, serverInvalid.reason]).toEqual([
      "invalid",
      "时长当前设置不受当前模型支持",
    ]);
    expect(serverInvalid.parameterStates.duration?.severity).toBe("none");

    const unknownFromServer = readiness({
      config: makeConfig({
        prompt: "提示词",
        params: { mystery: "1" },
        submit_errors: [issue("parameter_unknown")],
      }),
      model,
    });
    expect([unknownFromServer.state, unknownFromServer.reason]).toEqual([
      "invalid",
      "包含当前模型不支持的参数",
    ]);

    const constraintFromServer = readiness({
      config: makeConfig({
        prompt: "提示词",
        params: { duration: "5" },
        submit_errors: [issue("duration_2k")],
      }),
      model,
    });
    expect([constraintFromServer.state, constraintFromServer.reason]).toEqual([
      "invalid",
      "2K 分辨率下时长仅支持 5、8、10 秒",
    ]);

    const unsupportedControl = readiness({
      config: makeConfig({ prompt: "提示词", params: { duration: "30" }, submit_errors: [] }),
      model,
    });
    expect(unsupportedControl.state).toBe("ready");
    expect(unsupportedControl.parameterStates.duration?.severity).toBe("invalid");
  });

  test("treats whitespace-padded values as invalid in control diagnostics and honors server errors", () => {
    const model = makeModel({
      parameters: [selectParameter("duration", "时长", ["5", "10"], "5")],
    });
    const result = readiness({
      config: makeConfig({
        prompt: "提示词",
        params: { duration: " 5 " },
        submit_errors: [issue("parameter_value_invalid", { param: "duration", kind: "select" })],
      }),
      model,
    });
    expect([result.state, result.reason]).toEqual(["invalid", "时长当前设置不受当前模型支持"]);
    expect(result.parameterStates.duration?.severity).toBe("invalid");

    const resolution = resolveParameterConstraints(model, makeMode(), model.parameters[0]!, {
      duration: " 5 ",
    });
    expect(resolution.diagnostic.severity).toBe("invalid");
  });

  test("warning constraints surface a warning without disabling or trimming controls", () => {
    const model = makeModel({
      parameters: [
        toggleParameter("fast_pretreatment", "快速预处理", "false"),
        toggleParameter("prompt_optimizer", "提示词优化", "false"),
      ],
      constraints: [
        constraint({
          when_param: "fast_pretreatment",
          when_values: ["true"],
          target_param: "prompt_optimizer",
          allowed_values: ["true"],
          code: "fast_pretreatment_requires_optimizer",
          severity: "warning",
        }),
      ],
    });
    const mode = makeMode();
    const params = { fast_pretreatment: "true", prompt_optimizer: "false" };
    const result = readiness({
      config: makeConfig({ prompt: "提示词", params }),
      model,
      mode,
      moreParamKeys: ["fast_pretreatment", "prompt_optimizer"],
    });
    expect(result.state).toBe("ready");
    expect(result.parameterStates.prompt_optimizer).toEqual({
      severity: "warning",
      message: "快速预处理仅在提示词优化开启时生效",
    });
    expect(result.warnings).toEqual(["快速预处理仅在提示词优化开启时生效"]);
    expect(result.moreParametersSeverity).toBe("warning");

    const promptOptimizer = model.parameters[1]!;
    const resolution = resolveParameterConstraints(model, mode, promptOptimizer, params);
    expect(resolution.disabled).toBe(false);
    expect(resolution.options.map((option) => option.value)).toEqual(["true", "false"]);
    expect(resolution.hint).toBe("快速预处理仅在提示词优化开启时生效");
  });

  test("error constraints flag only violated values and trim selectable options", () => {
    const model = makeModel({
      parameters: [
        selectParameter("duration", "时长", ["5", "8", "10", "15"], "5"),
        selectParameter("resolution", "分辨率", ["768P", "2K"], "768P"),
      ],
      constraints: [
        constraint({
          when_param: "resolution",
          when_values: ["2K"],
          target_param: "duration",
          allowed_values: ["5", "8", "10"],
          code: "duration_2k",
        }),
      ],
    });
    const mode = makeMode();
    const duration = model.parameters[0]!;
    const illegal = readiness({
      config: makeConfig({
        prompt: "提示词",
        params: { resolution: "2K", duration: "15" },
        submit_errors: [issue("duration_2k")],
      }),
      model,
      mode,
    });
    expect([illegal.state, illegal.reason]).toEqual([
      "invalid",
      "2K 分辨率下时长仅支持 5、8、10 秒",
    ]);
    expect(illegal.parameterStates.duration?.severity).toBe("invalid");
    const illegalResolution = resolveParameterConstraints(model, mode, duration, {
      resolution: "2K",
      duration: "15",
    });
    expect(illegalResolution.disabled).toBe(false);
    expect(illegalResolution.options.map((option) => option.value)).toEqual(["5", "8", "10"]);

    const legal = readiness({
      config: makeConfig({ prompt: "提示词", params: { resolution: "2K", duration: "8" } }),
      model,
      mode,
    });
    expect(legal.state).toBe("ready");
    expect(legal.parameterStates.duration).toEqual({ severity: "none" });
    const legalResolution = resolveParameterConstraints(model, mode, duration, {
      resolution: "2K",
      duration: "8",
    });
    expect(legalResolution.hint).toBe("2K 分辨率下时长仅支持 5、8、10 秒");
    expect(legalResolution.diagnostic.severity).toBe("none");
  });

  test("an empty allowed-value intersection disables the control", () => {
    const model = makeModel({
      parameters: [
        selectParameter("duration", "时长", ["5", "10"], "5"),
        selectParameter("resolution", "分辨率", ["2K"], "2K"),
      ],
      constraints: [
        constraint({
          when_param: "resolution",
          when_values: ["2K"],
          target_param: "duration",
          allowed_values: ["5"],
          code: "duration_2k",
        }),
        constraint({
          when_param: "resolution",
          when_values: ["2K"],
          target_param: "duration",
          allowed_values: ["8"],
          code: "duration_1080p",
        }),
      ],
    });
    const resolution = resolveParameterConstraints(
      model,
      makeMode(),
      model.parameters[0]!,
      { resolution: "2K", duration: "5" },
    );
    expect([resolution.disabled, resolution.options.length]).toEqual([true, 0]);
    expect(resolution.diagnostic.severity).toBe("invalid");
  });

  test("limit_exceeded submit errors keep the generate button invalid", () => {
    const result = readiness({
      config: makeConfig({
        prompt: "提示词",
        submit_errors: [issue("limit_exceeded", { kind: "image", count: "2", limit: "1" })],
      }),
    });
    expect([result.state, result.reason]).toEqual(["invalid", "图片参考数量 2 超出上限 1"]);
  });

  test("ignores late validation results whose config key no longer matches", () => {
    const stale = readiness({
      validationIssues: { configKey: "old-key", errors: [issue("provider_required")], warnings: [] },
      currentConfigKey: "new-key",
    });
    expect(stale.state).toBe("ready");

    const current = readiness({
      validationIssues: { configKey: "new-key", errors: [issue("model_required")], warnings: [] },
      currentConfigKey: "new-key",
    });
    expect([current.state, current.reason]).toEqual(["invalid", "尚未选择模型"]);
  });

  test("deduplicates warning messages", () => {
    const message = "参数组合不受当前模型支持";
    const model = makeModel({
      parameters: [
        selectParameter("width", "宽度", ["1", "2"], "1"),
        selectParameter("height", "高度", ["1", "2"], "1"),
        toggleParameter("fast", "快速", "true"),
      ],
      constraints: [
        constraint({
          when_param: "fast",
          when_values: ["true"],
          target_param: "width",
          allowed_values: ["2"],
          code: "unsupported_combination",
          severity: "warning",
        }),
        constraint({
          when_param: "fast",
          when_values: ["true"],
          target_param: "height",
          allowed_values: ["2"],
          code: "unsupported_combination",
          severity: "warning",
        }),
      ],
    });
    const result = readiness({
      config: makeConfig({ prompt: "提示词", params: { fast: "true", width: "1", height: "1" } }),
      model,
      moreParamKeys: ["width", "height"],
    });
    expect(result.warnings).toEqual([message]);
    expect(result.moreParametersSeverity).toBe("warning");
  });

  test("surfaces server config warnings and validation warnings when model and mode are ready", () => {
    const model = makeModel();
    const mode = makeMode();
    const result = readiness({
      config: makeConfig({
        prompt: "提示词",
        warnings: [{ severity: "warning", code: "duration_2k", field: "" }],
      }),
      model,
      mode,
      validationIssues: {
        configKey: "config-key",
        errors: [],
        warnings: [{ severity: "warning", code: "duration_1080p", field: "" }],
      },
      currentConfigKey: "config-key",
    });
    expect(result.state).toBe("ready");
    expect(result.warnings).toEqual([
      "2K 分辨率下时长仅支持 5、8、10 秒",
      "1080P 分辨率下时长仅支持 6 秒",
    ]);
  });

  test("aligns resolveParameterConstraints when matched constraint has disabled=false and empty allowed_values", () => {
    const model = makeModel({
      parameters: [
        selectParameter("resolution", "分辨率", ["768P", "2K"], "768P"),
        selectParameter("duration", "时长", ["5", "10"], "5"),
      ],
      constraints: [
        constraint({
          when_param: "resolution",
          when_values: ["2K"],
          target_param: "duration",
          allowed_values: [],
          disabled: false,
          code: "duration_2k",
          severity: "error",
        }),
        constraint({
          when_param: "resolution",
          when_values: ["768P"],
          target_param: "duration",
          allowed_values: [],
          disabled: false,
          code: "duration_1080p",
          severity: "warning",
        }),
      ],
    });
    const mode = makeMode();
    const errRes = resolveParameterConstraints(model, mode, model.parameters[1]!, {
      resolution: "2K",
      duration: "5",
    });
    expect(errRes.disabled).toBe(true);
    expect(errRes.options).toEqual([]);
    expect(errRes.diagnostic).toEqual({
      severity: "invalid",
      message: "2K 分辨率下时长仅支持 5、8、10 秒",
    });

    const warnRes = resolveParameterConstraints(model, mode, model.parameters[1]!, {
      resolution: "768P",
      duration: "5",
    });
    expect(warnRes.disabled).toBe(false);
    expect(warnRes.options.map((option) => option.value)).toEqual(["5", "10"]);
    expect(warnRes.diagnostic).toEqual({
      severity: "warning",
      message: "1080P 分辨率下时长仅支持 6 秒",
    });
  });
});

describe("effective parameter values", () => {
  test("prefers a disabled override default, then a non-empty config value, then override and parameter defaults", () => {
    const parameter = selectParameter("resolution", "分辨率", ["768P", "2K"], "768P");
    const model = makeModel({ parameters: [parameter] });
    const disabled = makeMode({
      parameter_overrides: {
        resolution: { disabled: true, options: [], default: "adaptive" },
      },
    });
    expect(effectiveParameterValue(model, disabled, { resolution: "2K" }, "resolution")).toBe(
      "adaptive",
    );

    const enabled = makeMode({
      parameter_overrides: {
        resolution: { disabled: false, options: [], default: "1080P" },
      },
    });
    expect(effectiveParameterValue(model, enabled, { resolution: "2K" }, "resolution")).toBe(
      "2K",
    );
    expect(effectiveParameterValue(model, enabled, { resolution: "  " }, "resolution")).toBe(
      "1080P",
    );
    expect(effectiveParameterValue(model, makeMode(), {}, "resolution")).toBe("768P");
    expect(effectiveParameterValue(model, makeMode(), {}, "missing")).toBe("");
  });
});
