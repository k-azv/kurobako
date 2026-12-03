import { TaskActionErrorNotice } from "@/components/tasks/TaskFeedback";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import {
  TASK_ACTION_LABELS,
  taskStatusLabel,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";

export interface ConfigurationTaskBarProps {
  activeTask: TaskSummary;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError?: TaskActionFailure;
  onTaskActionErrorDismiss: (taskID: string) => void;
}

export function ConfigurationTaskBar({
  activeTask,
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
      data-task-status={activeTask.status}
      aria-live="polite"
    >
      <div className="configuration-task-row">
        <span className="configuration-task-status">
          {activeTask.status === "uncertain" ? (
            <CircleAlert size={13} />
          ) : (
            <LoaderCircle className="spin" size={13} />
          )}
          <span>{taskStatusLabel(activeTask)}</span>
          {activeTask.status === "uncertain" && activeTask.error_message ? (
            <span className="configuration-task-reason" title={activeTask.error_message}>
              {activeTask.error_message}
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
                    void onTaskAction?.(action, activeTask.id);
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
          task={activeTask}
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
}
