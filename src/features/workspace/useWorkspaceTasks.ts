import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TaskActionResult } from "@/components/tasks/TaskAbandonDialog";
import type { StoppedTextDecision } from "@/components/tasks/TextStopDecisionDialog";
import { api, formatApiError, type CancelTaskResult, type TaskSummary } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { activeMessages } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  deriveProjectTaskView,
  isTerminalTaskStatus,
  taskActionNoticeForCancel,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";

const EMPTY_TASKS: TaskSummary[] = [];

type ExecutableTaskAction = Exclude<TaskAction, "stop" | "open_settings">;

type GenerationTaskActionResult =
  | { kind: "task"; task: TaskSummary }
  | { kind: "cancel"; result: CancelTaskResult };

async function runGenerationTaskAction(
  action: ExecutableTaskAction,
  taskID: string,
): Promise<GenerationTaskActionResult> {
  switch (action) {
    case "withdraw":
      return { kind: "task", task: await api.generation.withdrawTask(taskID) };
    case "cancel":
      return { kind: "cancel", result: await api.generation.cancelTask(taskID) };
    case "refresh":
      return { kind: "task", task: await api.generation.refreshTask(taskID) };
    case "abandon":
      return { kind: "task", task: await api.generation.abandonTask(taskID) };
  }
}

interface UseWorkspaceTasksOptions {
  projectID: string;
  setTaskListOpen: Dispatch<SetStateAction<boolean>>;
  openProviderManager: () => void;
  focusCanvasNode: (nodeID: string, options?: { openConfig?: boolean }) => boolean;
}

interface TextStopDecisionState {
  taskID: string;
  task: TaskSummary;
  frozenText: string;
}

export interface WorkspaceTasksResult {
  taskView: ProjectTaskView;
  tasksReady: boolean;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  taskListError: string;
  isRetryingTaskList: boolean;
  retryTaskList: () => void;
  refreshOnOpen: () => void;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskConfig: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  abandonTask: TaskSummary | null;
  abandonTaskAction: TaskAction | undefined;
  closeAbandonDialog: () => void;
  refreshAbandonTask: (taskID: string) => Promise<TaskActionResult>;
  confirmAbandonTask: (taskID: string) => Promise<TaskActionResult>;
  stopDecision: TextStopDecisionState | null;
  resolveStopDecision: (decision: StoppedTextDecision) => Promise<TaskActionResult>;
}

