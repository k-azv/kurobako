import type {
  InputMode,
  ModelCapabilities,
  NodeDraft,
  Parameter,
  ParameterOption,
  ValidationIssue,
} from "@/mygo";

export type GenerateButtonState = "ready" | "busy" | "incomplete" | "invalid";

export type ParameterDiagnosticSeverity = "none" | "warning" | "invalid";

export interface ParameterDiagnostic {
  severity: ParameterDiagnosticSeverity;
  message?: string;
}

export interface DraftReadiness {
  state: GenerateButtonState;
  disabled: boolean;
  reason: string;
  modelUnavailable: boolean;
  modelReason: string;
  parameterStates: Record<string, ParameterDiagnostic>;
  moreParametersSeverity: ParameterDiagnosticSeverity;
  warnings: string[];
}

export interface ParameterResolution {
  options: ParameterOption[];
  disabled: boolean;
  diagnostic: ParameterDiagnostic;
  hint: string;
}

export interface DraftReadinessInput {
  draft: NodeDraft | undefined;
  model: ModelCapabilities | undefined;
  mode: InputMode | undefined;
  readOnly: boolean;
  submitting: boolean;
  hasDraftFailure: boolean;
  textSlotCount: number;
  moreParamKeys: readonly string[];
  validationIssues: { draftKey: string; errors: string[]; warnings: string[] };
  currentDraftKey: string;
}

const incompleteCodes = new Set([
  "provider_required",
  "model_required",
  "role_required",
  "prompt_required",
]);

const parameterCodes = new Set([
  "parameter_value_invalid",
  "parameter_unknown",
  "constraint_violation",
]);

const issueFallbacks: Record<string, string> = {
  provider_required: "尚未选择服务商",
  model_required: "尚未选择模型",
  role_required: "提交前需要补齐必填参考素材",
  prompt_required: "提交前需要填写提示词或提供文本参考",
  provider_unavailable: "原服务商不可用，请重新选择模型",
  model_unavailable: "所选模型不可用，请重新选择模型",
  input_mode_invalid: "当前输入模式不可用",
  model_or_mode_unavailable: "当前输入模式不可用",
};

function issueText(issue: ValidationIssue): string {
  return issue.message.trim() || issueFallbacks[issue.code] || "当前配置无法提交";
}

function parameterByKey(model: ModelCapabilities, key: string): Parameter | undefined {
  return model.parameters.find((parameter) => parameter.key === key);
}

function modeOptions(
  model: ModelCapabilities,
  mode: InputMode,
  parameter: Parameter,
): ParameterOption[] {
  const override = mode.parameter_overrides[parameter.key];
  if (!override) return parameter.options;
  if (override.options.length) return override.options;
  return parameter.options;
}

export function effectiveParameterValue(
  model: ModelCapabilities,
  mode: InputMode,
  params: Record<string, string>,
  key: string,
): string {
  const override = mode.parameter_overrides[key];
  if (override?.disabled && override.default !== "") return override.default;
  const value = params[key];
  if (value !== undefined && value.trim() !== "") return value;
  const parameter = parameterByKey(model, key);
  if (!parameter) return "";
  if (override && override.default !== "") return override.default;
  return parameter.default;
}

