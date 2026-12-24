import { ChevronDown, CircleAlert, Info, LoaderCircle, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  canRetryCandidateAction,
  canRetryTaskAction,
  TASK_ACTION_LABELS,
  taskActionNoticeMessage,
  taskActionRetryLabel,
  taskFailureGuidance,
  useTaskErrorMessage,
  type CandidateLevelAction,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskFailureRecoveryAction,
  type TaskLevelAction,
} from "@/lib/taskState";
import type { CandidateSummary, TaskSummary } from "@/api/client";

const TASK_ACTION_BASE_CLASS =
  "gap-1! rounded-pill! border! text-[11px]! leading-none font-semibold shadow-none! transition-[background-color,border-color,color,transform] duration-150 ease-optical active:scale-[0.97] disabled:cursor-wait disabled:opacity-50!";

const TASK_ACTION_SIZE_CLASS: Record<"sm" | "md", string> = {
  sm: "h-[22px]! px-2!",
  md: "h-[24px]! px-2.5!",
};

const TASK_ACTION_STRONG_CLASS =
  "border-border-strong! bg-interactive-hover! text-ink-primary! enabled:hover:border-border-emphasis! enabled:hover:bg-interactive-active!";

const TASK_ACTION_DEFAULT_CLASS =
  "border-rim-resting! bg-interactive-subtle! text-ink-secondary! enabled:hover:border-border-strong! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary!";

const TASK_ACTION_TONE_CLASS: Partial<Record<TaskAction, string>> = {
  abandon:
    "border-rim-resting! bg-interactive-subtle! text-ink-secondary! enabled:hover:border-status-failed-border! enabled:hover:bg-status-failed-soft! enabled:hover:text-status-failed!",
  cancel: TASK_ACTION_STRONG_CLASS,
  withdraw: TASK_ACTION_STRONG_CLASS,
  retry_failed: TASK_ACTION_STRONG_CLASS,
  retry: TASK_ACTION_STRONG_CLASS,
};

export function taskActionButtonClassName(action: TaskAction, size: "sm" | "md" = "md"): string {
  return cn(
    TASK_ACTION_BASE_CLASS,
    TASK_ACTION_SIZE_CLASS[size],
    TASK_ACTION_TONE_CLASS[action] ?? TASK_ACTION_DEFAULT_CLASS,
  );
}

