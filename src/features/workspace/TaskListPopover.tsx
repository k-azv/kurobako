import type { ReactElement } from "react";
import {
  Check,
  ChevronDown,
  CircleAlert,
  ListTodo,
  LoaderCircle,
  XIcon,
} from "@/components/ui/icons";
import { TaskActionErrorNotice, TaskFailureGuidance } from "@/components/tasks/TaskFeedback";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import {
  TASK_ACTION_LABELS,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskAllowedActions,
  taskProgressPercent,
  taskStatusLabel,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";
import type { CanvasNodeProjectionMap } from "@/features/canvas/canvasNodeProjection";
import type { CanvasReadState } from "@/features/canvas/canvasSyncCoordinator";

export interface TaskListPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskListError: string;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onClearFinished: () => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditDraft: (nodeID: string) => void;
  onOpenProviders: () => void;
}

export function TaskListPopover({
  open,
  onOpenChange,
  view,
  pendingTaskActions,
  taskActionErrors,
  taskListError,
  onAction,
  onDismissActionError,
  onDismiss,
  onClearFinished,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditDraft,
  onOpenProviders,
}: TaskListPopoverProps): ReactElement {
  const canClearFinished = view.clearableCompletedIDs.length > 0;
  const empty = view.pinnedTasks.length === 0 && view.recentCompletedTasks.length === 0;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        className="task-trigger"
        data-testid="task-list-trigger"
        type="button"
        aria-label="任务列表"
      >
        <ListTodo size={15} />
        <span>任务列表</span>
        {view.nonTerminalCount > 0 ? (
          <span
            className="task-summary task-summary--active"
            data-testid="task-summary-active"
            aria-label={`${view.nonTerminalCount} 个未结束任务`}
            title={`${view.nonTerminalCount} 个未结束任务`}
          >
            <LoaderCircle className="spin" size={12} />
            <span className="task-summary-count">{view.nonTerminalCount}</span>
          </span>
        ) : null}
        {view.unhandledFailedCount > 0 ? (
          <span
            className="task-summary task-summary--failed"
            data-testid="task-summary-failed"
            aria-label={`${view.unhandledFailedCount} 个失败任务`}
            title={`${view.unhandledFailedCount} 个失败任务`}
          >
            <CircleAlert size={12} />
            <span className="task-summary-count">{view.unhandledFailedCount}</span>
          </span>
        ) : null}
        {view.nonTerminalCount === 0 && view.unhandledFailedCount === 0 ? (
          <span
            className="task-summary task-summary--idle"
            data-testid="task-summary-idle"
            aria-label="任务已就绪"
            title="任务已就绪"
          >
            <Check size={12} />
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent
        className="task-list-popover"
        data-testid="task-list-popover"
        align="end"
        sideOffset={10}
      >
        <header className="task-list-header">
          <PopoverTitle>任务列表</PopoverTitle>
          {canClearFinished ? (
            <button
              className="task-clear-all"
              data-testid="task-clear-all-finished"
              type="button"
              onClick={onClearFinished}
            >
              清除已结束任务
            </button>
          ) : null}
        </header>

        {taskListError ? (
          <p className="task-list-error" role="alert">
            <CircleAlert size={13} />
            <span>{taskListError}</span>
          </p>
        ) : null}

        {renderTaskListBody({
          empty,
          view,
          pendingTaskActions,
          taskActionErrors,
          onAction,
          onDismissActionError,
          onDismiss,
          onFocusNode,
          nodeProjection,
          canvasReadState,
          onEditDraft,
          onOpenProviders,
        })}
      </PopoverContent>
    </Popover>
  );
}

interface TaskItemProps {
  task: TaskSummary;
  pendingAction: TaskAction | undefined;
  taskActionError: TaskActionFailure | undefined;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditDraft: (nodeID: string) => void;
  onOpenProviders: () => void;
}

function TaskItem({
  task,
  pendingAction,
  taskActionError,
  onAction,
  onDismissActionError,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditDraft,
  onOpenProviders,
}: TaskItemProps) {
  const actions = taskAllowedActions(task);
  const percent = taskProgressPercent(task);
  const showProgress = isActiveTaskStatus(task.status);
  const showUncertainError = task.status === "uncertain" && Boolean(task.error_message);
  const terminal = isTerminalTaskStatus(task.status);
  const node = nodeProjection.get(task.node_id);
  const nodeRemoved = canvasReadState === "ready" && !node;
  const nodeName = node?.name.trim() || nodeKindTaskTitle(task.node_kind);
  const nodeKind = node?.kind ?? task.node_kind;
  const submittedAt = formatTaskSubmittedAt(task.created_at);
  const submittedDateTime = taskSubmittedDateTime(task.created_at);

  const body = (
    <>
      <span className="task-item-heading">
        <NodeThumbnail className="task-node-thumbnail" kind={nodeKind} media={node?.media} />
        <span className="task-item-identity">
          <span className="task-item-title" title={nodeName}>
            {nodeName}
          </span>
          <span className="task-item-meta">
            <span className="task-item-model" title={task.model_id}>
              {task.model_id}
            </span>
            <span className="task-item-meta-separator" aria-hidden="true">
              ·
            </span>
            <time className="task-item-time" dateTime={submittedDateTime}>
              {submittedAt}
            </time>
          </span>
        </span>
        <span className="task-item-status">{taskStatusLabel(task)}</span>
      </span>

      {nodeRemoved ? <span className="task-item-removed">节点已移除</span> : null}

      {showProgress ? (
        <span
          className="task-progress"
          role="progressbar"
          aria-label="任务进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          data-indeterminate={percent === undefined}
        >
          <span
            className="task-progress-fill"
            style={percent === undefined ? undefined : { width: `${percent}%` }}
          />
        </span>
      ) : null}

      {showUncertainError ? (
        <span className="task-item-error" title={task.error_message}>
          {task.error_message}
        </span>
      ) : null}
    </>
  );

  return (
    <article
      className="task-item"
      data-testid={`task-item-${task.id}`}
      data-node-id={task.node_id}
      data-task-status={task.status}
      onClick={nodeRemoved ? undefined : () => onFocusNode(task.node_id)}
    >
      {nodeRemoved ? (
        <div className="task-item-main task-item-main--removed">{body}</div>
      ) : (
        <button
          className="task-item-main"
          type="button"
          aria-label={`定位到${nodeName}，${taskStatusLabel(task)}，${task.model_id}，提交于${submittedAt}`}
          onClick={(event) => {
            event.stopPropagation();
            onFocusNode(task.node_id);
          }}
        >
          {body}
        </button>
      )}

      <TaskItemFeedback
        task={task}
        pendingAction={pendingAction}
        taskActionError={taskActionError}
        onAction={onAction}
        onDismissActionError={onDismissActionError}
        onEditDraft={nodeRemoved ? undefined : onEditDraft}
        onOpenProviders={onOpenProviders}
      />

      <TaskItemControls
        taskID={task.id}
        actions={actions}
        pendingAction={pendingAction}
        terminal={terminal}
        onAction={onAction}
        onDismiss={onDismiss}
      />
    </article>
  );
}

interface TaskItemControlsProps {
  taskID: string;
  actions: TaskAction[];
  pendingAction: TaskAction | undefined;
  terminal: boolean;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismiss: (taskID: string) => void;
}

function TaskItemControls({
  taskID,
  actions,
  pendingAction,
  terminal,
  onAction,
  onDismiss,
}: TaskItemControlsProps): React.JSX.Element {
  return (
    <>
      {actions.length > 0 ? (
        <div className="task-item-actions">
          {actions.map((action) => (
            <button
              key={action}
              className="task-action"
              data-testid={`task-action-${action}-${taskID}`}
              type="button"
              disabled={pendingAction !== undefined}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, taskID);
              }}
            >
              {pendingAction === action ? <LoaderCircle className="spin" size={11} /> : null}
              {TASK_ACTION_LABELS[action]}
            </button>
          ))}
        </div>
      ) : null}
      {terminal ? (
        <button
          className="task-item-dismiss"
          data-testid={`task-dismiss-${taskID}`}
          type="button"
          aria-label="清除任务记录"
          title="清除任务记录"
          onClick={(event) => {
            event.stopPropagation();
            onDismiss(taskID);
          }}
        >
          <XIcon size={12} />
        </button>
      ) : null}
    </>
  );
}