export function resolveParameterConstraints(
  model: ModelCapabilities,
  mode: InputMode,
  parameter: Parameter,
  params: Record<string, string>,
): ParameterResolution {
  const override = mode.parameter_overrides[parameter.key];
  const modeDisabled = override?.disabled === true;
  const baseOptions = modeOptions(model, mode, parameter);
  const targetValue = effectiveParameterValue(model, mode, params, parameter.key);
  let constraintDisabled = false;
  let allowed: string[] | undefined;
  let violationMessage = "";
  let warningMessage = "";
  let hint = "";

  // 与 Go ValidateDraft 的约束循环一致：warning 级约束只提示，不裁剪选项也不禁用控件
  for (const constraint of model.constraints) {
    if (constraint.target_param !== parameter.key) continue;
    const whenValue = effectiveParameterValue(model, mode, params, constraint.when_param);
    if (!constraint.when_values.includes(whenValue)) continue;
    const message = constraint.message.trim() || "参数组合不受当前模型支持";
    if (constraint.severity === "warning") {
      hint ||= message;
      if (
        constraint.disabled ||
        (constraint.allowed_values.length > 0 && !constraint.allowed_values.includes(targetValue))
      ) {
        warningMessage ||= message;
      }
      continue;
    }
    hint ||= message;
    if (constraint.disabled) {
      constraintDisabled = true;
      violationMessage ||= message;
      continue;
    }
    if (!constraint.allowed_values.length) continue;
    allowed =
      allowed === undefined
        ? [...constraint.allowed_values]
        : allowed.filter((value) => constraint.allowed_values.includes(value));
    if (!constraint.allowed_values.includes(targetValue)) {
      violationMessage ||= message;
    }
  }

  let valueInvalid = false;
  if (!modeDisabled) {
    // 与 Go ValidateDraft 一致：仅跳过空白值，非空值按原样匹配选项与布尔值
    const rawValue = params[parameter.key] ?? "";
    if (rawValue.trim() !== "") {
      if (parameter.kind === "toggle") {
        valueInvalid = rawValue !== "true" && rawValue !== "false";
      } else if (parameter.kind !== "dynamic_option") {
        valueInvalid = !baseOptions.some((option) => option.value === rawValue);
      }
    }
  }

  const allowedEmpty = allowed !== undefined && allowed.length === 0;
  const allowedExcludesTarget =
    allowed !== undefined && allowed.length > 0 && !allowed.includes(targetValue);
  let diagnostic: ParameterDiagnostic = { severity: "none" };
  if (constraintDisabled || allowedEmpty || allowedExcludesTarget || valueInvalid) {
    diagnostic = {
      severity: "invalid",
      message:
        violationMessage ||
        (valueInvalid ? `${parameter.label}当前设置不受当前模型支持` : "参数组合不受当前模型支持"),
    };
  } else if (warningMessage) {
    diagnostic = { severity: "warning", message: warningMessage };
  }

  return {
    options:
      allowed === undefined
        ? baseOptions
        : baseOptions.filter((option) => allowed.includes(option.value)),
    disabled: modeDisabled || constraintDisabled || allowedEmpty,
    diagnostic,
    hint,
  };
}

function applyPromptOverride(
  issues: readonly ValidationIssue[],
  promptEmpty: boolean,
  textSlotCount: number,
): ValidationIssue[] {
  const kept = issues.filter((issue) => issue.code !== "prompt_required");
  const promptRequired =
    promptEmpty &&
    (textSlotCount === 0 || issues.some((issue) => issue.code === "prompt_required"));
  if (!promptRequired) return kept;
  return [
    ...kept,
    {
      severity: "error",
      code: "prompt_required",
      message: issueFallbacks.prompt_required ?? "提交前需要填写提示词或提供文本参考",
      field: "prompt",
    },
  ];
}

function dedupe(messages: readonly string[]): string[] {
  return [...new Set(messages)];
}

interface ParameterDiagnostics {
  states: Record<string, ParameterDiagnostic>;
  warnings: string[];
  errors: string[];
}

function computeParameterDiagnostics(
  draft: NodeDraft,
  model: ModelCapabilities,
  mode: InputMode,
): ParameterDiagnostics {
  const states: Record<string, ParameterDiagnostic> = {};
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const parameter of model.parameters) {
    const resolution = resolveParameterConstraints(model, mode, parameter, draft.params);
    states[parameter.key] = resolution.diagnostic;
    if (resolution.diagnostic.severity === "warning") {
      warnings.push(resolution.diagnostic.message ?? "");
    } else if (resolution.diagnostic.severity === "invalid") {
      errors.push(resolution.diagnostic.message ?? "");
    }
  }
  let unknownReported = false;
  for (const [key, rawValue] of Object.entries(draft.params)) {
    if (rawValue.trim() === "") continue;
    if (parameterByKey(model, key) || unknownReported) continue;
    unknownReported = true;
    errors.push("包含当前模型不支持的参数");
  }
  return { states, warnings, errors };
}

