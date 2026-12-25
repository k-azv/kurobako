import type { JobStatus, JobSummary } from "@/api/client";
import { activeMessages } from "@/lib/i18n";

interface LocalMediaOperationMeta {
  label: () => string;
}

const LOCAL_MEDIA_OPERATIONS: Readonly<Record<string, LocalMediaOperationMeta>> = {
  video_trim: {
    label: () => activeMessages().tasksLocalOpVideoTrim(),
  },
  video_speed: {
    label: () => activeMessages().tasksLocalOpVideoSpeed(),
  },
  audio_fade: {
    label: () => activeMessages().tasksLocalOpAudioFade(),
  },
  video_mux_audio: {
    label: () => activeMessages().tasksLocalOpVideoMuxAudio(),
  },
  video_overlay_text: {
    label: () => activeMessages().tasksLocalOpVideoOverlayText(),
  },
  video_overlay_watermark: {
    label: () => activeMessages().tasksLocalOpVideoOverlayWatermark(),
  },
};

export function localMediaOperationLabel(operation: string): string {
  const entry = LOCAL_MEDIA_OPERATIONS[operation];
  return entry ? entry.label() : activeMessages().tasksLocalOpFallback();
}

const ACTIVE_STAGE_ORDER: Readonly<Partial<Record<JobStatus, number>>> = {
  queued: 0,
  running: 1,
  archiving: 2,
};

export function isActiveLocalMediaJobStatus(status: JobStatus): boolean {
  return status === "queued" || status === "running" || status === "archiving";
}

export function isTerminalLocalMediaJobStatus(status: JobStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function canCancelLocalMediaJob(status: JobStatus): boolean {
  return status === "queued" || status === "running";
}

export function normalizedProgressPercent(progress: number): number | undefined {
  if (!Number.isFinite(progress) || progress <= 0) {
    return undefined;
  }
  const percent = progress <= 1 ? Math.round(progress * 100) : Math.round(progress);
  return Math.min(100, percent);
}

export function localMediaJobStatusLabel(job: Pick<JobSummary, "status" | "progress">): string {
  const messages = activeMessages();
  switch (job.status) {
    case "queued":
      return messages.tasksNodeBadgeQueued();
    case "running": {
      const percent = normalizedProgressPercent(job.progress);
      return percent !== undefined && percent >= 1 && percent < 100
        ? messages.tasksLocalStatusProcessingProgress(percent)
        : messages.tasksLocalStatusProcessing();
    }
    case "archiving": {
      const percent = normalizedProgressPercent(job.progress);
      return percent !== undefined && percent >= 1 && percent < 100
        ? messages.tasksLocalStatusArchivingProgress(percent)
        : messages.tasksStatusArchiving();
    }
    case "succeeded":
      return messages.tasksStatusSucceeded();
    case "failed":
      return messages.tasksStatusFailed();
    case "cancelled":
      return messages.tasksStatusCancelled();
  }
}

export interface LocalMediaJobTargetNode {
  nodeID: string;
  fallbackName: string;
  fallbackKind: string;
  isOutput: boolean;
}

export function localMediaJobTargetNode(job: JobSummary): LocalMediaJobTargetNode {
  if (job.status === "succeeded" && job.output_node_id) {
    return {
      nodeID: job.output_node_id,
      fallbackName: job.output_node_name || job.source_node_name,
      fallbackKind: job.output_node_kind || job.source_node_kind,
      isOutput: true,
    };
  }
  return {
    nodeID: job.source_node_id,
    fallbackName: job.source_node_name,
    fallbackKind: job.source_node_kind,
    isOutput: false,
  };
}

export function mergeLocalMediaJob(
  current: JobSummary | undefined,
  incoming: JobSummary,
): JobSummary {
  if (!current) return incoming;
  const currentTerminal = isTerminalLocalMediaJobStatus(current.status);
  const incomingTerminal = isTerminalLocalMediaJobStatus(incoming.status);
  // 终态不可被非终态覆盖，避免迟到进度事件把已完成或已取消任务回退为活跃态
  if (currentTerminal && !incomingTerminal) return current;
  if (!currentTerminal && incomingTerminal) return incoming;
  if (currentTerminal && incomingTerminal) {
    return incoming.updated_at > current.updated_at ? incoming : current;
  }
  if (incoming.updated_at > current.updated_at) return incoming;
  if (incoming.updated_at < current.updated_at) return current;
  const currentRank = ACTIVE_STAGE_ORDER[current.status] ?? 0;
  const incomingRank = ACTIVE_STAGE_ORDER[incoming.status] ?? 0;
  if (incomingRank > currentRank) return incoming;
  if (incomingRank < currentRank) return current;
  return incoming.progress > current.progress ? incoming : current;
}

export function upsertLocalMediaJob(
  current: readonly JobSummary[],
  incoming: JobSummary,
): JobSummary[] {
  const index = current.findIndex((item) => item.id === incoming.id);
  if (index < 0) return [incoming, ...current];
  const existing = current[index]!;
  const merged = mergeLocalMediaJob(existing, incoming);
  if (merged === existing) return current as JobSummary[];
  const next = current.slice();
  next[index] = merged;
  return next;
}

export interface MergeLocalMediaSnapshotOptions {
  readonly seenSeqByID?: ReadonlyMap<string, number>;
  readonly requestStartSeq?: number;
}

export function mergeLocalMediaJobSnapshot(
  current: readonly JobSummary[],
  incoming: readonly JobSummary[],
  options?: MergeLocalMediaSnapshotOptions,
): { jobs: JobSummary[]; newlySucceeded: JobSummary[] } {
  const existingByID = new Map(current.map((job) => [job.id, job]));
  const incomingIDs = new Set<string>();
  const jobs: JobSummary[] = [];
  const newlySucceeded: JobSummary[] = [];

  for (const item of incoming) {
    incomingIDs.add(item.id);
    const existing = existingByID.get(item.id);
    const merged = mergeLocalMediaJob(existing, item);
    jobs.push(merged);
    if (existing && isActiveLocalMediaJobStatus(existing.status) && merged.status === "succeeded") {
      newlySucceeded.push(merged);
    }
  }
  const seenSeqByID = options?.seenSeqByID;
  const requestStartSeq = options?.requestStartSeq;
  // 保留快照未覆盖到的内存活跃项，以及快照发起后才观察到的任务记录（防止在途旧快照覆盖刚到达的新终态卡片）
  for (const existing of current) {
    if (incomingIDs.has(existing.id)) continue;
    const seenAfterRequest =
      seenSeqByID !== undefined &&
      requestStartSeq !== undefined &&
      (seenSeqByID.get(existing.id) ?? 0) > requestStartSeq;
    if (isActiveLocalMediaJobStatus(existing.status) || seenAfterRequest) {
      jobs.push(existing);
    }
  }

  return { jobs, newlySucceeded };
}

export interface LocalMediaReloadError {
  readonly message: string;
  readonly retrying: boolean;
  readonly onRetry: () => void;
  readonly onDismiss?: () => void;
}

export function formatLocalMediaCompletedNotice(operation: string, nodeName: string): string {
  return activeMessages().tasksLocalCompletedNotice(localMediaOperationLabel(operation), nodeName);
}
