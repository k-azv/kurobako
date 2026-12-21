import type { ReactElement } from "react";
import {
  Check,
  ChevronDown,
  CircleAlert,
  ListTodo,
  LoaderCircle,
  XIcon,
} from "@/components/ui/icons";
import {
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  TaskFailureGuidance,
} from "@/components/tasks/TaskFeedback";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import { formatDateTime, formatTime } from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  TASK_ACTION_LABELS,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskProgressPercent,
  taskStatusLabel,
  useTaskErrorMessage,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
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
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  taskListError: string;
  isRetryingTaskList?: boolean;
  onRetryTaskList?: () => void;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismissTaskActionNotice: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onClearFinished: () => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditConfig: (nodeID: string) => void;
  onOpenProviders: () => void;
}

export function TaskListPopover({
  open,
  onOpenChange,
  view,
  pendingTaskActions,
  taskActionErrors,
  taskActionNotices,
  taskListError,
  isRetryingTaskList = false,
  onRetryTaskList,
  onAction,
  onDismissActionError,
  onDismissTaskActionNotice,
  onDismiss,
  onClearFinished,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: TaskListPopoverProps): ReactElement {
  const { messages, locale } = useLocale();
  const canClearFinished = view.clearableCompletedIDs.length > 0;
  const empty = view.pinnedTasks.length === 0 && view.recentCompletedTasks.length === 0;
  const triggerSummaryParts = [messages.tasksListTitle()];
  if (view.nonTerminalCount > 0) {
    triggerSummaryParts.push(messages.tasksActiveCountAriaLabel(view.nonTerminalCount));
  }
  if (view.unhandledFailedCount > 0) {
    triggerSummaryParts.push(messages.tasksFailedCountAriaLabel(view.unhandledFailedCount));
  }
  if (view.nonTerminalCount === 0 && view.unhandledFailedCount === 0) {
    triggerSummaryParts.push(messages.tasksIdleStatus());
  }
  const triggerAriaLabel = triggerSummaryParts.join(locale === "zh-Hans" ? "，" : ", ");

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        className={cn(
          "task-trigger ui-surface-hud inline-flex h-[38px] max-w-[min(240px,44vw)] flex-none cursor-pointer items-center gap-2 rounded-pill border-0 px-[13px] text-[12px] font-semibold whitespace-nowrap transition-[background-color,color,transform] duration-150 ease-optical hover:bg-well hover:text-ink-primary active:scale-[0.98]",
          open ? "bg-well text-ink-primary" : "bg-glass-hud text-ink-secondary",
        )}
        data-testid="task-list-trigger"
        type="button"
        aria-label={triggerAriaLabel}
      >
        <ListTodo className="flex-none" size={15} />
        <span className="min-w-0 truncate max-[760px]:hidden">{messages.tasksListTitle()}</span>
        {view.nonTerminalCount > 0 ? (
          <span
            className="inline-flex flex-none items-center gap-1 font-mono text-[11px] leading-none font-semibold text-status-running tabular-nums"
            data-testid="task-summary-active"
            aria-label={messages.tasksActiveCountAriaLabel(view.nonTerminalCount)}
          >
            <LoaderCircle className="spin" size={13} />
            <span className="text-center tabular-nums">{view.nonTerminalCount}</span>
          </span>
        ) : null}
        {view.unhandledFailedCount > 0 ? (
          <span
            className="inline-flex flex-none items-center gap-1 font-mono text-[11px] leading-none font-semibold text-status-failed tabular-nums"
            data-testid="task-summary-failed"
            aria-label={messages.tasksFailedCountAriaLabel(view.unhandledFailedCount)}
          >
            <CircleAlert size={13} />
            <span className="text-center tabular-nums">{view.unhandledFailedCount}</span>
          </span>
        ) : null}
        {view.nonTerminalCount === 0 && view.unhandledFailedCount === 0 ? (
          <span
            className="inline-flex flex-none items-center text-status-done"
            data-testid="task-summary-idle"
            aria-label={messages.tasksIdleStatus()}
          >
            <Check size={13} />
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent
        className="w-[min(356px,calc(100vw-36px))]! bg-elevated! p-2.5!"
        data-testid="task-list-popover"
        align="end"
        sideOffset={10}
      >
        <header className="flex items-center justify-between gap-3 px-1 pt-0.5 pb-[9px]">
          <PopoverTitle
            className="m-0 truncate text-[12.5px] font-semibold"
            title={messages.tasksListTitle()}
          >
            {messages.tasksListTitle()}
          </PopoverTitle>
          {canClearFinished ? (
            <Button
              className="h-6! flex-none px-2! text-[11px]! font-semibold whitespace-nowrap text-ink-muted! hover:bg-interactive-rest! hover:text-ink-secondary!"
              data-testid="task-clear-all-finished"
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClearFinished}
            >
              {messages.tasksClearFinished()}
            </Button>
          ) : null}
        </header>

        {taskListError && !empty ? (
          <div
            className="mx-0.5 mt-0 mb-2 flex items-center justify-between gap-2 rounded-sm bg-status-failed-soft px-[9px] py-2 text-[11px] leading-[1.45] text-status-failed"
            data-testid="task-list-error-banner"
            role="alert"
          >
            <span className="flex min-w-0 flex-1 items-start gap-1.5">
              <CircleAlert className="mt-px flex-none" size={13} aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{taskListError}</span>
            </span>
            <Button
              className="flex-none"
              data-testid="task-list-banner-retry-button"
              variant="secondary"
              size="xs"
              type="button"
              disabled={isRetryingTaskList || !onRetryTaskList}
              aria-busy={isRetryingTaskList || undefined}
              onClick={() => onRetryTaskList?.()}
            >
              {isRetryingTaskList ? (
                <LoaderCircle className="spin" size={12} aria-hidden="true" />
              ) : null}
              {messages.sharedActionRetry()}
            </Button>
          </div>
        ) : null}

        {empty && taskListError ? (
          <div
            className="grid justify-items-center gap-2.5 rounded-md bg-status-failed-soft/60 px-4 py-5 text-center ring-1 ring-inset ring-status-failed-border"
            data-testid="task-list-error-state"
            role="alert"
          >
            <span className="grid size-[36px] place-items-center rounded-full bg-status-failed-soft text-status-failed">
              <CircleAlert size={18} />
            </span>
            <p className="m-0 text-xs leading-[1.5] text-status-failed [overflow-wrap:anywhere]">
              {taskListError}
            </p>
            <Button
              data-testid="task-list-retry-button"
              variant="secondary"
              size="xs"
              type="button"
              disabled={isRetryingTaskList || !onRetryTaskList}
              aria-busy={isRetryingTaskList || undefined}
              onClick={() => onRetryTaskList?.()}
            >
              {isRetryingTaskList ? (
                <LoaderCircle className="spin" size={12} aria-hidden="true" />
              ) : null}
              {messages.sharedActionRetry()}
            </Button>
          </div>
        ) : (
          renderTaskListBody({
            empty,
            view,
            pendingTaskActions,
            taskActionErrors,
            taskActionNotices,
            onAction,
            onDismissActionError,
            onDismissTaskActionNotice,
            onDismiss,
            onFocusNode,
            nodeProjection,
            canvasReadState,
            onEditConfig,
            onOpenProviders,
          })
        )}
      </PopoverContent>
    </Popover>
  );
}

interface TaskItemProps {
  task: TaskSummary;
  pendingAction: TaskAction | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionNotice: TaskActionNotice | undefined;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismissTaskActionNotice: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditConfig: (nodeID: string) => void;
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
  taskActionNotice,
  onAction,
  onDismissActionError,
  onDismissTaskActionNotice,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: TaskItemProps) {
  const { messages } = useLocale();
  const actions = task.allowed_actions;
  const percent = taskProgressPercent(task);
  const showProgress = isActiveTaskStatus(task.status);
  const taskError = useTaskErrorMessage(task);
  const showUncertainError = task.status === "uncertain" && Boolean(taskError);
  const terminal = isTerminalTaskStatus(task.status);
  const node = nodeProjection.get(task.node_id);
  const nodeRemoved = canvasReadState === "ready" && !node;
  const nodeName = node?.name.trim() || nodeKindTaskTitle(task.node_kind);
  const nodeKind = node?.kind ?? task.node_kind;
  const submittedAt = formatTaskSubmittedAt(task.created_at);
  const submittedDateTime = taskSubmittedDateTime(task.created_at);

  const statusVariant = taskStatusChipVariant(task.status);

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="block h-7 w-11 flex-none overflow-hidden rounded-xs ring-1 ring-inset ring-rim-resting"
          data-testid="task-node-thumbnail"
        >
          <NodeThumbnail className="size-full" kind={nodeKind} media={node?.media} />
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
            showProgress && "text-ink-primary",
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
          {messages.tasksNodeRemoved()}
        </span>
      ) : null}

      {showProgress ? (
        <span
          className="task-progress relative block h-[3px] w-full overflow-hidden rounded-pill bg-interactive-strong"
          role="progressbar"
          aria-label={messages.tasksProgressAriaLabel()}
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
          title={taskError}
        >
          {taskError}
        </span>
      ) : null}

      {task.status === "succeeded" && task.finish_reason === "length" ? (
        <TextLengthHint finishReason={task.finish_reason} />
      ) : null}
    </>
  );

  const mainClasses = cn(
    "flex w-full flex-col gap-[7px] border-0 bg-transparent pt-2.5 pb-[9px] pl-2.5 text-left text-inherit",
    terminal ? "pr-[30px]" : "pr-2.5",
  );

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
          aria-label={messages.tasksItemFocusAriaLabel(
            nodeName,
            taskStatusLabel(task),
            task.model_id,
            submittedAt,
          )}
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
        taskActionNotice={taskActionNotice}
        onAction={onAction}
        onDismissActionError={onDismissActionError}
        onDismissTaskActionNotice={onDismissTaskActionNotice}
        onEditConfig={nodeRemoved ? undefined : onEditConfig}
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

