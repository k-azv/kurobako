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
  CandidateStatusStrip,
  TaskCandidateBreakdown,
} from "@/components/tasks/TaskCandidateBreakdown";
import {
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  TaskFailureGuidance,
  taskActionButtonClassName,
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
import { localMediaJobErrorMessage } from "@/lib/errorMessages";
import {
  canCancelLocalMediaJob,
  isActiveLocalMediaJobStatus,
  isTerminalLocalMediaJobStatus,
  localMediaJobStatusLabel,
  localMediaJobTargetNode,
  localMediaOperationLabel,
  normalizedProgressPercent,
} from "@/lib/localMediaJobs";
import {
  TASK_ACTION_LABELS,
  hasPendingCandidateAction,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskBatchFailureSummary,
  taskProgressPercent,
  taskStatusLabel,
  taskWithoutRetryAction,
  useTaskErrorMessage,
  type TaskAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskLevelAction,
  type UnifiedTaskListItem,
  type UnifiedTaskListView,
} from "@/lib/taskState";
import type { JobSummary, TaskSummary } from "@/api/client";
import type {
  CanvasNodeProjectionMap,
  CanvasReadState,
} from "@/components/shared/workspaceContracts";

export interface LocalMediaJobControl {
  pendingCancelIDs: ReadonlySet<string>;
  actionErrors: Readonly<Record<string, string>>;
  pendingSyncJobIDs: ReadonlySet<string>;
  confirmedMissingOutputJobIDs: ReadonlySet<string>;
  onCancel: (jobID: string) => void;
  onDismissError: (jobID: string) => void;
  onDismiss: (jobID: string) => void;
  onFocusJob: (job: JobSummary) => void;
}

export interface TaskListPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: UnifiedTaskListView;
  taskControl: TaskActionController;
  localJobControl?: LocalMediaJobControl;
  taskListError: string;
  isRetryingTaskList?: boolean;
  onRetryTaskList?: () => void;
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
  taskControl,
  localJobControl,
  taskListError,
  isRetryingTaskList = false,
  onRetryTaskList,
  onDismiss,
  onClearFinished,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: TaskListPopoverProps): ReactElement {
  const { messages, locale } = useLocale();
  const canClearFinished = view.clearableCompletedKeys.length > 0;
  const empty = view.pinnedItems.length === 0 && view.recentCompletedItems.length === 0;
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
          "task-trigger ui-surface-hud inline-flex h-[38px] max-w-[min(240px,44vw)] flex-none cursor-pointer items-center gap-2 rounded-pill px-[13px] text-[12px] font-semibold whitespace-nowrap transition-[background-color,color,transform] duration-150 ease-optical hover:bg-well hover:text-ink-primary active:scale-[0.98]",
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
        className="w-[min(332px,calc(100vw-32px))]! p-2!"
        data-testid="task-list-popover"
        align="end"
        sideOffset={8}
      >
        <header className="flex items-center justify-between gap-2 px-1.5 pt-0.5 pb-2">
          <PopoverTitle
            className="m-0 truncate text-[12px] leading-[1.3] font-semibold tracking-[-0.005em] text-ink-primary"
            title={messages.tasksListTitle()}
          >
            {messages.tasksListTitle()}
          </PopoverTitle>
          {canClearFinished ? (
            <Button
              className="h-[22px]! flex-none rounded-pill! px-2! text-[11px]! font-medium whitespace-nowrap text-ink-muted! hover:bg-interactive-hover! hover:text-ink-primary!"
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
            className="grid justify-items-center gap-2.5 rounded-md border border-status-failed-border bg-status-failed-soft/60 px-4 py-5 text-center"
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
            taskControl,
            localJobControl,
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

function TaskProgressBar({ percent }: { percent: number | undefined }): ReactElement {
  const { messages } = useLocale();
  return (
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
  );
}

function TaskDismissButton({
  testID,
  onDismiss,
}: {
  testID: string;
  onDismiss: () => void;
}): ReactElement {
  const { messages } = useLocale();
  return (
    <Button
      className="absolute! top-1.5 right-1.5 size-5! p-0! text-ink-muted! hover:bg-interactive-active! hover:text-ink-primary!"
      data-testid={testID}
      type="button"
      variant="icon"
      size="sm"
      aria-label={messages.tasksDismissRecord()}
      title={messages.tasksDismissRecord()}
      onClick={(event) => {
        event.stopPropagation();
        onDismiss();
      }}
    >
      <XIcon size={12} />
    </Button>
  );
}

interface TaskItemProps {
  task: TaskSummary;
  taskControl: TaskActionController;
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
    case "partial_succeeded":
      return "warning";
    case "succeeded":
      return "done";
    default:
      return "status";
  }
}

function TaskItem({
  task,
  taskControl,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: TaskItemProps) {
  const { messages } = useLocale();
  const pendingAction = taskControl.pendingTaskActions[task.id];
  const candidateBusy = hasPendingCandidateAction(task.id, taskControl.pendingCandidateActions);
  const taskActionError = taskControl.taskActionErrors[task.id];
  const taskActionNotice = taskControl.taskActionNotices[task.id];
  const percent = taskProgressPercent(task);
  const showProgress = isActiveTaskStatus(task.status);
  const taskError = useTaskErrorMessage(task);
  const showCandidateStrip = task.requested_count > 1 && task.candidates.length > 0;
  const batchFailureSummary = task.requested_count > 1 ? taskBatchFailureSummary(task) : "";
  const showBatchSummary =
    Boolean(batchFailureSummary) &&
    (task.status === "partial_succeeded" || !isTerminalTaskStatus(task.status));
  const showUncertainError = task.status === "uncertain" && Boolean(taskError);
  const showPartialError = task.status === "partial_succeeded" && Boolean(taskError);
  const terminal = isTerminalTaskStatus(task.status);
  const node = nodeProjection.get(task.node_id);
  const nodeRemoved = canvasReadState === "ready" && !node;
  const actions = taskWithoutRetryAction(task, nodeRemoved).allowed_actions as TaskLevelAction[];
  const nodeName = node?.name.trim() || nodeKindTaskTitle(task.node_kind);
  const nodeKind = node?.kind ?? task.node_kind;
  const submittedAt = formatTaskSubmittedAt(task.created_at);
  const submittedDateTime = taskSubmittedDateTime(task.created_at);

  const statusVariant = taskStatusChipVariant(task.status);

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="block h-[28px] w-[44px] flex-none overflow-hidden rounded-xs border border-rim-resting bg-sunken"
          data-testid="task-node-thumbnail"
        >
          <NodeThumbnail className="size-full" kind={nodeKind} media={node?.media} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className="truncate text-[12px] leading-[1.3] font-semibold text-ink-primary"
            data-testid="task-item-title"
            title={nodeName}
          >
            {nodeName}
          </span>
          <span className="flex min-w-0 items-center gap-[5px] font-mono text-[11px] leading-[1.3] font-medium whitespace-nowrap text-ink-muted tabular-nums">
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
            "h-[20px] flex-none rounded-pill px-2 font-sans text-[11px] leading-none font-medium",
            task.status === "succeeded" && "border-0 bg-status-done-soft text-status-done",
            statusVariant === "warning" &&
              "border border-status-warning-border bg-status-warning-soft text-status-warning",
            statusVariant === "danger" &&
              "border border-status-failed-border bg-status-failed-soft text-status-failed",
            showProgress && "border border-rim-resting bg-interactive-rest text-ink-primary",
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

      {showProgress ? <TaskProgressBar percent={percent} /> : null}

      {showCandidateStrip ? (
        <CandidateStatusStrip
          candidates={task.candidates}
          testID={`task-candidate-strip-${task.id}`}
        />
      ) : null}

      {showUncertainError ? (
        <span
          className="block text-[11px] leading-[1.45] text-status-warning [overflow-wrap:anywhere]"
          title={taskError}
        >
          {taskError}
        </span>
      ) : null}

      {showBatchSummary || showPartialError ? (
        <span
          className={cn(
            "block text-[11px] leading-[1.45] tabular-nums [overflow-wrap:anywhere]",
            task.status === "partial_succeeded" || task.status === "uncertain"
              ? "text-status-warning"
              : "text-ink-muted",
          )}
          data-testid={`task-batch-summary-${task.id}`}
          title={showPartialError ? taskError : undefined}
        >
          {[batchFailureSummary, showPartialError ? taskError : ""].filter(Boolean).join(" · ")}
        </span>
      ) : null}

      {task.status === "succeeded" && task.finish_reason === "length" ? (
        <TextLengthHint finishReason={task.finish_reason} />
      ) : null}
    </>
  );

  const mainClasses = cn(
    "flex w-full flex-col gap-2 border-0 bg-transparent px-2.5 pt-2.5 pb-2 text-left text-inherit",
    terminal && "pr-[28px]",
  );

  return (
    <article
      className={cn(
        "task-card relative overflow-hidden rounded-md border border-rim-resting bg-interactive-subtle transition-[border-color,background-color,box-shadow] duration-150 ease-optical hover:border-border-strong hover:bg-interactive-rest",
        task.status === "failed" &&
          "border-status-failed-border/70 bg-status-failed-soft/35 hover:bg-status-failed-soft/50",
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
          className={cn(mainClasses, "cursor-pointer")}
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
        hideRetry={nodeRemoved}
        onAction={taskControl.onTaskAction}
        onDismissActionError={taskControl.onDismissTaskFeedback}
        onDismissTaskActionNotice={taskControl.onDismissTaskFeedback}
        onEditConfig={nodeRemoved ? undefined : onEditConfig}
        onOpenProviders={onOpenProviders}
      />

      <TaskItemControls
        taskID={task.id}
        actions={actions}
        pendingAction={pendingAction}
        controlsDisabled={pendingAction !== undefined || candidateBusy}
        terminal={terminal}
        onAction={taskControl.onTaskAction}
        onDismiss={onDismiss}
      />

      {showCandidateStrip ? (
        <TaskCandidateBreakdown task={task} taskControl={taskControl} hideRetry={nodeRemoved} />
      ) : null}
    </article>
  );
}

interface TaskItemControlsProps {
  taskID: string;
  actions: TaskLevelAction[];
  pendingAction: TaskAction | undefined;
  controlsDisabled: boolean;
  terminal: boolean;
  onAction: (action: TaskLevelAction, taskID: string) => void;
  onDismiss: (taskID: string) => void;
}

function TaskItemControls({
  taskID,
  actions,
  pendingAction,
  controlsDisabled,
  terminal,
  onAction,
  onDismiss,
}: TaskItemControlsProps): React.JSX.Element {
  return (
    <>
      {actions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-0.5 pb-2.5">
          {actions.map((action) => (
            <Button
              key={action}
              className={taskActionButtonClassName(action)}
              data-testid={`task-action-${action}-${taskID}`}
              type="button"
              variant="secondary"
              size="sm"
              disabled={controlsDisabled}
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
        <TaskDismissButton testID={`task-dismiss-${taskID}`} onDismiss={() => onDismiss(taskID)} />
      ) : null}
    </>
  );
}

interface TaskItemFeedbackProps {
  task: TaskSummary;
  pendingAction: TaskAction | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionNotice: TaskActionNotice | undefined;
  hideRetry?: boolean;
  onAction: (action: TaskLevelAction, taskID: string) => void;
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
  hideRetry = false,
  onAction,
  onDismissActionError,
  onDismissTaskActionNotice,
  onEditConfig,
  onOpenProviders,
}: TaskItemFeedbackProps): React.JSX.Element | null {
  if (!taskActionError && !taskActionNotice && task.status !== "failed") return null;
  const errorTask = taskWithoutRetryAction(task, hideRetry);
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
            task={errorTask}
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

interface LocalMediaJobItemProps {
  job: JobSummary;
  control: LocalMediaJobControl | undefined;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
}

function localJobStatusChipVariant(status: JobSummary["status"]): "danger" | "done" | "status" {
  switch (status) {
    case "failed":
      return "danger";
    case "succeeded":
      return "done";
    default:
      return "status";
  }
}

function LocalMediaJobItem({
  job,
  control,
  nodeProjection,
  canvasReadState,
}: LocalMediaJobItemProps): ReactElement {
  const { messages } = useLocale();
  const target = localMediaJobTargetNode(job);
  const node = nodeProjection.get(target.nodeID);
  const isPendingSync = target.isOutput && (control?.pendingSyncJobIDs.has(job.id) ?? false);
  const isConfirmedMissing =
    target.isOutput && (control?.confirmedMissingOutputJobIDs.has(job.id) ?? false);
  const nodeRemoved =
    !isPendingSync && (isConfirmedMissing || (canvasReadState === "ready" && !node));
  const nodeKind = node?.kind ?? target.fallbackKind;
  const nodeName = node?.name.trim() || target.fallbackName.trim() || nodeKindTaskTitle(nodeKind);
  const operationLabel = localMediaOperationLabel(job.operation);
  const statusLabel = localMediaJobStatusLabel(job);
  const statusVariant = localJobStatusChipVariant(job.status);
  const showProgress = isActiveLocalMediaJobStatus(job.status);
  const percent = normalizedProgressPercent(job.progress);
  const canCancel = canCancelLocalMediaJob(job.status);
  const cancelPending = control?.pendingCancelIDs.has(job.id) ?? false;
  const actionError = control?.actionErrors[job.id];
  const terminal = isTerminalLocalMediaJobStatus(job.status);
  const jobError =
    job.status === "failed"
      ? localMediaJobErrorMessage(job) || messages.errLocalTranscodeFailed()
      : "";
  const submittedAt = formatTaskSubmittedAt(job.created_at);
  const submittedDateTime = taskSubmittedDateTime(job.created_at);

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="block h-[28px] w-[44px] flex-none overflow-hidden rounded-xs border border-rim-resting bg-sunken"
          data-testid="task-node-thumbnail"
        >
          <NodeThumbnail className="size-full" kind={nodeKind} media={node?.media} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className="truncate text-[12px] leading-[1.3] font-semibold text-ink-primary"
            data-testid="task-item-title"
            title={nodeName}
          >
            {nodeName}
          </span>
          <span className="flex min-w-0 items-center gap-[5px] font-mono text-[11px] leading-[1.3] font-medium whitespace-nowrap text-ink-muted tabular-nums">
            <span className="truncate" data-testid="task-item-operation" title={operationLabel}>
              {operationLabel}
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
            "h-[20px] flex-none rounded-pill px-2 font-sans text-[11px] leading-none font-medium",
            job.status === "succeeded" && "border-0 bg-status-done-soft text-status-done",
            statusVariant === "danger" &&
              "border border-status-failed-border bg-status-failed-soft text-status-failed",
            showProgress && "border border-rim-resting bg-interactive-rest text-ink-primary",
          )}
        >
          {statusLabel}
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

      {showProgress ? <TaskProgressBar percent={percent} /> : null}
    </>
  );

  const mainClasses = cn(
    "flex w-full flex-col gap-2 border-0 bg-transparent px-2.5 pt-2.5 pb-2 text-left text-inherit",
    terminal && "pr-[28px]",
  );

  return (
    <article
      className={cn(
        "task-card relative overflow-hidden rounded-md border border-rim-resting bg-interactive-subtle transition-[border-color,background-color,box-shadow] duration-150 ease-optical hover:border-border-strong hover:bg-interactive-rest",
        job.status === "failed" &&
          "border-status-failed-border/70 bg-status-failed-soft/35 hover:bg-status-failed-soft/50",
      )}
      data-testid={`local-job-item-${job.id}`}
      data-task-kind="local_media"
      data-node-id={target.nodeID}
      data-job-status={job.status}
      onClick={nodeRemoved ? undefined : () => control?.onFocusJob(job)}
    >
      {nodeRemoved ? (
        <div className={cn(mainClasses, "cursor-default")} data-testid="task-item-main">
          {body}
        </div>
      ) : (
        <button
          className={cn(mainClasses, "cursor-pointer")}
          data-testid="task-item-main"
          type="button"
          aria-label={messages.tasksItemFocusAriaLabel(
            nodeName,
            statusLabel,
            operationLabel,
            submittedAt,
          )}
          onClick={(event) => {
            event.stopPropagation();
            control?.onFocusJob(job);
          }}
        >
          {body}
        </button>
      )}

      {actionError ? (
        <div className="px-2.5 pb-2">
          <div
            className="ui-feedback-toast flex min-w-0 items-start gap-1.5 rounded-sm bg-status-failed-soft px-2 py-1.5 text-[11px] leading-[1.45] text-status-failed"
            data-testid={`local-job-action-error-${job.id}`}
            role="alert"
            onClick={(event) => event.stopPropagation()}
          >
            <CircleAlert className="mt-px flex-none" size={12} aria-hidden="true" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {messages.tasksActionFailureNotice(TASK_ACTION_LABELS.cancel, actionError)}
            </span>
            <Button
              type="button"
              variant="icon"
              size="xs"
              className="text-ink-muted hover:text-ink-primary"
              data-testid={`local-job-action-error-dismiss-${job.id}`}
              aria-label={messages.tasksActionErrorDismissAriaLabel(TASK_ACTION_LABELS.cancel)}
              title={messages.tasksActionErrorDismissTitle()}
              onClick={() => control?.onDismissError(job.id)}
            >
              <XIcon size={11} aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : null}

      {jobError ? (
        <div className="px-2.5 pb-2" onClick={(event) => event.stopPropagation()}>
          <div
            className="flex min-w-0 items-start gap-1.5 rounded-sm border border-status-failed-border bg-status-failed-soft/50 px-2 py-1.5 text-[11px] leading-normal text-status-failed"
            data-testid={`local-job-error-${job.id}`}
          >
            <CircleAlert className="mt-px flex-none" size={12} aria-hidden="true" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{jobError}</span>
          </div>
        </div>
      ) : null}

      {canCancel ? (
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-0.5 pb-2.5">
          <Button
            className={taskActionButtonClassName("cancel")}
            data-testid={`local-job-cancel-${job.id}`}
            type="button"
            variant="secondary"
            size="sm"
            disabled={cancelPending}
            aria-busy={cancelPending || undefined}
            onClick={(event) => {
              event.stopPropagation();
              control?.onCancel(job.id);
            }}
          >
            {cancelPending ? <LoaderCircle className="spin" size={11} aria-hidden="true" /> : null}
            {TASK_ACTION_LABELS.cancel}
          </Button>
        </div>
      ) : null}

      {terminal ? (
        <TaskDismissButton
          testID={`local-job-dismiss-${job.id}`}
          onDismiss={() => control?.onDismiss(job.id)}
        />
      ) : null}
    </article>
  );
}

interface RenderTaskListBodyProps {
  empty: boolean;
  view: UnifiedTaskListView;
  taskControl: TaskActionController;
  localJobControl: LocalMediaJobControl | undefined;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
  onEditConfig: (nodeID: string) => void;
  onOpenProviders: () => void;
}

function renderUnifiedItem(
  item: UnifiedTaskListItem,
  props: Omit<RenderTaskListBodyProps, "empty" | "view">,
): ReactElement {
  switch (item.kind) {
    case "generation":
      return (
        <TaskItem
          key={item.key}
          task={item.task}
          taskControl={props.taskControl}
          onDismiss={props.onDismiss}
          onFocusNode={props.onFocusNode}
          nodeProjection={props.nodeProjection}
          canvasReadState={props.canvasReadState}
          onEditConfig={props.onEditConfig}
          onOpenProviders={props.onOpenProviders}
        />
      );
    case "local_media":
      return (
        <LocalMediaJobItem
          key={item.key}
          job={item.job}
          control={props.localJobControl}
          nodeProjection={props.nodeProjection}
          canvasReadState={props.canvasReadState}
        />
      );
  }
}

function renderTaskListBody({
  empty,
  view,
  taskControl,
  localJobControl,
  onDismiss,
  onFocusNode,
  nodeProjection,
  canvasReadState,
  onEditConfig,
  onOpenProviders,
}: RenderTaskListBodyProps) {
  const messages = activeMessages();
  const totalTaskCount = view.pinnedItems.length + view.recentCompletedItems.length;
  const itemProps = {
    taskControl,
    localJobControl,
    onDismiss,
    onFocusNode,
    nodeProjection,
    canvasReadState,
    onEditConfig,
    onOpenProviders,
  };
  return (
    <div
      className={cn(
        "task-list-body -mx-0.5 flex max-h-[min(480px,calc(100vh-152px))] flex-col gap-1.5 overflow-y-auto px-0.5 pt-0.5 [scrollbar-width:thin]",
        totalTaskCount > 4 ? "scroll-fade-bottom pb-2.5" : "pb-0",
      )}
    >
      {empty ? (
        <div
          className="grid justify-items-center rounded-md border border-border-subtle bg-interactive-subtle px-4 py-7 text-center text-ink-muted"
          data-testid="task-list-empty"
        >
          <span className="grid size-[36px] place-items-center rounded-full border border-border-subtle bg-interactive-rest text-ink-secondary">
            <ListTodo size={18} />
          </span>
          <p className="mt-3 mb-0 text-[12px] font-semibold text-ink-primary">
            {messages.tasksEmptyTitle()}
          </p>
        </div>
      ) : (
        <>
          {view.pinnedItems.length > 0 ? (
            <section className="flex flex-col gap-1.5" data-testid="task-list-pinned">
              {view.pinnedItems.map((item) => renderUnifiedItem(item, itemProps))}
            </section>
          ) : null}

          {view.recentCompletedItems.length > 0 ? (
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
                    className="h-[17px] min-w-[18px] border-0 bg-interactive-rest px-1 text-ink-muted"
                  >
                    {view.recentCompletedItems.length}
                  </Chip>
                </span>
                <ChevronDown
                  className="ui-collapsible-chevron flex-none transition-transform duration-200 ease-optical"
                  size={13}
                />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <section className="flex flex-col gap-1.5 pt-0.5" data-testid="task-list-recent">
                  {view.recentCompletedItems.map((item) => renderUnifiedItem(item, itemProps))}
                </section>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </>
      )}
    </div>
  );
}
