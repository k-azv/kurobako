import { CircleAlert, Info, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  canRetryTaskAction,
  TASK_ACTION_LABELS,
  taskActionNoticeMessage,
  taskFailureGuidance,
  useTaskErrorMessage,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskFailureRecoveryAction,
} from "@/lib/taskState";
import type { TaskSummary } from "@/api/client";

export interface TaskActionErrorNoticeProps {
  task: TaskSummary;
  failure: TaskActionFailure;
  pendingAction?: TaskAction;
  compact?: boolean;
  onRetry: (action: TaskAction, taskID: string) => void;
  onDismiss: (taskID: string) => void;
}

export function TaskActionErrorNotice({
  task,
  failure,
  pendingAction,
  compact = false,
  onRetry,
  onDismiss,
}: TaskActionErrorNoticeProps): React.JSX.Element {
  const { messages } = useLocale();
  const actionLabel = TASK_ACTION_LABELS[failure.action];
  const retryable = canRetryTaskAction(task, failure);
  const retryLabel =
    failure.action === "refresh"
      ? messages.tasksActionRefresh()
      : messages.tasksActionRetry(actionLabel);
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-1.5 rounded-sm bg-status-failed-soft px-2 py-[7px] text-[11px] leading-[1.45] text-status-failed",
        compact && "rounded-xs px-[7px] py-1.5",
      )}
      data-testid={`task-action-error-${task.id}`}
      data-task-action={failure.action}
      role="alert"
      onClick={(event) => event.stopPropagation()}
    >
      <CircleAlert className="mt-px flex-none" size={12} aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {messages.tasksActionFailureNotice(actionLabel, failure.message)}
      </span>
      <span className="inline-flex flex-none items-center gap-0.5">
        {retryable ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6! min-w-6! px-[7px]! text-[11px]! font-semibold whitespace-nowrap text-ink-secondary! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary! disabled:cursor-wait"
            data-testid={`task-action-error-retry-${task.id}`}
            disabled={pendingAction !== undefined}
            onClick={() => onRetry(failure.action, task.id)}
          >
            {retryLabel}
          </Button>
        ) : null}
        <Button
          className="size-6! p-0! text-ink-muted! hover:bg-interactive-hover! hover:text-ink-primary!"
          type="button"
          variant="icon"
          size="sm"
          data-testid={`task-action-error-dismiss-${task.id}`}
          aria-label={messages.tasksActionErrorDismissAriaLabel(actionLabel)}
          title={messages.tasksActionErrorDismissTitle()}
          onClick={() => onDismiss(task.id)}
        >
          <XIcon size={11} aria-hidden="true" />
        </Button>
      </span>
    </div>
  );
}

export interface TaskActionOutcomeNoticeProps {
  taskID: string;
  notice: TaskActionNotice;
  compact?: boolean;
  onDismiss: (taskID: string) => void;
}

export function TaskActionOutcomeNotice({
  taskID,
  notice,
  compact = false,
  onDismiss,
}: TaskActionOutcomeNoticeProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-1.5 rounded-sm bg-interactive-subtle px-2 py-[7px] text-[11px] leading-[1.45] text-ink-secondary",
        compact && "rounded-xs px-[7px] py-1.5",
      )}
      data-testid={`task-action-notice-${taskID}`}
      data-task-action={notice.action}
      data-cancel-outcome={notice.outcome}
      role="status"
      onClick={(event) => event.stopPropagation()}
    >
      <Info className="mt-px flex-none text-status-running" size={12} aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {taskActionNoticeMessage(notice)}
      </span>
      <Button
        className="size-6! p-0! text-ink-muted! hover:bg-interactive-hover! hover:text-ink-primary!"
        type="button"
        variant="icon"
        size="sm"
        data-testid={`task-action-notice-dismiss-${taskID}`}
        aria-label={messages.tasksCancelNoticeDismissAriaLabel()}
        title={messages.tasksCancelNoticeDismissAriaLabel()}
        onClick={() => onDismiss(taskID)}
      >
        <XIcon size={11} aria-hidden="true" />
      </Button>
    </div>
  );
}

export interface TaskFailureGuidanceProps {
  task: TaskSummary;
  compact?: boolean;
  onEditConfig?: (nodeID: string) => void;
  onOpenProviders?: () => void;
}

function guidanceActionLabel(
  action: TaskFailureRecoveryAction,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  return action === "providers"
    ? messages.tasksRecoveryOpenProviders()
    : messages.tasksRecoveryEditConfig();
}

export function TaskFailureGuidance({
  task,
  compact = false,
  onEditConfig,
  onOpenProviders,
}: TaskFailureGuidanceProps): React.JSX.Element | null {
  const { messages } = useLocale();
  const guidance = taskFailureGuidance(task);
  const technicalMessage = useTaskErrorMessage(task);
  if (!guidance) return null;
  const callbacks: Record<TaskFailureRecoveryAction, (() => void) | undefined> = {
    "edit-config": onEditConfig ? () => onEditConfig(task.node_id) : undefined,
    providers: onOpenProviders,
  };
  const availableActions = guidance.actions.filter((action) => callbacks[action]);
  return (
    <section
      className={cn(
        "grid min-w-0 gap-[7px] rounded-sm bg-status-failed-soft/50 px-2.5 py-[9px] ring-1 ring-inset ring-status-failed-border",
        compact && "gap-1.5 p-2",
      )}
      data-testid={`task-failure-guidance-${task.id}`}
      data-failure-kind={guidance.kind}
      aria-label={messages.tasksFailureGuidanceAriaLabel()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-ink-secondary">
        <CircleAlert className="mt-px flex-none text-status-failed" size={13} aria-hidden="true" />
        <p className="m-0 text-[11px] leading-normal">{guidance.message}</p>
      </div>
      {availableActions.length ? (
        <div className="flex flex-wrap gap-[5px]">
          {availableActions.map((action) => (
            <Button
              key={action}
              type="button"
              variant="secondary"
              size="sm"
              className="h-6! bg-interactive-hover! px-[9px]! text-[11px]! font-semibold text-ink-secondary! shadow-none! hover:bg-interactive-active! hover:text-ink-primary!"
              data-testid={`task-failure-${action}-${task.id}`}
              onClick={callbacks[action]}
            >
              {guidanceActionLabel(action, messages)}
            </Button>
          ))}
        </div>
      ) : null}
      {technicalMessage ? (
        <details
          className="text-[11px] leading-normal text-ink-muted"
          data-testid={`task-failure-details-${task.id}`}
        >
          <summary className="inline-flex min-h-6 cursor-pointer list-inside items-center font-semibold [[data-focus-modality='keyboard']_&]:focus:rounded-xs [[data-focus-modality='keyboard']_&]:focus:outline-2 [[data-focus-modality='keyboard']_&]:focus:outline-offset-2 [[data-focus-modality='keyboard']_&]:focus:outline-focus-ring">
            {messages.tasksFailureTechnicalDetails()}
          </summary>
          <p className="mt-1 mb-0 select-text [overflow-wrap:anywhere]">{technicalMessage}</p>
        </details>
      ) : null}
    </section>
  );
}
