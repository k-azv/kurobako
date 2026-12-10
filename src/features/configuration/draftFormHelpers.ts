import type {
  DraftReferenceAdmission,
  InputMode,
  ModelCapabilities,
  Node,
  NodeDraft,
  Parameter,
  ParameterOption,
  ReferenceSlot,
  ValidationIssue,
} from "@/api/client";
import type { SelectedNodeAnchor } from "@/components/shared/workspaceContracts";
import { canvasFeedbackBottom } from "@/lib/canvasHudLayout";

export type { SelectedNodeAnchor };

export interface FooterParameterGroup {
  label: string;
  parameters: Parameter[];
}

export interface FooterParameterPartition {
  inlineParams: Parameter[];
  moreGroups: FooterParameterGroup[];
}

/** 底栏稳定基准宽度；模型名与常规参数数量不改变该宽度 */
export const footerBaseWidth = 640;
const footerCompactMaxViewportWidth = 760;

const footerCommonGroupLabel = "常用参数";
const configurationGap = 12;
const configurationMargin = 16;
const configurationMinimumHeight = 220;

export interface ConfigurationDockLayout {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below" | "viewport";
}

function formatRoleLabel(role: string): string {
  switch (role) {
    case "first_frame":
      return "首帧";
    case "last_frame":
      return "尾帧";
    case "reference":
      return "参考";
    default:
      return role;
  }
}

function formatMediaKindLabel(kind: string): string {
  switch (kind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "audio":
      return "音频";
    case "text":
      return "文本";
    default:
      return "媒体";
  }
}

export function partitionFooterParameters(
  model: ModelCapabilities,
  mode: InputMode,
  compact: boolean,
): FooterParameterPartition {
  const effective = effectiveParameters(model, mode);
  const regular = effective.filter((parameter) => !parameter.advanced);
  const advanced = effective.filter((parameter) => parameter.advanced);
  return {
    inlineParams: compact ? [] : regular,
    moreGroups: groupMoreParameters(compact ? regular : [], advanced),
  };
}

export function footerMaxWidth(viewportWidth: number, margin = 16): number {
  return Math.max(1, viewportWidth - margin * 2);
}

export function footerDockWidth(viewportWidth: number, margin = 16): number {
  return Math.min(footerMaxWidth(viewportWidth, margin), footerBaseWidth);
}

export function partitionFooterParametersForViewport(
  model: ModelCapabilities,
  mode: InputMode,
  viewportWidth: number,
): FooterParameterPartition {
  return partitionFooterParameters(model, mode, viewportWidth <= footerCompactMaxViewportWidth);
}

export function configurationLayout(anchor: SelectedNodeAnchor): ConfigurationDockLayout {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const bottomHudInset = Math.max(
    canvasFeedbackBottom,
    anchor.bottomHudInset ?? canvasFeedbackBottom,
  );
  const width = footerDockWidth(viewportWidth, configurationMargin);
  const halfWidth = width / 2;
  const maximumLeft = Math.max(
    configurationMargin + halfWidth,
    viewportWidth - configurationMargin - halfWidth,
  );
  const left = Math.min(Math.max(anchor.centerX, configurationMargin + halfWidth), maximumLeft);
  const effectiveBottom = Math.max(anchor.bottom, anchor.drawerBottom ?? anchor.bottom);
  const availableBelow = viewportHeight - effectiveBottom - configurationGap - bottomHudInset;
  const availableAbove = anchor.y - configurationGap - configurationMargin;
  let placement: "above" | "below" | "viewport" = "below";
  if (availableBelow < configurationMinimumHeight) {
    placement = availableAbove > availableBelow ? "above" : "below";
  }
  if (availableBelow < 1 && availableAbove < 1) {
    placement = "viewport";
  }
  if (placement === "viewport") {
    return {
      left,
      top: configurationMargin,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin - bottomHudInset),
      placement,
    };
  }
  if (placement === "above") {
    const maximumBottom = Math.max(configurationMargin, viewportHeight - configurationMargin - 1);
    const minimumBottom = Math.min(bottomHudInset, maximumBottom);
    const bottom = Math.min(
      Math.max(minimumBottom, viewportHeight - anchor.y + configurationGap),
      maximumBottom,
    );
    return {
      left,
      bottom,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin - bottom),
      placement,
    };
  }
  const maximumTop = Math.max(configurationMargin, viewportHeight - bottomHudInset - 1);
  const top = Math.min(
    Math.max(configurationMargin, effectiveBottom + configurationGap),
    maximumTop,
  );
  return {
    left,
    top,
    width,
    maxHeight: Math.max(1, viewportHeight - bottomHudInset - top),
    placement,
  };
}

