import type {
  CancelOutcome,
  ProjectTasksSnapshot,
  TaskAllowedAction,
  TaskDriverKind,
  TaskStatus,
  TaskSummary,
  TaskTargetKind,
} from "@/api/client";
import { formatPercent } from "@/lib/formatters";
import { activeLocale, activeMessages, useLocale } from "@/lib/i18n";

const LOCAL_MEDIA_OPERATIONS: Readonly<Record<string, () => string>> = {
  video_trim: () => activeMessages().tasksLocalOpVideoTrim(),
  video_speed: () => activeMessages().tasksLocalOpVideoSpeed(),
  audio_fade: () => activeMessages().tasksLocalOpAudioFade(),
  video_mux_audio: () => activeMessages().tasksLocalOpVideoMuxAudio(),
  video_overlay_text: () => activeMessages().tasksLocalOpVideoOverlayText(),
  video_overlay_watermark: () => activeMessages().tasksLocalOpVideoOverlayWatermark(),
};

export function localMediaOperationLabel(operation: string): string {
  const label = LOCAL_MEDIA_OPERATIONS[operation];
  return label ? label() : activeMessages().tasksLocalOpFallback();
}

export function normalizedProgressPercent(progress: number): number | undefined {
  if (!Number.isFinite(progress) || progress <= 0) {
    return undefined;
  }
  const percent = progress <= 1 ? Math.round(progress * 100) : Math.round(progress);
  return Math.min(100, percent);
}

export function formatLocalMediaCompletedNotice(operation: string, nodeName: string): string {
  return activeMessages().tasksLocalCompletedNotice(localMediaOperationLabel(operation), nodeName);
}

export type DisplayTaskStatus = TaskStatus | "partial_succeeded";

const NON_TERMINAL_TASK_STATUSES = [
  "pending",
  "submitting",
  "queued",
  "running",
  "archiving",
  "uncertain",
] as const satisfies readonly TaskStatus[];

const ACTIVE_TASK_STATUSES = [
  "pending",
  "submitting",
  "queued",
  "running",
  "archiving",
] as const satisfies readonly TaskStatus[];

const TERMINAL_DISPLAY_STATUSES = [
  "succeeded",
  "partial_succeeded",
  "failed",
  "cancelled",
  "abandoned",
] as const satisfies readonly DisplayTaskStatus[];

type NonTerminalTaskStatus = (typeof NON_TERMINAL_TASK_STATUSES)[number];
export type ActiveTaskStatus = (typeof ACTIVE_TASK_STATUSES)[number];
export type TerminalTaskStatus = (typeof TERMINAL_DISPLAY_STATUSES)[number];

export type TaskAction = TaskAllowedAction;
export type TaskUnitAction = TaskAction;
export type MemberLevelAction = Exclude<TaskAllowedAction, "stop" | "retry_failed">;

export interface TaskUnit {
  key: string;
  id: string;
  batch_id: string;
  is_batch: boolean;
  project_id: string;
  node_id: string;
  node_kind: string;
  target_kind: TaskTargetKind;
  driver_kind: TaskDriverKind;
  operation: string;
  source_node_id: string;
  output_node_id: string;
  provider_id: string;
  model_id: string;
  status: DisplayTaskStatus;
  members: TaskSummary[];
  requested_count: number;
  succeeded_count: number;
  failed_count: number;
  cancelled_count: number;
  uncertain_count: number;
  progress: number;
  finish_reason: string;
  error_code: string;
  error_params: Record<string, string>;
  output_asset_id: string;
  version_id: string;
  version_number: number;
  protected_mode: boolean;
  allowed_actions: TaskUnitAction[];
  created_at: number;
  updated_at: number;
  finished_at: number;
  hidden_at: number;
}

export function taskUnitKey(task: Pick<TaskSummary, "id" | "batch_id">): string {
  return task.batch_id ? `b:${task.batch_id}` : `t:${task.id}`;
}

export function hasPendingMemberAction(
  unit: Pick<TaskUnit, "members">,
  pendingMemberActions:
    | Readonly<Record<string, TaskAllowedAction>>
    | ReadonlyMap<string, TaskAllowedAction>,
): boolean {
  if (pendingMemberActions instanceof Map) {
    return unit.members.some((member) => pendingMemberActions.has(member.id));
  }
  return unit.members.some((member) => member.id in pendingMemberActions);
}

export function unitWithoutRetryAction(unit: TaskUnit, nodeRemoved: boolean): TaskUnit {
  if (!nodeRemoved) return unit;
  const hasRetry =
    unit.allowed_actions.includes("retry") || unit.allowed_actions.includes("retry_failed");
  if (!hasRetry) return unit;
  return {
    ...unit,
    allowed_actions: unit.allowed_actions.filter(
      (action) => action !== "retry" && action !== "retry_failed",
    ),
  };
}