interface TaskItemFeedbackProps {
  task: TaskSummary;
  pendingAction: TaskAction | undefined;
  taskActionError: TaskActionFailure | undefined;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onEditDraft: ((nodeID: string) => void) | undefined;
  onOpenProviders: () => void;
}

function TaskItemFeedback({
  task,
  pendingAction,
  taskActionError,
  onAction,
  onDismissActionError,
  onEditDraft,
  onOpenProviders,
}: TaskItemFeedbackProps): React.JSX.Element | null {
  if (!taskActionError && task.status !== "failed") return null;
  return (
    <>
      {taskActionError ? (
        <div className="task-item-feedback">
          <TaskActionErrorNotice
            compact
            task={task}
            failure={taskActionError}
            pendingAction={pendingAction}
            onRetry={onAction}
            onDismiss={onDismissActionError}
          />
        </div>
      ) : null}
      {task.status === "failed" ? (
        <div className="task-item-feedback">
          <TaskFailureGuidance
            compact
            task={task}
            onEditDraft={onEditDraft}
            onOpenProviders={onOpenProviders}
          />
        </div>
      ) : null}
    </>
  );
}

/** Formats task creation Unix milliseconds with a same-day or cross-day local pattern. */
export function formatTaskSubmittedAt(createdAt: number, now = Date.now()): string {
  const submitted = new Date(createdAt);
  if (Number.isNaN(submitted.getTime())) return "";
  const current = new Date(now);
  const time = `${String(submitted.getHours()).padStart(2, "0")}:${String(
    submitted.getMinutes(),
  ).padStart(2, "0")}`;
  if (
    submitted.getFullYear() === current.getFullYear() &&
    submitted.getMonth() === current.getMonth() &&
    submitted.getDate() === current.getDate()
  ) {
    return time;
  }
  return `${String(submitted.getMonth() + 1).padStart(2, "0")}-${String(
    submitted.getDate(),
  ).padStart(2, "0")} ${time}`;
}

