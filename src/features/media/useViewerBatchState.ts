import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type NodeVersion, type TaskSummary } from "@/api/client";
import { queryKeys } from "@/api/queries";
import type { ViewerMedia } from "@/components/shared/workspaceContracts";
import type { PlaybackArbitrator } from "@/lib/mediaPlayback";
import { isTerminalTaskStatus } from "@/lib/taskState";

export interface ViewerPlaybackArbitrator extends PlaybackArbitrator {
  registerPause: (id: string, pause: () => void) => () => void;
  pauseAll: () => void;
}

const EMPTY_NODE_VERSIONS: NodeVersion[] = [];

export function useViewerPlaybackArbitrator(): ViewerPlaybackArbitrator {
  return useMemo(() => {
    const pausers = new Map<string, () => void>();
    let activeID: string | null = null;
    const pauseOthers = (exceptID: string | null) => {
      for (const [id, pause] of pausers) {
        if (id !== exceptID) pause();
      }
    };
    return {
      registerPause(id, pause) {
        pausers.set(id, pause);
        return () => {
          if (pausers.get(id) === pause) pausers.delete(id);
          if (activeID === id) activeID = null;
        };
      },
      startPlayback(id) {
        activeID = id;
        pauseOthers(id);
      },
      reportPlayback(id) {
        if (activeID !== null && activeID !== id) {
          pausers.get(id)?.();
          return;
        }
        activeID = id;
        pauseOthers(id);
      },
      finishPlayback(id) {
        if (activeID === id) activeID = null;
      },
      pauseAll() {
        activeID = null;
        pauseOthers(null);
      },
    };
  }, []);
}

export function useViewerNodeVersions(
  value: ViewerMedia,
  latestTask: TaskSummary | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): NodeVersion[] {
  const nodeID = value.nodeID ?? "";
  const versionsQuery = useQuery({
    queryKey: queryKeys.nodes.versions(nodeID),
    queryFn: () => api.nodes.listNodeVersions(nodeID),
    enabled: Boolean(nodeID),
  });
  const nodeTaskArchiveSignature = useMemo(() => {
    if (!nodeID) return "";
    const seen = new Set<string>();
    const parts: string[] = [];
    const pushTask = (task: TaskSummary | undefined) => {
      if (!task || task.node_id !== nodeID || seen.has(task.id)) return;
      seen.add(task.id);
      const candidates = task.candidates
        .map(
          (candidate) => `${candidate.candidate_index}:${candidate.status}:${candidate.version_id}`,
        )
        .join(",");
      parts.push(`${task.id}:${task.status}:${task.succeeded_count}:${candidates}`);
    };
    pushTask(latestTask);
    if (tasksByID) {
      for (const task of tasksByID.values()) pushTask(task);
    }
    parts.sort();
    return parts.join("|");
  }, [latestTask, nodeID, tasksByID]);

  const prevSigRef = useRef({ nodeID, sig: nodeTaskArchiveSignature });
  useEffect(() => {
    if (!nodeID) {
      prevSigRef.current = { nodeID: "", sig: "" };
      return;
    }
    if (prevSigRef.current.nodeID !== nodeID) {
      prevSigRef.current = { nodeID, sig: nodeTaskArchiveSignature };
      return;
    }
    if (prevSigRef.current.sig !== nodeTaskArchiveSignature) {
      prevSigRef.current = { nodeID, sig: nodeTaskArchiveSignature };
      void versionsQuery.refetch();
    }
  }, [nodeID, nodeTaskArchiveSignature, versionsQuery.refetch]);

  if (!nodeID) return EMPTY_NODE_VERSIONS;
  return versionsQuery.data ?? value.versions ?? EMPTY_NODE_VERSIONS;
}

function findLatestMultiCandidateTask(
  nodeID: string | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): TaskSummary | null {
  if (!nodeID || !tasksByID) return null;
  let latest: TaskSummary | null = null;
  for (const task of tasksByID.values()) {
    if (task.node_id !== nodeID || task.requested_count <= 1) continue;
    if (
      !latest ||
      task.created_at > latest.created_at ||
      (task.created_at === latest.created_at && task.id > latest.id)
    ) {
      latest = task;
    }
  }
  return latest;
}

export function resolveViewerBatchTask(
  nodeID: string | undefined,
  previewVersion: NodeVersion | null,
  assetID: string | undefined,
  latestTask: TaskSummary | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): TaskSummary | null {
  if (!nodeID) return null;
  if (previewVersion) {
    // 克隆项目或无批次关联版本（task_id 为空）不得回退到节点最新多候选任务，避免展示虚假的「本次」筛选
    if (!previewVersion.task_id) return null;
    const fromMap = tasksByID?.get(previewVersion.task_id);
    if (fromMap) return fromMap.requested_count > 1 ? fromMap : null;
    if (latestTask?.id === previewVersion.task_id) {
      return latestTask.requested_count > 1 ? latestTask : null;
    }
    return null;
  }
  const fallback =
    latestTask && latestTask.requested_count > 1
      ? latestTask
      : findLatestMultiCandidateTask(nodeID, tasksByID);
  if (!fallback || fallback.requested_count <= 1) return null;
  if (!isTerminalTaskStatus(fallback.status)) return fallback;
  if (
    assetID &&
    (fallback.output_asset_id === assetID ||
      fallback.candidates.some((candidate) => candidate.output_asset_id === assetID))
  ) {
    return fallback;
  }
  return null;
}