export function taskActionRetryLabel(action: TaskAction): string {
  const actionLabel = TASK_ACTION_LABELS[action];
  if (action === "refresh") {
    return activeMessages().tasksActionRefresh();
  }
  if (action === "retry_failed" || action === "retry") {
    return actionLabel;
  }
  return activeMessages().tasksActionRetry(actionLabel);
}

export interface TaskActionController {
  pendingUnitActions: Readonly<Record<string, TaskUnitAction>>;
  unitActionErrors: Readonly<Record<string, TaskActionFailure>>;
  unitActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onUnitAction: (action: TaskUnitAction, unit: TaskUnit) => void;
  onDismissUnitFeedback: (unitKey: string) => void;
  pendingMemberActions: Readonly<Record<string, MemberLevelAction>>;
  memberActionErrors: Readonly<Record<string, TaskActionFailure>>;
  memberActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onMemberAction: (action: MemberLevelAction, taskID: string) => void;
  onDismissMemberFeedback: (taskID: string) => void;
}

export const TASK_ACTION_LABELS: Record<TaskAction, string> = {
  get withdraw() {
    return activeMessages().tasksActionWithdraw();
  },
  get cancel() {
    return activeMessages().tasksActionCancel();
  },
  get stop() {
    return activeMessages().tasksActionStop();
  },
  get refresh() {
    return activeMessages().tasksActionRefresh();
  },
  get abandon() {
    return activeMessages().tasksActionAbandon();
  },
  get retry_failed() {
    return activeMessages().tasksActionRetryFailed();
  },
  get retry() {
    return activeMessages().tasksActionRetryCandidate();
  },
  get open_settings() {
    return activeMessages().tasksActionOpenSettings();
  },
};

export interface TaskActionFailure {
  action: TaskAction;
  message: string;
}

export interface TaskActionNotice {
  action: "cancel";
  outcome: Exclude<CancelOutcome, "cancelled">;
}

export function taskActionNoticeForCancel(outcome: CancelOutcome): TaskActionNotice | undefined {
  switch (outcome) {
    case "cancelled":
      return undefined;
    case "accepted":
    case "already_completed":
    case "unsupported_in_state":
      return { action: "cancel", outcome };
  }
}

export function taskActionNoticeMessage(notice: TaskActionNotice): string {
  const messages = activeMessages();
  switch (notice.outcome) {
    case "accepted":
      return messages.tasksCancelNoticeAccepted();
    case "already_completed":
      return messages.tasksCancelNoticeAlreadyCompleted();
    case "unsupported_in_state":
      return messages.tasksCancelNoticeUnsupportedInState();
  }
}

type TaskFailureGuidanceKind = "input" | "credential" | "connection" | "unknown";
export type TaskFailureRecoveryAction = "edit-config" | "providers";

export interface TaskFailureGuidance {
  kind: TaskFailureGuidanceKind;
  message: string;
  actions: TaskFailureRecoveryAction[];
}

type ActiveMessages = ReturnType<typeof activeMessages>;
type TaskErrorParams = Readonly<Record<string, string>>;

function taskErrorInt(params: TaskErrorParams, key: string): number {
  const value = Number.parseInt(params[key] ?? "", 10);
  return Number.isFinite(value) ? value : 0;
}

type TaskErrorRenderer = (messages: ActiveMessages, params: TaskErrorParams) => string;

