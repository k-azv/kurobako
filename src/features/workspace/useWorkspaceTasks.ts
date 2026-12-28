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
import {
  api,
  formatApiError,
  type BatchCancelResult,
  type BatchControlResult,
  type BatchMemberError,
  type CancelTaskResult,
  type ProjectTasksSnapshot,
  type TaskStatus,
  type TaskSummary,
} from "@/api/client";
import { subscribeTaskProgress } from "@/api/events";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import type {
  CanvasNodeProjectionMap,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  LocalMediaReloadError,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  deriveProjectTaskView,
  hasPendingMemberAction,
  isActiveTaskStatus,
  reconcileTaskRecordResult,
  taskActionNoticeForCancel,
  taskUnitKey,
  tryTaskErrorMessage,
  type MemberLevelAction,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskUnit,
  type TaskUnitAction,
} from "@/lib/taskState";
import { useDerivedOutputSync, type DerivedOutputState } from "./useDerivedOutputSync";

const RECENT_COMPLETED_UNIT_LIMIT = 10;
const EMPTY_SNAPSHOT: ProjectTasksSnapshot = { list_tasks: [], node_latest_tasks: [] };

type ExecutableMemberAction = Exclude<MemberLevelAction, "open_settings">;
type ExecutableUnitAction = Exclude<TaskUnitAction, "stop" | "open_settings">;

type MemberActionOutcome =
  | { kind: "task"; task: TaskSummary }
  | { kind: "cancel"; result: CancelTaskResult };

type BatchActionOutcome =
  | { kind: "batch"; result: BatchControlResult }
  | { kind: "cancel"; result: BatchCancelResult };

async function runMemberAction(
  action: ExecutableMemberAction,
  taskID: string,
): Promise<MemberActionOutcome> {
  switch (action) {
    case "withdraw":
      return { kind: "task", task: await api.generation.withdrawTask(taskID) };
    case "cancel":
      return { kind: "cancel", result: await api.generation.cancelTask(taskID) };
    case "refresh":
      return { kind: "task", task: await api.generation.refreshTask(taskID) };
    case "abandon":
      return { kind: "task", task: await api.generation.abandonTask(taskID) };
    case "retry":
      return { kind: "task", task: await api.generation.retryTask(taskID) };
  }
}

async function runBatchAction(
  action: Exclude<ExecutableUnitAction, "retry">,
  batchID: string,
): Promise<BatchActionOutcome> {
  switch (action) {
    case "withdraw":
      return { kind: "batch", result: await api.generation.withdrawBatch(batchID) };
    case "cancel":
      return { kind: "cancel", result: await api.generation.cancelBatch(batchID) };
    case "refresh":
      return { kind: "batch", result: await api.generation.refreshBatch(batchID) };
    case "abandon":
      return { kind: "batch", result: await api.generation.abandonBatch(batchID) };
    case "retry_failed":
      return { kind: "batch", result: await api.generation.retryBatchFailed(batchID) };
  }
}

function batchMemberErrorMessage(err: BatchMemberError): string {
  const messages = activeMessages();
  return tryTaskErrorMessage(err.code, err.params, messages) ?? messages.taskErrUnknown();
}

function findCachedBatchEntry(
  queryClient: ReturnType<typeof useQueryClient>,
  taskID: string,
): { task: TaskSummary; members: TaskSummary[] } | undefined {
  const entries = queryClient.getQueriesData<TaskSummary[]>({
    queryKey: ["tasks", "batch"],
  });
  for (const [, rows] of entries) {
    if (!rows) continue;
    const matched = rows.find((row) => row.id === taskID);
    if (matched) return { task: matched, members: rows };
  }
  return undefined;
}

