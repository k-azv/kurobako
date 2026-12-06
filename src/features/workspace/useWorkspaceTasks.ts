import type { OpenProviderManagerOptions } from "@/features/providers/ProviderManagerContext";
import type { ProjectTaskView, TaskAction, TaskActionFailure } from "@/lib/taskState";
import { executeTaskAction } from "@/lib/taskState";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Generation, type TaskSummary } from "@/mygo";
import { translateTaskActionError } from "@/lib/errorMessages";
import {
  WorkspaceTaskCoordinator,
  type WorkspaceTaskActionResult,
} from "./workspaceTaskCoordinator";

interface UseWorkspaceTasksOptions {
  projectID: string;
  setTaskListOpen: Dispatch<SetStateAction<boolean>>;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  focusCanvasNode: (nodeID: string, options?: { openDraft?: boolean }) => boolean;
}

interface TaskAbandonGuard {
  task: TaskSummary | null;
  pendingAction: TaskAction | undefined;
  open: (taskID: string) => void;
  close: () => void;
  refresh: (taskID: string) => Promise<WorkspaceTaskActionResult>;
  confirm: (taskID: string) => Promise<WorkspaceTaskActionResult>;
}

function useTaskAbandonGuard(
  taskView: ProjectTaskView,
  pendingTaskActions: Readonly<Record<string, TaskAction>>,
  taskCoordinator: WorkspaceTaskCoordinator,
): TaskAbandonGuard {
  const [taskID, setTaskID] = useState<string | null>(null);
  const task =
    [...taskView.pinnedTasks, ...taskView.recentCompletedTasks].find(
      (value) => value.id === taskID,
    ) ?? null;
  useEffect(() => {
    if (taskID && !task) setTaskID(null);
  }, [task, taskID]);
  const open = useCallback((nextTaskID: string) => setTaskID(nextTaskID), []);
  const close = useCallback(() => setTaskID(null), []);
  const refresh = useCallback(
    (targetTaskID: string) => taskCoordinator.runTaskAction("refresh", targetTaskID),
    [taskCoordinator],
  );
  const confirm = useCallback(
    (targetTaskID: string) => taskCoordinator.runTaskAction("abandon", targetTaskID),
    [taskCoordinator],
  );
  return {
    task,
    pendingAction: task ? pendingTaskActions[task.id] : undefined,
    open,
    close,
    refresh,
    confirm,
  };
}

export interface WorkspaceTasksResult {
  taskCoordinator: WorkspaceTaskCoordinator;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskListError: string;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskDraft: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  abandonTask: TaskSummary | null;
  abandonTaskAction: TaskAction | undefined;
  closeAbandonDialog: () => void;
  refreshAbandonTask: (taskID: string) => Promise<WorkspaceTaskActionResult>;
  confirmAbandonTask: (taskID: string) => Promise<WorkspaceTaskActionResult>;
}

export function useWorkspaceTasks({
  projectID,
  setTaskListOpen,
  openProviderManager,
  focusCanvasNode,
}: UseWorkspaceTasksOptions): WorkspaceTasksResult {
  const taskCoordinator = useMemo(
    () =>
      new WorkspaceTaskCoordinator({
        projectID,
        listTasks: (id) => Generation.listProjectTasks(id),
        executeTaskAction: (action, taskID) => executeTaskAction(action, taskID),
        formatError: translateTaskActionError,
      }),
    [projectID],
  );
  const { taskView, pendingTaskActions, taskActionErrors, taskListError } = useSyncExternalStore(
    taskCoordinator.subscribe,
    taskCoordinator.getSnapshot,
  );
  const abandon = useTaskAbandonGuard(taskView, pendingTaskActions, taskCoordinator);
  const openAbandon = abandon.open;

  const focusTaskNode = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID)) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );
  const openTaskDraft = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID, { openDraft: true })) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );
  const requestTaskAction = useCallback(
    (action: TaskAction, taskID: string) => {
      if (action === "abandon") {
        openAbandon(taskID);
        return;
      }
      void taskCoordinator.runTaskAction(action, taskID);
    },
    [openAbandon, taskCoordinator],
  );
  const openProvidersFromTask = useCallback(() => {
    setTaskListOpen(false);
    openProviderManager();
  }, [openProviderManager, setTaskListOpen]);

  const dismissTaskActionError = useCallback(
    (taskID: string) => {
      taskCoordinator.clearTaskActionError(taskID);
    },
    [taskCoordinator],
  );
  const dismissTask = useCallback(
    (taskID: string) => {
      taskCoordinator.dismissTask(taskID);
    },
    [taskCoordinator],
  );
  const clearFinishedTasks = useCallback(() => {
    taskCoordinator.clearFinishedTasks();
  }, [taskCoordinator]);
  return {
    taskCoordinator,
    taskView,
    pendingTaskActions,
    taskActionErrors,
    taskListError,
    requestTaskAction,
    focusTaskNode,
    openTaskDraft,
    openProvidersFromTask,
    dismissTaskActionError,
    dismissTask,
    clearFinishedTasks,
    abandonTask: abandon.task,
    abandonTaskAction: abandon.pendingAction,
    closeAbandonDialog: abandon.close,
    refreshAbandonTask: abandon.refresh,
    confirmAbandonTask: abandon.confirm,
  };
}