export function useWorkspaceTasks({
  projectID,
  setTaskListOpen,
  openProviderManager,
  focusCanvasNode,
}: UseWorkspaceTasksOptions): WorkspaceTasksResult {
  const queryClient = useQueryClient();
  const tasksQuery = useQuery({
    queryKey: queryKeys.tasks.project(projectID),
    queryFn: () =>
      fetchWithTopicFreshness("tasks", () => api.generation.listProjectTasks(projectID)),
  });
  const tasks = tasksQuery.data ?? EMPTY_TASKS;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const [dismissedTaskIDs, setDismissedTaskIDs] = useState<Set<string>>(() => new Set());
  const [pendingTaskActions, setPendingTaskActions] = useState<Record<string, TaskAction>>({});
  const [taskActionErrors, setTaskActionErrors] = useState<Record<string, TaskActionFailure>>({});
  const [taskActionNotices, setTaskActionNotices] = useState<Record<string, TaskActionNotice>>({});
  const [abandonTaskID, setAbandonTaskID] = useState<string | null>(null);
  const [stopDecision, setStopDecision] = useState<TextStopDecisionState | null>(null);
  const stopDecisionRef = useRef(stopDecision);
  stopDecisionRef.current = stopDecision;
  const inFlightRef = useRef(new Map<string, TaskAction>());

  const taskView = useMemo(
    () => deriveProjectTaskView(tasks, dismissedTaskIDs),
    [dismissedTaskIDs, tasks],
  );
  const taskViewRef = useRef(taskView);
  taskViewRef.current = taskView;

  const runningTextTaskKey = useMemo(
    () =>
      tasks
        .filter((task) => task.node_kind === "text" && task.status === "running")
        .map((task) => task.id)
        .sort()
        .join("|"),
    [tasks],
  );

  useEffect(() => {
    if (!runningTextTaskKey) return;
    let active = true;
    for (const taskID of runningTextTaskKey.split("|")) {
      void api.generation.attachTextTaskStream(taskID).then(
        (snapshot) => {
          if (!active || !snapshot.attached || snapshot.phase !== "awaiting_decision") return;
          const task = tasksRef.current.find((item) => item.id === taskID);
          if (!task) return;
          const frozenText = snapshot.frozen_text ?? snapshot.text ?? "";
          setStopDecision((current) => current ?? { taskID, task, frozenText });
        },
        () => {},
      );
    }
    return () => {
      active = false;
    };
  }, [projectID, runningTextTaskKey]);

  const abandonTask = useMemo(
    () =>
      [...taskView.pinnedTasks, ...taskView.recentCompletedTasks].find(
        (value) => value.id === abandonTaskID,
      ) ?? null,
    [abandonTaskID, taskView.pinnedTasks, taskView.recentCompletedTasks],
  );

  useEffect(() => {
    if (abandonTaskID && !abandonTask) setAbandonTaskID(null);
  }, [abandonTask, abandonTaskID]);

  const setActionError = useCallback((taskID: string, failure: TaskActionFailure | undefined) => {
    setTaskActionErrors((current) => {
      if (!failure && !(taskID in current)) return current;
      const next = { ...current };
      if (failure) next[taskID] = failure;
      else delete next[taskID];
      return next;
    });
  }, []);

  const applyTaskResult = useCallback(
    (updated: TaskSummary): TaskSummary => {
      let effective = updated;
      queryClient.setQueryData<TaskSummary[]>(queryKeys.tasks.project(projectID), (current) => {
        const list = current ?? [];
        const cached = list.find((item) => item.id === updated.id);
        // 缓存已处于终态时拒绝被迟到的手动动作响应（如 archiving）倒退覆写
        if (cached && isTerminalTaskStatus(cached.status)) {
          effective = cached;
          return current;
        }
        return cached
          ? list.map((item) => (item.id === updated.id ? updated : item))
          : [updated, ...list];
      });
      return effective;
    },
    [projectID, queryClient],
  );

  const setActionNotice = useCallback((taskID: string, notice: TaskActionNotice | undefined) => {
    setTaskActionNotices((current) => {
      if (!notice && !(taskID in current)) return current;
      const next = { ...current };
      if (notice) next[taskID] = notice;
      else delete next[taskID];
      return next;
    });
  }, []);

  const executeAction = useCallback(
    async (executable: ExecutableTaskAction, taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID)) return {};
      const existing = tasksRef.current.find((value) => value.id === taskID);
      if (existing && !existing.allowed_actions.includes(executable)) {
        const message = activeMessages().workspaceTaskActionStateStale(
          TASK_ACTION_LABELS[executable],
        );
        setActionError(taskID, { action: executable, message });
        return { error: message };
      }

      inFlightRef.current.set(taskID, executable);
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
      setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
      try {
        const outcome = await runGenerationTaskAction(executable, taskID);
        const updated = outcome.kind === "cancel" ? outcome.result.task : outcome.task;
        if (outcome.kind === "cancel") {
          setActionNotice(taskID, taskActionNoticeForCancel(outcome.result.outcome));
        }
        return { task: applyTaskResult(updated) };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setActionError(taskID, { action: executable, message });
        setActionNotice(taskID, undefined);
        return { error: message };
      } finally {
        inFlightRef.current.delete(taskID);
        setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient, setActionError, setActionNotice],
  );

  const executeStopAction = useCallback(
    async (taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID)) return {};
      const existing = tasksRef.current.find((value) => value.id === taskID);
      if (existing && !existing.allowed_actions.includes("stop")) {
        const message = activeMessages().workspaceTaskActionStateStale(TASK_ACTION_LABELS.stop);
        setActionError(taskID, { action: "stop", message });
        return { error: message };
      }
      inFlightRef.current.set(taskID, "stop");
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
      setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
      try {
        const result = await api.generation.stopTextTask(taskID);
        const effectiveTask = applyTaskResult(result.task);
        if (result.outcome === "awaiting_decision") {
          setStopDecision({
            taskID,
            task: result.task,
            frozenText: result.frozen_text ?? "",
          });
        } else {
          setStopDecision((current) => (current?.taskID === taskID ? null : current));
        }
        return { task: effectiveTask };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setActionError(taskID, { action: "stop", message });
        return { error: message };
      } finally {
        inFlightRef.current.delete(taskID);
        setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient, setActionError, setActionNotice],
  );

  const resolveStopDecision = useCallback(
    async (decision: StoppedTextDecision): Promise<TaskActionResult> => {
      const current = stopDecisionRef.current;
      if (!current) return {};
      const taskID = current.taskID;
      try {
        const updated = await api.generation.resolveStoppedTextTask(taskID, decision);
        const effectiveTask = applyTaskResult(updated);
        setStopDecision((existing) => (existing?.taskID === taskID ? null : existing));
        return { task: effectiveTask };
      } catch (cause) {
        return { error: formatApiError(cause, "task") };
      } finally {
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient],
  );

  const refetchTasks = tasksQuery.refetch;
  const refreshOnOpen = useCallback(() => {
    void refetchTasks();
  }, [refetchTasks]);
  const retryTaskList = useCallback(() => {
    void refetchTasks();
  }, [refetchTasks]);

  const focusTaskNode = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID)) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );

  const openTaskConfig = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID, { openConfig: true })) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );

  const openProvidersFromTask = useCallback(() => {
    setTaskListOpen(false);
    openProviderManager();
  }, [openProviderManager, setTaskListOpen]);

  const requestTaskAction = useCallback(
    (action: TaskAction, taskID: string) => {
      switch (action) {
        case "open_settings":
          openProvidersFromTask();
          return;
        case "abandon":
          setAbandonTaskID(taskID);
          return;
        case "stop":
          void executeStopAction(taskID);
          return;
        case "withdraw":
        case "cancel":
        case "refresh":
          void executeAction(action, taskID);
          return;
      }
    },
    [executeAction, executeStopAction, openProvidersFromTask],
  );

  const dismissTaskActionError = useCallback(
    (taskID: string) => {
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
    },
    [setActionError, setActionNotice],
  );

  const dismissTask = useCallback((taskID: string) => {
    setDismissedTaskIDs((current) => {
      if (current.has(taskID)) return current;
      const next = new Set(current);
      next.add(taskID);
      return next;
    });
  }, []);

  const clearFinishedTasks = useCallback(() => {
    const clearable = taskViewRef.current.clearableCompletedIDs;
    setDismissedTaskIDs((current) => {
      let changed = false;
      const next = new Set(current);
      for (const taskID of clearable) {
        if (next.has(taskID)) continue;
        next.add(taskID);
        changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  const closeAbandonDialog = useCallback(() => setAbandonTaskID(null), []);
  const refreshAbandonTask = useCallback(
    (targetTaskID: string) => executeAction("refresh", targetTaskID),
    [executeAction],
  );
  const confirmAbandonTask = useCallback(
    (targetTaskID: string) => executeAction("abandon", targetTaskID),
    [executeAction],
  );

  return {
    taskView,
    tasksReady: tasksQuery.isSuccess,
    pendingTaskActions,
    taskActionErrors,
    taskActionNotices,
    taskListError: tasksQuery.isError ? formatApiError(tasksQuery.error, "task") : "",
    isRetryingTaskList: tasksQuery.isFetching,
    retryTaskList,
    refreshOnOpen,
    requestTaskAction,
    focusTaskNode,
    openTaskConfig,
    openProvidersFromTask,
    dismissTaskActionError,
    dismissTask,
    clearFinishedTasks,
    abandonTask,
    abandonTaskAction: abandonTask ? pendingTaskActions[abandonTask.id] : undefined,
    closeAbandonDialog,
    refreshAbandonTask,
    confirmAbandonTask,
    stopDecision,
    resolveStopDecision,
  };
}
