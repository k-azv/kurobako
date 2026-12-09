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
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import { cn } from "@/lib/utils";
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
import type { TaskSummary } from "@/api/client";
import type {
  CanvasNodeProjectionMap,
  CanvasReadState,
} from "@/components/shared/workspaceContracts";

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
        className="task-trigger inline-flex h-[38px] cursor-pointer items-center gap-2 rounded-pill border-0 bg-glass-hud px-[13px] text-[11.5px] font-semibold text-ink-secondary shadow-hud-pill ring-1 ring-inset ring-rim-resting transition-[background-color,color] duration-150 ease-optical hover:bg-well hover:text-ink-primary"
        data-testid="task-list-trigger"
        type="button"
        aria-label="任务列表"
      >
        <ListTodo size={15} />
        <span className="max-[760px]:hidden">任务列表</span>
        {view.nonTerminalCount > 0 ? (
          <Chip
            size="xs"
            tabular
            variant="status"
            className="min-w-5 gap-[3px] bg-interactive-rest px-[5px] leading-none text-status-running ring-0"
            data-testid="task-summary-active"
            aria-label={`${view.nonTerminalCount} 个未结束任务`}
            title={`${view.nonTerminalCount} 个未结束任务`}
          >
            <LoaderCircle className="spin" size={12} />
            <span className="min-w-1.5 text-center tabular-nums">{view.nonTerminalCount}</span>
          </Chip>
        ) : null}
        {view.unhandledFailedCount > 0 ? (
          <Chip
            size="xs"
            tabular
            variant="danger"
            className="min-w-5 gap-[3px] px-[5px] leading-none ring-0"
            data-testid="task-summary-failed"
            aria-label={`${view.unhandledFailedCount} 个失败任务`}
            title={`${view.unhandledFailedCount} 个失败任务`}
          >
            <CircleAlert size={12} />
            <span className="min-w-1.5 text-center tabular-nums">{view.unhandledFailedCount}</span>
          </Chip>
        ) : null}
        {view.nonTerminalCount === 0 && view.unhandledFailedCount === 0 ? (
          <Chip
            size="xs"
            tabular
            variant="done"
            className="w-5 min-w-5 bg-interactive-rest px-0 leading-none"
            data-testid="task-summary-idle"
            aria-label="任务已就绪"
            title="任务已就绪"
          >
            <Check size={12} />
          </Chip>
        ) : null}
      </PopoverTrigger>
      <PopoverContent
        className="w-[min(356px,calc(100vw-36px))]! p-2.5!"
        data-testid="task-list-popover"
        align="end"
        sideOffset={10}
      >
        <header className="flex items-center justify-between gap-3 px-1 pt-0.5 pb-[9px]">
          <PopoverTitle className="m-0 text-[12.5px] font-semibold">任务列表</PopoverTitle>
          {canClearFinished ? (
            <Button
              className="h-6! px-2! text-[11px]! font-semibold text-ink-muted! hover:bg-interactive-rest! hover:text-ink-secondary!"
              data-testid="task-clear-all-finished"
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClearFinished}
            >
              清除已结束任务
            </Button>
          ) : null}
        </header>

        {taskListError ? (
          <p
            className="mx-0.5 mt-0 mb-2 flex items-start gap-1.5 rounded-sm bg-status-failed-soft px-[9px] py-2 text-[11px] leading-[1.45] text-status-failed"
            role="alert"
          >
            <CircleAlert className="mt-px flex-none" size={13} />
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

function taskStatusChipVariant(
  status: TaskSummary["status"],
): "danger" | "warning" | "done" | "status" {
  switch (status) {
    case "failed":
      return "danger";
    case "uncertain":
      return "warning";
    case "succeeded":
      return "done";
    default:
      return "status";
  }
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

  const statusVariant = taskStatusChipVariant(task.status);
  const activeStatus =
    task.status === "running" ||
    task.status === "queued" ||
    task.status === "local_queued" ||
    task.status === "submitting" ||
    task.status === "downloading_archiving";

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="block h-7 w-11 flex-none overflow-hidden rounded-xs ring-1 ring-inset ring-rim-resting"
          data-testid="task-node-thumbnail"
        >
          <NodeThumbnail
            className="grid size-full place-items-center overflow-hidden rounded-xs bg-interactive-rest text-ink-secondary [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
            kind={nodeKind}
            media={node?.media}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span
            className="truncate text-xs leading-[1.35] font-semibold text-ink-primary"
            data-testid="task-item-title"
            title={nodeName}
          >
            {nodeName}
          </span>
          <span className="flex min-w-0 items-center gap-[5px] font-mono text-[11px] leading-[1.35] font-semibold whitespace-nowrap text-ink-muted tabular-nums">
            <span className="truncate" data-testid="task-item-model" title={task.model_id}>
              {task.model_id}
            </span>
            <span className="flex-none opacity-65" aria-hidden="true">
              ·
            </span>
            <time className="flex-none" dateTime={submittedDateTime}>
              {submittedAt}
            </time>
          </span>
        </span>
        <Chip
          size="xs"
          tabular
          variant={statusVariant}
          className={cn(
            "flex-none px-1.5 font-sans leading-[1.35] ring-0",
            task.status === "succeeded" && "bg-interactive-subtle",
            statusVariant === "status" && "bg-interactive-subtle text-ink-secondary",
            activeStatus && "text-ink-primary",
          )}
        >
          {taskStatusLabel(task)}
        </Chip>
      </span>

      {nodeRemoved ? (
        <span
          className="self-start text-[11px] leading-[1.35] text-ink-muted"
          data-testid="task-item-removed"
        >
          节点已移除
        </span>
      ) : null}

      {showProgress ? (
        <span
          className="task-progress relative block h-0.5 w-full overflow-hidden rounded-pill bg-interactive-hover"
          role="progressbar"
          aria-label="任务进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          data-indeterminate={percent === undefined}
        >
          <span
            className="task-progress-fill block h-full w-0 rounded-pill bg-status-running transition-[width] duration-200 ease-optical"
            style={percent === undefined ? undefined : { width: `${percent}%` }}
          />
        </span>
      ) : null}

      {showUncertainError ? (
        <span
          className="block text-[11px] leading-[1.45] text-status-warning [overflow-wrap:anywhere]"
          title={task.error_message}
        >
          {task.error_message}
        </span>
      ) : null}
    </>
  );

  const mainClasses =
    "flex w-full flex-col gap-[7px] border-0 bg-transparent pt-2.5 pr-[30px] pb-[9px] pl-2.5 text-left text-inherit";

  return (
    <article
      className={cn(
        "relative overflow-hidden rounded-md bg-interactive-subtle shadow-rim-subtle transition-colors duration-150 ease-optical hover:bg-interactive-rest",
        task.status === "failed" && "bg-status-failed-soft/35 hover:bg-status-failed-soft/50",
      )}
      data-testid={`task-item-${task.id}`}
      data-node-id={task.node_id}
      data-task-status={task.status}
      onClick={nodeRemoved ? undefined : () => onFocusNode(task.node_id)}
    >
      {nodeRemoved ? (
        <div className={cn(mainClasses, "cursor-default")} data-testid="task-item-main">
          {body}
        </div>
      ) : (
        <button
          className={cn(
            mainClasses,
            "cursor-pointer [[data-focus-modality='keyboard']_&]:focus:rounded-md [[data-focus-modality='keyboard']_&]:focus:outline-2 [[data-focus-modality='keyboard']_&]:focus:-outline-offset-2 [[data-focus-modality='keyboard']_&]:focus:outline-focus-ring",
          )}
          data-testid="task-item-main"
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
        <div className="flex flex-wrap gap-[5px] px-2.5 pb-2.5">
          {actions.map((action) => (
            <Button
              key={action}
              className="h-6! gap-1! bg-interactive-hover! px-[9px]! text-[11px]! font-semibold text-ink-secondary! shadow-none! hover:bg-interactive-active! hover:text-ink-primary! disabled:cursor-wait disabled:opacity-55!"
              data-testid={`task-action-${action}-${taskID}`}
              type="button"
              variant="secondary"
              size="sm"
              disabled={pendingAction !== undefined}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, taskID);
              }}
            >
              {pendingAction === action ? <LoaderCircle className="spin" size={11} /> : null}
              {TASK_ACTION_LABELS[action]}
            </Button>
          ))}
        </div>
      ) : null}
      {terminal ? (
        <Button
          className="absolute! top-1.5 right-1.5 size-5! p-0! text-ink-muted! hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid={`task-dismiss-${taskID}`}
          type="button"
          variant="icon"
          size="sm"
          aria-label="清除任务记录"
          title="清除任务记录"
          onClick={(event) => {
            event.stopPropagation();
            onDismiss(taskID);
          }}
        >
          <XIcon size={12} />
        </Button>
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
        <div className="px-2.5 pb-2">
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
        <div className="px-2.5 pb-2">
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
    <div
      className="task-list-body flex max-h-[min(520px,calc(100vh-160px))] flex-col gap-1.5 overflow-y-auto pr-0.5 [scrollbar-width:thin]"
      style={{ scrollbarColor: "var(--interactive-strong) transparent" }}
    >
      {empty ? (
        <div
          className="grid justify-items-center rounded-md bg-interactive-subtle/70 px-4 pt-[26px] pb-6 text-center text-ink-muted"
          data-testid="task-list-empty"
        >
          <span className="grid size-[38px] place-items-center rounded-full border border-border-subtle bg-interactive-subtle text-ink-muted">
            <ListTodo size={20} />
          </span>
          <p className="mt-3 mb-0 text-xs font-semibold text-ink-secondary">暂无任务记录</p>
        </div>
      ) : (
        <>
          {view.pinnedTasks.length > 0 ? (
            <section className="flex flex-col gap-1.5" data-testid="task-list-pinned">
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
            <Collapsible defaultOpen className="mt-1 border-t border-border-subtle">
              <CollapsibleTrigger
                className="px-1! pt-[9px]! pb-[7px]! text-ink-muted! hover:text-ink-secondary!"
                data-testid="task-recent-toggle"
                type="button"
              >
                <span className="inline-flex items-center gap-[7px] text-[11px] font-semibold">
                  最近完成
                  <Chip
                    size="xs"
                    tabular
                    variant="status"
                    className="h-[17px] min-w-[18px] bg-interactive-rest px-1 text-ink-muted ring-0"
                  >
                    {view.recentCompletedTasks.length}
                  </Chip>
                </span>
                <ChevronDown
                  className="task-recent-chevron flex-none transition-transform duration-200 ease-optical"
                  size={13}
                />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <section className="flex flex-col gap-1.5 pt-0.5" data-testid="task-list-recent">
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
