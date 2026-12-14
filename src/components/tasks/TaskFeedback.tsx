import { CircleAlert, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  canRetryTaskAction,
  TASK_ACTION_LABELS,
  taskFailureGuidance,
  useTaskErrorMessage,
  type TaskAction,
  type TaskActionFailure,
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
  const actionLabel = TASK_ACTION_LABELS[failure.action];
  const retryable = canRetryTaskAction(task, failure);
  const retryLabel = failure.action === "refresh" ? "重新查询" : `重试${actionLabel}`;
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
        {actionLabel}失败：{failure.message}
      </span>
      <span className="inline-flex flex-none items-center gap-0.5">
        {retryable ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6! min-w-6! px-[7px]! text-[11px]! font-semibold text-ink-secondary! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary! disabled:cursor-wait"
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
          aria-label={`关闭${actionLabel}失败提示`}
          title="关闭提示"
          onClick={() => onDismiss(task.id)}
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

const guidanceActionLabels: Record<TaskFailureRecoveryAction, string> = {
  "edit-config": "修改配置",
  providers: "打开服务商",
};

export function TaskFailureGuidance({
  task,
  compact = false,
  onEditConfig,
  onOpenProviders,
}: TaskFailureGuidanceProps): React.JSX.Element | null {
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
      aria-label="生成失败恢复建议"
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
              {guidanceActionLabels[action]}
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
            查看技术详情
          </summary>
          <p className="mt-1 mb-0 select-text [overflow-wrap:anywhere]">{technicalMessage}</p>
        </details>
      ) : null}
    </section>
  );
}