const PARAMETERIZED_TASK_ERROR_RENDERERS: Readonly<Record<string, TaskErrorRenderer>> = {
  remote_server_error: (messages, params) => messages.taskErrRemoteServerError(params.status ?? ""),
  transient_error_code: (messages, params) => messages.taskErrTransientErrorCode(params.code ?? ""),
  transient_error_detail: (messages, params) =>
    messages.taskErrTransientErrorDetail(params.detail ?? ""),
  transient_error_code_detail: (messages, params) =>
    messages.taskErrTransientErrorCodeDetail(params.code ?? "", params.detail ?? ""),
  invalid_request_code: (messages, params) => messages.taskErrInvalidRequestCode(params.code ?? ""),
  invalid_request_detail: (messages, params) =>
    messages.taskErrInvalidRequestDetail(params.detail ?? ""),
  invalid_request_code_detail: (messages, params) =>
    messages.taskErrInvalidRequestCodeDetail(params.code ?? "", params.detail ?? ""),
  remote_rejected_request: (messages, params) =>
    messages.taskErrRemoteRejectedRequest(params.status ?? ""),
  remote_rejected_request_detail: (messages, params) =>
    messages.taskErrRemoteRejectedRequestDetail(params.status ?? "", params.detail ?? ""),
  remote_business_error_code: (messages, params) =>
    messages.taskErrRemoteBusinessErrorCode(params.code ?? ""),
  remote_business_error_detail: (messages, params) =>
    messages.taskErrRemoteBusinessErrorDetail(params.detail ?? ""),
  remote_business_error_code_detail: (messages, params) =>
    messages.taskErrRemoteBusinessErrorCodeDetail(params.code ?? "", params.detail ?? ""),
  text_http_error: (messages, params) => messages.taskErrTextHttpError(params.status ?? ""),
  text_http_error_detail: (messages, params) =>
    messages.taskErrTextHttpErrorDetail(params.status ?? "", params.detail ?? ""),
  text_api_error_detail: (messages, params) =>
    messages.taskErrTextApiErrorDetail(params.detail ?? ""),
  text_stream_error_detail: (messages, params) =>
    messages.taskErrTextStreamErrorDetail(params.detail ?? ""),
  input_too_large: (messages, params) =>
    messages.taskErrInputTooLarge(taskErrorInt(params, "maxMiB")),
  prompt_ref_input_missing: (messages, params) =>
    messages.taskErrPromptRefInputMissing(params.slotIndex ?? ""),
  model_max_reference_images: (messages, params) =>
    messages.taskErrModelMaxReferenceImages(taskErrorInt(params, "max")),
  video_first_frame_limit_exceeded: (messages, params) =>
    messages.taskErrVideoFirstFrameLimitExceeded(taskErrorInt(params, "max")),
  video_last_frame_limit_exceeded: (messages, params) =>
    messages.taskErrVideoLastFrameLimitExceeded(taskErrorInt(params, "max")),
  omni_max_reference_images: (messages, params) =>
    messages.taskErrOmniMaxReferenceImages(taskErrorInt(params, "max")),
  omni_max_reference_videos: (messages, params) =>
    messages.taskErrOmniMaxReferenceVideos(taskErrorInt(params, "max")),
  omni_max_reference_audios: (messages, params) =>
    messages.taskErrOmniMaxReferenceAudios(taskErrorInt(params, "max")),
  omni_max_reference_media: (messages, params) =>
    messages.taskErrOmniMaxReferenceMedia(taskErrorInt(params, "max")),
};

export function tryTaskErrorMessage(
  code: string,
  params: TaskErrorParams | undefined,
  messages: ActiveMessages,
): string | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  const renderer = PARAMETERIZED_TASK_ERROR_RENDERERS[trimmed];
  if (renderer) return renderer(messages, params ?? {});
  const suffix = trimmed.replace(
    /(^|_)([a-z0-9])/g,
    (_match, _separator: string, character: string) => character.toUpperCase(),
  );
  const key = `taskErr${suffix}`;
  const candidate = (messages as unknown as Record<string, unknown>)[key];
  if (typeof candidate === "function") {
    return (candidate as () => string)();
  }
  return undefined;
}

export function taskErrorMessage(task: Pick<TaskSummary, "error_code" | "error_params">): string {
  const code = task.error_code?.trim() ?? "";
  if (!code) return "";
  const messages = activeMessages();
  return tryTaskErrorMessage(code, task.error_params, messages) ?? messages.taskErrUnknown();
}

export function useTaskErrorMessage(
  task: Pick<TaskSummary, "error_code" | "error_params"> | null | undefined,
): string {
  useLocale();
  return task ? taskErrorMessage(task) : "";
}

export interface TaskTargetNode {
  nodeID: string;
  isOutput: boolean;
}

export function taskTargetNode(
  task:
    | Pick<TaskSummary, "target_kind" | "status" | "node_id" | "source_node_id" | "output_node_id">
    | Pick<TaskUnit, "target_kind" | "status" | "node_id" | "source_node_id" | "output_node_id">,
): TaskTargetNode {
  if (task.target_kind === "derived") {
    if (task.status === "succeeded" && task.output_node_id) {
      return { nodeID: task.output_node_id, isOutput: true };
    }
    return { nodeID: task.source_node_id, isOutput: false };
  }
  return { nodeID: task.node_id, isOutput: false };
}

