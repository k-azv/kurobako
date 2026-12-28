import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type NodeVersion, type TaskSummary } from "@/api/client";
import { queryKeys } from "@/api/queries";
import type { ViewerMedia } from "@/components/shared/workspaceContracts";
import type { PlaybackArbitrator } from "@/lib/mediaPlayback";
import { deriveTaskUnit, isTerminalTaskStatus, type TaskUnit } from "@/lib/taskState";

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
  latestUnit: TaskUnit | undefined,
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
      parts.push(`${task.id}:${task.batch_index}:${task.status}:${task.version_id}`);
    };
    if (latestUnit) {
      for (const member of latestUnit.members) pushTask(member);
    }
    if (tasksByID) {
      for (const task of tasksByID.values()) pushTask(task);
    }
    parts.sort();
    return parts.join("|");
  }, [latestUnit, nodeID, tasksByID]);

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

function findLatestBatchUnit(
  nodeID: string | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): TaskUnit | null {
  if (!nodeID || !tasksByID) return null;
  const groups = new Map<string, TaskSummary[]>();
  for (const task of tasksByID.values()) {
    if (task.node_id !== nodeID || !task.batch_id) continue;
    const list = groups.get(task.batch_id);
    if (list) list.push(task);
    else groups.set(task.batch_id, [task]);
  }
  let latest: TaskUnit | null = null;
  for (const members of groups.values()) {
    const unit = deriveTaskUnit(members);
    if (unit.requested_count <= 1) continue;
    if (
      !latest ||
      unit.created_at > latest.created_at ||
      (unit.created_at === latest.created_at && unit.key > latest.key)
    ) {
      latest = unit;
    }
  }
  return latest;
}

export function resolveViewerBatchID(
  nodeID: string | undefined,
  previewVersion: NodeVersion | null,
  assetID: string | undefined,
  latestUnit: TaskUnit | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): string | null {
  if (!nodeID) return null;
  if (previewVersion) {
    // 克隆项目或无批次关联版本（batch_id 为空）不得回退到节点最新批次，避免展示虚假的「本次」筛选
    return previewVersion.batch_id || null;
  }
  const fallback =
    latestUnit && latestUnit.batch_id && latestUnit.requested_count > 1
      ? latestUnit
      : findLatestBatchUnit(nodeID, tasksByID);
  if (!fallback || !fallback.batch_id) return null;
  if (!isTerminalTaskStatus(fallback.status)) return fallback.batch_id;
  if (assetID && fallback.members.some((member) => member.output_asset_id === assetID)) {
    return fallback.batch_id;
  }
  return null;
}

function resolveViewerBatchUnitFromCache(
  batchID: string | null,
  latestUnit: TaskUnit | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): TaskUnit | null {
  if (!batchID) return null;
  if (latestUnit?.batch_id === batchID) return latestUnit;
  if (tasksByID) {
    const members: TaskSummary[] = [];
    for (const task of tasksByID.values()) {
      if (task.batch_id === batchID) members.push(task);
    }
    if (members.length > 0) return deriveTaskUnit(members);
  }
  return null;
}

export function useViewerBatchUnit(
  batchID: string | null,
  latestUnit: TaskUnit | undefined,
  tasksByID: ReadonlyMap<string, TaskSummary> | undefined,
): TaskUnit | null {
  const cached = useMemo(
    () => resolveViewerBatchUnitFromCache(batchID, latestUnit, tasksByID),
    [batchID, latestUnit, tasksByID],
  );
  const query = useQuery({
    queryKey: queryKeys.tasks.batch(batchID ?? ""),
    queryFn: () => api.generation.listBatchTasks(batchID!),
    enabled: Boolean(batchID && !cached),
  });
  return useMemo(() => {
    if (cached) return cached;
    if (batchID && query.data && query.data.length > 0) {
      return deriveTaskUnit(query.data);
    }
    return null;
  }, [batchID, cached, query.data]);
}
