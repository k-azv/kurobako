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
import type { AbandonTarget, TaskActionResult } from "@/components/tasks/TaskAbandonDialog";
import type { StoppedTextDecision } from "@/components/tasks/TextStopDecisionDialog";
import { api, formatApiError, type CancelTaskResult, type TaskSummary } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import type {
  CanvasNodeProjectionMap,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import type { LocalMediaReloadError } from "@/lib/localMediaJobs";
import {
  TASK_ACTION_LABELS,
  candidateActionKey,
  deriveProjectTaskView,
  deriveUnifiedTaskListView,
  hasPendingCandidateAction,
  reconcileTaskActionResult,
  taskActionNoticeForCancel,
  type CandidateLevelAction,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskLevelAction,
  type UnifiedTaskListView,
} from "@/lib/taskState";
import type { LocalMediaJobControl } from "./TaskListPopover";
import { useLocalMediaJobs } from "./useLocalMediaJobs";

const EMPTY_TASKS: TaskSummary[] = [];

type ExecutableTaskAction = Exclude<TaskLevelAction, "stop" | "open_settings">;
type ExecutableCandidateAction = Exclude<CandidateLevelAction, "open_settings">;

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
    case "retry_failed":
      return { kind: "task", task: await api.generation.retryFailedCandidates(taskID) };
  }
}

async function runGenerationCandidateAction(
  action: ExecutableCandidateAction,
  taskID: string,
  candidateIndex: number,
): Promise<GenerationTaskActionResult> {
  switch (action) {
    case "withdraw":
      return {
        kind: "task",
        task: await api.generation.withdrawCandidate(taskID, candidateIndex),
      };
    case "cancel":
      return {
        kind: "cancel",
        result: await api.generation.cancelCandidate(taskID, candidateIndex),
      };
    case "refresh":
      return {
        kind: "task",
        task: await api.generation.refreshCandidate(taskID, candidateIndex),
      };
    case "abandon":
      return {
        kind: "task",
        task: await api.generation.abandonCandidate(taskID, candidateIndex),
      };
    case "retry":
      return {
        kind: "task",
        task: await api.generation.retryCandidate(taskID, candidateIndex),
      };
  }
}

interface UseWorkspaceTasksOptions {
  projectID: string;
  setTaskListOpen: Dispatch<SetStateAction<boolean>>;
  openProviderManager: () => void;
  focusCanvasNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  nodeProjection: CanvasNodeProjectionMap;
  reloadCanvas: () => Promise<{ accepted: boolean; projection: CanvasNodeProjectionMap }>;
  showCanvasNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  setLocalMediaReloadError: (error: LocalMediaReloadError | null) => void;
}

interface TextStopDecisionState {
  taskID: string;
  task: TaskSummary;
  frozenText: string;
}

export interface WorkspaceTasksResult {
  taskView: ProjectTaskView;
  unifiedTaskView: UnifiedTaskListView;
  tasksReady: boolean;
  taskControl: TaskActionController;
  localJobControl: LocalMediaJobControl;
  pendingTaskActions: Readonly<Record<string, TaskLevelAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  taskListError: string;
  isRetryingTaskList: boolean;
  retryTaskList: () => void;
  refreshOnOpen: () => void;
  requestTaskAction: (action: TaskLevelAction, taskID: string) => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskConfig: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  abandonTarget: AbandonTarget | null;
  abandonTask: TaskSummary | null;
  abandonPendingAction: TaskAction | undefined;
  closeAbandonDialog: () => void;
  refreshAbandonTarget: (target: AbandonTarget) => Promise<TaskActionResult>;
  confirmAbandonTarget: (target: AbandonTarget) => Promise<TaskActionResult>;
  stopDecision: TextStopDecisionState | null;
  resolveStopDecision: (decision: StoppedTextDecision) => Promise<TaskActionResult>;
}

