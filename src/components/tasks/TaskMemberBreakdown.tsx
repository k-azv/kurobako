import { ChevronDown, LoaderCircle } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  MemberActionErrorInline,
  MemberActionNoticeInline,
  taskActionButtonClassName,
} from "@/components/tasks/TaskFeedback";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  TASK_ACTION_LABELS,
  memberStatusLabel,
  useTaskErrorMessage,
  type MemberLevelAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskUnit,
} from "@/lib/taskState";
import type { TaskStatus, TaskSummary } from "@/api/client";

function memberStripSegmentClass(status: TaskStatus): string {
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
      return "bg-ink-muted/45";
  }
}

function memberChipVariant(status: TaskStatus): "danger" | "warning" | "done" | "status" {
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

export interface MemberStatusStripProps {
  members: readonly TaskSummary[];
  className?: string;
  testID?: string;
}

export function MemberStatusStrip({
  members,
  className,
  testID,
}: MemberStatusStripProps): React.JSX.Element | null {
  const { messages, locale } = useLocale();
  if (members.length === 0) return null;
  const separator = locale.startsWith("zh") ? "，" : ", ";
  const summary = members
    .map(
      (member) =>
        `${messages.tasksCandidateLabel(member.batch_index + 1)}: ${memberStatusLabel(member)}`,
    )
    .join(separator);

  return (
    <div
      className={cn("flex w-full items-center gap-1", className)}
      data-testid={testID}
      role="group"
      aria-label={messages.tasksCandidateStripAriaLabel(summary)}
    >
      {members.map((member) => {
        const label = `${messages.tasksCandidateLabel(member.batch_index + 1)} · ${memberStatusLabel(member)}`;
        return (
          <span
            key={member.id}
            className={cn(
              "block h-[4px] min-w-0 flex-1 rounded-pill transition-colors duration-150 ease-optical",
              memberStripSegmentClass(member.status),
            )}
            data-candidate-index={member.batch_index}
            data-candidate-status={member.status}
            title={label}
          />
        );
      })}
    </div>
  );
}

export interface TaskMemberBreakdownProps {
  unit: TaskUnit;
  taskControl: Pick<
    TaskActionController,
    | "pendingUnitActions"
    | "pendingMemberActions"
    | "memberActionErrors"
    | "memberActionNotices"
    | "onMemberAction"
    | "onDismissMemberFeedback"
  >;
  defaultOpen?: boolean;
  compact?: boolean;
  hideRetry?: boolean;
}

export function TaskMemberBreakdown({
  unit,
  taskControl,
  defaultOpen = false,
  compact = false,
  hideRetry = false,
}: TaskMemberBreakdownProps): React.JSX.Element | null {
  const { messages } = useLocale();
  if (unit.requested_count <= 1 || unit.members.length === 0) return null;
  const unitPending = taskControl.pendingUnitActions[unit.key];

  return (
    <Collapsible
      defaultOpen={defaultOpen}
      className={cn("border-t border-border-subtle/70", compact ? "mx-2 pb-1.5" : "mx-2.5 pb-2")}
      onClick={(event) => event.stopPropagation()}
    >
      <CollapsibleTrigger
        type="button"
        className="flex min-h-[26px] w-full items-center justify-between gap-2 px-0.5 py-1 text-[11px] font-medium text-ink-muted hover:text-ink-secondary"
        data-testid={`task-candidates-toggle-${unit.id}`}
      >
        <span className="inline-flex items-center gap-1.5">
          <span>{messages.tasksCandidatesToggle()}</span>
          <span className="font-mono text-[11px] tabular-nums opacity-80">
            {messages.tasksStatusPartialSucceededCount(unit.succeeded_count, unit.requested_count)}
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
          {unit.members.map((member) => (
            <TaskMemberRow
              key={member.id}
              unitID={unit.id}
              member={member}
              compact={compact}
              unitBusy={unitPending !== undefined}
              pendingAction={taskControl.pendingMemberActions[member.id]}
              error={taskControl.memberActionErrors[member.id]}
              notice={taskControl.memberActionNotices[member.id]}
              hideRetry={hideRetry}
              onAction={taskControl.onMemberAction}
              onDismissFeedback={taskControl.onDismissMemberFeedback}
            />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

interface TaskMemberRowProps {
  unitID: string;
  member: TaskSummary;
  compact: boolean;
  unitBusy: boolean;
  pendingAction: MemberLevelAction | undefined;
  error: TaskActionFailure | undefined;
  notice: TaskActionNotice | undefined;
  hideRetry?: boolean;
  onAction: (action: MemberLevelAction, taskID: string) => void;
  onDismissFeedback: (taskID: string) => void;
}

function TaskMemberRow({
  unitID,
  member,
  compact,
  unitBusy,
  pendingAction,
  error,
  notice,
  hideRetry = false,
  onAction,
  onDismissFeedback,
}: TaskMemberRowProps): React.JSX.Element {
  const { messages } = useLocale();
  const errorMessage = useTaskErrorMessage(member);
  const actions = (member.allowed_actions as MemberLevelAction[]).filter(
    (action) => !(hideRetry && action === "retry"),
  );
  const disabled = unitBusy || pendingAction !== undefined;
  const displayIndex = member.batch_index + 1;
  const showReason =
    (member.status === "failed" || member.status === "uncertain") && Boolean(errorMessage);
  const badgeText =
    member.status === "succeeded" && member.version_number > 0
      ? messages.tasksCandidateVersionBadge(member.version_number)
      : memberStatusLabel(member);

  return (
    <li
      className={cn(
        "flex flex-col gap-1.5 rounded-sm border border-rim-resting/80 bg-sunken/70 px-2",
        compact ? "py-1" : "py-1.5",
      )}
      data-testid={`task-candidate-${unitID}-${member.batch_index}`}
      data-candidate-status={member.status}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
          {messages.tasksCandidateLabel(displayIndex)}
        </span>
        <Chip
          size="xs"
          tabular
          variant={memberChipVariant(member.status)}
          className={cn(
            "h-[18px] flex-none rounded-pill px-1.5 text-[11px] leading-none font-medium",
            member.status === "succeeded" && "border-0 bg-status-done-soft text-status-done",
            member.status === "succeeded" && member.version_number > 0 ? "font-mono" : "font-sans",
          )}
        >
          {badgeText}
        </Chip>
      </div>

      {showReason ? (
        <p
          className={cn(
            "m-0 text-[11px] leading-[1.4] [overflow-wrap:anywhere]",
            member.status === "failed" ? "text-status-failed" : "text-status-warning",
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
              data-testid={`task-candidate-action-${action}-${unitID}-${member.batch_index}`}
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, member.id);
              }}
            >
              {pendingAction === action ? <LoaderCircle className="spin" size={11} /> : null}
              {TASK_ACTION_LABELS[action]}
            </Button>
          ))}
        </div>
      ) : null}

      {notice ? (
        <MemberActionNoticeInline
          taskID={member.id}
          notice={notice}
          testID={`task-candidate-notice-${unitID}-${member.batch_index}`}
          onDismiss={onDismissFeedback}
        />
      ) : null}

      {error ? (
        <MemberActionErrorInline
          member={member}
          failure={error}
          disabled={disabled}
          pendingAction={pendingAction}
          hideRetry={hideRetry}
          testID={`task-candidate-error-${unitID}-${member.batch_index}`}
          onRetry={onAction}
          onDismiss={onDismissFeedback}
        />
      ) : null}
    </li>
  );
}
