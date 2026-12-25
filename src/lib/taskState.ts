import type {
  CancelOutcome,
  CandidateSummary,
  JobSummary,
  TaskAllowedAction,
  TaskStatus,
  TaskSummary,
} from "@/api/client";
import { formatPercent } from "@/lib/formatters";
import { activeLocale, activeMessages, useLocale } from "@/lib/i18n";
import { isActiveLocalMediaJobStatus, normalizedProgressPercent } from "@/lib/localMediaJobs";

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

const TERMINAL_TASK_STATUSES = [
  "succeeded",
  "partial_succeeded",
  "failed",
  "cancelled",
  "abandoned",
] as const satisfies readonly TaskStatus[];

type NonTerminalTaskStatus = (typeof NON_TERMINAL_TASK_STATUSES)[number];
export type ActiveTaskStatus = (typeof ACTIVE_TASK_STATUSES)[number];
export type TerminalTaskStatus = (typeof TERMINAL_TASK_STATUSES)[number];

export type TaskAction = TaskAllowedAction;
export type TaskLevelAction = Exclude<TaskAllowedAction, "retry">;
export type CandidateLevelAction = Exclude<TaskAllowedAction, "stop" | "retry_failed">;

export function candidateActionKey(taskID: string, candidateIndex: number): string {
  return `${taskID}:${candidateIndex}`;
}

