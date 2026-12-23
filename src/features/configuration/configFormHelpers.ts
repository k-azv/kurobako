import type {
  ConfigReferenceAdmission,
  ModelSummary,
  Node,
  NodeConfig,
  ReferenceSlot,
  ValidationIssue,
} from "@/api/client";
import type { SelectedNodeAnchor } from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasFeedbackBottom } from "@/lib/canvasHudLayout";
import type { TaskAction } from "@/lib/taskState";
import { renderReferenceAdmissionReason, renderValidationIssue } from "@/lib/validationMessages";

export type { SelectedNodeAnchor };

export const EMPTY_ROLE_KINDS: Record<string, string[]> = {};
export const EMPTY_ROLES: string[] = [];
export const EMPTY_TASK_ACTIONS: TaskAction[] = [];

export function ignoreTaskActionErrorDismiss(): void {}

/** 底栏稳定基准宽度；模型名与常规参数数量不改变该宽度 */
export const footerBaseWidth = 640;

const configurationGap = 12;
const configurationMargin = 16;
// 左侧浮动工具栏右缘为 18(left) + 7*2(padding) + 34(button) = 66px，留 10px 间距
const leftToolbarSafeMargin = 76;
const configurationMinimumHeight = 220;

export interface ConfigurationDockLayout {
  left: number;
  leftInset: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below" | "viewport";
}

export interface TypeChangeRecovery {
  nodeType: string;
  reloadConfig: boolean;
}

export function footerMaxWidth(viewportWidth: number, margin = 16): number {
  return Math.max(1, viewportWidth - margin * 2);
}

export function footerDockWidth(viewportWidth: number, margin = 16): number {
  return Math.min(footerMaxWidth(viewportWidth, margin), footerBaseWidth);
}

function resolveLeftSafeInset(viewportWidth: number, dockWidth: number): number {
  return viewportWidth >= leftToolbarSafeMargin + dockWidth + configurationMargin
    ? leftToolbarSafeMargin
    : configurationMargin;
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
  const leftInset = resolveLeftSafeInset(viewportWidth, width);
  const minimumLeft = leftInset + halfWidth;
  const maximumLeft = Math.max(minimumLeft, viewportWidth - configurationMargin - halfWidth);
  const left = Math.min(Math.max(anchor.centerX, minimumLeft), maximumLeft);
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
      leftInset,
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
      leftInset,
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
    leftInset,
    top,
    width,
    maxHeight: Math.max(1, viewportHeight - bottomHudInset - top),
    placement,
  };
}

export function modelKey(model: ModelSummary): string {
  return `${model.provider_id}\u0000${model.model_id}`;
}

// ---- Config Readiness ----

type GenerateButtonState = "ready" | "busy" | "incomplete" | "invalid";

export interface ConfigReadiness {
  state: GenerateButtonState;
  disabled: boolean;
  reason: string;
  modelUnavailable: boolean;
  modelReason: string;
  warnings: string[];
}

export interface ConfigReadinessInput {
  config: NodeConfig | undefined;
  readOnly: boolean;
  submitting: boolean;
  hasPendingWrites?: boolean;
  hasConfigFailure: boolean;
  promptEmpty: boolean;
  textSlotCount: number;
  invalidPromptRefReason?: string;
}

const incompleteCodes = new Set([
  "provider_required",
  "model_required",
  "role_required",
  "prompt_required",
]);

function applyPromptOverride(
  issues: readonly ValidationIssue[],
  promptEmpty: boolean,
  textSlotCount: number,
): ValidationIssue[] {
  const hadPromptRequired = issues.some((issue) => issue.code === "prompt_required");
  const kept = issues.filter((issue) => issue.code !== "prompt_required");
  const promptRequired = promptEmpty && (textSlotCount === 0 || hadPromptRequired);
  if (!promptRequired) return kept;
  return [...kept, { severity: "error", code: "prompt_required", field: "prompt" }];
}

function dedupe(messages: readonly string[]): string[] {
  return [...new Set(messages)];
}

function modelStatusIssue(config: NodeConfig): ValidationIssue | undefined {
  const evaluated = config.evaluated;
  if (evaluated.protected_mode) {
    return { severity: "error", code: "provider_store_protected", field: "provider_id" };
  }
  if (evaluated.model_status === "disabled") {
    return { severity: "error", code: "model_disabled", field: "model_id" };
  }
  if (evaluated.model_status === "unavailable") {
    if (!config.provider_id) {
      return { severity: "error", code: "provider_required", field: "provider_id" };
    }
    if (!config.model_id) {
      return { severity: "error", code: "model_required", field: "model_id" };
    }
    const providerIssue = evaluated.submit_errors.find(
      (issue) => issue.code === "provider_unavailable" || issue.code === "provider_required",
    );
    return (
      providerIssue ?? {
        severity: "error",
        code: "model_unavailable",
        field: "model_id",
      }
    );
  }
  return undefined;
}