function groupMoreParameters(common: Parameter[], advanced: Parameter[]): FooterParameterGroup[] {
  const groups: FooterParameterGroup[] = [];
  const push = (label: string, parameters: Parameter[]) => {
    if (!parameters.length) return;
    const existing = groups.find((group) => group.label === label);
    if (existing) existing.parameters.push(...parameters);
    else groups.push({ label, parameters: [...parameters] });
  };
  push(footerCommonGroupLabel, common);
  for (const parameter of advanced) {
    push(parameter.group?.trim() || footerCommonGroupLabel, [parameter]);
  }
  return groups;
}

function effectiveParameters(model: ModelCapabilities, mode: InputMode): Parameter[] {
  const effective: Parameter[] = [];
  for (const parameter of model.parameters) {
    const override = mode.parameter_overrides[parameter.key];
    if (override?.disabled) continue;
    effective.push({
      ...parameter,
      options: override && override.options.length ? override.options : parameter.options,
      default: override?.default || parameter.default,
    });
  }
  return effective;
}

export function modelKey(model: ModelCapabilities): string {
  return `${model.provider_id}\u0000${model.id}`;
}

export function matchesDraftModel(
  draft: Pick<NodeDraft, "provider_id" | "model_id">,
  providerID: string,
  modelID: string,
): boolean {
  return draft.provider_id === providerID && draft.model_id === modelID;
}

// ---- Draft Readiness & Parameter Constraints ----

type GenerateButtonState = "ready" | "busy" | "incomplete" | "invalid";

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
  hasPendingWrites?: boolean;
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
        constraint.allowed_values.length === 0 ||
        !constraint.allowed_values.includes(targetValue)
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
    if (constraint.allowed_values.length === 0) {
      allowed = [];
      violationMessage ||= message;
      continue;
    }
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
}

