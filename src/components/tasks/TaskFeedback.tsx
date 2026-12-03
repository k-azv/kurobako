import { CircleAlert, XIcon } from "@/components/ui/icons";
import {
  canRetryTaskAction,
  TASK_ACTION_LABELS,
  taskFailureGuidance,
  type TaskAction,
  type TaskActionFailure,
  type TaskFailureRecoveryAction,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";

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
      className={compact ? "task-action-error task-action-error--compact" : "task-action-error"}
      data-testid={`task-action-error-${task.id}`}
      data-task-action={failure.action}
      role="alert"
      onClick={(event) => event.stopPropagation()}
    >
      <CircleAlert size={12} aria-hidden="true" />
      <span className="task-action-error-message">
        {actionLabel}失败：{failure.message}
      </span>
      <span className="task-action-error-actions">
        {retryable ? (
          <button
            type="button"
            data-testid={`task-action-error-retry-${task.id}`}
            disabled={pendingAction !== undefined}
            onClick={() => onRetry(failure.action, task.id)}
          >
            {retryLabel}
          </button>
        ) : null}
        <button
          className="task-action-error-dismiss"
          type="button"
          data-testid={`task-action-error-dismiss-${task.id}`}
          aria-label={`关闭${actionLabel}失败提示`}
          title="关闭提示"
          onClick={() => onDismiss(task.id)}
        >
          <XIcon size={11} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

export interface TaskFailureGuidanceProps {
  task: TaskSummary;
  compact?: boolean;
  onEditDraft?: (nodeID: string) => void;
  onResubmit?: (nodeID: string) => void;
  onOpenProviders?: () => void;
}

const guidanceActionLabels: Record<TaskFailureRecoveryAction, string> = {
  "edit-draft": "修改草稿",
  resubmit: "重新提交",
  providers: "打开服务商",
};

export function TaskFailureGuidance({
  task,
  compact = false,
  onEditDraft,
  onResubmit,
  onOpenProviders,
}: TaskFailureGuidanceProps): React.JSX.Element | null {
  const guidance = taskFailureGuidance(task);
  if (!guidance) return null;
  const callbacks: Record<TaskFailureRecoveryAction, (() => void) | undefined> = {
    "edit-draft": onEditDraft ? () => onEditDraft(task.node_id) : undefined,
    resubmit: onResubmit ? () => onResubmit(task.node_id) : undefined,
    providers: onOpenProviders,
  };
  const availableActions = guidance.actions.filter((action) => callbacks[action]);
  const technicalMessage = task.error_message.trim();
  return (
    <section
      className={
        compact ? "task-failure-guidance task-failure-guidance--compact" : "task-failure-guidance"
      }
      data-testid={`task-failure-guidance-${task.id}`}
      data-failure-kind={guidance.kind}
      aria-label="生成失败恢复建议"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="task-failure-guidance-copy">
        <CircleAlert size={13} aria-hidden="true" />
        <p>{guidance.message}</p>
      </div>
      {availableActions.length ? (
        <div className="task-failure-guidance-actions">
          {availableActions.map((action) => (
            <button
              key={action}
              type="button"
              data-testid={`task-failure-${action}-${task.id}`}
              onClick={callbacks[action]}
            >
              {guidanceActionLabels[action]}
            </button>
          ))}
        </div>
      ) : null}
      {technicalMessage ? (
        <details className="task-failure-details" data-testid={`task-failure-details-${task.id}`}>
          <summary>查看技术详情</summary>
          <p>{technicalMessage}</p>
        </details>
      ) : null}
    </section>
  );
}