export interface TaskActionErrorNoticeProps {
  task: TaskSummary;
  failure: TaskActionFailure;
  pendingAction?: TaskAction;
  compact?: boolean;
  onRetry: (action: TaskLevelAction, taskID: string) => void;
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
  const retrying = pendingAction === failure.action;
  const retryLabel = taskActionRetryLabel(failure.action);
  return (
    <div
      className={cn(
        "ui-feedback-toast flex min-w-0 items-start gap-1.5 rounded-md bg-status-failed-soft px-2.5 py-2 text-[11px] leading-[1.45] text-status-failed",
        compact && "rounded-sm px-2 py-1.5",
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
            size="xs"
            className="min-w-6 font-semibold disabled:cursor-wait"
            data-testid={`task-action-error-retry-${task.id}`}
            disabled={pendingAction !== undefined}
            aria-busy={retrying}
            onClick={() => onRetry(failure.action as TaskLevelAction, task.id)}
          >
            {retrying ? <LoaderCircle className="spin" size={11} aria-hidden="true" /> : null}
            {retryLabel}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="icon"
          size="xs"
          className="text-ink-muted hover:text-ink-primary"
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
        "ui-feedback-toast flex min-w-0 items-start gap-1.5 rounded-md bg-interactive-subtle px-2.5 py-2 text-[11px] leading-[1.45] text-ink-secondary",
        compact && "rounded-sm px-2 py-1.5",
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
        type="button"
        variant="icon"
        size="xs"
        className="text-ink-muted hover:text-ink-primary"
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

export interface CandidateActionNoticeInlineProps {
  taskID: string;
  candidateIndex: number;
  notice: TaskActionNotice;
  testID: string;
  dismissTestID?: string;
  className?: string;
  focusOuter?: boolean;
  onDismiss: (taskID: string, candidateIndex: number) => void;
}

export function CandidateActionNoticeInline({
  taskID,
  candidateIndex,
  notice,
  testID,
  dismissTestID,
  className,
  focusOuter = false,
  onDismiss,
}: CandidateActionNoticeInlineProps): React.JSX.Element {
  const { messages } = useLocale();
  const focusAttr = focusOuter ? "outer" : undefined;
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-1.5 rounded-sm bg-interactive-subtle px-1.5 py-1 text-[11px] leading-[1.4] text-ink-secondary",
        className,
      )}
      data-testid={testID}
      data-cancel-outcome={notice.outcome}
      role="status"
    >
      <Info className="mt-px flex-none text-status-running" size={11} aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {taskActionNoticeMessage(notice)}
      </span>
      <Button
        type="button"
        variant="icon"
        size="xs"
        className="text-ink-muted hover:text-ink-primary"
        data-testid={dismissTestID}
        data-media-focus={focusAttr}
        aria-label={messages.tasksCancelNoticeDismissAriaLabel()}
        title={messages.tasksCancelNoticeDismissAriaLabel()}
        onClick={() => onDismiss(taskID, candidateIndex)}
      >
        <XIcon size={11} aria-hidden="true" />
      </Button>
    </div>
  );
}

export interface CandidateActionErrorInlineProps {
  taskID: string;
  candidate: CandidateSummary;
  failure: TaskActionFailure;
  disabled: boolean;
  pendingAction: CandidateLevelAction | undefined;
  hideRetry?: boolean;
  testID: string;
  dismissTestID?: string;
  className?: string;
  focusOuter?: boolean;
  onRetry: (action: CandidateLevelAction, taskID: string, candidateIndex: number) => void;
  onDismiss: (taskID: string, candidateIndex: number) => void;
}

export function CandidateActionErrorInline({
  taskID,
  candidate,
  failure,
  disabled,
  pendingAction,
  hideRetry = false,
  testID,
  dismissTestID,
  className,
  focusOuter = false,
  onRetry,
  onDismiss,
}: CandidateActionErrorInlineProps): React.JSX.Element {
  const { messages } = useLocale();
  const actionLabel = TASK_ACTION_LABELS[failure.action];
  const retryable =
    canRetryCandidateAction(candidate, failure) && !(hideRetry && failure.action === "retry");
  const retrying = pendingAction === failure.action;
  const retryLabel = taskActionRetryLabel(failure.action);
  const focusAttr = focusOuter ? "outer" : undefined;

  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-1.5 rounded-sm bg-status-failed-soft px-1.5 py-1 text-[11px] leading-[1.4] text-status-failed",
        className,
      )}
      data-testid={testID}
      data-task-action={failure.action}
      role="alert"
    >
      <CircleAlert className="mt-px flex-none" size={11} aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {messages.tasksActionFailureNotice(actionLabel, failure.message)}
      </span>
      <span className="inline-flex flex-none items-center gap-0.5">
        {retryable ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="min-w-6 font-semibold disabled:cursor-wait"
            data-media-focus={focusAttr}
            disabled={disabled}
            aria-busy={retrying || undefined}
            onClick={() =>
              onRetry(failure.action as CandidateLevelAction, taskID, candidate.candidate_index)
            }
          >
            {retrying ? <LoaderCircle className="spin" size={11} aria-hidden="true" /> : null}
            {retryLabel}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="icon"
          size="xs"
          className="text-ink-muted hover:text-ink-primary"
          data-testid={dismissTestID}
          data-media-focus={focusAttr}
          aria-label={messages.tasksActionErrorDismissAriaLabel(actionLabel)}
          title={messages.tasksActionErrorDismissTitle()}
          onClick={() => onDismiss(taskID, candidate.candidate_index)}
        >
          <XIcon size={11} aria-hidden="true" />
        </Button>
      </span>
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
        "grid min-w-0 gap-[7px] rounded-sm border border-status-failed-border bg-status-failed-soft/50 px-2.5 py-[9px]",
        compact && "gap-1.5 p-2",
      )}
      data-testid={`task-failure-guidance-${task.id}`}
      data-failure-kind={guidance.kind}
      aria-label={messages.tasksFailureGuidanceAriaLabel()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-start gap-1.5 text-ink-secondary">
        <CircleAlert className="mt-px flex-none text-status-failed" size={13} aria-hidden="true" />
        <p className="m-0 min-w-0 text-[11px] leading-normal [overflow-wrap:anywhere]">
          {guidance.message}
        </p>
      </div>
      {availableActions.length ? (
        <div className="flex flex-wrap gap-[5px]">
          {availableActions.map((action) => (
            <Button
              key={action}
              type="button"
              variant="secondary"
              size="xs"
              className="px-[9px] text-ink-secondary hover:not-disabled:text-ink-primary"
              data-testid={`task-failure-${action}-${task.id}`}
              onClick={callbacks[action]}
            >
              {guidanceActionLabel(action, messages)}
            </Button>
          ))}
        </div>
      ) : null}
      {technicalMessage ? (
        <Collapsible className="min-w-0" data-testid={`task-failure-details-${task.id}`}>
          <CollapsibleTrigger
            type="button"
            className="min-h-6 w-auto gap-1 py-0 text-[11px] font-semibold text-ink-muted hover:text-ink-secondary"
          >
            <span>{messages.tasksFailureTechnicalDetails()}</span>
            <ChevronDown
              className="ui-collapsible-chevron flex-none"
              size={12}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsiblePanel keepMounted className="pt-1">
            <p className="m-0 rounded-xs bg-sunken px-2 py-1.5 font-mono text-[11px] leading-normal text-ink-muted select-text [overflow-wrap:anywhere]">
              {technicalMessage}
            </p>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </section>
  );
}