export function evaluateConfigReadiness(input: ConfigReadinessInput): ConfigReadiness {
  const {
    config,
    readOnly,
    submitting,
    hasPendingWrites = false,
    hasConfigFailure,
    promptEmpty,
    textSlotCount,
    invalidPromptRefReason = "",
  } = input;
  const messages = activeMessages();
  const evaluated = config?.evaluated;
  const warnings = dedupe((evaluated?.warnings ?? []).map(renderValidationIssue));
  const statusIssue = config ? modelStatusIssue(config) : undefined;
  const modelUnavailable = Boolean(
    statusIssue ||
    evaluated?.protected_mode ||
    (evaluated && evaluated.model_status !== "available"),
  );
  const modelReason = statusIssue ? renderValidationIssue(statusIssue) : "";

  let state: GenerateButtonState = "ready";
  let reason = "";
  const invalidReasons: string[] = [];
  const incompleteReasons: string[] = [];

  if (readOnly) {
    state = "busy";
    reason = submitting ? messages.panelStatusSubmitting() : messages.panelStatusTaskRunning();
  } else if (hasPendingWrites) {
    state = "busy";
    reason = messages.panelStatusSyncingConfig();
  } else if (!config || !evaluated) {
    state = "incomplete";
    reason = renderReferenceAdmissionReason({ reason_code: "not_loaded" });
  } else if (hasConfigFailure) {
    state = "invalid";
    reason = messages.panelStatusSaveFailedRetry();
  } else {
    const submitErrors = applyPromptOverride(
      evaluated.submit_errors ?? [],
      promptEmpty,
      textSlotCount,
    );
    if (statusIssue) invalidReasons.push(renderValidationIssue(statusIssue));
    for (const issue of submitErrors) {
      const text = renderValidationIssue(issue);
      if (incompleteCodes.has(issue.code)) incompleteReasons.push(text);
      else invalidReasons.push(text);
    }
    if (invalidPromptRefReason) invalidReasons.push(invalidPromptRefReason);
    if (
      !evaluated.can_submit &&
      (evaluated.submit_errors?.length ?? 0) === 0 &&
      invalidReasons.length === 0 &&
      incompleteReasons.length === 0
    ) {
      invalidReasons.push(modelReason || renderValidationIssue({ code: "model_unavailable" }));
    }
    const uniqueInvalid = dedupe(invalidReasons.filter(Boolean));
    const uniqueIncomplete = dedupe(incompleteReasons.filter(Boolean));
    if (uniqueInvalid.length > 0) {
      state = "invalid";
      reason = uniqueInvalid[0] ?? "";
    } else if (uniqueIncomplete.length > 0) {
      state = "incomplete";
      reason = uniqueIncomplete[0] ?? "";
    }
  }

  return {
    state,
    disabled: state !== "ready",
    reason,
    modelUnavailable,
    modelReason,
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

export function collectReferencedNodeIDs(
  node: Node | undefined,
  config: NodeConfig | undefined,
): string[] {
  const ids = new Set<string>();
  for (const ref of node?.node_references ?? []) {
    if (ref.source_node_id) ids.add(ref.source_node_id);
  }
  for (const slot of config?.references ?? []) {
    if (slot.kind === "node_reference" && slot.source_node_id) {
      ids.add(slot.source_node_id);
    }
  }
  return [...ids];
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

export function formatModelDisplay(config: NodeConfig | undefined): {
  name: string;
  provider: string;
} {
  const messages = activeMessages();
  const selectModel = messages.panelSelectModel();
  if (!config || (!config.model_id && !config.provider_id)) {
    return { name: selectModel, provider: "" };
  }
  const evaluated = config.evaluated;
  const name = evaluated.model_display_name || config.model_id || selectModel;
  if (evaluated.protected_mode) {
    return { name, provider: messages.panelProviderProtectedShort() };
  }
  if (evaluated.model_status === "disabled") {
    return { name, provider: messages.panelModelDisabledShort() };
  }
  if (evaluated.model_status === "unavailable") {
    if (!config.provider_id) {
      return { name: config.model_id || selectModel, provider: "" };
    }
    if (!config.model_id) {
      return { name: selectModel, provider: messages.panelModelUnavailableShort() };
    }
    const providerMissing = (evaluated.submit_errors ?? []).some(
      (issue) => issue.code === "provider_unavailable" || issue.code === "provider_required",
    );
    return {
      name,
      provider: providerMissing
        ? messages.panelProviderUnavailableShort()
        : messages.panelModelUnavailableShort(),
    };
  }
  return { name, provider: evaluated.provider_name };
}
