import { Generation, type TaskStatus, type TaskSummary } from "@/mygo";

export const NON_TERMINAL_TASK_STATUSES = [
  "local_queued",
  "submitting",
  "queued",
  "running",
  "downloading_archiving",
  "uncertain",
] as const satisfies readonly TaskStatus[];

export const ACTIVE_TASK_STATUSES = [
  "local_queued",
  "submitting",
  "queued",
  "running",
  "downloading_archiving",
] as const satisfies readonly TaskStatus[];

export const TERMINAL_TASK_STATUSES = [
  "succeeded",
  "failed",
  "cancelled",
  "abandoned",
] as const satisfies readonly TaskStatus[];

export type NonTerminalTaskStatus = (typeof NON_TERMINAL_TASK_STATUSES)[number];
export type ActiveTaskStatus = (typeof ACTIVE_TASK_STATUSES)[number];
export type TerminalTaskStatus = (typeof TERMINAL_TASK_STATUSES)[number];

export type TaskAction = "withdraw" | "cancel" | "refresh" | "abandon";

export const TASK_ACTION_LABELS: Record<TaskAction, string> = {
  withdraw: "撤回",
  cancel: "取消",
  refresh: "重新查询",
  abandon: "放弃跟踪",
};

export interface TaskActionFailure {
  action: TaskAction;
  message: string;
}

export type TaskFailureGuidanceKind = "input" | "credential" | "connection" | "unknown";
export type TaskFailureRecoveryAction = "edit-draft" | "resubmit" | "providers";

export interface TaskFailureGuidance {
  kind: TaskFailureGuidanceKind;
  message: string;
  actions: TaskFailureRecoveryAction[];
}

export interface ProjectTaskView {
  latestTaskByNode: Map<string, TaskSummary>;
  activeTaskByNode: Map<string, TaskSummary>;
  lockedNodeIDs: Set<string>;
  nodeDisplayTaskByNode: Map<string, TaskSummary>;
  nonTerminalCount: number;
  unhandledFailedCount: number;
  pinnedTasks: TaskSummary[];
  recentCompletedTasks: TaskSummary[];
  clearableTerminalIDs: string[];
}

export interface ConfigurationTaskActionFeedback {
  task?: TaskSummary;
  pendingAction?: TaskAction;
  error?: TaskActionFailure;
}

export interface NodeTaskOverlayState {
  tone: "active" | "uncertain" | "failed";
  badgeLabel: string;
  showProgress: boolean;
  progress: number | undefined;
}

