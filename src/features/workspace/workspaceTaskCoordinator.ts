import type { Change, TaskSummary } from "@/mygo";
import {
  deriveProjectTaskView,
  taskAllowedActions,
  TASK_ACTION_LABELS,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";

export interface WorkspaceTaskSnapshot {
  readonly taskView: ProjectTaskView;
  readonly pendingTaskActions: Readonly<Record<string, TaskAction>>;
  readonly taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  readonly taskListError: string;
}

export interface WorkspaceTaskActionResult {
  task?: TaskSummary;
  error?: string;
}

export interface WorkspaceTaskCoordinatorDependencies {
  projectID: string;
  listTasks: (projectID: string) => Promise<TaskSummary[]>;
  executeTaskAction: (action: TaskAction, taskID: string) => Promise<TaskSummary>;
  formatError: (cause: unknown) => string;
}

export class WorkspaceTaskCoordinator {
  private readonly dependencies: WorkspaceTaskCoordinatorDependencies;
  private readonly listeners = new Set<() => void>();
  private readonly taskActionInFlight = new Map<string, TaskAction>();
  private tasks: TaskSummary[] = [];
  private dismissedTaskIDs = new Set<string>();
  // 构造器经 refreshTaskView 初始化，后续每次任务或驳回集合变化都经同一入口刷新
  private taskView!: ProjectTaskView;
  private pendingTaskActions: Record<string, TaskAction> = {};
  // 动作错误按任务独立保留；列表读取只更新 taskListError，不能覆盖或清除这些错误
  private taskActionErrors: Record<string, TaskActionFailure> = {};
  private taskListError = "";
  // 每轮列表读取递增；仅最新轮次可提交，dispose 后旧响应因序号过期被丢弃
  private taskLoadSequence = 0;
  private snapshot: WorkspaceTaskSnapshot;

  constructor(dependencies: WorkspaceTaskCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.refreshTaskView();
    this.snapshot = {
      taskView: this.taskView,
      pendingTaskActions: this.pendingTaskActions,
      taskActionErrors: this.taskActionErrors,
      taskListError: this.taskListError,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkspaceTaskSnapshot => this.snapshot;

  async loadTasks(): Promise<void> {
    // 请求前递增序号；响应仅在仍为最新轮次时生效，成功时只清除列表读取自身取得的错误
    const sequence = ++this.taskLoadSequence;
    try {
      const latest = await this.dependencies.listTasks(this.dependencies.projectID);
      if (sequence !== this.taskLoadSequence) return;
      const tasksChanged = !sameTaskList(this.tasks, latest);
      const errorChanged = this.taskListError !== "";
      if (!tasksChanged && !errorChanged) return;
      this.tasks = latest;
      if (tasksChanged) {
        this.refreshTaskView();
      }
      this.taskListError = "";
      this.publish();
    } catch (cause) {
      if (sequence !== this.taskLoadSequence) return;
      this.taskListError = this.dependencies.formatError(cause);
      this.publish();
    }
  }

  refreshOnOpen(): void {
    void this.loadTasks();
  }

  handleResourceChange(change: Change): void {
    switch (change.resource) {
      case "task":
      case "node":
        void this.loadTasks();
        return;
      case "project":
        // 视口保存等非任务相关项目变更不重拉任务列表
        if (change.kind === "viewport-updated") return;
        void this.loadTasks();
        return;
      default:
        return;
    }
  }

  async runTaskAction(action: TaskAction, taskID: string): Promise<WorkspaceTaskActionResult> {
    if (this.taskActionInFlight.has(taskID)) return {};
    const task = this.tasks.find((value) => value.id === taskID);
    // 重试可能发生在后台状态推进之后，先按最新任务阶段复核动作仍可用
    if (task && !taskAllowedActions(task).includes(action)) {
      const message = `任务状态已更新，暂时无法${TASK_ACTION_LABELS[action]}`;
      this.updateTaskActionError(taskID, { action, message });
      this.publish();
      return { error: message };
    }

    this.taskActionInFlight.set(taskID, action);
    this.updateTaskActionError(taskID, undefined);
    this.updatePendingTaskActions();
    this.publish();
    try {
      const updated = await this.dependencies.executeTaskAction(action, taskID);
      this.tasks = this.tasks.some((task) => task.id === updated.id)
        ? this.tasks.map((task) => (task.id === updated.id ? updated : task))
        : [updated, ...this.tasks];
      this.refreshTaskView();
      return { task: updated };
    } catch (cause) {
      const message = this.dependencies.formatError(cause);
      this.updateTaskActionError(taskID, { action, message });
      return { error: message };
    } finally {
      this.taskActionInFlight.delete(taskID);
      this.updatePendingTaskActions();
      this.publish();
      void this.loadTasks();
    }
  }

  clearTaskActionError(taskID: string): void {
    if (!(taskID in this.taskActionErrors)) return;
    this.updateTaskActionError(taskID, undefined);
    this.publish();
  }

  dismissTask(taskID: string): void {
    if (this.dismissedTaskIDs.has(taskID)) return;
    const next = new Set(this.dismissedTaskIDs);
    next.add(taskID);
    this.dismissedTaskIDs = next;
    this.refreshTaskView();
    this.publish();
  }

  clearFinishedTasks(): void {
    const next = new Set(this.dismissedTaskIDs);
    let changed = false;
    for (const taskID of this.taskView.clearableCompletedIDs) {
      if (next.has(taskID)) continue;
      next.add(taskID);
      changed = true;
    }
    if (!changed) return;
    this.dismissedTaskIDs = next;
    this.refreshTaskView();
    this.publish();
  }

  // 推进序号使在途列表读取失效；StrictMode 重挂载后的新读取会取得新序号
  dispose(): void {
    this.taskLoadSequence += 1;
  }

  private refreshTaskView(): void {
    this.taskView = deriveProjectTaskView(this.tasks, this.dismissedTaskIDs);
  }

  private updatePendingTaskActions(): void {
    this.pendingTaskActions = Object.fromEntries(this.taskActionInFlight.entries());
  }

  private updateTaskActionError(taskID: string, failure: TaskActionFailure | undefined): void {
    const next = { ...this.taskActionErrors };
    if (failure) next[taskID] = failure;
    else delete next[taskID];
    this.taskActionErrors = next;
  }

  private publish(): void {
    const current = this.snapshot;
    if (
      current.taskView === this.taskView &&
      current.pendingTaskActions === this.pendingTaskActions &&
      current.taskActionErrors === this.taskActionErrors &&
      current.taskListError === this.taskListError
    ) {
      return;
    }
    this.snapshot = {
      taskView: this.taskView,
      pendingTaskActions: this.pendingTaskActions,
      taskActionErrors: this.taskActionErrors,
      taskListError: this.taskListError,
    };
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

function sameTaskList(left: readonly TaskSummary[], right: readonly TaskSummary[]): boolean {
  if (left.length !== right.length) return false;
  const byID = new Map(left.map((task) => [task.id, task]));
  for (const second of right) {
    const first = byID.get(second.id);
    if (
      !first ||
      first.node_id !== second.node_id ||
      first.node_kind !== second.node_kind ||
      first.provider_id !== second.provider_id ||
      first.model_id !== second.model_id ||
      first.status !== second.status ||
      first.remote_task_id !== second.remote_task_id ||
      first.supports_cancel !== second.supports_cancel ||
      first.progress !== second.progress ||
      first.error_message !== second.error_message ||
      first.output_asset_id !== second.output_asset_id ||
      first.created_at !== second.created_at ||
      first.updated_at !== second.updated_at ||
      first.finished_at !== second.finished_at
    ) {
      return false;
    }
  }
  return true;
}