export function hasPendingCandidateAction(
  taskID: string,
  pendingCandidateActions:
    | Readonly<Record<string, CandidateLevelAction>>
    | ReadonlyMap<string, CandidateLevelAction>,
): boolean {
  const prefix = `${taskID}:`;
  if (pendingCandidateActions instanceof Map) {
    for (const key of pendingCandidateActions.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }
  return Object.keys(pendingCandidateActions).some((key) => key.startsWith(prefix));
}

export function taskWithoutRetryAction(task: TaskSummary, nodeRemoved: boolean): TaskSummary {
  if (!nodeRemoved || !task.allowed_actions.includes("retry_failed")) return task;
  return {
    ...task,
    allowed_actions: task.allowed_actions.filter((action) => action !== "retry_failed"),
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
  pendingTaskActions: Readonly<Record<string, TaskLevelAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onTaskAction: (action: TaskLevelAction, taskID: string) => void;
  onDismissTaskFeedback: (taskID: string) => void;
  pendingCandidateActions: Readonly<Record<string, CandidateLevelAction>>;
  candidateActionErrors: Readonly<Record<string, TaskActionFailure>>;
  candidateActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onCandidateAction: (action: CandidateLevelAction, taskID: string, candidateIndex: number) => void;
  onDismissCandidateFeedback: (taskID: string, candidateIndex: number) => void;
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

export interface ProjectTaskView {
  tasksByID: ReadonlyMap<string, TaskSummary>;
  latestTaskByNode: Map<string, TaskSummary>;
  activeTaskByNode: Map<string, TaskSummary>;
  lockedNodeIDs: Set<string>;
  nodeDisplayTaskByNode: Map<string, TaskSummary>;
  nonTerminalCount: number;
  unhandledFailedCount: number;
  pinnedTasks: TaskSummary[];
  recentCompletedTasks: TaskSummary[];
  // 无需再处理且尚未清除的全部已完成记录；不受「最近完成」10 条截断影响，failed 不在其中
  clearableCompletedIDs: string[];
}

export type UnifiedTaskListItem =
  | {
      kind: "generation";
      key: string;
      createdAt: number;
      task: TaskSummary;
    }
  | {
      kind: "local_media";
      key: string;
      createdAt: number;
      job: JobSummary;
    };

export interface UnifiedTaskListView {
  nonTerminalCount: number;
  unhandledFailedCount: number;
  pinnedItems: UnifiedTaskListItem[];
  recentCompletedItems: UnifiedTaskListItem[];
  clearableCompletedKeys: string[];
  clearableGenerationTaskIDs: string[];
  clearableLocalJobIDs: string[];
}

export interface ConfigurationTaskActionFeedback {
  task?: TaskSummary;
  pendingAction?: TaskAction;
  error?: TaskActionFailure;
}

export interface NodeTaskOverlayState {
  tone: "active" | "uncertain" | "partial" | "failed";
  badgeLabel: string;
  showProgress: boolean;
  progress: number | undefined;
}

function isNonTerminalTaskStatus(status: TaskStatus): status is NonTerminalTaskStatus {
  return (NON_TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function isActiveTaskStatus(status: TaskStatus): status is ActiveTaskStatus {
  return (ACTIVE_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function isTerminalTaskStatus(status: TaskStatus): status is TerminalTaskStatus {
  return (TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

function isBatchTask(task: Pick<TaskSummary, "requested_count">): boolean {
  return task.requested_count > 1;
}

function batchCompletedCount(
  task: Pick<
    TaskSummary,
    "requested_count" | "succeeded_count" | "failed_count" | "cancelled_count"
  >,
): number {
  const finished = task.succeeded_count + task.failed_count + task.cancelled_count;
  return Math.min(task.requested_count, Math.max(0, finished));
}

export function taskBatchFailureSummary(
  task: Pick<TaskSummary, "failed_count" | "cancelled_count" | "uncertain_count">,
): string {
  const messages = activeMessages();
  const parts: string[] = [];
  if (task.failed_count > 0) parts.push(messages.tasksBatchFailedCount(task.failed_count));
  if (task.cancelled_count > 0) parts.push(messages.tasksBatchCancelledCount(task.cancelled_count));
  if (task.uncertain_count > 0) parts.push(messages.tasksBatchUncertainCount(task.uncertain_count));
  if (parts.length === 0) return "";
  return parts.join(activeLocale().startsWith("zh") ? "，" : ", ");
}

export function taskProgressPercent(task: Pick<TaskSummary, "progress">): number | undefined {
  return normalizedProgressPercent(task.progress);
}

type TaskLabelInput = Pick<
  TaskSummary,
  "status" | "progress" | "requested_count" | "succeeded_count" | "failed_count" | "cancelled_count"
>;

export function taskStatusLabel(task: TaskLabelInput): string {
  const messages = activeMessages();
  const batch = isBatchTask(task);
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

function taskNodeBadgeLabel(task: TaskLabelInput): string {
  const messages = activeMessages();
  const batch = isBatchTask(task);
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
  task: TaskSummary | null | undefined,
): NodeTaskOverlayState | null {
  if (!task) {
    return null;
  }
  switch (task.status) {
    case "pending":
    case "submitting":
    case "queued":
    case "running":
    case "archiving":
      return {
        tone: "active",
        badgeLabel: taskNodeBadgeLabel(task),
        showProgress: true,
        progress: taskProgressPercent(task),
      };
    case "uncertain":
      return {
        tone: "uncertain",
        badgeLabel: taskNodeBadgeLabel(task),
        showProgress: false,
        progress: undefined,
      };
    case "failed":
      return {
        tone: "failed",
        badgeLabel: taskNodeBadgeLabel(task),
        showProgress: false,
        progress: undefined,
      };
    case "partial_succeeded":
      return {
        tone: "partial",
        badgeLabel: taskStatusLabel(task),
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
  task: Pick<TaskSummary, "status" | "error_code"> | null | undefined,
): TaskFailureGuidance | null {
  if (task?.status !== "failed") {
    return null;
  }
  const messages = activeMessages();
  const code = task.error_code?.trim() ?? "";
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

export function candidateStatusLabel(
  candidate: Pick<CandidateSummary, "status" | "progress">,
): string {
  return taskStatusLabel({
    status: candidate.status,
    progress: candidate.progress,
    requested_count: 1,
    succeeded_count: candidate.status === "succeeded" ? 1 : 0,
    failed_count: candidate.status === "failed" ? 1 : 0,
    cancelled_count: candidate.status === "cancelled" ? 1 : 0,
  });
}

export function reconcileTaskActionResult(
  cached: TaskSummary | undefined,
  updated: TaskSummary,
  beforeTask: TaskSummary | undefined,
  options?: { allowReopen?: boolean },
): TaskSummary {
  if (!cached) return updated;
  if (options?.allowReopen) {
    // 仅当缓存仍停留在请求发起前旧终态时写入重开结果，防止事件流先推进后被迟到 pending 响应倒退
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
  // 并发兄弟候选动作：按候选 updated_at 合并，避免迟到的兄弟快照倒退已完成的兄弟状态
  if (cached.candidates.length > 0 && updated.candidates.length === cached.candidates.length) {
    const mergedCandidates = updated.candidates.map((cand) => {
      const existing = cached.candidates.find(
        (item) => item.candidate_index === cand.candidate_index,
      );
      if (!existing) return cand;
      if (isTerminalTaskStatus(existing.status) && !isTerminalTaskStatus(cand.status)) {
        return existing;
      }
      if (existing.updated_at > cand.updated_at) {
        return existing;
      }
      return cand;
    });
    if (mergedCandidates.some((cand, index) => cand !== updated.candidates[index])) {
      return {
        ...updated,
        candidates: mergedCandidates,
        updated_at: Math.max(cached.updated_at, updated.updated_at),
      };
    }
  }
  return updated;
}

export function canRetryTaskAction(
  task: TaskSummary | undefined,
  failure: TaskActionFailure | undefined,
): boolean {
  return Boolean(task && failure && task.allowed_actions.includes(failure.action));
}

export function canRetryCandidateAction(
  candidate: CandidateSummary | undefined,
  failure: TaskActionFailure | undefined,
): boolean {
  return Boolean(candidate && failure && candidate.allowed_actions.includes(failure.action));
}

export function configurationTaskActionFeedback(
  nodeID: string | null,
  view: ProjectTaskView,
  pendingTaskActions: Readonly<Record<string, TaskAction>>,
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>,
): ConfigurationTaskActionFeedback {
  if (!nodeID) return {};
  const task = view.activeTaskByNode.get(nodeID) ?? view.latestTaskByNode.get(nodeID);
  if (!task) return {};
  return {
    task,
    pendingAction: pendingTaskActions[task.id],
    error: taskActionErrors[task.id],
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

export function deriveProjectTaskView(
  tasks: TaskSummary[],
  dismissedTaskIDs: ReadonlySet<string>,
): ProjectTaskView {
  const orderedTasks = [...tasks].sort(compareTasks);
  const tasksByID = new Map<string, TaskSummary>();
  const latestTaskByNode = new Map<string, TaskSummary>();
  const activeTaskByNode = new Map<string, TaskSummary>();

  for (const task of orderedTasks) {
    tasksByID.set(task.id, task);
    if (!latestTaskByNode.has(task.node_id)) {
      latestTaskByNode.set(task.node_id, task);
    }
    if (isNonTerminalTaskStatus(task.status) && !activeTaskByNode.has(task.node_id)) {
      activeTaskByNode.set(task.node_id, task);
    }
  }

  const unhandledFailedIDs = new Set<string>();
  let nonTerminalCount = 0;
  for (const task of orderedTasks) {
    if (isNonTerminalTaskStatus(task.status)) {
      nonTerminalCount += 1;
      continue;
    }
    if (
      task.status === "failed" &&
      !activeTaskByNode.has(task.node_id) &&
      latestTaskByNode.get(task.node_id)?.id === task.id &&
      !dismissedTaskIDs.has(task.id)
    ) {
      unhandledFailedIDs.add(task.id);
    }
  }

  const unhandledFailedCount = unhandledFailedIDs.size;
  const pinnedTasks = orderedTasks.filter(
    (task) => isNonTerminalTaskStatus(task.status) || unhandledFailedIDs.has(task.id),
  );
  const completedTasks = orderedTasks.filter(
    (task) =>
      (task.status === "succeeded" ||
        task.status === "partial_succeeded" ||
        task.status === "cancelled" ||
        task.status === "abandoned") &&
      !dismissedTaskIDs.has(task.id),
  );
  const recentCompletedTasks = completedTasks.slice(0, 10);
  const clearableCompletedIDs = completedTasks.map((task) => task.id);
  const lockedNodeIDs = new Set(activeTaskByNode.keys());
  const nodeDisplayTaskByNode = new Map<string, TaskSummary>();

  for (const [nodeID, task] of latestTaskByNode) {
    const activeTask = activeTaskByNode.get(nodeID);
    if (activeTask) {
      nodeDisplayTaskByNode.set(nodeID, activeTask);
      continue;
    }
    if (task.status === "failed" || task.status === "partial_succeeded") {
      nodeDisplayTaskByNode.set(nodeID, task);
    }
  }

  return {
    tasksByID,
    latestTaskByNode,
    activeTaskByNode,
    lockedNodeIDs,
    nodeDisplayTaskByNode,
    nonTerminalCount,
    unhandledFailedCount,
    pinnedTasks,
    recentCompletedTasks,
    clearableCompletedIDs,
  };
}

function compareTasks(first: TaskSummary, second: TaskSummary): number {
  if (first.created_at !== second.created_at) {
    return second.created_at - first.created_at;
  }
  if (first.id === second.id) {
    return 0;
  }
  return first.id < second.id ? 1 : -1;
}

function compareUnifiedItems(first: UnifiedTaskListItem, second: UnifiedTaskListItem): number {
  if (first.createdAt !== second.createdAt) {
    return second.createdAt - first.createdAt;
  }
  if (first.key === second.key) {
    return 0;
  }
  return first.key < second.key ? 1 : -1;
}

export function deriveUnifiedTaskListView(
  projectTaskView: ProjectTaskView,
  localJobs: readonly JobSummary[],
  dismissedLocalJobIDs: ReadonlySet<string> = new Set(),
): UnifiedTaskListView {
  const pinnedItems: UnifiedTaskListItem[] = projectTaskView.pinnedTasks.map((task) => ({
    kind: "generation",
    key: `generation:${task.id}`,
    createdAt: task.created_at,
    task,
  }));

  const completedItems: UnifiedTaskListItem[] = [];
  const clearableGenerationTaskIDs: string[] = [];
  for (const taskID of projectTaskView.clearableCompletedIDs) {
    const task = projectTaskView.tasksByID.get(taskID);
    if (!task) continue;
    clearableGenerationTaskIDs.push(task.id);
    completedItems.push({
      kind: "generation",
      key: `generation:${task.id}`,
      createdAt: task.created_at,
      task,
    });
  }

  let localActiveCount = 0;
  let localUnhandledFailedCount = 0;
  const clearableLocalJobIDs: string[] = [];

  for (const job of localJobs) {
    if (isActiveLocalMediaJobStatus(job.status)) {
      localActiveCount += 1;
      pinnedItems.push({
        kind: "local_media",
        key: `local_media:${job.id}`,
        createdAt: job.created_at,
        job,
      });
      continue;
    }
    if (job.status === "failed") {
      if (!dismissedLocalJobIDs.has(job.id)) {
        localUnhandledFailedCount += 1;
        pinnedItems.push({
          kind: "local_media",
          key: `local_media:${job.id}`,
          createdAt: job.created_at,
          job,
        });
      }
      continue;
    }
    if (!dismissedLocalJobIDs.has(job.id)) {
      clearableLocalJobIDs.push(job.id);
      completedItems.push({
        kind: "local_media",
        key: `local_media:${job.id}`,
        createdAt: job.created_at,
        job,
      });
    }
  }

  pinnedItems.sort(compareUnifiedItems);
  completedItems.sort(compareUnifiedItems);

  return {
    nonTerminalCount: projectTaskView.nonTerminalCount + localActiveCount,
    unhandledFailedCount: projectTaskView.unhandledFailedCount + localUnhandledFailedCount,
    pinnedItems,
    recentCompletedItems: completedItems.slice(0, 10),
    clearableCompletedKeys: completedItems.map((item) => item.key),
    clearableGenerationTaskIDs,
    clearableLocalJobIDs,
  };
}