export function isNonTerminalTaskStatus(status: TaskStatus): status is NonTerminalTaskStatus {
  return (NON_TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function isActiveTaskStatus(status: TaskStatus): status is ActiveTaskStatus {
  return (ACTIVE_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function isTerminalTaskStatus(status: TaskStatus): status is TerminalTaskStatus {
  return (TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function taskProgressPercent(task: Pick<TaskSummary, "progress">): number | undefined {
  if (!Number.isFinite(task.progress) || task.progress <= 0) {
    return undefined;
  }
  const percent = task.progress <= 1 ? Math.round(task.progress * 100) : Math.round(task.progress);
  return Math.min(100, percent);
}

export function taskStatusLabel(task: Pick<TaskSummary, "status" | "progress">): string {
  switch (task.status) {
    case "local_queued":
      return "本地排队中";
    case "submitting":
      return "提交中";
    case "queued":
      return "远端排队中";
    case "running": {
      const percent = taskProgressPercent(task);
      return percent !== undefined && percent >= 1 && percent < 100
        ? `生成中 · ${percent}%`
        : "生成中";
    }
    case "downloading_archiving":
      return "归档中";
    case "uncertain":
      return "待确认";
    case "succeeded":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "abandoned":
      return "已放弃";
  }
}

export function taskNodeBadgeLabel(task: Pick<TaskSummary, "status" | "progress">): string {
  switch (task.status) {
    case "local_queued":
    case "queued":
      return "排队中";
    case "submitting":
      return "提交中";
    case "running": {
      const percent = taskProgressPercent(task);
      return percent !== undefined && percent > 0 ? `${percent}%` : "生成中";
    }
    case "downloading_archiving":
      return "归档中";
    case "uncertain":
      return "待确认";
    case "failed":
      return "失败";
    case "succeeded":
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
    case "local_queued":
    case "submitting":
    case "queued":
    case "running":
    case "downloading_archiving":
      return {
        tone: "active",
        badgeLabel: taskNodeBadgeLabel(task),
        showProgress: true,
        progress: taskProgressPercent(task),
      };
    case "uncertain":
      return {
        tone: "uncertain",
        badgeLabel: "待确认",
        showProgress: false,
        progress: undefined,
      };
    case "failed":
      return {
        tone: "failed",
        badgeLabel: "失败",
        showProgress: false,
        progress: undefined,
      };
    case "succeeded":
    case "cancelled":
    case "abandoned":
      return null;
  }
}

const credentialFailurePattern =
  /(api[\s_-]?key|access[\s_-]?token|credential|unauthorized|forbidden|authentication|invalid api key|\b401\b|\b403\b|密钥|凭据|认证|鉴权|未授权|令牌)/i;
const inputFailurePattern =
  /(prompt|input|reference|media|image|video|audio|quota|limit|invalid|unsupported|not supported|missing|参数|提示词|输入|参考|素材|图片|视频|音频|配额|上限|缺少|不支持|无效|不兼容|超过|格式)/i;
const connectionFailurePattern =
  /(timeout|timed out|network|connection|connect|offline|unavailable|service|server|temporar|http\s*5\d\d|超时|网络|连接|离线|不可用|服务|服务器|临时)/i;

export function taskFailureGuidance(
  task: Pick<TaskSummary, "status" | "error_message"> | null | undefined,
): TaskFailureGuidance | null {
  if (task?.status !== "failed") {
    return null;
  }
  const message = task.error_message.trim();
  if (credentialFailurePattern.test(message)) {
    return {
      kind: "credential",
      message: "检查服务商的 API Key 与连接信息后重新提交",
      actions: ["providers", "resubmit"],
    };
  }
  if (inputFailurePattern.test(message)) {
    return {
      kind: "input",
      message: "检查提示词、输入模式与参考素材配额后重新提交",
      actions: ["edit-draft", "resubmit"],
    };
  }
  if (connectionFailurePattern.test(message)) {
    return {
      kind: "connection",
      message: "检查服务商连接或稍后重新提交",
      actions: ["resubmit"],
    };
  }
  return {
    kind: "unknown",
    message: "检查当前草稿后重新提交",
    actions: ["edit-draft", "resubmit"],
  };
}

export function nodeKindTaskTitle(nodeKind: string): string {
  switch (nodeKind) {
    case "text":
      return "文本节点";
    case "image":
      return "图片节点";
    case "video":
      return "视频节点";
    case "audio":
      return "音频节点";
    default:
      return "节点";
  }
}

export function taskAllowedActions(task: TaskSummary): TaskAction[] {
  switch (task.status) {
    case "local_queued":
      return ["withdraw"];
    case "submitting":
      return [];
    case "queued":
      if (task.supports_cancel) {
        return ["cancel"];
      }
      return task.remote_task_id ? ["refresh", "abandon"] : ["abandon"];
    case "running":
      return task.remote_task_id ? ["refresh", "abandon"] : ["abandon"];
    case "downloading_archiving":
      return task.remote_task_id ? ["refresh", "abandon"] : [];
    case "uncertain":
      return task.remote_task_id ? ["refresh", "abandon"] : ["abandon"];
    case "succeeded":
    case "failed":
    case "cancelled":
    case "abandoned":
      return [];
  }
}

export function canRetryTaskAction(
  task: TaskSummary | undefined,
  failure: TaskActionFailure | undefined,
): boolean {
  return Boolean(task && failure && taskAllowedActions(task).includes(failure.action));
}

export function configurationTaskActionFeedback(
  nodeID: string | null,
  view: ProjectTaskView,
  pendingTaskActions: Readonly<Record<string, TaskAction>>,
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>,
): ConfigurationTaskActionFeedback {
  if (!nodeID) return {};
  const task = view.latestTaskByNode.get(nodeID);
  if (!task) return {};
  return {
    task,
    pendingAction: pendingTaskActions[task.id],
    error: taskActionErrors[task.id],
  };
}

export function executeTaskAction(action: TaskAction, taskID: string): Promise<TaskSummary> {
  switch (action) {
    case "withdraw":
      return Generation.withdrawTask(taskID);
    case "cancel":
      return Generation.cancelTask(taskID);
    case "refresh":
      return Generation.refreshTask(taskID);
    case "abandon":
      return Generation.abandonTask(taskID);
  }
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
  const latestTaskByNode = new Map<string, TaskSummary>();
  const activeTaskByNode = new Map<string, TaskSummary>();

  for (const task of orderedTasks) {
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
  const recentCompletedTasks = orderedTasks
    .filter(
      (task) =>
        (task.status === "succeeded" ||
          task.status === "cancelled" ||
          task.status === "abandoned") &&
        !dismissedTaskIDs.has(task.id),
    )
    .slice(0, 10);
  const clearableTerminalIDs = orderedTasks
    .filter((task) => isTerminalTaskStatus(task.status))
    .map((task) => task.id);
  const lockedNodeIDs = new Set(activeTaskByNode.keys());
  const nodeDisplayTaskByNode = new Map<string, TaskSummary>();

  for (const [nodeID, task] of latestTaskByNode) {
    const activeTask = activeTaskByNode.get(nodeID);
    if (activeTask) {
      nodeDisplayTaskByNode.set(nodeID, activeTask);
      continue;
    }
    if (task.status === "failed") {
      nodeDisplayTaskByNode.set(nodeID, task);
    }
  }

  return {
    latestTaskByNode,
    activeTaskByNode,
    lockedNodeIDs,
    nodeDisplayTaskByNode,
    nonTerminalCount,
    unhandledFailedCount,
    pinnedTasks,
    recentCompletedTasks,
    clearableTerminalIDs,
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
