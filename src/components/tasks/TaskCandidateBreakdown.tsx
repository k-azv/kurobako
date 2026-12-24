import { ChevronDown, LoaderCircle } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  CandidateActionErrorInline,
  CandidateActionNoticeInline,
  taskActionButtonClassName,
} from "@/components/tasks/TaskFeedback";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  TASK_ACTION_LABELS,
  candidateActionKey,
  candidateStatusLabel,
  useTaskErrorMessage,
  type CandidateLevelAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";
import type { CandidateSummary, TaskSummary } from "@/api/client";

function candidateStripSegmentClass(status: CandidateSummary["status"]): string {
  switch (status) {
    case "succeeded":
      return "bg-status-done";
    case "submitting":
    case "queued":
    case "running":
    case "archiving":
      return "bg-status-running";
    case "uncertain":
      return "bg-status-warning";
    case "failed":
      return "bg-status-failed";
    case "pending":
    case "cancelled":
    case "abandoned":
    case "partial_succeeded":
      return "bg-ink-muted/45";
  }
}

function candidateChipVariant(
  status: CandidateSummary["status"],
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

export interface CandidateStatusStripProps {
  candidates: readonly CandidateSummary[];
  className?: string;
  testID?: string;
}

export function CandidateStatusStrip({
  candidates,
  className,
  testID,
}: CandidateStatusStripProps): React.JSX.Element | null {
  const { messages, locale } = useLocale();
  if (candidates.length === 0) return null;
  const separator = locale.startsWith("zh") ? "，" : ", ";
  const summary = candidates
    .map(
      (candidate) =>
        `${messages.tasksCandidateLabel(candidate.candidate_index + 1)}: ${candidateStatusLabel(candidate)}`,
    )
    .join(separator);

  return (
    <div
      className={cn("flex w-full items-center gap-1", className)}
      data-testid={testID}
      role="group"
      aria-label={messages.tasksCandidateStripAriaLabel(summary)}
    >
      {candidates.map((candidate) => {
        const label = `${messages.tasksCandidateLabel(candidate.candidate_index + 1)} · ${candidateStatusLabel(candidate)}`;
        return (
          <span
            key={candidate.id}
            className={cn(
              "block h-[4px] min-w-0 flex-1 rounded-pill transition-colors duration-150 ease-optical",
              candidateStripSegmentClass(candidate.status),
            )}
            data-candidate-index={candidate.candidate_index}
            data-candidate-status={candidate.status}
            title={label}
          />
        );
      })}
    </div>
  );
}

export interface TaskCandidateBreakdownProps {
  task: TaskSummary;
  taskControl: Pick<
    TaskActionController,
    | "pendingTaskActions"
    | "pendingCandidateActions"
    | "candidateActionErrors"
    | "candidateActionNotices"
    | "onCandidateAction"
    | "onDismissCandidateFeedback"
  >;
  defaultOpen?: boolean;
  compact?: boolean;
  hideRetry?: boolean;
}

export function TaskCandidateBreakdown({
  task,
  taskControl,
  defaultOpen = false,
  compact = false,
  hideRetry = false,
}: TaskCandidateBreakdownProps): React.JSX.Element | null {
  const { messages } = useLocale();
  if (task.requested_count <= 1 || task.candidates.length === 0) return null;
  const taskPending = taskControl.pendingTaskActions[task.id];

  return (
    <Collapsible
      defaultOpen={defaultOpen}
      className={cn("border-t border-border-subtle/70", compact ? "mx-2 pb-1.5" : "mx-2.5 pb-2")}
      onClick={(event) => event.stopPropagation()}
    >
      <CollapsibleTrigger
        type="button"
        className="flex min-h-[26px] w-full items-center justify-between gap-2 px-0.5 py-1 text-[11px] font-medium text-ink-muted hover:text-ink-secondary"
        data-testid={`task-candidates-toggle-${task.id}`}
      >
        <span className="inline-flex items-center gap-1.5">
          <span>{messages.tasksCandidatesToggle()}</span>
          <span className="font-mono text-[11px] tabular-nums opacity-80">
            {messages.tasksStatusPartialSucceededCount(task.succeeded_count, task.requested_count)}
          </span>
        </span>
        <ChevronDown
          className="ui-collapsible-chevron flex-none transition-transform duration-200 ease-optical"
          size={12}
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul
          className={cn(
            "m-0 flex list-none flex-col p-0",
            compact
              ? "max-h-[min(128px,18vh)] gap-1 overflow-y-auto overscroll-contain pt-0.5 [scrollbar-width:thin]"
              : "gap-1.5 pt-1",
          )}
        >
          {task.candidates.map((candidate) => (
            <TaskCandidateRow
              key={candidate.id}
              taskID={task.id}
              candidate={candidate}
              compact={compact}
              taskBusy={taskPending !== undefined}
              pendingAction={
                taskControl.pendingCandidateActions[
                  candidateActionKey(task.id, candidate.candidate_index)
                ]
              }
              error={
                taskControl.candidateActionErrors[
                  candidateActionKey(task.id, candidate.candidate_index)
                ]
              }
              notice={
                taskControl.candidateActionNotices[
                  candidateActionKey(task.id, candidate.candidate_index)
                ]
              }
              hideRetry={hideRetry}
              onAction={taskControl.onCandidateAction}
              onDismissFeedback={taskControl.onDismissCandidateFeedback}
            />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

interface TaskCandidateRowProps {
  taskID: string;
  candidate: CandidateSummary;
  compact: boolean;
  taskBusy: boolean;
  pendingAction: CandidateLevelAction | undefined;
  error: TaskActionFailure | undefined;
  notice: TaskActionNotice | undefined;
  hideRetry?: boolean;
  onAction: (action: CandidateLevelAction, taskID: string, candidateIndex: number) => void;
  onDismissFeedback: (taskID: string, candidateIndex: number) => void;
}

function TaskCandidateRow({
  taskID,
  candidate,
  compact,
  taskBusy,
  pendingAction,
  error,
  notice,
  hideRetry = false,
  onAction,
  onDismissFeedback,
}: TaskCandidateRowProps): React.JSX.Element {
  const { messages } = useLocale();
  const errorMessage = useTaskErrorMessage(candidate);
  const actions = (candidate.allowed_actions as CandidateLevelAction[]).filter(
    (action) => !(hideRetry && action === "retry"),
  );
  const disabled = taskBusy || pendingAction !== undefined;
  const displayIndex = candidate.candidate_index + 1;
  const showReason =
    (candidate.status === "failed" || candidate.status === "uncertain") && Boolean(errorMessage);
  const badgeText =
    candidate.status === "succeeded" && candidate.version_number > 0
      ? messages.tasksCandidateVersionBadge(candidate.version_number)
      : candidateStatusLabel(candidate);

  return (
    <li
      className={cn(
        "flex flex-col gap-1.5 rounded-sm border border-rim-resting/80 bg-sunken/70 px-2",
        compact ? "py-1" : "py-1.5",
      )}
      data-testid={`task-candidate-${taskID}-${candidate.candidate_index}`}
      data-candidate-status={candidate.status}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
          {messages.tasksCandidateLabel(displayIndex)}
        </span>
        <Chip
          size="xs"
          tabular
          variant={candidateChipVariant(candidate.status)}
          className={cn(
            "h-[18px] flex-none rounded-pill px-1.5 text-[11px] leading-none font-medium",
            candidate.status === "succeeded" && "border-0 bg-status-done-soft text-status-done",
            candidate.status === "succeeded" && candidate.version_number > 0
              ? "font-mono"
              : "font-sans",
          )}
        >
          {badgeText}
        </Chip>
      </div>

      {showReason ? (
        <p
          className={cn(
            "m-0 text-[11px] leading-[1.4] [overflow-wrap:anywhere]",
            candidate.status === "failed" ? "text-status-failed" : "text-status-warning",
          )}
          title={errorMessage}
        >
          {errorMessage}
        </p>
      ) : null}

      {actions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {actions.map((action) => (
            <Button
              key={action}
              className={taskActionButtonClassName(action, "sm")}
              data-testid={`task-candidate-action-${action}-${taskID}-${candidate.candidate_index}`}
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, taskID, candidate.candidate_index);
              }}
            >
              {pendingAction === action ? <LoaderCircle className="spin" size={11} /> : null}
              {TASK_ACTION_LABELS[action]}
            </Button>
          ))}
        </div>
      ) : null}

      {notice ? (
        <CandidateActionNoticeInline
          taskID={taskID}
          candidateIndex={candidate.candidate_index}
          notice={notice}
          testID={`task-candidate-notice-${taskID}-${candidate.candidate_index}`}
          onDismiss={onDismissFeedback}
        />
      ) : null}

      {error ? (
        <CandidateActionErrorInline
          taskID={taskID}
          candidate={candidate}
          failure={error}
          disabled={disabled}
          pendingAction={pendingAction}
          hideRetry={hideRetry}
          testID={`task-candidate-error-${taskID}-${candidate.candidate_index}`}
          onRetry={onAction}
          onDismiss={onDismissFeedback}
        />
      ) : null}
    </li>
  );
}