function taskActionButtonProps(action: TaskAction): {
  variant: "ghost" | "secondary";
  className: string;
} {
  if (action === "abandon") {
    return {
      variant: "ghost",
      className:
        "h-6! gap-1! rounded-xs! px-[9px]! text-[11px]! font-semibold text-ink-muted! shadow-none! enabled:hover:bg-status-failed-soft! enabled:hover:text-status-failed! disabled:cursor-wait disabled:opacity-55!",
    };
  }
  if (action === "cancel" || action === "withdraw") {
    return {
      variant: "secondary",
      className:
        "h-6! gap-1! rounded-xs! bg-interactive-hover! px-[9px]! text-[11px]! font-semibold text-ink-primary! shadow-none! enabled:hover:bg-interactive-active! disabled:cursor-wait disabled:opacity-55!",
    };
  }
  return {
    variant: "ghost",
    className:
      "h-6! gap-1! rounded-xs! px-[9px]! text-[11px]! font-semibold text-ink-secondary! shadow-none! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary! disabled:cursor-wait disabled:opacity-55!",
  };
}

function TaskItemControls({
  taskID,
  actions,
  pendingAction,
  terminal,
  onAction,
  onDismiss,
}: TaskItemControlsProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <>
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-2.5 pb-2.5">
          {actions.map((action) => {
            const actionStyle = taskActionButtonProps(action);
            return (
              <Button
                key={action}
                className={actionStyle.className}
                data-testid={`task-action-${action}-${taskID}`}
                type="button"
                variant={actionStyle.variant}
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
            );
          })}
        </div>
      ) : null}
      {terminal ? (
        <Button
          className="absolute! top-1.5 right-1.5 size-5! p-0! text-ink-muted! hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid={`task-dismiss-${taskID}`}
          type="button"
          variant="icon"
          size="sm"
          aria-label={messages.tasksDismissRecord()}
          title={messages.tasksDismissRecord()}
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
  taskActionNotice: TaskActionNotice | undefined;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismissTaskActionNotice: (taskID: string) => void;
  onEditConfig: ((nodeID: string) => void) | undefined;
  onOpenProviders: () => void;
}

function TaskItemFeedback({
  task,
  pendingAction,
  taskActionError,
  taskActionNotice,
  onAction,
  onDismissActionError,
  onDismissTaskActionNotice,
  onEditConfig,
  onOpenProviders,
}: TaskItemFeedbackProps): React.JSX.Element | null {
  if (!taskActionError && !taskActionNotice && task.status !== "failed") return null;
  return (
    <>
      {taskActionNotice ? (
        <div className="px-2.5 pb-2">
          <TaskActionOutcomeNotice
            compact
            taskID={task.id}
            notice={taskActionNotice}
            onDismiss={onDismissTaskActionNotice}
          />
        </div>
      ) : null}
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
            onEditConfig={onEditConfig}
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
  if (
    submitted.getFullYear() === current.getFullYear() &&
    submitted.getMonth() === current.getMonth() &&
    submitted.getDate() === current.getDate()
  ) {
    return formatTime(submitted, { hour: "2-digit", minute: "2-digit" });
  }
  return formatDateTime(submitted, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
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
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismissActionError: (taskID: string) => void;
  onDismissTaskActionNotice: (taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditConfig: (nodeID: string) => void;
  onOpenProviders: () => void;
}

function renderTaskListBody({
  empty,
  view,
  pendingTaskActions,
  taskActionErrors,
  taskActionNotices,
  onAction,
  onDismissActionError,
  onDismissTaskActionNotice,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: RenderTaskListBodyProps) {
  const messages = activeMessages();
  return (
    <div
      className={cn(
        "task-list-body flex max-h-[min(520px,calc(100vh-160px))] flex-col gap-1.5 overflow-y-auto pr-0.5 [scrollbar-width:thin]",
        !empty && "scroll-fade-bottom pb-3",
      )}
    >
      {empty ? (
        <div
          className="grid justify-items-center rounded-md border border-border-subtle bg-panel px-4 py-8 text-center text-ink-muted"
          data-testid="task-list-empty"
        >
          <span className="grid size-[40px] place-items-center rounded-full border border-border-subtle bg-well text-ink-secondary">
            <ListTodo size={18} />
          </span>
          <p className="mt-3 mb-0 text-[12px] font-semibold text-ink-primary">
            {messages.tasksEmptyTitle()}
          </p>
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
                  taskActionNotice={taskActionNotices[task.id]}
                  onAction={onAction}
                  onDismissActionError={onDismissActionError}
                  onDismissTaskActionNotice={onDismissTaskActionNotice}
                  onDismiss={onDismiss}
                  onFocusNode={onFocusNode}
                  nodeProjection={nodeProjection}
                  canvasReadState={canvasReadState}
                  onEditConfig={onEditConfig}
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
                  {messages.tasksRecentCompleted()}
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
                  className="ui-collapsible-chevron flex-none transition-transform duration-200 ease-optical"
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
                      taskActionNotice={taskActionNotices[task.id]}
                      onAction={onAction}
                      onDismissActionError={onDismissActionError}
                      onDismissTaskActionNotice={onDismissTaskActionNotice}
                      onDismiss={onDismiss}
                      onFocusNode={onFocusNode}
                      nodeProjection={nodeProjection}
                      canvasReadState={canvasReadState}
                      onEditConfig={onEditConfig}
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