export interface ProjectTaskView {
  tasksByID: ReadonlyMap<string, TaskSummary>;
  unitsByKey: ReadonlyMap<string, TaskUnit>;
  latestUnitByNode: Map<string, TaskUnit>;
  activeUnitByNode: Map<string, TaskUnit>;
  lockedNodeIDs: Set<string>;
  nodeDisplayUnitByNode: Map<string, TaskUnit>;
  nonTerminalCount: number;
  unhandledFailedCount: number;
  pinnedUnits: TaskUnit[];
  recentCompletedUnits: TaskUnit[];
  clearableCompletedUnitKeys: string[];
}

export interface ConfigurationTaskActionFeedback {
  unit?: TaskUnit;
  pendingAction?: TaskAction;
  error?: TaskActionFailure;
}

export interface NodeTaskOverlayState {
  tone: "active" | "uncertain" | "partial" | "failed";
  badgeLabel: string;
  showProgress: boolean;
  progress: number | undefined;
}

function isNonTerminalTaskStatus(status: DisplayTaskStatus): status is NonTerminalTaskStatus {
  return (NON_TERMINAL_TASK_STATUSES as readonly DisplayTaskStatus[]).includes(status);
}

export function isActiveTaskStatus(status: DisplayTaskStatus): status is ActiveTaskStatus {
  return (ACTIVE_TASK_STATUSES as readonly DisplayTaskStatus[]).includes(status);
}

export function isTerminalTaskStatus(status: DisplayTaskStatus): status is TerminalTaskStatus {
  return (TERMINAL_DISPLAY_STATUSES as readonly DisplayTaskStatus[]).includes(status);
}

function aggregateUnitStatus(members: readonly TaskSummary[]): DisplayTaskStatus {
  if (members.length === 1) return members[0]!.status;
  let hasSubmitting = false;
  let hasArchiving = false;
  let hasRunning = false;
  let hasQueued = false;
  let hasPending = false;
  let hasUncertain = false;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let abandoned = 0;

  for (const member of members) {
    switch (member.status) {
      case "submitting":
        hasSubmitting = true;
        break;
      case "archiving":
        hasArchiving = true;
        break;
      case "running":
        hasRunning = true;
        break;
      case "queued":
        hasQueued = true;
        break;
      case "pending":
        hasPending = true;
        break;
      case "uncertain":
        hasUncertain = true;
        break;
      case "succeeded":
        succeeded += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "cancelled":
        cancelled += 1;
        break;
      case "abandoned":
        abandoned += 1;
        break;
    }
  }
  if (hasSubmitting) return "submitting";
  if (hasArchiving) return "archiving";
  if (hasRunning) return "running";
  if (hasQueued) return "queued";
  if (hasPending) return "pending";
  if (hasUncertain) return "uncertain";
  if (succeeded > 0 && failed > 0) return "partial_succeeded";
  if (succeeded > 0) return "succeeded";
  if (failed > 0) return "failed";
  if (cancelled > 0) return "cancelled";
  if (abandoned > 0) return "abandoned";
  return "failed";
}

