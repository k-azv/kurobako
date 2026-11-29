import type { Change, TaskSummary } from "@/mygo";
import { deriveProjectTaskView, type ProjectTaskView, type TaskAction } from "@/lib/taskState";

export interface WorkspaceTaskSnapshot {
  readonly taskView: ProjectTaskView;
  readonly pendingTaskActions: Readonly<Record<string, TaskAction>>;
  readonly taskActionError: string;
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
  private taskActionError = "";
  // 每轮列表读取递增；仅最新轮次可提交，dispose 后旧响应因序号过期被丢弃
  private taskLoadSequence = 0;
  // 标记错误是否由列表读取取得；成功后仅此时清除错误，避免覆盖动作失败
  private taskLoadOwnsError = false;
  private snapshot: WorkspaceTaskSnapshot;

  constructor(dependencies: WorkspaceTaskCoordinatorDependencies) {
    this.dependencies = dependencies;
    this.refreshTaskView();
    this.snapshot = {
      taskView: this.taskView,
      pendingTaskActions: this.pendingTaskActions,
      taskActionError: this.taskActionError,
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
      this.tasks = latest;
      this.refreshTaskView();
      if (this.taskLoadOwnsError) {
        this.taskLoadOwnsError = false;
        this.taskActionError = "";
      }
      this.publish();
    } catch (cause) {
      if (sequence !== this.taskLoadSequence) return;
      this.taskLoadOwnsError = true;
      this.taskActionError = this.dependencies.formatError(cause);
      this.publish();
    }
  }

  refreshOnOpen(): void {
    this.taskLoadOwnsError = false;
    this.taskActionError = "";
    this.publish();
    void this.loadTasks();
  }

  handleResourceChange(change: Change): void {
    switch (change.resource) {
      case "task":
      case "node":
      case "project":
        void this.loadTasks();
        return;
      default:
        return;
    }
  }

  async runTaskAction(action: TaskAction, taskID: string): Promise<void> {
    if (this.taskActionInFlight.has(taskID)) return;
    this.taskActionInFlight.set(taskID, action);
    this.taskLoadOwnsError = false;
    this.updatePendingTaskActions();
    this.taskActionError = "";
    this.publish();
    try {
      const updated = await this.dependencies.executeTaskAction(action, taskID);
      this.tasks = this.tasks.some((task) => task.id === updated.id)
        ? this.tasks.map((task) => (task.id === updated.id ? updated : task))
        : [updated, ...this.tasks];
      this.refreshTaskView();
    } catch (cause) {
      this.taskActionError = this.dependencies.formatError(cause);
    } finally {
      this.taskActionInFlight.delete(taskID);
      this.updatePendingTaskActions();
      this.publish();
      void this.loadTasks();
    }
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
    for (const taskID of this.taskView.clearableTerminalIDs) {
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

  private publish(): void {
    const current = this.snapshot;
    if (
      current.taskView === this.taskView &&
      current.pendingTaskActions === this.pendingTaskActions &&
      current.taskActionError === this.taskActionError
    ) {
      return;
    }
    this.snapshot = {
      taskView: this.taskView,
      pendingTaskActions: this.pendingTaskActions,
      taskActionError: this.taskActionError,
    };
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}