function taskSubmittedDateTime(createdAt: number): string | undefined {
  const submitted = new Date(createdAt);
  return Number.isNaN(submitted.getTime()) ? undefined : submitted.toISOString();
}

interface RenderTaskListBodyProps {
  empty: boolean;
  view: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditDraft: (nodeID: string) => void;
  onOpenProviders: () => void;
}

function renderTaskListBody({
  empty,
  view,
  pendingTaskActions,
  taskActionErrors,
  onAction,
  onDismissActionError,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditDraft,
  onOpenProviders,
}: RenderTaskListBodyProps) {
  return (
    <div className="task-list-body">
      {empty ? (
        <div className="task-list-empty" data-testid="task-list-empty">
          <span className="task-empty-icon">
            <ListTodo size={20} />
          </span>
          <p>暂无任务记录</p>
        </div>
      ) : (
        <>
          {view.pinnedTasks.length > 0 ? (
            <section className="task-list-section" data-testid="task-list-pinned">
              {view.pinnedTasks.map((task) => (
                <TaskItem
                  key={task.id}
                  task={task}
                  pendingAction={pendingTaskActions[task.id]}
                  taskActionError={taskActionErrors[task.id]}
                  onAction={onAction}
                  onDismissActionError={onDismissActionError}
                  onDismiss={onDismiss}
                  onFocusNode={onFocusNode}
                  nodeProjection={nodeProjection}
                  canvasReadState={canvasReadState}
                  onEditDraft={onEditDraft}
                  onOpenProviders={onOpenProviders}
                />
              ))}
            </section>
          ) : null}

          {view.recentCompletedTasks.length > 0 ? (
            <Collapsible defaultOpen className="task-recent">
              <CollapsibleTrigger
                className="task-recent-toggle"
                data-testid="task-recent-toggle"
                type="button"
              >
                <span className="task-recent-label">
                  最近完成
                  <span className="task-recent-count">{view.recentCompletedTasks.length}</span>
                </span>
                <ChevronDown className="task-recent-chevron" size={13} />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <section
                  className="task-list-section task-list-section--recent"
                  data-testid="task-list-recent"
                >
                  {view.recentCompletedTasks.map((task) => (
                    <TaskItem
                      key={task.id}
                      task={task}
                      pendingAction={pendingTaskActions[task.id]}
                      taskActionError={taskActionErrors[task.id]}
                      onAction={onAction}
                      onDismissActionError={onDismissActionError}
                      onDismiss={onDismiss}
                      onFocusNode={onFocusNode}
                      nodeProjection={nodeProjection}
                      canvasReadState={canvasReadState}
                      onEditDraft={onEditDraft}
                      onOpenProviders={onOpenProviders}
                    />
                  ))}
                </section>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </>
      )}
    </div>
  );
}
