import { memo } from "react";
import { TaskActionErrorNotice } from "@/components/tasks/TaskFeedback";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import {
  TASK_ACTION_LABELS,
  isTerminalTaskStatus,
  taskStatusLabel,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";

export interface ConfigurationTaskBarProps {
  task: TaskSummary;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError?: TaskActionFailure;
  onTaskActionErrorDismiss: (taskID: string) => void;
}

export const ConfigurationTaskBar = memo(function ConfigurationTaskBar({
  task,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  onTaskActionErrorDismiss,
}: ConfigurationTaskBarProps): React.JSX.Element {
  return (
    <div
      className="configuration-task-bar"
      data-testid="configuration-task-bar"
      data-task-status={task.status}
      aria-live="polite"
    >
      <div className="configuration-task-row">
        <span className="configuration-task-status">
          {task.status === "uncertain" || isTerminalTaskStatus(task.status) ? (
            <CircleAlert size={13} />
          ) : (
            <LoaderCircle className="spin" size={13} />
          )}
          <span>{taskStatusLabel(task)}</span>
          {task.status === "uncertain" && task.error_message ? (
            <span className="configuration-task-reason" title={task.error_message}>
              {task.error_message}
            </span>
          ) : null}
        </span>
        {taskActions.length ? (
          <span className="configuration-task-actions">
            {taskActions.map((action) => {
              const pending = pendingTaskAction === action;
              return (
                <button
                  key={action}
                  type="button"
                  data-testid={`dock-task-action-${action}`}
                  disabled={pendingTaskAction !== undefined || !onTaskAction}
                  onClick={() => {
                    void onTaskAction?.(action, task.id);
                  }}
                >
                  {pending ? <LoaderCircle className="spin" size={11} /> : null}
                  <span>{TASK_ACTION_LABELS[action]}</span>
                </button>
              );
            })}
          </span>
        ) : null}
      </div>
      {taskActionError ? (
        <TaskActionErrorNotice
          compact
          task={task}
          failure={taskActionError}
          pendingAction={pendingTaskAction}
          onRetry={(action, taskID) => {
            void onTaskAction?.(action, taskID);
          }}
          onDismiss={onTaskActionErrorDismiss}
        />
      ) : null}
    </div>
  );
});