function modelAvailability(draft: NodeDraft): { unavailable: boolean; reason: string } {
  if (!draft.provider_available && draft.provider_id !== "") {
    return { unavailable: true, reason: "原服务商不可用，请重新选择模型" };
  }
  if (!draft.model_available && draft.model_id !== "") {
    return { unavailable: true, reason: "所选模型不可用，请重新选择模型" };
  }
  return { unavailable: false, reason: "" };
}

export function evaluateDraftReadiness(input: DraftReadinessInput): DraftReadiness {
  const {
    draft,
    model,
    mode,
    readOnly,
    submitting,
    hasDraftFailure,
    textSlotCount,
    moreParamKeys,
    validationIssues,
    currentDraftKey,
  } = input;

  const diagnostics =
    draft && model && mode ? computeParameterDiagnostics(draft, model, mode) : undefined;
  const parameterStates = diagnostics?.states ?? {};
  const availability = draft ? modelAvailability(draft) : { unavailable: false, reason: "" };
  const warnings = dedupe(
    (model && mode ? (diagnostics?.warnings ?? []) : (draft?.warnings ?? [])).filter(
      (message) => message !== "",
    ),
  );

  const invalidReasons: string[] = [];
  const incompleteReasons: string[] = [];
  let state: GenerateButtonState = "ready";
  let reason = "";

  if (readOnly) {
    state = "busy";
    reason = submitting ? "正在提交生成" : "任务执行中";
  } else if (!draft) {
    state = "incomplete";
    reason = "节点草稿尚未加载";
  } else if (hasDraftFailure) {
    state = "invalid";
    reason = "草稿保存失败，请先重试保存或放弃修改";
  } else {
    if (draft.provider_id === "") incompleteReasons.push("尚未选择服务商");
    else if (!draft.provider_available) invalidReasons.push("原服务商不可用，请重新选择模型");
    if (draft.model_id === "") incompleteReasons.push("尚未选择模型");
    else if (!draft.model_available) invalidReasons.push("所选模型不可用，请重新选择模型");
    if (model && !mode) invalidReasons.push("当前输入模式不可用");

    const promptEmpty = draft.prompt.trim() === "";
    let submitErrors: ValidationIssue[];
    if (model && mode) {
      submitErrors = applyPromptOverride(
        draft.submit_errors ?? [],
        promptEmpty,
        textSlotCount,
      ).filter((issue) => !parameterCodes.has(issue.code));
      invalidReasons.push(...(diagnostics?.errors ?? []).filter((message) => message !== ""));
    } else if (draft.submit_errors !== undefined) {
      submitErrors = applyPromptOverride(draft.submit_errors, promptEmpty, textSlotCount);
    } else if (draft.provider_available && draft.model_available) {
      submitErrors = applyPromptOverride([], promptEmpty, textSlotCount);
    } else {
      submitErrors = [];
    }

    for (const issue of submitErrors) {
      const text = issueText(issue);
      if (incompleteCodes.has(issue.code)) incompleteReasons.push(text);
      else invalidReasons.push(text);
    }

    if (validationIssues.draftKey === currentDraftKey && validationIssues.errors.length > 0) {
      invalidReasons.push(...validationIssues.errors);
    }

    const uniqueInvalid = dedupe(invalidReasons.filter((message) => message !== ""));
    const uniqueIncomplete = dedupe(incompleteReasons.filter((message) => message !== ""));
    if (uniqueInvalid.length > 0) {
      state = "invalid";
      reason = uniqueInvalid[0] ?? "";
    } else if (uniqueIncomplete.length > 0) {
      state = "incomplete";
      reason = uniqueIncomplete[0] ?? "";
    }
  }

  let moreParametersSeverity: ParameterDiagnosticSeverity = "none";
  for (const key of moreParamKeys) {
    const severity = parameterStates[key]?.severity ?? "none";
    if (severity === "invalid") {
      moreParametersSeverity = "invalid";
      break;
    }
    if (severity === "warning") moreParametersSeverity = "warning";
  }

  return {
    state,
    disabled: state !== "ready",
    reason,
    modelUnavailable: availability.unavailable,
    modelReason: availability.reason,
    parameterStates,
    moreParametersSeverity,
    warnings,
  };
}
