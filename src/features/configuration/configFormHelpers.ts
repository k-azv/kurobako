import type {
  ConfigReferenceAdmission,
  InputMode,
  ModelCapabilities,
  Node,
  NodeConfig,
  Parameter,
  ParameterOption,
  PromptToken,
  ReferenceSlot,
  ValidationIssue,
} from "@/api/client";
import type { SelectedNodeAnchor } from "@/components/shared/workspaceContracts";
import { constraintMessage } from "@/lib/catalogLabels";
import { activeMessages } from "@/lib/i18n";
import { promptTokensHaveContent } from "@/lib/promptTokens";
import { canvasFeedbackBottom } from "@/lib/canvasHudLayout";
import type { TaskAction } from "@/lib/taskState";
import { renderReferenceAdmissionReason, renderValidationIssue } from "@/lib/validationMessages";

export type { SelectedNodeAnchor };

export interface ValidationIssues {
  configKey: string;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

export const EMPTY_PARAMS: Record<string, string> = {};
export const EMPTY_ROLE_KINDS: Record<string, string[]> = {};
export const EMPTY_ROLES: string[] = [];
export const EMPTY_TASK_ACTIONS: TaskAction[] = [];
export const EMPTY_VALIDATION_ISSUES: ValidationIssues = {
  configKey: "",
  errors: [],
  warnings: [],
};

export function ignoreTaskActionErrorDismiss(): void {}

export interface FooterParameterGroup {
  key: string;
  parameters: Parameter[];
}

export interface FooterParameterPartition {
  inlineParams: Parameter[];
  moreGroups: FooterParameterGroup[];
}

/** 底栏稳定基准宽度；模型名与常规参数数量不改变该宽度 */
export const footerBaseWidth = 640;
const footerCompactMaxViewportWidth = 760;

const footerCommonGroupKey = "common";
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
  const effectiveTop = Math.min(anchor.y, anchor.nameTop ?? anchor.y);
  const availableBelow = viewportHeight - effectiveBottom - configurationGap - bottomHudInset;
  const availableAbove = effectiveTop - configurationGap - configurationMargin;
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
      Math.max(minimumBottom, viewportHeight - effectiveTop + configurationGap),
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
  const push = (key: string, parameters: Parameter[]) => {
    if (!parameters.length) return;
    const existing = groups.find((group) => group.key === key);
    if (existing) existing.parameters.push(...parameters);
    else groups.push({ key, parameters: [...parameters] });
  };
  push(footerCommonGroupKey, common);
  for (const parameter of advanced) {
    push(parameter.group?.trim() || footerCommonGroupKey, [parameter]);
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

export function matchesConfigModel(
  config: Pick<NodeConfig, "provider_id" | "model_id">,
  providerID: string,
  modelID: string,
): boolean {
  return config.provider_id === providerID && config.model_id === modelID;
}

// ---- Config Readiness & Parameter Constraints ----

type GenerateButtonState = "ready" | "busy" | "incomplete" | "invalid";

export type ParameterDiagnosticSeverity = "none" | "warning" | "invalid";

export interface ParameterDiagnostic {
  severity: ParameterDiagnosticSeverity;
  message?: string;
}

export interface ConfigReadiness {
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

export interface ConfigReadinessInput {
  config: NodeConfig | undefined;
  model: ModelCapabilities | undefined;
  mode: InputMode | undefined;
  readOnly: boolean;
  submitting: boolean;
  hasPendingWrites?: boolean;
  hasConfigFailure: boolean;
  textSlotCount: number;
  moreParamKeys: readonly string[];
  validationIssues: { configKey: string; errors: ValidationIssue[]; warnings: ValidationIssue[] };
  currentConfigKey: string;
  invalidPromptRefReason?: string;
}

const incompleteCodes = new Set([
  "provider_required",
  "model_required",
  "role_required",
  "prompt_required",
]);

function issueText(issue: ValidationIssue): string {
  return renderValidationIssue(issue);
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

  // 与 Go ValidateConfig 的约束循环一致：warning 级约束只提示，不裁剪选项也不禁用控件
  for (const constraint of model.constraints) {
    if (constraint.target_param !== parameter.key) continue;
    const whenValue = effectiveParameterValue(model, mode, params, constraint.when_param);
    if (!constraint.when_values.includes(whenValue)) continue;
    const message = constraintMessage(constraint.code);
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
    // 与 Go ValidateConfig 一致：仅跳过空白值，非空值按原样匹配选项与布尔值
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
        (valueInvalid
          ? renderValidationIssue({
              code: "parameter_value_invalid",
              params: {
                param: parameter.key,
                kind: parameter.kind === "toggle" ? "toggle" : "select",
              },
            })
          : constraintMessage(undefined)),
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
  config: NodeConfig,
  model: ModelCapabilities,
  mode: InputMode,
): ParameterDiagnostics {
  const states: Record<string, ParameterDiagnostic> = {};
  const warnings: string[] = [];
  for (const parameter of model.parameters) {
    const resolution = resolveParameterConstraints(model, mode, parameter, config.params);
    states[parameter.key] = resolution.diagnostic;
    if (resolution.diagnostic.severity === "warning") {
      warnings.push(resolution.diagnostic.message ?? "");
    }
  }
  return { states, warnings };
}

function modelAvailability(config: NodeConfig): { unavailable: boolean; reason: string } {
  if (!config.provider_available && config.provider_id !== "") {
    return { unavailable: true, reason: renderValidationIssue({ code: "provider_unavailable" }) };
  }
  if (!config.model_available && config.model_id !== "") {
    return { unavailable: true, reason: renderValidationIssue({ code: "model_unavailable" }) };
  }
  return { unavailable: false, reason: "" };
}

export function evaluateConfigReadiness(input: ConfigReadinessInput): ConfigReadiness {
  const {
    config,
    model,
    mode,
    readOnly,
    submitting,
    hasPendingWrites = false,
    hasConfigFailure,
    textSlotCount,
    moreParamKeys,
    validationIssues,
    currentConfigKey,
    invalidPromptRefReason = "",
  } = input;

  const diagnostics =
    config && model && mode ? computeParameterDiagnostics(config, model, mode) : undefined;
  const parameterStates = diagnostics?.states ?? {};
  const availability = config ? modelAvailability(config) : { unavailable: false, reason: "" };
  const activeValidationWarnings =
    validationIssues.configKey === currentConfigKey ? validationIssues.warnings : [];
  const warnings = dedupe(
    [
      ...(config?.warnings ?? []).map(renderValidationIssue),
      ...(diagnostics?.warnings ?? []),
      ...activeValidationWarnings.map(renderValidationIssue),
    ].filter((message) => message !== ""),
  );

  const invalidReasons: string[] = [];
  const incompleteReasons: string[] = [];
  let state: GenerateButtonState = "ready";
  let reason = "";

  const messages = activeMessages();
  if (readOnly) {
    state = "busy";
    reason = submitting ? messages.panelStatusSubmitting() : messages.panelStatusTaskRunning();
  } else if (hasPendingWrites) {
    state = "busy";
    reason = messages.panelStatusSyncingConfig();
  } else if (!config) {
    state = "incomplete";
    reason = renderReferenceAdmissionReason({ reason_code: "not_loaded" });
  } else if (hasConfigFailure) {
    state = "invalid";
    reason = messages.panelStatusSaveFailedRetry();
  } else {
    if (config.provider_id === "")
      incompleteReasons.push(
        issueText({ severity: "error", code: "provider_required", field: "provider_id" }),
      );
    else if (!config.provider_available)
      invalidReasons.push(
        issueText({ severity: "error", code: "provider_unavailable", field: "provider_id" }),
      );
    if (config.model_id === "")
      incompleteReasons.push(
        issueText({ severity: "error", code: "model_required", field: "model_id" }),
      );
    else if (!config.model_available)
      invalidReasons.push(
        issueText({ severity: "error", code: "model_unavailable", field: "model_id" }),
      );
    if (model && !mode)
      invalidReasons.push(
        issueText({ severity: "error", code: "input_mode_invalid", field: "input_mode" }),
      );

    const promptEmpty = !promptTokensHaveContent(config.prompt);
    let submitErrors: ValidationIssue[];
    if (config.submit_errors !== undefined) {
      submitErrors = applyPromptOverride(config.submit_errors, promptEmpty, textSlotCount);
    } else if (config.provider_available && config.model_available) {
      submitErrors = applyPromptOverride([], promptEmpty, textSlotCount);
    } else {
      submitErrors = [];
    }
    if (config.errors?.length) {
      invalidReasons.push(...config.errors.map(renderValidationIssue));
    }

    for (const issue of submitErrors) {
      const text = issueText(issue);
      if (incompleteCodes.has(issue.code)) incompleteReasons.push(text);
      else invalidReasons.push(text);
    }

    if (invalidPromptRefReason) {
      invalidReasons.push(invalidPromptRefReason);
    }

    if (validationIssues.configKey === currentConfigKey && validationIssues.errors.length > 0) {
      invalidReasons.push(...validationIssues.errors.map(renderValidationIssue));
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
export type ReferenceKind = ReferenceMediaKind | "text";

type ReferenceKindStatus =
  | "not-ready"
  | "unsupported"
  | "full"
  | "no-role"
  | "limited"
  | "unlimited";

export interface ReferenceKindAdmission {
  kind: ReferenceKind;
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

export interface ReferenceQuotaEntry {
  kind: ReferenceMediaKind;
  used: number;
  maximum: number;
}

export function totalReservedMedia(reservedKinds: Record<string, number>): number {
  let total = 0;
  for (const kind of referenceMediaKinds) {
    const count = Math.max(0, Math.trunc(reservedKinds[kind] ?? 0));
    total += count;
  }
  return total;
}

export function referenceKindAdmission(
  admission: ConfigReferenceAdmission | undefined,
  kind: ReferenceKind,
  reserved = 0,
  reservedTotalMedia?: number,
): ReferenceKindAdmission {
  const reservedCount = Math.max(0, Math.trunc(reserved));
  const isMedia = isReferenceMediaKind(kind);
  let reservedMediaCount = isMedia ? reservedCount : 0;
  if (reservedTotalMedia !== undefined) {
    reservedMediaCount = Math.max(0, Math.trunc(reservedTotalMedia));
  }
  const ready = admission?.ready === true;
  const kindAdmission = ready ? admission.kinds[kind] : undefined;
  const accepted = kindAdmission?.accepted === true;
  const hasLimit = kindAdmission?.has_limit === true;
  const limit = kindAdmission?.limit ?? 0;
  const used = kindAdmission?.used ?? 0;
  const roleAvailable = kindAdmission?.role_available === true;
  const hasTotalMediaLimit = isMedia && ready && admission.has_media_limit === true;
  const totalMediaLimit = admission?.media_limit ?? 0;
  const totalMediaUsed = admission?.media_used ?? 0;
  const totalMediaFull =
    hasTotalMediaLimit && totalMediaUsed + reservedMediaCount + 1 > totalMediaLimit;

  let remaining: number | null =
    ready && accepted && hasLimit ? Math.max(limit - used - reservedCount, 0) : null;
  if (hasTotalMediaLimit && accepted) {
    const mediaRemaining = Math.max(totalMediaLimit - totalMediaUsed - reservedMediaCount, 0);
    remaining = remaining === null ? mediaRemaining : Math.min(remaining, mediaRemaining);
  }

  let status: ReferenceKindStatus;
  let rejection = "";
  if (!ready) {
    status = "not-ready";
    rejection = renderReferenceAdmissionReason({ reason_code: "not_loaded" });
  } else if (!accepted) {
    status = "unsupported";
    rejection = renderReferenceAdmissionReason({
      reason_code: kind === "text" ? "text_not_accepted" : "media_not_accepted",
    });
  } else if (hasLimit && used + reservedCount + 1 > limit) {
    status = "full";
    rejection = renderReferenceAdmissionReason({
      reason_code: "kind_limit_reached",
      reason_params: { limit: String(limit), kind },
    });
  } else if (totalMediaFull) {
    status = "full";
    rejection = renderReferenceAdmissionReason({
      reason_code: "media_limit_reached",
      reason_params: { limit: String(totalMediaLimit) },
    });
  } else if (!roleAvailable) {
    status = "no-role";
    rejection = renderReferenceAdmissionReason({ reason_code: "no_available_role" });
  } else if (hasLimit || hasTotalMediaLimit) {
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
  admission: ConfigReferenceAdmission | undefined,
  kind: string,
  reservedKinds: Record<string, number> = {},
): string {
  if (!isReferenceMediaKind(kind) && kind !== "text") {
    return renderReferenceAdmissionReason({ reason_code: "media_not_accepted" });
  }
  return referenceKindAdmission(
    admission,
    kind,
    reservedKinds[kind] ?? 0,
    totalReservedMedia(reservedKinds),
  ).rejection;
}

export function referenceQuotaEntries(
  admission: ConfigReferenceAdmission | undefined,
  reservedKinds: Record<string, number> = {},
): ReferenceQuotaEntry[] {
  const reservedMedia = totalReservedMedia(reservedKinds);
  return referenceMediaKinds.flatMap((kind) => {
    const state = referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0, reservedMedia);
    if (!state.accepted || !state.hasLimit || state.limit <= 0) return [];
    return [{ kind, used: state.used + state.reserved, maximum: state.limit }];
  });
}

export function referenceAddBlockReason(
  admission: ConfigReferenceAdmission | undefined,
  reservedKinds: Record<string, number> = {},
): string {
  if (admission?.ready !== true) return "";
  const reservedMedia = totalReservedMedia(reservedKinds);
  const accepted = referenceMediaKinds
    .map((kind) => referenceKindAdmission(admission, kind, reservedKinds[kind] ?? 0, reservedMedia))
    .filter((state) => state.accepted);
  if (!accepted.length || accepted.some((state) => state.canAdd)) return "";
  if (
    admission.has_media_limit === true &&
    (admission.media_used ?? 0) + reservedMedia >= (admission.media_limit ?? 0)
  ) {
    return renderReferenceAdmissionReason({
      reason_code: "media_limit_reached",
      reason_params: { limit: String(admission.media_limit) },
    });
  }
  if (accepted.every((state) => state.status === "full")) {
    return renderReferenceAdmissionReason({ reason_code: "quota_full" });
  }
  if (accepted.every((state) => state.status === "no-role")) {
    return renderReferenceAdmissionReason({ reason_code: "no_available_role" });
  }
  return renderReferenceAdmissionReason({ reason_code: "no_remaining_quota" });
}

function isReferenceMediaKind(kind: string): kind is ReferenceMediaKind {
  return (referenceMediaKinds as readonly string[]).includes(kind);
}

export function buildValidationKey(
  nodeID: string,
  config: NodeConfig | undefined,
  promptValue: readonly PromptToken[],
  sources: Record<string, Node>,
): string {
  const sourceSummary = Object.values(sources)
    .map(
      (source) =>
        `${source.id}:${source.current_asset_id}:${source.type}:${source.text_body.trim().length}`,
    )
    .sort()
    .join("|");
  return [nodeID, config?.revision ?? 0, JSON.stringify(promptValue), sourceSummary].join("\u0000");
}

export function collectReferencedAssetKey(
  node: Node | undefined,
  config: NodeConfig | undefined,
  sources: Record<string, Node>,
): string {
  const ids = new Set<string>();
  if (node?.current_asset_id) ids.add(node.current_asset_id);
  for (const slot of config?.references ?? []) {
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
  config: NodeConfig | undefined,
  model: ModelCapabilities | undefined,
): { name: string; provider: string } {
  const messages = activeMessages();
  const selectModel = messages.panelSelectModel();
  if (!config || (!config.model_id && !config.provider_id)) {
    return { name: selectModel, provider: "" };
  }
  if (!config.provider_available) {
    return {
      name: config.model_id || selectModel,
      provider: messages.panelProviderUnavailableShort(),
    };
  }
  if (!model || !config.model_available) {
    return {
      name: config.model_id || selectModel,
      provider: messages.panelModelUnavailableShort(),
    };
  }
  return { name: model.label, provider: model.provider_name };
}
