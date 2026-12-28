import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TaskStatus, TaskSummary } from "@/api/client";
import type {
  CanvasNodeProjectionMap,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  LocalMediaReloadError,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import {
  formatLocalMediaCompletedNotice,
  isActiveTaskStatus,
  nodeKindTaskTitle,
  taskTargetNode,
  type TaskUnit,
} from "@/lib/taskState";

interface CanvasReloadResult {
  accepted: boolean;
  projection: CanvasNodeProjectionMap;
}

interface PendingSyncEntry {
  readonly task: TaskSummary;
  readonly addedAtSeq: number;
}

interface SyncCoordinatorState {
  pending: Map<string, PendingSyncEntry>;
  failed: Map<string, TaskSummary>;
  missing: Set<string>;
  seq: number;
  reloading: boolean;
  inFlight: Promise<CanvasReloadResult | null> | null;
}

function createSyncCoordinatorState(): SyncCoordinatorState {
  return {
    pending: new Map(),
    failed: new Map(),
    missing: new Set(),
    seq: 0,
    reloading: false,
    inFlight: null,
  };
}

function derivedTaskDisplayName(task: TaskSummary, projection: CanvasNodeProjectionMap): string {
  if (task.output_node_id) {
    const projected = projection.get(task.output_node_id)?.name.trim();
    if (projected) return projected;
  }
  return nodeKindTaskTitle(task.node_kind);
}

export interface DerivedOutputState {
  pendingSyncTaskIDs: ReadonlySet<string>;
  confirmedMissingOutputTaskIDs: ReadonlySet<string>;
  onFocusDerivedTask: (unit: TaskUnit) => void;
}

export interface UseDerivedOutputSyncOptions {
  projectID: string;
  tasks: readonly TaskSummary[];
  tasksReady: boolean;
  nodeProjection: CanvasNodeProjectionMap;
  reloadCanvas: () => Promise<CanvasReloadResult>;
  showCanvasNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  setLocalMediaReloadError: (error: LocalMediaReloadError | null) => void;
  focusCanvasNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  closeTaskList: () => void;
}

export interface UseDerivedOutputSyncResult {
  derivedOutputState: DerivedOutputState;
  seedDerivedStatus: (taskID: string, status: TaskStatus) => void;
}

export function useDerivedOutputSync(
  options: UseDerivedOutputSyncOptions,
): UseDerivedOutputSyncResult {
  const { projectID, tasks, tasksReady, nodeProjection } = options;
  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const [pendingSyncTaskIDs, setPendingSyncTaskIDs] = useState<Set<string>>(() => new Set());
  const [confirmedMissingOutputTaskIDs, setConfirmedMissingOutputTaskIDs] = useState<Set<string>>(
    () => new Set(),
  );

  const epochRef = useRef(0);
  const initializedRef = useRef(false);
  const seenDerivedStatusRef = useRef(new Map<string, TaskStatus>());
  const tasksRef = useRef<readonly TaskSummary[]>(tasks);
  tasksRef.current = tasks;
  const syncRef = useRef<SyncCoordinatorState>(createSyncCoordinatorState());
  const retryReloadRef = useRef<() => Promise<unknown>>(async () => null);

  const showCompletedNotice = useCallback((task: TaskSummary) => {
    const outputNodeID = task.output_node_id;
    if (!outputNodeID) return;
    const renderMessage = () =>
      formatLocalMediaCompletedNotice(
        task.operation,
        derivedTaskDisplayName(task, callbacksRef.current.nodeProjection),
      );
    callbacksRef.current.showCanvasNotice(
      renderMessage(),
      { nodeID: outputNodeID, opensConfig: false },
      { renderMessage },
    );
  }, []);

  const publishReloadError = useCallback(() => {
    const sync = syncRef.current;
    if (sync.failed.size === 0) {
      callbacksRef.current.setLocalMediaReloadError(null);
      return;
    }
    const messages = activeMessages();
    const message =
      sync.failed.size === 1
        ? messages.tasksLocalReloadFailed(
            derivedTaskDisplayName(
              sync.failed.values().next().value!,
              callbacksRef.current.nodeProjection,
            ),
          )
        : messages.tasksLocalReloadFailedMultiple(sync.failed.size);
    callbacksRef.current.setLocalMediaReloadError({
      message,
      retrying: sync.reloading,
      onRetry: () => {
        void retryReloadRef.current();
      },
      onDismiss: () => {
        callbacksRef.current.setLocalMediaReloadError(null);
      },
    });
  }, []);

  const resolveProjectedTasks = useCallback(
    (projection: CanvasNodeProjectionMap, opts?: { markMissingBeforeSeq?: number }) => {
      const sync = syncRef.current;
      let pendingChanged = false;
      let missingChanged = false;
      const resolvedTasks: TaskSummary[] = [];

      for (const [id, entry] of Array.from(sync.pending.entries())) {
        const outputID = entry.task.output_node_id;
        if (!outputID) {
          sync.pending.delete(id);
          sync.failed.delete(id);
          pendingChanged = true;
          continue;
        }
        if (projection.has(outputID)) {
          sync.pending.delete(id);
          sync.failed.delete(id);
          resolvedTasks.push(entry.task);
          pendingChanged = true;
        } else if (
          opts?.markMissingBeforeSeq !== undefined &&
          entry.addedAtSeq <= opts.markMissingBeforeSeq
        ) {
          sync.pending.delete(id);
          sync.failed.delete(id);
          sync.missing.add(id);
          pendingChanged = true;
          missingChanged = true;
        }
      }

      if (sync.missing.size > 0) {
        for (const task of tasksRef.current) {
          if (
            sync.missing.has(task.id) &&
            task.output_node_id &&
            projection.has(task.output_node_id)
          ) {
            sync.missing.delete(task.id);
            missingChanged = true;
          }
        }
      }

      if (pendingChanged) {
        setPendingSyncTaskIDs(new Set(sync.pending.keys()));
      }
      if (missingChanged) {
        setConfirmedMissingOutputTaskIDs(new Set(sync.missing));
      }
      if (resolvedTasks.length > 0) {
        showCompletedNotice(resolvedTasks[resolvedTasks.length - 1]!);
      }
      return pendingChanged;
    },
    [showCompletedNotice],
  );

  const syncPendingDerivedOutputs = useCallback((): Promise<CanvasReloadResult | null> => {
    const sync = syncRef.current;
    const requestEpoch = epochRef.current;
    if (sync.inFlight) return sync.inFlight;
    if (sync.pending.size === 0) return Promise.resolve(null);

    const promise = (async () => {
      let lastResult: CanvasReloadResult | null = null;
      sync.reloading = true;
      publishReloadError();
      try {
        while (epochRef.current === requestEpoch && sync.pending.size > 0) {
          const reloadStartSeq = sync.seq;
          let result: CanvasReloadResult;
          try {
            result = await callbacksRef.current.reloadCanvas();
          } catch {
            if (epochRef.current !== requestEpoch) return null;
            for (const [id, entry] of sync.pending) {
              sync.failed.set(id, entry.task);
            }
            return null;
          }
          if (epochRef.current !== requestEpoch) return null;
          lastResult = result;
          if (!result.accepted) break;

          resolveProjectedTasks(result.projection, { markMissingBeforeSeq: reloadStartSeq });

          let hasNewerPending = false;
          for (const entry of sync.pending.values()) {
            if (entry.addedAtSeq > reloadStartSeq) {
              hasNewerPending = true;
              break;
            }
          }
          if (!hasNewerPending) break;
        }
        return lastResult;
      } finally {
        if (epochRef.current === requestEpoch) {
          sync.reloading = false;
          sync.inFlight = null;
          publishReloadError();
        }
      }
    })();
    sync.inFlight = promise;
    return promise;
  }, [publishReloadError, resolveProjectedTasks]);
  retryReloadRef.current = syncPendingDerivedOutputs;

  const handleDerivedTaskSucceeded = useCallback(
    (task: TaskSummary) => {
      const outputNodeID = task.output_node_id;
      if (!outputNodeID) return;
      const sync = syncRef.current;
      if (callbacksRef.current.nodeProjection.has(outputNodeID)) {
        if (sync.missing.delete(task.id)) {
          setConfirmedMissingOutputTaskIDs(new Set(sync.missing));
        }
        if (sync.pending.delete(task.id)) {
          sync.failed.delete(task.id);
          setPendingSyncTaskIDs(new Set(sync.pending.keys()));
          publishReloadError();
        }
        showCompletedNotice(task);
        return;
      }
      sync.seq += 1;
      sync.pending.set(task.id, { task, addedAtSeq: sync.seq });
      if (sync.missing.delete(task.id)) {
        setConfirmedMissingOutputTaskIDs(new Set(sync.missing));
      }
      setPendingSyncTaskIDs(new Set(sync.pending.keys()));
      void syncPendingDerivedOutputs();
    },
    [publishReloadError, showCompletedNotice, syncPendingDerivedOutputs],
  );

  useEffect(() => {
    epochRef.current += 1;
    initializedRef.current = false;
    seenDerivedStatusRef.current = new Map();
    syncRef.current = createSyncCoordinatorState();
    setPendingSyncTaskIDs(new Set());
    setConfirmedMissingOutputTaskIDs(new Set());
    callbacksRef.current.setLocalMediaReloadError(null);
    return () => {
      epochRef.current += 1;
      callbacksRef.current.setLocalMediaReloadError(null);
    };
  }, [projectID]);

  useEffect(() => {
    if (!tasksReady) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      for (const task of tasks) {
        if (task.target_kind === "derived") {
          seenDerivedStatusRef.current.set(task.id, task.status);
        }
      }
      return;
    }
    const newlySucceeded: TaskSummary[] = [];
    for (const task of tasks) {
      if (task.target_kind !== "derived") continue;
      const previous = seenDerivedStatusRef.current.get(task.id);
      if (
        previous !== undefined &&
        isActiveTaskStatus(previous) &&
        task.status === "succeeded" &&
        task.output_node_id
      ) {
        newlySucceeded.push(task);
      }
      seenDerivedStatusRef.current.set(task.id, task.status);
    }
    for (const task of newlySucceeded) {
      handleDerivedTaskSucceeded(task);
    }
  }, [handleDerivedTaskSucceeded, tasks, tasksReady]);

  useEffect(() => {
    if (resolveProjectedTasks(nodeProjection)) {
      publishReloadError();
    }
  }, [nodeProjection, publishReloadError, resolveProjectedTasks]);

  const seedDerivedStatus = useCallback((taskID: string, status: TaskStatus) => {
    seenDerivedStatusRef.current.set(taskID, status);
  }, []);

  const focusDerivedTask = useCallback(
    async (unit: TaskUnit) => {
      const target = taskTargetNode(unit);
      if (!target.nodeID) return;
      if (
        target.isOutput &&
        !callbacksRef.current.nodeProjection.has(target.nodeID) &&
        syncRef.current.pending.has(unit.id)
      ) {
        const result = await syncPendingDerivedOutputs();
        if (
          callbacksRef.current.nodeProjection.has(target.nodeID) ||
          (result?.accepted && result.projection.has(target.nodeID))
        ) {
          if (callbacksRef.current.focusCanvasNode(target.nodeID, { allowRecordFallback: true })) {
            callbacksRef.current.closeTaskList();
          }
        }
        return;
      }
      if (
        callbacksRef.current.focusCanvasNode(target.nodeID, {
          allowRecordFallback: target.isOutput,
        })
      ) {
        callbacksRef.current.closeTaskList();
      }
    },
    [syncPendingDerivedOutputs],
  );

  const derivedOutputState = useMemo<DerivedOutputState>(
    () => ({
      pendingSyncTaskIDs,
      confirmedMissingOutputTaskIDs,
      onFocusDerivedTask: (unit) => {
        void focusDerivedTask(unit);
      },
    }),
    [confirmedMissingOutputTaskIDs, focusDerivedTask, pendingSyncTaskIDs],
  );

  return { derivedOutputState, seedDerivedStatus };
}