function computeParameterDiagnostics(
  draft: NodeDraft,
  model: ModelCapabilities,
  mode: InputMode,
): ParameterDiagnostics {
  const states: Record<string, ParameterDiagnostic> = {};
  const warnings: string[] = [];
  for (const parameter of model.parameters) {
    const resolution = resolveParameterConstraints(model, mode, parameter, draft.params);
    states[parameter.key] = resolution.diagnostic;
    if (resolution.diagnostic.severity === "warning") {
      warnings.push(resolution.diagnostic.message ?? "");
    }
  }
  return { states, warnings };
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
    hasPendingWrites = false,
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
  const activeValidationWarnings =
    validationIssues.draftKey === currentDraftKey ? validationIssues.warnings : [];
  const warnings = dedupe(
    [
      ...(draft?.warnings ?? []),
      ...(diagnostics?.warnings ?? []),
      ...activeValidationWarnings,
    ].filter((message) => message !== ""),
  );

  const invalidReasons: string[] = [];
  const incompleteReasons: string[] = [];
  let state: GenerateButtonState = "ready";
  let reason = "";

  if (readOnly) {
    state = "busy";
    reason = submitting ? "正在提交生成" : "任务执行中";
  } else if (hasPendingWrites) {
    state = "busy";
    reason = "正在同步节点配置";
  } else if (!draft) {
    state = "incomplete";
    reason = "节点草稿尚未加载";
  } else if (hasDraftFailure) {
    state = "invalid";
    reason = "草稿保存失败，请先重试保存";
  } else {
    if (draft.provider_id === "") incompleteReasons.push("尚未选择服务商");
    else if (!draft.provider_available) invalidReasons.push("原服务商不可用，请重新选择模型");
    if (draft.model_id === "") incompleteReasons.push("尚未选择模型");
    else if (!draft.model_available) invalidReasons.push("所选模型不可用，请重新选择模型");
    if (model && !mode) invalidReasons.push("当前输入模式不可用");

    const promptEmpty = draft.prompt.trim() === "";
    let submitErrors: ValidationIssue[];
    if (draft.submit_errors !== undefined) {
      submitErrors = applyPromptOverride(draft.submit_errors, promptEmpty, textSlotCount);
    } else if (draft.provider_available && draft.model_available) {
      submitErrors = applyPromptOverride([], promptEmpty, textSlotCount);
    } else {
      submitErrors = [];
    }
    if (draft.errors?.length) {
      invalidReasons.push(...draft.errors);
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

// ---- Reference Admission ----

export const referenceMediaKinds = ["image", "video", "audio"] as const;

type ReferenceMediaKind = (typeof referenceMediaKinds)[number];

type ReferenceKindStatus =
  | "not-ready"
  | "unsupported"
  | "full"
  | "no-role"
  | "limited"
  | "unlimited";

export interface ReferenceKindAdmission {
  kind: ReferenceMediaKind;
  status: ReferenceKindStatus;
  accepted: boolean;
  ready: boolean;
  hasLimit: boolean;
  limit: number;
  used: number;
  reserved: number;
  remaining: number | null;
  roleAvailable: boolean;
  defaultRole: string;
  rejection: string;
  canAdd: boolean;
}

interface ReferenceRoleFact {
  role: string;
  kind: string;
}

export interface ReferenceRoleSlot {
  role: string;
  label: string;
  minimum: number;
  maximum: number;
  filled: number;
  pending: number;
  remaining: number;
}

interface ReferenceQuotaEntry {
  kind: ReferenceMediaKind;
  used: number;
  maximum: number;
}

export function referenceKindAdmission(
  admission: DraftReferenceAdmission | undefined,
  kind: ReferenceMediaKind,
  reserved = 0,
): ReferenceKindAdmission {
  const reservedCount = Math.max(0, Math.trunc(reserved));
  const ready = admission?.ready === true;
  const kindAdmission = ready ? admission.kinds[kind] : undefined;
  const accepted = kindAdmission?.accepted === true;
  const hasLimit = kindAdmission?.has_limit === true;
  const limit = kindAdmission?.limit ?? 0;
  const used = kindAdmission?.used ?? 0;
  const roleAvailable = kindAdmission?.role_available === true;
  const remaining =
    ready && accepted && hasLimit ? Math.max(limit - used - reservedCount, 0) : null;

  let status: ReferenceKindStatus;
  let rejection = "";
  if (!ready) {
    status = "not-ready";
    rejection = "节点草稿尚未加载";
  } else if (!accepted) {
    status = "unsupported";
    rejection = "当前输入模式不接受该媒体类型";
  } else if (hasLimit && used + reservedCount + 1 > limit) {
    status = "full";
    rejection = `该输入模式最多支持 ${limit} 个${formatMediaKindLabel(kind)}参考`;
  } else if (!roleAvailable) {
    status = "no-role";
    rejection = "没有可用的参考角色";
  } else if (hasLimit) {
    status = "limited";
  } else {
    status = "unlimited";
  }

  return {
    kind,
    status,
    accepted,
    ready,
    hasLimit,
    limit,
    used,
    reserved: reservedCount,
    remaining,
    roleAvailable,
    defaultRole: kindAdmission?.default_role ?? "",
    rejection,
    canAdd: rejection === "",
  };
}

export function referenceKindRejection(
  admission: DraftReferenceAdmission | undefined,
  kind: string,
  reservedKinds: Record<string, number> = {},
): string {
  if (!isReferenceMediaKind(kind)) return "当前输入模式不接受该媒体类型";
  return referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0).rejection;
}

export function referenceQuotaEntries(
  admission: DraftReferenceAdmission | undefined,
  reservedKinds: Record<string, number> = {},
): ReferenceQuotaEntry[] {
  return referenceMediaKinds.flatMap((kind) => {
    const state = referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0);
    if (!state.accepted || !state.hasLimit || state.limit <= 0) return [];
    return [{ kind, used: state.used + state.reserved, maximum: state.limit }];
  });
}

export function referenceRoleSlots(
  mode: InputMode | undefined,
  references: readonly ReferenceRoleFact[],
  reservedKinds: Record<string, number> = {},
): ReferenceRoleSlot[] {
  if (!mode) return [];

  const roles = orderedSlotRoles(mode);
  if (!roles.length) return [];

  const counts = new Map<string, number>();
  for (const reference of references) {
    if (!isReferenceMediaKind(reference.kind)) continue;
    if (!roleAllowsKind(mode, reference.role, reference.kind)) continue;
    counts.set(reference.role, (counts.get(reference.role) ?? 0) + 1);
  }

  const pending = assignPendingReservations(mode, roles, counts, reservedKinds);
  return roles.flatMap((role) => {
    const rule = mode.role_rules[role];
    if (!rule) return [];
    const maximum = rule.max;
    const filled = Math.min(counts.get(role) ?? 0, maximum);
    const pendingCount = Math.min(pending.get(role) ?? 0, Math.max(maximum - filled, 0));
    return {
      role,
      label: formatRoleLabel(role),
      minimum: rule.min,
      maximum,
      filled,
      pending: pendingCount,
      remaining: Math.max(maximum - filled - pendingCount, 0),
    };
  });
}

export function referenceRoleSummary(slots: readonly ReferenceRoleSlot[]): string {
  if (!slots.length) return "";
  const parts: string[] = [];
  for (const slot of slots) {
    if (slot.pending > 0) parts.push(`${slot.label}待提交`);
  }
  for (const slot of slots) {
    if (slot.remaining === 0) continue;
    parts.push(slot.minimum > 0 ? `待补${slot.label}` : `${slot.label}可添加`);
  }
  if (parts.length) return parts.join(" · ");
  const hasFirst = slots.some((slot) => slot.role === "first_frame");
  const hasLast = slots.some((slot) => slot.role === "last_frame");
  if (hasFirst && hasLast) return "首尾帧已满";
  return `${slots.map((slot) => slot.label).join("")}已满`;
}

function orderedSlotRoles(mode: InputMode): string[] {
  return Object.entries(mode.roles)
    .flatMap(([role, kinds]) => {
      const rule = mode.role_rules[role];
      if (!rule || rule.max <= 0) return [];
      if (!kinds.some(isReferenceMediaKind)) return [];
      if (!rule.kinds.some(isReferenceMediaKind)) return [];
      return [role];
    })
    .sort(compareRoleOrder);
}

function assignPendingReservations(
  mode: InputMode,
  roles: readonly string[],
  counts: ReadonlyMap<string, number>,
  reservedKinds: Record<string, number>,
): Map<string, number> {
  const pending = new Map<string, number>();
  const dedicatedImageRoles = dedicatedImageRoleOrder(mode);
  for (const kind of referenceMediaKinds) {
    let count = Math.max(0, Math.trunc(reservedKinds[kind] ?? 0));
    while (count > 0) {
      const role =
        kind === "image" && dedicatedImageRoles.length
          ? nextRoleWithCapacity(mode, dedicatedImageRoles, counts, pending, kind)
          : nextRoleWithCapacity(mode, roles, counts, pending, kind);
      if (!role) break;
      pending.set(role, (pending.get(role) ?? 0) + 1);
      count -= 1;
    }
  }
  return pending;
}

function nextRoleWithCapacity(
  mode: InputMode,
  roles: readonly string[],
  counts: ReadonlyMap<string, number>,
  pending: ReadonlyMap<string, number>,
  kind: ReferenceMediaKind,
): string | undefined {
  return roles.find((role) => {
    if (!roleAllowsKind(mode, role, kind)) return false;
    const rule = mode.role_rules[role];
    if (!rule || rule.max <= 0) return false;
    return (counts.get(role) ?? 0) + (pending.get(role) ?? 0) < rule.max;
  });
}

function dedicatedImageRoleOrder(mode: InputMode): string[] {
  if (mode.roles.reference?.includes("image")) return [];
  const roles = Object.entries(mode.roles)
    .filter(([role, kinds]) => role !== "reference" && kinds.includes("image"))
    .map(([role]) => role)
    .sort(compareRoleOrder);
  const limit = mode.limits.image;
  if (limit === undefined) return roles;
  return roles.slice(0, Math.max(0, limit));
}

function compareRoleOrder(left: string, right: string): number {
  const order = (role: string) => {
    if (role === "first_frame") return 0;
    if (role === "last_frame") return 1;
    return 2;
  };
  return order(left) - order(right) || left.localeCompare(right);
}

function roleAllowsKind(mode: InputMode, role: string, kind: string): boolean {
  if (!mode.roles[role]?.includes(kind)) return false;
  const rule = mode.role_rules[role];
  return !rule || rule.kinds.includes(kind);
}

function isReferenceMediaKind(kind: string): kind is ReferenceMediaKind {
  return (referenceMediaKinds as readonly string[]).includes(kind);
}

export function buildValidationKey(
  nodeID: string,
  draft: NodeDraft | undefined,
  promptValue: string,
  sources: Record<string, Node>,
): string {
  const sourceSummary = Object.values(sources)
    .map(
      (source) =>
        `${source.id}:${source.current_asset_id}:${source.type}:${source.text_body.trim().length}`,
    )
    .sort()
    .join("|");
  return [nodeID, draft?.revision ?? 0, promptValue, sourceSummary].join("\u0000");
}

export function collectReferencedAssetKey(
  node: Node | undefined,
  draft: NodeDraft | undefined,
  sources: Record<string, Node>,
): string {
  const ids = new Set<string>();
  if (node?.current_asset_id) ids.add(node.current_asset_id);
  for (const slot of draft?.references ?? []) {
    if (slot.asset_id) ids.add(slot.asset_id);
  }
  for (const source of Object.values(sources)) {
    if (source.current_asset_id) ids.add(source.current_asset_id);
  }
  return [...ids].sort().join("|");
}

export function shouldRefreshForChange(
  change: { resource: string; kind?: string; id?: string },
  nodeID: string,
  sourceIDs: Set<string>,
  assetIDs: Set<string>,
): boolean {
  if (change.resource !== "node" && change.resource !== "asset" && change.resource !== "provider") {
    return false;
  }
  if (change.resource === "asset" && change.id && !assetIDs.has(change.id)) {
    return false;
  }
  if (
    change.resource === "node" &&
    change.id &&
    change.id !== nodeID &&
    !sourceIDs.has(change.id)
  ) {
    return false;
  }
  return true;
}

export function collectSourceTypes(
  node: Node | undefined,
  sources: Record<string, Node>,
): Record<string, string> {
  const mapped: Record<string, string> = {};
  for (const reference of node?.node_references ?? []) {
    mapped[reference.source_node_id] = reference.source_type;
  }
  for (const [sourceID, source] of Object.entries(sources)) {
    mapped[sourceID] = source.type;
  }
  return mapped;
}

export function resolveReferenceSlotKind(
  slot: ReferenceSlot,
  sourceTypes: Record<string, string>,
): string {
  const mime = slot.media?.mime_type ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return sourceTypes[slot.source_node_id] ?? "image";
}

export function adjustReservedKinds(
  current: Record<string, number>,
  kind: string,
  delta: number,
): Record<string, number> {
  if (!kind) return current;
  const nextCount = Math.max(0, (current[kind] ?? 0) + delta);
  const next = { ...current };
  if (nextCount > 0) {
    next[kind] = nextCount;
  } else {
    delete next[kind];
  }
  return next;
}

export function formatModelDisplay(
  draft: NodeDraft | undefined,
  model: ModelCapabilities | undefined,
): { name: string; provider: string } {
  if (!draft || (!draft.model_id && !draft.provider_id)) {
    return { name: "选择模型", provider: "" };
  }
  if (!draft.provider_available) {
    return { name: draft.model_id || "选择模型", provider: "服务商不可用" };
  }
  if (!model || !draft.model_available) {
    return { name: draft.model_id || "选择模型", provider: "模型不可用" };
  }
  return { name: model.label, provider: model.provider_name };
}