export function useWorkspaceTasks({
  projectID,
  setTaskListOpen,
  openProviderManager,
  focusCanvasNode,
  nodeProjection,
  reloadCanvas,
  showCanvasNotice,
  setLocalMediaReloadError,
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
  const [pendingTaskActions, setPendingTaskActions] = useState<Record<string, TaskLevelAction>>({});
  const [taskActionErrors, setTaskActionErrors] = useState<Record<string, TaskActionFailure>>({});
  const [taskActionNotices, setTaskActionNotices] = useState<Record<string, TaskActionNotice>>({});
  const [pendingCandidateActions, setPendingCandidateActions] = useState<
    Record<string, CandidateLevelAction>
  >({});
  const [candidateActionErrors, setCandidateActionErrors] = useState<
    Record<string, TaskActionFailure>
  >({});
  const [candidateActionNotices, setCandidateActionNotices] = useState<
    Record<string, TaskActionNotice>
  >({});
  const [abandonTarget, setAbandonTarget] = useState<AbandonTarget | null>(null);
  const [stopDecision, setStopDecision] = useState<TextStopDecisionState | null>(null);
  const stopDecisionRef = useRef(stopDecision);
  stopDecisionRef.current = stopDecision;
  const inFlightRef = useRef(new Map<string, TaskLevelAction>());
  const candidateInFlightRef = useRef(new Map<string, CandidateLevelAction>());

  const closeTaskList = useCallback(() => {
    setTaskListOpen(false);
  }, [setTaskListOpen]);

  const {
    localJobs,
    dismissedLocalJobIDs,
    localJobControl,
    localJobsError,
    isFetchingLocalJobs,
    refreshLocalJobs,
    clearLocalJobs,
  } = useLocalMediaJobs({
    projectID,
    nodeProjection,
    reloadCanvas,
    showCanvasNotice,
    setLocalMediaReloadError,
    focusCanvasNode,
    closeTaskList,
  });

  const taskView = useMemo(
    () => deriveProjectTaskView(tasks, dismissedTaskIDs),
    [dismissedTaskIDs, tasks],
  );
  const unifiedTaskView = useMemo(
    () => deriveUnifiedTaskListView(taskView, localJobs, dismissedLocalJobIDs),
    [dismissedLocalJobIDs, localJobs, taskView],
  );
  const unifiedTaskViewRef = useRef(unifiedTaskView);
  unifiedTaskViewRef.current = unifiedTaskView;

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
    () => (abandonTarget ? (taskView.tasksByID.get(abandonTarget.taskID) ?? null) : null),
    [abandonTarget, taskView.tasksByID],
  );

  useEffect(() => {
    if (!abandonTarget) return;
    if (!abandonTask) {
      setAbandonTarget(null);
      return;
    }
    if (
      abandonTarget.kind === "candidate" &&
      !abandonTask.candidates.some((item) => item.candidate_index === abandonTarget.candidateIndex)
    ) {
      setAbandonTarget(null);
    }
  }, [abandonTarget, abandonTask]);

  const hasInFlightCandidateForTask = useCallback(
    (taskID: string): boolean => hasPendingCandidateAction(taskID, candidateInFlightRef.current),
    [],
  );

  const setActionError = useCallback((taskID: string, failure: TaskActionFailure | undefined) => {
    setTaskActionErrors((current) => {
      if (!failure && !(taskID in current)) return current;
      const next = { ...current };
      if (failure) next[taskID] = failure;
      else delete next[taskID];
      return next;
    });
  }, []);

  const setActionNotice = useCallback((taskID: string, notice: TaskActionNotice | undefined) => {
    setTaskActionNotices((current) => {
      if (!notice && !(taskID in current)) return current;
      const next = { ...current };
      if (notice) next[taskID] = notice;
      else delete next[taskID];
      return next;
    });
  }, []);

  const setCandidateError = useCallback((key: string, failure: TaskActionFailure | undefined) => {
    setCandidateActionErrors((current) => {
      if (!failure && !(key in current)) return current;
      const next = { ...current };
      if (failure) next[key] = failure;
      else delete next[key];
      return next;
    });
  }, []);

  const setCandidateNotice = useCallback((key: string, notice: TaskActionNotice | undefined) => {
    setCandidateActionNotices((current) => {
      if (!notice && !(key in current)) return current;
      const next = { ...current };
      if (notice) next[key] = notice;
      else delete next[key];
      return next;
    });
  }, []);

  const applyTaskResult = useCallback(
    (updated: TaskSummary, beforeTask?: TaskSummary, allowReopen = false): TaskSummary => {
      let effective = updated;
      queryClient.setQueryData<TaskSummary[]>(queryKeys.tasks.project(projectID), (current) => {
        const list = current ?? [];
        const cached = list.find((item) => item.id === updated.id);
        effective = reconcileTaskActionResult(cached, updated, beforeTask, { allowReopen });
        if (effective === cached) return current;
        return cached
          ? list.map((item) => (item.id === updated.id ? effective : item))
          : [effective, ...list];
      });
      return effective;
    },
    [projectID, queryClient],
  );

  const undismissTask = useCallback((taskID: string) => {
    setDismissedTaskIDs((current) => {
      if (!current.has(taskID)) return current;
      const next = new Set(current);
      next.delete(taskID);
      return next;
    });
  }, []);

  const executeAction = useCallback(
    async (executable: ExecutableTaskAction, taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID) || hasInFlightCandidateForTask(taskID)) return {};
      const beforeTask = tasksRef.current.find((value) => value.id === taskID);
      if (beforeTask && !beforeTask.allowed_actions.includes(executable)) {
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
        const allowReopen = executable === "retry_failed";
        if (allowReopen) {
          undismissTask(taskID);
        }
        if (outcome.kind === "cancel") {
          setActionNotice(taskID, taskActionNoticeForCancel(outcome.result.outcome));
        }
        return { task: applyTaskResult(updated, beforeTask, allowReopen) };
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
    [
      applyTaskResult,
      hasInFlightCandidateForTask,
      projectID,
      queryClient,
      setActionError,
      setActionNotice,
      undismissTask,
    ],
  );

  const executeCandidateAction = useCallback(
    async (
      executable: ExecutableCandidateAction,
      taskID: string,
      candidateIndex: number,
    ): Promise<TaskActionResult> => {
      const key = candidateActionKey(taskID, candidateIndex);
      if (inFlightRef.current.has(taskID) || candidateInFlightRef.current.has(key)) return {};
      const beforeTask = tasksRef.current.find((value) => value.id === taskID);
      const beforeCandidate = beforeTask?.candidates.find(
        (item) => item.candidate_index === candidateIndex,
      );
      if (beforeCandidate && !beforeCandidate.allowed_actions.includes(executable)) {
        const message = activeMessages().workspaceTaskActionStateStale(
          TASK_ACTION_LABELS[executable],
        );
        setCandidateError(key, { action: executable, message });
        return { error: message };
      }

      candidateInFlightRef.current.set(key, executable);
      setCandidateError(key, undefined);
      setCandidateNotice(key, undefined);
      setPendingCandidateActions(Object.fromEntries(candidateInFlightRef.current.entries()));
      try {
        const outcome = await runGenerationCandidateAction(executable, taskID, candidateIndex);
        const updated = outcome.kind === "cancel" ? outcome.result.task : outcome.task;
        const allowReopen = executable === "retry";
        if (allowReopen) {
          undismissTask(taskID);
        }
        if (outcome.kind === "cancel") {
          setCandidateNotice(key, taskActionNoticeForCancel(outcome.result.outcome));
        }
        return { task: applyTaskResult(updated, beforeTask, allowReopen) };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setCandidateError(key, { action: executable, message });
        setCandidateNotice(key, undefined);
        return { error: message };
      } finally {
        candidateInFlightRef.current.delete(key);
        setPendingCandidateActions(Object.fromEntries(candidateInFlightRef.current.entries()));
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient, setCandidateError, setCandidateNotice, undismissTask],
  );

  const executeStopAction = useCallback(
    async (taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID) || hasInFlightCandidateForTask(taskID)) return {};
      const beforeTask = tasksRef.current.find((value) => value.id === taskID);
      if (beforeTask && !beforeTask.allowed_actions.includes("stop")) {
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
        const effectiveTask = applyTaskResult(result.task, beforeTask);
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
    [
      applyTaskResult,
      hasInFlightCandidateForTask,
      projectID,
      queryClient,
      setActionError,
      setActionNotice,
    ],
  );

  const resolveStopDecision = useCallback(
    async (decision: StoppedTextDecision): Promise<TaskActionResult> => {
      const current = stopDecisionRef.current;
      if (!current) return {};
      const taskID = current.taskID;
      const beforeTask = tasksRef.current.find((value) => value.id === taskID);
      try {
        const updated = await api.generation.resolveStoppedTextTask(taskID, decision);
        const effectiveTask = applyTaskResult(updated, beforeTask);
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
    void refreshLocalJobs();
  }, [refetchTasks, refreshLocalJobs]);
  const retryTaskList = useCallback(() => {
    void refetchTasks();
    void refreshLocalJobs();
  }, [refetchTasks, refreshLocalJobs]);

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
    (action: TaskLevelAction, taskID: string) => {
      switch (action) {
        case "open_settings":
          openProvidersFromTask();
          return;
        case "abandon":
          setAbandonTarget({ kind: "task", taskID });
          return;
        case "stop":
          void executeStopAction(taskID);
          return;
        case "withdraw":
        case "cancel":
        case "refresh":
        case "retry_failed":
          void executeAction(action, taskID);
          return;
      }
    },
    [executeAction, executeStopAction, openProvidersFromTask],
  );

  const requestCandidateAction = useCallback(
    (action: CandidateLevelAction, taskID: string, candidateIndex: number) => {
      switch (action) {
        case "open_settings":
          openProvidersFromTask();
          return;
        case "abandon":
          setAbandonTarget({ kind: "candidate", taskID, candidateIndex });
          return;
        case "withdraw":
        case "cancel":
        case "refresh":
        case "retry":
          void executeCandidateAction(action, taskID, candidateIndex);
          return;
      }
    },
    [executeCandidateAction, openProvidersFromTask],
  );

  const dismissTaskActionError = useCallback(
    (taskID: string) => {
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
    },
    [setActionError, setActionNotice],
  );

  const dismissCandidateFeedback = useCallback(
    (taskID: string, candidateIndex: number) => {
      const key = candidateActionKey(taskID, candidateIndex);
      setCandidateError(key, undefined);
      setCandidateNotice(key, undefined);
    },
    [setCandidateError, setCandidateNotice],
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
    const { clearableGenerationTaskIDs, clearableLocalJobIDs } = unifiedTaskViewRef.current;
    if (clearableGenerationTaskIDs.length > 0) {
      setDismissedTaskIDs((current) => {
        let changed = false;
        const next = new Set(current);
        for (const taskID of clearableGenerationTaskIDs) {
          if (next.has(taskID)) continue;
          next.add(taskID);
          changed = true;
        }
        return changed ? next : current;
      });
    }
    clearLocalJobs(clearableLocalJobIDs);
  }, [clearLocalJobs]);

  const closeAbandonDialog = useCallback(() => setAbandonTarget(null), []);
  const refreshAbandonTarget = useCallback(
    (target: AbandonTarget) =>
      target.kind === "candidate"
        ? executeCandidateAction("refresh", target.taskID, target.candidateIndex)
        : executeAction("refresh", target.taskID),
    [executeAction, executeCandidateAction],
  );
  const confirmAbandonTarget = useCallback(
    (target: AbandonTarget) =>
      target.kind === "candidate"
        ? executeCandidateAction("abandon", target.taskID, target.candidateIndex)
        : executeAction("abandon", target.taskID),
    [executeAction, executeCandidateAction],
  );

  const taskControl = useMemo<TaskActionController>(
    () => ({
      pendingTaskActions,
      taskActionErrors,
      taskActionNotices,
      onTaskAction: requestTaskAction,
      onDismissTaskFeedback: dismissTaskActionError,
      pendingCandidateActions,
      candidateActionErrors,
      candidateActionNotices,
      onCandidateAction: requestCandidateAction,
      onDismissCandidateFeedback: dismissCandidateFeedback,
    }),
    [
      candidateActionErrors,
      candidateActionNotices,
      dismissCandidateFeedback,
      dismissTaskActionError,
      pendingCandidateActions,
      pendingTaskActions,
      requestCandidateAction,
      requestTaskAction,
      taskActionErrors,
      taskActionNotices,
    ],
  );

  const abandonPendingAction = useMemo<TaskAction | undefined>(() => {
    if (!abandonTarget) return undefined;
    if (abandonTarget.kind === "candidate") {
      return pendingCandidateActions[
        candidateActionKey(abandonTarget.taskID, abandonTarget.candidateIndex)
      ];
    }
    return pendingTaskActions[abandonTarget.taskID];
  }, [abandonTarget, pendingCandidateActions, pendingTaskActions]);

  const taskListError =
    (tasksQuery.isError ? formatApiError(tasksQuery.error, "task") : "") || localJobsError;

  return {
    taskView,
    unifiedTaskView,
    tasksReady: tasksQuery.isSuccess,
    taskControl,
    localJobControl,
    pendingTaskActions,
    taskActionErrors,
    taskActionNotices,
    taskListError,
    isRetryingTaskList: tasksQuery.isFetching || isFetchingLocalJobs,
    retryTaskList,
    refreshOnOpen,
    requestTaskAction,
    focusTaskNode,
    openTaskConfig,
    openProvidersFromTask,
    dismissTaskActionError,
    dismissTask,
    clearFinishedTasks,
    abandonTarget,
    abandonTask,
    abandonPendingAction,
    closeAbandonDialog,
    refreshAbandonTarget,
    confirmAbandonTarget,
    stopDecision,
    resolveStopDecision,
  };
}
