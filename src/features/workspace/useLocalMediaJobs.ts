import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, formatApiError, type JobSummary } from "@/api/client";
import { subscribeLocalMediaJobEvents } from "@/api/events";
import type {
  CanvasNodeProjectionMap,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import {
  formatLocalMediaCompletedNotice,
  localMediaJobTargetNode,
  mergeLocalMediaJob,
  mergeLocalMediaJobSnapshot,
  upsertLocalMediaJob,
  type LocalMediaReloadError,
} from "@/lib/localMediaJobs";
import { nodeKindTaskTitle } from "@/lib/taskState";
import type { LocalMediaJobControl } from "./TaskListPopover";

interface CanvasReloadResult {
  accepted: boolean;
  projection: CanvasNodeProjectionMap;
}

interface PendingSyncEntry {
  readonly job: JobSummary;
  readonly addedAtSeq: number;
}

interface SyncCoordinatorState {
  pending: Map<string, PendingSyncEntry>;
  failed: Map<string, JobSummary>;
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

function localJobDisplayName(job: JobSummary, projection: CanvasNodeProjectionMap): string {
  const outputNodeID = job.output_node_id;
  if (outputNodeID) {
    const projected = projection.get(outputNodeID)?.name.trim();
    if (projected) return projected;
  }
  return (
    job.output_node_name?.trim() ||
    job.source_node_name.trim() ||
    nodeKindTaskTitle(job.output_node_kind || job.source_node_kind)
  );
}

export interface UseLocalMediaJobsOptions {
  projectID: string;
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

export interface UseLocalMediaJobsResult {
  localJobs: readonly JobSummary[];
  dismissedLocalJobIDs: ReadonlySet<string>;
  localJobControl: LocalMediaJobControl;
  localJobsError: string;
  isFetchingLocalJobs: boolean;
  refreshLocalJobs: () => Promise<void>;
  clearLocalJobs: (jobIDs: readonly string[]) => void;
}

export function useLocalMediaJobs(options: UseLocalMediaJobsOptions): UseLocalMediaJobsResult {
  const { projectID, nodeProjection } = options;
  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const [localJobs, setLocalJobs] = useState<JobSummary[]>([]);
  const localJobsRef = useRef<JobSummary[]>(localJobs);
  const [dismissedLocalJobIDs, setDismissedLocalJobIDs] = useState<Set<string>>(() => new Set());
  const [pendingLocalCancelIDs, setPendingLocalCancelIDs] = useState<Set<string>>(() => new Set());
  const [localJobActionErrors, setLocalJobActionErrors] = useState<Record<string, string>>({});
  const [localJobsError, setLocalJobsError] = useState("");
  const [isFetchingLocalJobs, setIsFetchingLocalJobs] = useState(false);
  const [pendingSyncJobIDs, setPendingSyncJobIDs] = useState<Set<string>>(() => new Set());
  const [confirmedMissingOutputJobIDs, setConfirmedMissingOutputJobIDs] = useState<Set<string>>(
    () => new Set(),
  );

  const epochRef = useRef(0);
  const seenSeqRef = useRef(0);
  const seenSeqByIDRef = useRef(new Map<string, number>());
  const cancelInFlightRef = useRef(new Set<string>());
  const syncRef = useRef<SyncCoordinatorState>(createSyncCoordinatorState());
  const retryReloadRef = useRef<() => Promise<unknown>>(async () => null);

  const showCompletedNotice = useCallback((job: JobSummary) => {
    const outputNodeID = job.output_node_id;
    if (!outputNodeID) return;
    const renderMessage = () =>
      formatLocalMediaCompletedNotice(
        job.operation,
        localJobDisplayName(job, callbacksRef.current.nodeProjection),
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
            localJobDisplayName(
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

  const resolveProjectedJobs = useCallback(
    (projection: CanvasNodeProjectionMap, opts?: { markMissingBeforeSeq?: number }) => {
      const sync = syncRef.current;
      let pendingChanged = false;
      let missingChanged = false;
      const resolvedJobs: JobSummary[] = [];

      for (const [id, entry] of Array.from(sync.pending.entries())) {
        const outputID = entry.job.output_node_id;
        if (!outputID) {
          sync.pending.delete(id);
          sync.failed.delete(id);
          pendingChanged = true;
          continue;
        }
        if (projection.has(outputID)) {
          sync.pending.delete(id);
          sync.failed.delete(id);
          resolvedJobs.push(entry.job);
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
        for (const job of localJobsRef.current) {
          if (
            sync.missing.has(job.id) &&
            job.output_node_id &&
            projection.has(job.output_node_id)
          ) {
            sync.missing.delete(job.id);
            missingChanged = true;
          }
        }
      }

      if (pendingChanged) {
        setPendingSyncJobIDs(new Set(sync.pending.keys()));
      }
      if (missingChanged) {
        setConfirmedMissingOutputJobIDs(new Set(sync.missing));
      }
      if (resolvedJobs.length > 0) {
        showCompletedNotice(resolvedJobs[resolvedJobs.length - 1]!);
      }
      return pendingChanged;
    },
    [showCompletedNotice],
  );

  const syncPendingLocalJobs = useCallback((): Promise<CanvasReloadResult | null> => {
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
              sync.failed.set(id, entry.job);
            }
            return null;
          }
          if (epochRef.current !== requestEpoch) return null;
          lastResult = result;
          // 被更新的画布读取取代时不得判定节点已移除，保留待同步状态等待最新投影
          if (!result.accepted) break;

          resolveProjectedJobs(result.projection, { markMissingBeforeSeq: reloadStartSeq });

          // 若重读期间有新任务进入 succeeded，须补跑一轮以确保使用晚于其提交的新鲜快照判定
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
  }, [publishReloadError, resolveProjectedJobs]);
  retryReloadRef.current = syncPendingLocalJobs;

  const handleLocalJobSucceeded = useCallback(
    (job: JobSummary) => {
      const outputNodeID = job.output_node_id;
      if (!outputNodeID) return;
      const sync = syncRef.current;
      if (callbacksRef.current.nodeProjection.has(outputNodeID)) {
        if (sync.missing.delete(job.id)) {
          setConfirmedMissingOutputJobIDs(new Set(sync.missing));
        }
        if (sync.pending.delete(job.id)) {
          sync.failed.delete(job.id);
          setPendingSyncJobIDs(new Set(sync.pending.keys()));
          publishReloadError();
        }
        showCompletedNotice(job);
        return;
      }
      sync.seq += 1;
      sync.pending.set(job.id, { job, addedAtSeq: sync.seq });
      if (sync.missing.delete(job.id)) {
        setConfirmedMissingOutputJobIDs(new Set(sync.missing));
      }
      setPendingSyncJobIDs(new Set(sync.pending.keys()));
      void syncPendingLocalJobs();
    },
    [publishReloadError, showCompletedNotice, syncPendingLocalJobs],
  );

  const applyLocalJobUpdate = useCallback(
    (incoming: JobSummary) => {
      const previous = localJobsRef.current.find((item) => item.id === incoming.id);
      const merged = mergeLocalMediaJob(previous, incoming);
      if (merged === previous) return;
      seenSeqRef.current += 1;
      seenSeqByIDRef.current.set(merged.id, seenSeqRef.current);
      const next = upsertLocalMediaJob(localJobsRef.current, merged);
      localJobsRef.current = next;
      setLocalJobs(next);
      if (merged.status === "succeeded" && previous?.status !== "succeeded") {
        handleLocalJobSucceeded(merged);
      }
    },
    [handleLocalJobSucceeded],
  );

  useEffect(() => {
    if (resolveProjectedJobs(nodeProjection)) {
      publishReloadError();
    }
  }, [nodeProjection, publishReloadError, resolveProjectedJobs]);

  const refreshLocalJobs = useCallback(async () => {
    const requestEpoch = epochRef.current;
    const requestStartSeq = seenSeqRef.current;
    setIsFetchingLocalJobs(true);
    try {
      const list = await api.mediaJobs.listProjectJobs(projectID);
      if (epochRef.current !== requestEpoch) return;
      const incoming = Array.isArray(list) ? list : [];
      const merged = mergeLocalMediaJobSnapshot(localJobsRef.current, incoming, {
        seenSeqByID: seenSeqByIDRef.current,
        requestStartSeq,
      });
      const retainedIDs = new Set(merged.jobs.map((job) => job.id));
      for (const id of Array.from(seenSeqByIDRef.current.keys())) {
        if (!retainedIDs.has(id)) {
          seenSeqByIDRef.current.delete(id);
        }
      }
      localJobsRef.current = merged.jobs;
      setLocalJobs(merged.jobs);
      setLocalJobsError("");
      for (const job of merged.newlySucceeded) {
        handleLocalJobSucceeded(job);
      }
    } catch (cause) {
      if (epochRef.current !== requestEpoch) return;
      setLocalJobsError(formatApiError(cause, "task"));
    } finally {
      if (epochRef.current === requestEpoch) {
        setIsFetchingLocalJobs(false);
      }
    }
  }, [handleLocalJobSucceeded, projectID]);

  useEffect(() => {
    epochRef.current += 1;
    const activeEpoch = epochRef.current;
    seenSeqRef.current = 0;
    seenSeqByIDRef.current = new Map();
    localJobsRef.current = [];
    cancelInFlightRef.current = new Set();
    syncRef.current = createSyncCoordinatorState();
    setLocalJobs([]);
    setDismissedLocalJobIDs(new Set());
    setPendingLocalCancelIDs(new Set());
    setLocalJobActionErrors({});
    setLocalJobsError("");
    setPendingSyncJobIDs(new Set());
    setConfirmedMissingOutputJobIDs(new Set());
    callbacksRef.current.setLocalMediaReloadError(null);

    const unsubscribe = subscribeLocalMediaJobEvents((event) => {
      if (epochRef.current !== activeEpoch || event.project_id !== projectID) return;
      applyLocalJobUpdate(event);
    });

    void refreshLocalJobs();

    return () => {
      epochRef.current += 1;
      unsubscribe();
      callbacksRef.current.setLocalMediaReloadError(null);
    };
  }, [applyLocalJobUpdate, projectID, refreshLocalJobs]);

  const dismissLocalJobError = useCallback((jobID: string) => {
    setLocalJobActionErrors((current) => {
      if (!(jobID in current)) return current;
      const next = { ...current };
      delete next[jobID];
      return next;
    });
  }, []);

  const cancelLocalJob = useCallback(
    async (jobID: string) => {
      if (cancelInFlightRef.current.has(jobID)) return;
      const requestEpoch = epochRef.current;
      cancelInFlightRef.current.add(jobID);
      setPendingLocalCancelIDs(new Set(cancelInFlightRef.current));
      dismissLocalJobError(jobID);
      try {
        const updated = await api.mediaJobs.cancelJob(jobID);
        if (epochRef.current !== requestEpoch) return;
        applyLocalJobUpdate(updated);
      } catch (cause) {
        if (epochRef.current !== requestEpoch) return;
        const message = formatApiError(cause, "task");
        setLocalJobActionErrors((current) => ({ ...current, [jobID]: message }));
      } finally {
        if (epochRef.current === requestEpoch) {
          cancelInFlightRef.current.delete(jobID);
          setPendingLocalCancelIDs(new Set(cancelInFlightRef.current));
        }
      }
    },
    [applyLocalJobUpdate, dismissLocalJobError],
  );

  const dismissLocalJob = useCallback(
    (jobID: string) => {
      dismissLocalJobError(jobID);
      setDismissedLocalJobIDs((current) => {
        if (current.has(jobID)) return current;
        const next = new Set(current);
        next.add(jobID);
        return next;
      });
    },
    [dismissLocalJobError],
  );

  const clearLocalJobs = useCallback((jobIDs: readonly string[]) => {
    if (jobIDs.length === 0) return;
    setDismissedLocalJobIDs((current) => {
      let changed = false;
      const next = new Set(current);
      for (const jobID of jobIDs) {
        if (next.has(jobID)) continue;
        next.add(jobID);
        changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  const focusLocalJob = useCallback(
    async (job: JobSummary) => {
      const target = localMediaJobTargetNode(job);
      if (!target.nodeID) return;
      if (
        target.isOutput &&
        !callbacksRef.current.nodeProjection.has(target.nodeID) &&
        syncRef.current.pending.has(job.id)
      ) {
        const result = await syncPendingLocalJobs();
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
    [syncPendingLocalJobs],
  );

  const localJobControl = useMemo<LocalMediaJobControl>(
    () => ({
      pendingCancelIDs: pendingLocalCancelIDs,
      actionErrors: localJobActionErrors,
      pendingSyncJobIDs,
      confirmedMissingOutputJobIDs,
      onCancel: (jobID) => {
        void cancelLocalJob(jobID);
      },
      onDismissError: dismissLocalJobError,
      onDismiss: dismissLocalJob,
      onFocusJob: (job) => {
        void focusLocalJob(job);
      },
    }),
    [
      cancelLocalJob,
      confirmedMissingOutputJobIDs,
      dismissLocalJob,
      dismissLocalJobError,
      focusLocalJob,
      localJobActionErrors,
      pendingLocalCancelIDs,
      pendingSyncJobIDs,
    ],
  );

  return {
    localJobs,
    dismissedLocalJobIDs,
    localJobControl,
    localJobsError,
    isFetchingLocalJobs,
    refreshLocalJobs,
    clearLocalJobs,
  };
}