export function deriveTaskUnit(rawMembers: readonly TaskSummary[]): TaskUnit {
  const members = [...rawMembers].sort((left, right) => {
    if (left.batch_index !== right.batch_index) {
      return left.batch_index - right.batch_index;
    }
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
  const first = members[0]!;
  const isBatch = members.length > 1 || first.batch_id !== "";
  const status = aggregateUnitStatus(members);
  let succeededCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let uncertainCount = 0;
  let progressSum = 0;
  let createdAt = first.created_at;
  let updatedAt = first.updated_at;
  let maxFinishedAt = 0;
  let allTerminal = true;
  let allHidden = true;
  let minHiddenAt = first.hidden_at;
  let protectedMode = false;
  let primaryOutput: TaskSummary | undefined;
  let primaryError: TaskSummary | undefined;

  for (const member of members) {
    if (member.status === "succeeded") {
      succeededCount += 1;
      if (!primaryOutput && member.output_asset_id) primaryOutput = member;
    } else if (member.status === "failed") {
      failedCount += 1;
      if (!primaryError && member.error_code) primaryError = member;
    } else if (member.status === "cancelled") {
      cancelledCount += 1;
    } else if (member.status === "uncertain") {
      uncertainCount += 1;
      if (!primaryError && member.error_code) primaryError = member;
    }
    progressSum += member.progress;
    if (member.created_at < createdAt) createdAt = member.created_at;
    if (member.updated_at > updatedAt) updatedAt = member.updated_at;
    if (member.finished_at > maxFinishedAt) maxFinishedAt = member.finished_at;
    if (isNonTerminalTaskStatus(member.status)) allTerminal = false;
    if (member.hidden_at === 0) allHidden = false;
    else if (minHiddenAt === 0 || member.hidden_at < minHiddenAt) minHiddenAt = member.hidden_at;
    if (member.protected_mode) protectedMode = true;
  }

  const allowedActions: TaskUnitAction[] = isBatch
    ? [...(first.batch_allowed_actions ?? [])]
    : [...first.allowed_actions];

  return {
    key: taskUnitKey(first),
    id: first.id,
    batch_id: first.batch_id,
    is_batch: isBatch,
    project_id: first.project_id,
    node_id: first.node_id,
    node_kind: first.node_kind,
    target_kind: first.target_kind,
    driver_kind: first.driver_kind,
    operation: first.operation,
    source_node_id: first.source_node_id,
    output_node_id: primaryOutput?.output_node_id ?? first.output_node_id,
    provider_id: first.provider_id,
    model_id: first.model_id,
    status,
    members,
    requested_count: members.length,
    succeeded_count: succeededCount,
    failed_count: failedCount,
    cancelled_count: cancelledCount,
    uncertain_count: uncertainCount,
    progress: members.length > 0 ? progressSum / members.length : 0,
    finish_reason: primaryOutput?.finish_reason ?? first.finish_reason,
    error_code: primaryError?.error_code ?? first.error_code,
    error_params: primaryError?.error_params ?? first.error_params,
    output_asset_id: primaryOutput?.output_asset_id ?? first.output_asset_id,
    version_id: primaryOutput?.version_id ?? first.version_id,
    version_number: primaryOutput?.version_number ?? first.version_number,
    protected_mode: protectedMode,
    allowed_actions: allowedActions,
    created_at: createdAt,
    updated_at: updatedAt,
    finished_at: allTerminal ? maxFinishedAt : 0,
    hidden_at: allHidden ? minHiddenAt : 0,
  };
}

function groupTasksIntoUnits(tasks: readonly TaskSummary[]): TaskUnit[] {
  const byKey = new Map<string, TaskSummary[]>();
  for (const task of tasks) {
    const key = taskUnitKey(task);
    const group = byKey.get(key);
    if (group) group.push(task);
    else byKey.set(key, [task]);
  }
  const units: TaskUnit[] = [];
  for (const members of byKey.values()) {
    units.push(deriveTaskUnit(members));
  }
  return units;
}

function isActionableFailedUnit(
  unit: Pick<TaskUnit, "status" | "succeeded_count" | "failed_count">,
): boolean {
  return isTerminalTaskStatus(unit.status) && unit.succeeded_count === 0 && unit.failed_count > 0;
}

function batchCompletedCount(
  unit: Pick<TaskUnit, "requested_count" | "succeeded_count" | "failed_count" | "cancelled_count">,
): number {
  const finished = unit.succeeded_count + unit.failed_count + unit.cancelled_count;
  return Math.min(unit.requested_count, Math.max(0, finished));
}

export function taskBatchFailureSummary(
  unit: Pick<TaskUnit, "failed_count" | "cancelled_count" | "uncertain_count">,
): string {
  const messages = activeMessages();
  const parts: string[] = [];
  if (unit.failed_count > 0) parts.push(messages.tasksBatchFailedCount(unit.failed_count));
  if (unit.cancelled_count > 0) parts.push(messages.tasksBatchCancelledCount(unit.cancelled_count));
  if (unit.uncertain_count > 0) parts.push(messages.tasksBatchUncertainCount(unit.uncertain_count));
  if (parts.length === 0) return "";
  return parts.join(activeLocale().startsWith("zh") ? "，" : ", ");
}

export function taskProgressPercent(unit: Pick<TaskUnit, "progress">): number | undefined {
  return normalizedProgressPercent(unit.progress);
}

type TaskLabelInput = Pick<
  TaskUnit,
  "status" | "progress" | "requested_count" | "succeeded_count" | "failed_count" | "cancelled_count"
>;

export function taskStatusLabel(task: TaskLabelInput): string {
  const messages = activeMessages();
  const batch = task.requested_count > 1;
  const completed = batchCompletedCount(task);
  const withCount = (label: string) =>
    batch ? messages.tasksStatusWithCount(label, completed, task.requested_count) : label;
  switch (task.status) {
    case "pending":
      return withCount(messages.tasksStatusPending());
    case "submitting":
      return withCount(messages.tasksStatusSubmitting());
    case "queued":
      return withCount(messages.tasksStatusRemoteQueued());
    case "running": {
      if (batch) {
        return messages.tasksStatusWithCount(
          messages.tasksStatusRunning(),
          completed,
          task.requested_count,
        );
      }
      const percent = taskProgressPercent(task);
      return percent !== undefined && percent >= 1 && percent < 100
        ? messages.tasksStatusRunningProgress(percent)
        : messages.tasksStatusRunning();
    }
    case "archiving":
      return withCount(messages.tasksStatusArchiving());
    case "uncertain":
      return withCount(messages.tasksStatusUncertain());
    case "succeeded":
      return messages.tasksStatusSucceeded();
    case "partial_succeeded":
      return batch
        ? messages.tasksStatusPartialSucceededCount(task.succeeded_count, task.requested_count)
        : messages.tasksStatusPartialSucceeded();
    case "failed":
      return messages.tasksStatusFailed();
    case "cancelled":
      return messages.tasksStatusCancelled();
    case "abandoned":
      return messages.tasksStatusAbandoned();
  }
}

export function memberStatusLabel(member: Pick<TaskSummary, "status" | "progress">): string {
  return taskStatusLabel({
    status: member.status,
    progress: member.progress,
    requested_count: 1,
    succeeded_count: member.status === "succeeded" ? 1 : 0,
    failed_count: member.status === "failed" ? 1 : 0,
    cancelled_count: member.status === "cancelled" ? 1 : 0,
  });
}

function taskNodeBadgeLabel(task: TaskLabelInput): string {
  const messages = activeMessages();
  const batch = task.requested_count > 1;
  const completed = batchCompletedCount(task);
  const withCount = (label: string, count = completed) =>
    batch ? messages.tasksNodeBadgeWithCount(label, count, task.requested_count) : label;
  switch (task.status) {
    case "pending":
    case "queued":
      return withCount(messages.tasksNodeBadgeQueued());
    case "submitting":
      return withCount(messages.tasksStatusSubmitting());
    case "running": {
      if (batch) {
        return `${completed}/${task.requested_count}`;
      }
      const percent = taskProgressPercent(task);
      return percent !== undefined && percent > 0
        ? formatPercent(percent / 100)
        : messages.tasksStatusRunning();
    }
    case "archiving":
      return withCount(messages.tasksStatusArchiving());
    case "uncertain":
      return withCount(messages.tasksStatusUncertain());
    case "failed":
      return withCount(messages.tasksStatusFailed(), task.succeeded_count);
    case "succeeded":
    case "partial_succeeded":
    case "cancelled":
    case "abandoned":
      return taskStatusLabel(task);
  }
}

export function taskNodeOverlayState(
  unit: TaskUnit | null | undefined,
): NodeTaskOverlayState | null {
  if (!unit) return null;
  switch (unit.status) {
    case "pending":
    case "submitting":
    case "queued":
    case "running":
    case "archiving":
      return {
        tone: "active",
        badgeLabel: taskNodeBadgeLabel(unit),
        showProgress: true,
        progress: taskProgressPercent(unit),
      };
    case "uncertain":
      return {
        tone: "uncertain",
        badgeLabel: taskNodeBadgeLabel(unit),
        showProgress: false,
        progress: undefined,
      };
    case "failed":
      return {
        tone: "failed",
        badgeLabel: taskNodeBadgeLabel(unit),
        showProgress: false,
        progress: undefined,
      };
    case "partial_succeeded":
      return {
        tone: "partial",
        badgeLabel: taskStatusLabel(unit),
        showProgress: false,
        progress: undefined,
      };
    case "succeeded":
    case "cancelled":
    case "abandoned":
      return null;
  }
}

const CREDENTIAL_FAILURE_CODES = new Set([
  "auth_failed",
  "credential_plan_mismatch",
  "insufficient_balance",
  "permission_denied",
  "music_permission_denied",
]);

const INPUT_FAILURE_CODES = new Set([
  "content_safety_rejected",
  "content_filtered",
  "content_blocked",
  "empty_input",
  "invalid_request",
  "invalid_request_code",
  "invalid_request_detail",
  "invalid_request_code_detail",
  "remote_rejected_request",
  "remote_rejected_request_detail",
  "invalid_voice_param",
  "voice_unavailable",
  "input_unreadable",
  "input_empty",
  "input_too_large",
  "input_format_unsupported",
  "prompt_ref_slot_missing",
  "prompt_ref_input_missing",
  "prompt_ref_unsupported_protocol",
  "prompt_ref_unsupported_model",
  "invalid_video_duration",
  "tts_text_missing",
  "tts_voice_missing",
  "invalid_speech_speed",
  "invalid_sample_rate",
  "invalid_bitrate",
  "music_instrumental_unsupported",
  "music_lyrics_required_for_model",
  "music_instrumental_prompt_missing",
  "music_prompt_or_lyrics_missing",
  "image_prompt_missing",
  "model_max_reference_images",
  "video_first_last_frame_unsupported",
  "video_first_last_frame_512p_unsupported",
  "video_first_frame_limit_exceeded",
  "video_last_frame_limit_exceeded",
  "video_first_frame_missing",
  "video_first_last_frame_missing",
  "video_prompt_missing",
  "video_adaptive_ratio_requires_media",
  "video_h3_lite_omni_adaptive_unsupported",
  "omni_max_reference_images",
  "omni_max_reference_videos",
  "omni_max_reference_audios",
  "omni_max_reference_media",
]);

const CONNECTION_FAILURE_CODES = new Set([
  "request_timeout",
  "request_failed",
  "transport_error",
  "rate_limited",
  "transient_error",
  "transient_error_code",
  "transient_error_detail",
  "transient_error_code_detail",
  "remote_server_error",
  "remote_status_unconfirmed",
  "remote_submit_unconfirmed",
  "remote_status_recheck_failed",
  "remote_task_pending",
  "remote_task_incomplete",
  "remote_task_failed",
  "remote_task_not_found",
  "task_expired_or_not_found",
  "remote_cancelled",
  "remote_deleted",
  "loopback_blocked",
  "execution_driver_unavailable",
  "local_queued_interrupted",
  "text_stream_interrupted",
  "text_interrupted_on_restart",
  "sync_archive_interrupted",
  "provider_unavailable",
  "direct_output_url_expired",
  "text_base_url_missing",
  "minimax_base_url_missing",
]);

export function taskFailureGuidance(
  unit: Pick<TaskUnit, "status" | "error_code" | "driver_kind"> | null | undefined,
): TaskFailureGuidance | null {
  if (unit?.status !== "failed" || unit.driver_kind === "local") {
    return null;
  }
  const messages = activeMessages();
  const code = unit.error_code?.trim() ?? "";
  if (CREDENTIAL_FAILURE_CODES.has(code)) {
    return {
      kind: "credential",
      message: messages.tasksGuidanceCredential(),
      actions: ["providers", "edit-config"],
    };
  }
  if (INPUT_FAILURE_CODES.has(code)) {
    return {
      kind: "input",
      message: messages.tasksGuidanceInput(),
      actions: ["edit-config"],
    };
  }
  if (CONNECTION_FAILURE_CODES.has(code)) {
    return {
      kind: "connection",
      message: messages.tasksGuidanceConnection(),
      actions: ["edit-config"],
    };
  }
  return {
    kind: "unknown",
    message: messages.tasksGuidanceUnknown(),
    actions: ["edit-config"],
  };
}

export function nodeKindTaskTitle(nodeKind: string): string {
  const messages = activeMessages();
  switch (nodeKind) {
    case "text":
      return messages.tasksNodeTitleText();
    case "image":
      return messages.tasksNodeTitleImage();
    case "video":
      return messages.tasksNodeTitleVideo();
    case "audio":
      return messages.tasksNodeTitleAudio();
    default:
      return messages.tasksNodeTitleFallback();
  }
}

export function reconcileTaskRecordResult(
  cached: TaskSummary | undefined,
  updated: TaskSummary,
  beforeTask: TaskSummary | undefined,
  options?: { allowReopen?: boolean },
): TaskSummary {
  if (!cached) return updated;
  if (options?.allowReopen) {
    if (!beforeTask) return cached;
    return cached.status === beforeTask.status && cached.updated_at === beforeTask.updated_at
      ? updated
      : cached;
  }
  if (isTerminalTaskStatus(cached.status) && !isTerminalTaskStatus(updated.status)) {
    return cached;
  }
  if (cached.updated_at > updated.updated_at) {
    return cached;
  }
  return updated;
}

export function canRetryUnitAction(
  unit: TaskUnit | undefined,
  failure: TaskActionFailure | undefined,
): boolean {
  return Boolean(unit && failure && unit.allowed_actions.includes(failure.action));
}

export function canRetryMemberAction(
  member: TaskSummary | undefined,
  failure: TaskActionFailure | undefined,
): boolean {
  return Boolean(
    member &&
    failure &&
    failure.action !== "retry_failed" &&
    member.allowed_actions.includes(failure.action),
  );
}

export function configurationTaskActionFeedback(
  nodeID: string | null,
  view: ProjectTaskView,
  pendingUnitActions: Readonly<Record<string, TaskAction>>,
  unitActionErrors: Readonly<Record<string, TaskActionFailure>>,
): ConfigurationTaskActionFeedback {
  if (!nodeID) return {};
  const unit = view.activeUnitByNode.get(nodeID) ?? view.latestUnitByNode.get(nodeID);
  if (!unit) return {};
  return {
    unit,
    pendingAction: pendingUnitActions[unit.key],
    error: unitActionErrors[unit.key],
  };
}

export function hasTaskLockedNode(
  nodeIDs: Iterable<string>,
  lockedNodeIDs: ReadonlySet<string>,
): boolean {
  for (const nodeID of nodeIDs) {
    if (lockedNodeIDs.has(nodeID)) {
      return true;
    }
  }
  return false;
}

function compareUnitsByCreatedDesc(first: TaskUnit, second: TaskUnit): number {
  if (first.created_at !== second.created_at) {
    return second.created_at - first.created_at;
  }
  if (first.key < second.key) return 1;
  if (first.key > second.key) return -1;
  return 0;
}

function compareUnitsByFinishedDesc(first: TaskUnit, second: TaskUnit): number {
  if (first.finished_at !== second.finished_at) {
    return second.finished_at - first.finished_at;
  }
  return compareUnitsByCreatedDesc(first, second);
}

export function deriveProjectTaskView(snapshot: ProjectTasksSnapshot): ProjectTaskView {
  const tasksByID = new Map<string, TaskSummary>();
  for (const task of snapshot.node_latest_tasks) {
    tasksByID.set(task.id, task);
  }
  for (const task of snapshot.list_tasks) {
    tasksByID.set(task.id, task);
  }

  const listUnits = groupTasksIntoUnits(snapshot.list_tasks).sort(compareUnitsByCreatedDesc);
  const latestUnits = groupTasksIntoUnits(snapshot.node_latest_tasks).sort(
    compareUnitsByCreatedDesc,
  );

  const unitsByKey = new Map<string, TaskUnit>();
  for (const unit of latestUnits) {
    unitsByKey.set(unit.key, unit);
  }
  for (const unit of listUnits) {
    unitsByKey.set(unit.key, unit);
  }

  const latestUnitByNode = new Map<string, TaskUnit>();
  for (const unit of latestUnits) {
    if (unit.target_kind === "derived") continue;
    if (!latestUnitByNode.has(unit.node_id)) {
      latestUnitByNode.set(unit.node_id, unit);
    }
  }

  const activeUnitByNode = new Map<string, TaskUnit>();
  for (const unit of listUnits) {
    if (unit.target_kind === "derived") continue;
    if (isNonTerminalTaskStatus(unit.status) && !activeUnitByNode.has(unit.node_id)) {
      activeUnitByNode.set(unit.node_id, unit);
    }
  }

  const pinnedUnits: TaskUnit[] = [];
  const completedUnits: TaskUnit[] = [];
  let nonTerminalCount = 0;
  let unhandledFailedCount = 0;

  for (const unit of listUnits) {
    if (isNonTerminalTaskStatus(unit.status)) {
      nonTerminalCount += 1;
      pinnedUnits.push(unit);
      continue;
    }
    if (unit.hidden_at !== 0) {
      continue;
    }
    if (isActionableFailedUnit(unit)) {
      if (unit.target_kind === "derived") {
        unhandledFailedCount += 1;
        pinnedUnits.push(unit);
      } else if (
        !activeUnitByNode.has(unit.node_id) &&
        latestUnitByNode.get(unit.node_id)?.key === unit.key
      ) {
        unhandledFailedCount += 1;
        pinnedUnits.push(unit);
      }
      continue;
    }
    completedUnits.push(unit);
  }

  pinnedUnits.sort(compareUnitsByCreatedDesc);
  completedUnits.sort(compareUnitsByFinishedDesc);

  const lockedNodeIDs = new Set(activeUnitByNode.keys());
  const nodeDisplayUnitByNode = new Map<string, TaskUnit>();

  // Active reopened historical batches take precedence over the node's latest created unit until settled.
  for (const [nodeID, activeUnit] of activeUnitByNode) {
    nodeDisplayUnitByNode.set(nodeID, activeUnit);
  }
  for (const [nodeID, latestUnit] of latestUnitByNode) {
    if (nodeDisplayUnitByNode.has(nodeID)) continue;
    if (latestUnit.status === "failed" || latestUnit.status === "partial_succeeded") {
      nodeDisplayUnitByNode.set(nodeID, latestUnit);
    }
  }

  return {
    tasksByID,
    unitsByKey,
    latestUnitByNode,
    activeUnitByNode,
    lockedNodeIDs,
    nodeDisplayUnitByNode,
    nonTerminalCount,
    unhandledFailedCount,
    pinnedUnits,
    recentCompletedUnits: completedUnits.slice(0, 10),
    clearableCompletedUnitKeys: completedUnits.map((unit) => unit.key),
  };
}