function patchSnapshotTasks(
  current: ProjectTasksSnapshot | undefined,
  updated: readonly TaskSummary[],
  beforeByID: ReadonlyMap<string, TaskSummary>,
  allowReopen: boolean,
  cachedBatches?: ReadonlyMap<string, readonly TaskSummary[]>,
): ProjectTasksSnapshot | undefined {
  if (!current || updated.length === 0) return current;
  const patchList = (rows: readonly TaskSummary[]) => {
    let changed = false;
    const next = rows.map((row) => {
      const incoming = updated.find((item) => item.id === row.id);
      if (!incoming) return row;
      const merged = reconcileTaskRecordResult(row, incoming, beforeByID.get(row.id), {
        allowReopen,
      });
      if (merged !== row) changed = true;
      return merged;
    });
    return { next, changed };
  };
  const listRes = patchList(current.list_tasks);
  const latestRes = patchList(current.node_latest_tasks);
  let nextList = listRes.next;
  let listChanged = listRes.changed;
  if (allowReopen) {
    for (const item of updated) {
      if (nextList.some((row) => row.id === item.id)) continue;
      const cached = item.batch_id ? cachedBatches?.get(item.batch_id) : undefined;
      const fullBatch =
        item.batch_id && !cached?.length
          ? latestRes.next.filter((row) => row.batch_id === item.batch_id)
          : cached;
      if (fullBatch && fullBatch.length > 0) {
        const missing = fullBatch.filter((member) => !nextList.some((row) => row.id === member.id));
        if (missing.length > 0) {
          nextList = [...missing, ...nextList];
          listChanged = true;
        }
        continue;
      }
      nextList = [item, ...nextList];
      listChanged = true;
    }
  }
  if (!listChanged && !latestRes.changed) return current;
  return {
    list_tasks: listChanged ? nextList : current.list_tasks,
    node_latest_tasks: latestRes.changed ? latestRes.next : current.node_latest_tasks,
  };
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

interface TaskProgressOverlay {
  readonly phase: string;
  readonly percent: number;
}

function overlayActiveProgress(
  snapshot: ProjectTasksSnapshot,
  overlay: Readonly<Record<string, TaskProgressOverlay>>,
): ProjectTasksSnapshot {
  if (Object.keys(overlay).length === 0) return snapshot;
  const apply = (rows: readonly TaskSummary[]) => {
    let changed = false;
    const next = rows.map((row) => {
      if (!isActiveTaskStatus(row.status)) return row;
      const entry = overlay[row.id];
      if (!entry) return row;
      const progress = entry.percent / 100;
      if (row.progress === progress) return row;
      changed = true;
      return { ...row, progress };
    });
    return { next, changed };
  };
  const listRes = apply(snapshot.list_tasks);
  const latestRes = apply(snapshot.node_latest_tasks);
  if (!listRes.changed && !latestRes.changed) return snapshot;
  return {
    list_tasks: listRes.changed ? listRes.next : snapshot.list_tasks,
    node_latest_tasks: latestRes.changed ? latestRes.next : snapshot.node_latest_tasks,
  };
}

export interface WorkspaceTasksResult {
  taskView: ProjectTaskView;
  tasksReady: boolean;
  taskControl: TaskActionController;
  derivedOutputState: DerivedOutputState;
  seedDerivedStatus: (taskID: string, status: TaskStatus) => void;
  pendingUnitActions: Readonly<Record<string, TaskUnitAction>>;
  unitActionErrors: Readonly<Record<string, TaskActionFailure>>;
  unitActionNotices: Readonly<Record<string, TaskActionNotice>>;
  taskListError: string;
  isRetryingTaskList: boolean;
  retryTaskList: () => void;
  refreshOnOpen: () => void;
  requestUnitAction: (action: TaskUnitAction, unit: TaskUnit) => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskConfig: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  dismissUnitActionError: (unitKey: string) => void;
  dismissUnit: (unit: TaskUnit) => void;
  clearFinishedTasks: () => void;
  abandonTarget: AbandonTarget | null;
  abandonUnit: TaskUnit | null;
  abandonMember: TaskSummary | null;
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
      fetchWithTopicFreshness("tasks", () =>
        api.generation.getProjectTasksSnapshot(projectID, RECENT_COMPLETED_UNIT_LIMIT),
      ),
  });
  const snapshot = tasksQuery.data ?? EMPTY_SNAPSHOT;

  const [pendingUnitActions, setPendingUnitActions] = useState<Record<string, TaskUnitAction>>({});
  const [unitActionErrors, setUnitActionErrors] = useState<Record<string, TaskActionFailure>>({});
  const [unitActionNotices, setUnitActionNotices] = useState<Record<string, TaskActionNotice>>({});
  const [pendingMemberActions, setPendingMemberActions] = useState<
    Record<string, MemberLevelAction>
  >({});
  const [memberActionErrors, setMemberActionErrors] = useState<Record<string, TaskActionFailure>>(
    {},
  );
  const [memberActionNotices, setMemberActionNotices] = useState<Record<string, TaskActionNotice>>(
    {},
  );
  const [progressOverlay, setProgressOverlay] = useState<Record<string, TaskProgressOverlay>>({});
  const progressHighWaterSeqRef = useRef(new Map<string, number>());
  const [abandonTarget, setAbandonTarget] = useState<AbandonTarget | null>(null);
  const [stopDecision, setStopDecision] = useState<TextStopDecisionState | null>(null);
  const stopDecisionRef = useRef(stopDecision);
  stopDecisionRef.current = stopDecision;
  const unitInFlightRef = useRef(new Map<string, TaskUnitAction>());
  const memberInFlightRef = useRef(new Map<string, MemberLevelAction>());

  const closeTaskList = useCallback(() => {
    setTaskListOpen(false);
  }, [setTaskListOpen]);

  const effectiveSnapshot = useMemo(
    () => overlayActiveProgress(snapshot, progressOverlay),
    [progressOverlay, snapshot],
  );
  const taskView = useMemo(() => deriveProjectTaskView(effectiveSnapshot), [effectiveSnapshot]);
  const taskViewRef = useRef(taskView);
  taskViewRef.current = taskView;

  const { derivedOutputState, seedDerivedStatus } = useDerivedOutputSync({
    projectID,
    tasks: snapshot.list_tasks,
    tasksReady: tasksQuery.isSuccess,
    nodeProjection,
    reloadCanvas,
    showCanvasNotice,
    setLocalMediaReloadError,
    focusCanvasNode,
    closeTaskList,
  });

  useEffect(() => {
    progressHighWaterSeqRef.current = new Map();
    setProgressOverlay({});
    return subscribeTaskProgress((event) => {
      if (!event.task_id || !Number.isFinite(event.seq) || event.seq <= 0) return;
      if (!Number.isFinite(event.percent)) return;
      const task = taskViewRef.current.tasksByID.get(event.task_id);
      if (!task || !isActiveTaskStatus(task.status)) return;
      const lastSeq = progressHighWaterSeqRef.current.get(event.task_id) ?? 0;
      if (event.seq <= lastSeq) return;
      progressHighWaterSeqRef.current.set(event.task_id, event.seq);
      const percent = Math.max(0, Math.min(100, event.percent));
      setProgressOverlay((current) => {
        const existing = current[event.task_id];
        if (existing && existing.phase === event.phase && existing.percent === percent) {
          return current;
        }
        return { ...current, [event.task_id]: { phase: event.phase, percent } };
      });
    });
  }, [projectID]);

  useEffect(() => {
    setProgressOverlay((current) => {
      const keys = Object.keys(current);
      if (keys.length === 0) return current;
      const activeIDs = new Set<string>();
      for (const task of snapshot.list_tasks) {
        if (isActiveTaskStatus(task.status)) activeIDs.add(task.id);
      }
      for (const task of snapshot.node_latest_tasks) {
        if (isActiveTaskStatus(task.status)) activeIDs.add(task.id);
      }
      let next: Record<string, TaskProgressOverlay> | null = null;
      for (const taskID of keys) {
        if (!activeIDs.has(taskID)) {
          if (!next) next = { ...current };
          delete next[taskID];
        }
      }
      return next ?? current;
    });
  }, [snapshot]);

  const runningTextTaskKey = useMemo(() => {
    const ids: string[] = [];
    for (const task of taskView.tasksByID.values()) {
      if (task.node_kind === "text" && task.status === "running") ids.push(task.id);
    }
    ids.sort();
    return ids.join("|");
  }, [taskView.tasksByID]);

  useEffect(() => {
    if (!runningTextTaskKey) return;
    let active = true;
    for (const taskID of runningTextTaskKey.split("|")) {
      void api.generation.attachTextTaskStream(taskID).then(
        (streamSnap) => {
          if (!active || !streamSnap.attached || streamSnap.phase !== "awaiting_decision") return;
          const task = taskViewRef.current.tasksByID.get(taskID);
          if (!task) return;
          const frozenText = streamSnap.frozen_text ?? streamSnap.text ?? "";
          setStopDecision((current) => current ?? { taskID, task, frozenText });
        },
        () => {},
      );
    }
    return () => {
      active = false;
    };
  }, [projectID, runningTextTaskKey]);

  const abandonUnit = useMemo(
    () =>
      abandonTarget?.kind === "batch"
        ? (taskView.unitsByKey.get(`b:${abandonTarget.batchID}`) ?? null)
        : null,
    [abandonTarget, taskView.unitsByKey],
  );
  const abandonMember = useMemo(
    () =>
      abandonTarget?.kind === "task"
        ? (taskView.tasksByID.get(abandonTarget.taskID) ?? null)
        : null,
    [abandonTarget, taskView.tasksByID],
  );

  useEffect(() => {
    if (!abandonTarget) return;
    if (abandonTarget.kind === "batch" && !abandonUnit) setAbandonTarget(null);
    if (abandonTarget.kind === "task" && !abandonMember) setAbandonTarget(null);
  }, [abandonMember, abandonTarget, abandonUnit]);

  const setUnitError = useCallback((unitKey: string, failure: TaskActionFailure | undefined) => {
    setUnitActionErrors((current) => {
      if (!failure && !(unitKey in current)) return current;
      const next = { ...current };
      if (failure) next[unitKey] = failure;
      else delete next[unitKey];
      return next;
    });
  }, []);

  const setUnitNotice = useCallback((unitKey: string, notice: TaskActionNotice | undefined) => {
    setUnitActionNotices((current) => {
      if (!notice && !(unitKey in current)) return current;
      const next = { ...current };
      if (notice) next[unitKey] = notice;
      else delete next[unitKey];
      return next;
    });
  }, []);

  const setMemberError = useCallback((taskID: string, failure: TaskActionFailure | undefined) => {
    setMemberActionErrors((current) => {
      if (!failure && !(taskID in current)) return current;
      const next = { ...current };
      if (failure) next[taskID] = failure;
      else delete next[taskID];
      return next;
    });
  }, []);

  const setMemberNotice = useCallback((taskID: string, notice: TaskActionNotice | undefined) => {
    setMemberActionNotices((current) => {
      if (!notice && !(taskID in current)) return current;
      const next = { ...current };
      if (notice) next[taskID] = notice;
      else delete next[taskID];
      return next;
    });
  }, []);

  const applyTaskUpdates = useCallback(
    (
      updated: readonly TaskSummary[],
      beforeByID: ReadonlyMap<string, TaskSummary>,
      allowReopen = false,
    ) => {
      const cachedBatches = new Map<string, readonly TaskSummary[]>();
      const updatesByBatch = new Map<string, TaskSummary[]>();
      for (const item of updated) {
        if (!item.batch_id) continue;
        const group = updatesByBatch.get(item.batch_id);
        if (group) group.push(item);
        else updatesByBatch.set(item.batch_id, [item]);
      }
      for (const [batchID, batchUpdates] of updatesByBatch) {
        const key = queryKeys.tasks.batch(batchID);
        const existing = queryClient.getQueryData<TaskSummary[]>(key);
        if (!existing || existing.length === 0) continue;
        const latestBatchActions = batchUpdates[batchUpdates.length - 1]?.batch_allowed_actions;
        const nextBatch = existing.map((row) => {
          const incoming = batchUpdates.find((item) => item.id === row.id);
          if (!incoming) {
            return latestBatchActions !== undefined
              ? { ...row, batch_allowed_actions: latestBatchActions }
              : row;
          }
          return reconcileTaskRecordResult(row, incoming, beforeByID.get(row.id), {
            allowReopen,
          });
        });
        queryClient.setQueryData<TaskSummary[]>(key, nextBatch);
        cachedBatches.set(batchID, nextBatch);
      }
      queryClient.setQueryData<ProjectTasksSnapshot>(
        queryKeys.tasks.project(projectID),
        (current) => patchSnapshotTasks(current, updated, beforeByID, allowReopen, cachedBatches),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
    },
    [projectID, queryClient],
  );

  const executeMemberAction = useCallback(
    async (executable: ExecutableMemberAction, taskID: string): Promise<TaskActionResult> => {
      const snapshotBeforeTask = taskViewRef.current.tasksByID.get(taskID);
      const cachedBatch = snapshotBeforeTask
        ? undefined
        : findCachedBatchEntry(queryClient, taskID);
      const beforeTask = snapshotBeforeTask ?? cachedBatch?.task;
      const isStandalone = !beforeTask?.batch_id;
      const unitKey = beforeTask ? taskUnitKey(beforeTask) : `t:${taskID}`;
      if (isStandalone) {
        if (unitInFlightRef.current.has(unitKey)) return {};
      } else if (unitInFlightRef.current.has(unitKey) || memberInFlightRef.current.has(taskID)) {
        return {};
      }
      const setPending = () => {
        if (isStandalone) {
          setPendingUnitActions(Object.fromEntries(unitInFlightRef.current.entries()));
        } else {
          setPendingMemberActions(Object.fromEntries(memberInFlightRef.current.entries()));
        }
      };
      const setActionError = (failure: TaskActionFailure | undefined) => {
        if (isStandalone) setUnitError(unitKey, failure);
        else setMemberError(taskID, failure);
      };
      const setActionNotice = (notice: TaskActionNotice | undefined) => {
        if (isStandalone) setUnitNotice(unitKey, notice);
        else setMemberNotice(taskID, notice);
      };
      if (beforeTask && !beforeTask.allowed_actions.includes(executable)) {
        const message = activeMessages().workspaceTaskActionStateStale(
          TASK_ACTION_LABELS[executable],
        );
        setActionError({ action: executable, message });
        return { error: message };
      }
      if (isStandalone) unitInFlightRef.current.set(unitKey, executable);
      else memberInFlightRef.current.set(taskID, executable);
      setActionError(undefined);
      setActionNotice(undefined);
      setPending();
      try {
        const outcome = await runMemberAction(executable, taskID);
        const updated = outcome.kind === "cancel" ? outcome.result.task : outcome.task;
        const allowReopen = executable === "retry";
        if (outcome.kind === "cancel") {
          setActionNotice(taskActionNoticeForCancel(outcome.result.outcome));
        }
        if (executable === "retry") {
          setProgressOverlay((current) => {
            if (!(updated.id in current)) return current;
            const next = { ...current };
            delete next[updated.id];
            return next;
          });
          if (updated.target_kind === "derived") {
            seedDerivedStatus(updated.id, updated.status);
          }
        }
        const beforeByID = new Map<string, TaskSummary>();
        if (beforeTask) beforeByID.set(beforeTask.id, beforeTask);
        applyTaskUpdates([updated], beforeByID, allowReopen);
        return { task: updated };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setActionError({ action: executable, message });
        setActionNotice(undefined);
        return { error: message };
      } finally {
        if (isStandalone) unitInFlightRef.current.delete(unitKey);
        else memberInFlightRef.current.delete(taskID);
        setPending();
      }
    },
    [
      applyTaskUpdates,
      queryClient,
      seedDerivedStatus,
      setMemberError,
      setMemberNotice,
      setUnitError,
      setUnitNotice,
    ],
  );

  const executeBatchUnitAction = useCallback(
    async (
      executable: Exclude<ExecutableUnitAction, "retry">,
      unit: TaskUnit,
    ): Promise<TaskActionResult> => {
      if (
        unitInFlightRef.current.has(unit.key) ||
        hasPendingMemberAction(unit, memberInFlightRef.current)
      ) {
        return {};
      }
      if (!unit.allowed_actions.includes(executable)) {
        const message = activeMessages().workspaceTaskActionStateStale(
          TASK_ACTION_LABELS[executable],
        );
        setUnitError(unit.key, { action: executable, message });
        return { error: message };
      }
      unitInFlightRef.current.set(unit.key, executable);
      setUnitError(unit.key, undefined);
      setUnitNotice(unit.key, undefined);
      setPendingUnitActions(Object.fromEntries(unitInFlightRef.current.entries()));
      try {
        const outcome = await runBatchAction(executable, unit.batch_id);
        const tasks = outcome.result.tasks;
        const allowReopen = executable === "retry_failed";
        if (outcome.kind === "cancel") {
          setUnitNotice(unit.key, taskActionNoticeForCancel(outcome.result.outcome));
        }
        if (outcome.result.errors?.length) {
          for (const memberErr of outcome.result.errors) {
            setMemberError(memberErr.task_id, {
              action: executable === "retry_failed" ? "retry" : executable,
              message: batchMemberErrorMessage(memberErr),
            });
          }
        }
        const beforeByID = new Map(unit.members.map((member) => [member.id, member]));
        applyTaskUpdates(tasks, beforeByID, allowReopen);
        return { unit: taskViewRef.current.unitsByKey.get(unit.key) ?? unit };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setUnitError(unit.key, { action: executable, message });
        setUnitNotice(unit.key, undefined);
        return { error: message };
      } finally {
        unitInFlightRef.current.delete(unit.key);
        setPendingUnitActions(Object.fromEntries(unitInFlightRef.current.entries()));
      }
    },
    [applyTaskUpdates, setMemberError, setUnitError, setUnitNotice],
  );

  const executeStopAction = useCallback(
    async (unit: TaskUnit): Promise<TaskActionResult> => {
      const taskID = unit.id;
      if (unitInFlightRef.current.has(unit.key) || memberInFlightRef.current.has(taskID)) return {};
      if (!unit.allowed_actions.includes("stop")) {
        const message = activeMessages().workspaceTaskActionStateStale(TASK_ACTION_LABELS.stop);
        setUnitError(unit.key, { action: "stop", message });
        return { error: message };
      }
      unitInFlightRef.current.set(unit.key, "stop");
      setUnitError(unit.key, undefined);
      setUnitNotice(unit.key, undefined);
      setPendingUnitActions(Object.fromEntries(unitInFlightRef.current.entries()));
      try {
        const result = await api.generation.stopTextTask(taskID);
        const beforeTask = taskViewRef.current.tasksByID.get(taskID);
        const beforeByID = new Map<string, TaskSummary>();
        if (beforeTask) beforeByID.set(beforeTask.id, beforeTask);
        applyTaskUpdates([result.task], beforeByID);
        if (result.outcome === "awaiting_decision") {
          setStopDecision({
            taskID,
            task: result.task,
            frozenText: result.frozen_text ?? "",
          });
        } else {
          setStopDecision((current) => (current?.taskID === taskID ? null : current));
        }
        return { task: result.task };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setUnitError(unit.key, { action: "stop", message });
        return { error: message };
      } finally {
        unitInFlightRef.current.delete(unit.key);
        setPendingUnitActions(Object.fromEntries(unitInFlightRef.current.entries()));
      }
    },
    [applyTaskUpdates, setUnitError, setUnitNotice],
  );

  const resolveStopDecision = useCallback(
    async (decision: StoppedTextDecision): Promise<TaskActionResult> => {
      const current = stopDecisionRef.current;
      if (!current) return {};
      const taskID = current.taskID;
      const beforeTask = taskViewRef.current.tasksByID.get(taskID);
      try {
        const updated = await api.generation.resolveStoppedTextTask(taskID, decision);
        const beforeByID = new Map<string, TaskSummary>();
        if (beforeTask) beforeByID.set(beforeTask.id, beforeTask);
        applyTaskUpdates([updated], beforeByID);
        setStopDecision((existing) => (existing?.taskID === taskID ? null : existing));
        return { task: updated };
      } catch (cause) {
        return { error: formatApiError(cause, "task") };
      }
    },
    [applyTaskUpdates],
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

  const requestUnitAction = useCallback(
    (action: TaskUnitAction, unit: TaskUnit) => {
      if (action === "open_settings") {
        openProvidersFromTask();
        return;
      }
      if (action === "stop") {
        void executeStopAction(unit);
        return;
      }
      if (action === "abandon") {
        setAbandonTarget(
          unit.is_batch
            ? { kind: "batch", batchID: unit.batch_id }
            : { kind: "task", taskID: unit.id },
        );
        return;
      }
      if (unit.is_batch) {
        if (action === "retry") return;
        void executeBatchUnitAction(action, unit);
        return;
      }
      if (action === "retry_failed") {
        void executeMemberAction("retry", unit.id);
        return;
      }
      void executeMemberAction(action, unit.id);
    },
    [executeBatchUnitAction, executeMemberAction, executeStopAction, openProvidersFromTask],
  );

  const requestMemberAction = useCallback(
    (action: MemberLevelAction, taskID: string) => {
      if (action === "open_settings") {
        openProvidersFromTask();
        return;
      }
      if (action === "abandon") {
        setAbandonTarget({ kind: "task", taskID });
        return;
      }
      void executeMemberAction(action, taskID);
    },
    [executeMemberAction, openProvidersFromTask],
  );

  const dismissUnitActionError = useCallback(
    (unitKey: string) => {
      setUnitError(unitKey, undefined);
      setUnitNotice(unitKey, undefined);
    },
    [setUnitError, setUnitNotice],
  );

  const dismissMemberFeedback = useCallback(
    (taskID: string) => {
      setMemberError(taskID, undefined);
      setMemberNotice(taskID, undefined);
    },
    [setMemberError, setMemberNotice],
  );

  const dismissUnit = useCallback(
    (unit: TaskUnit) => {
      const request = unit.is_batch
        ? api.generation.hideBatch(unit.batch_id).then(() => {})
        : api.generation.hideTask(unit.id).then(() => {});
      void request
        .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all }))
        .catch(() => {});
    },
    [queryClient],
  );

  const clearFinishedTasks = useCallback(() => {
    if (taskViewRef.current.clearableCompletedUnitKeys.length === 0) return;
    void api.generation
      .hideCompletedTasks(projectID)
      .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all }))
      .catch(() => {});
  }, [projectID, queryClient]);

  const closeAbandonDialog = useCallback(() => setAbandonTarget(null), []);
  const refreshAbandonTarget = useCallback(
    (target: AbandonTarget) => {
      if (target.kind === "task") return executeMemberAction("refresh", target.taskID);
      const unit = taskViewRef.current.unitsByKey.get(`b:${target.batchID}`);
      return unit ? executeBatchUnitAction("refresh", unit) : Promise.resolve({});
    },
    [executeBatchUnitAction, executeMemberAction],
  );
  const confirmAbandonTarget = useCallback(
    (target: AbandonTarget) => {
      if (target.kind === "task") return executeMemberAction("abandon", target.taskID);
      const unit = taskViewRef.current.unitsByKey.get(`b:${target.batchID}`);
      return unit ? executeBatchUnitAction("abandon", unit) : Promise.resolve({});
    },
    [executeBatchUnitAction, executeMemberAction],
  );

  const taskControl = useMemo<TaskActionController>(
    () => ({
      pendingUnitActions,
      unitActionErrors,
      unitActionNotices,
      onUnitAction: requestUnitAction,
      onDismissUnitFeedback: dismissUnitActionError,
      pendingMemberActions,
      memberActionErrors,
      memberActionNotices,
      onMemberAction: requestMemberAction,
      onDismissMemberFeedback: dismissMemberFeedback,
    }),
    [
      dismissMemberFeedback,
      dismissUnitActionError,
      memberActionErrors,
      memberActionNotices,
      pendingMemberActions,
      pendingUnitActions,
      requestMemberAction,
      requestUnitAction,
      unitActionErrors,
      unitActionNotices,
    ],
  );

  const abandonPendingAction = useMemo<TaskAction | undefined>(() => {
    if (!abandonTarget) return undefined;
    if (abandonTarget.kind === "task") {
      return (
        pendingMemberActions[abandonTarget.taskID] ??
        pendingUnitActions[`t:${abandonTarget.taskID}`]
      );
    }
    return pendingUnitActions[`b:${abandonTarget.batchID}`];
  }, [abandonTarget, pendingMemberActions, pendingUnitActions]);

  const taskListError = tasksQuery.isError ? formatApiError(tasksQuery.error, "task") : "";

  return {
    taskView,
    tasksReady: tasksQuery.isSuccess,
    taskControl,
    derivedOutputState,
    seedDerivedStatus,
    pendingUnitActions,
    unitActionErrors,
    unitActionNotices,
    taskListError,
    isRetryingTaskList: tasksQuery.isFetching,
    retryTaskList,
    refreshOnOpen,
    requestUnitAction,
    focusTaskNode,
    openTaskConfig,
    openProvidersFromTask,
    dismissUnitActionError,
    dismissUnit,
    clearFinishedTasks,
    abandonTarget,
    abandonUnit,
    abandonMember,
    abandonPendingAction,
    closeAbandonDialog,
    refreshAbandonTarget,
    confirmAbandonTarget,
    stopDecision,
    resolveStopDecision,
  };
}
