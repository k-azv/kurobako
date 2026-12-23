import type {
  BatchExportCanvasNodeCandidate,
  BatchExportItemRequest,
  BatchExportProgress,
  BatchExportSource,
} from "@/api/client";
import { orderAggregateSourceIDs } from "./aggregateSources";

export type BatchExportKind = "video" | "image" | "audio" | "text";
export type BatchExportKindFilter = "all" | BatchExportKind;

export const BATCH_EXPORT_KIND_ORDER: readonly BatchExportKind[] = [
  "video",
  "image",
  "audio",
  "text",
];

export interface BatchExportItem {
  readonly id: string;
  readonly source: BatchExportSource;
  readonly name: string;
  readonly kind: BatchExportKind;
  readonly assetID: string;
  readonly blobID: string;
  readonly textHash: string;
  readonly textPreview: string;
  readonly extension: string;
  readonly suggestedFileName: string;
  readonly dedupKey: string;
  readonly hasMetadata: boolean;
  readonly versionNumber: number;
  readonly versionCount: number;
  readonly mediaURL: string;
  readonly thumbnailURL?: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly durationMS: number;
  readonly fps: number;
}

export interface BatchExportDedupPlan {
  readonly orderedSelectedItems: BatchExportItem[];
  readonly primaryByID: ReadonlySet<string>;
  readonly duplicateOfByID: ReadonlyMap<string, BatchExportItem>;
  readonly plannedFileCount: number;
  readonly dedupedCount: number;
}

export interface BatchExportProgressTracker {
  readonly jobID: string;
  readonly lastSeq: number;
  readonly progress: BatchExportProgress | null;
}

function normalizeBatchExportKind(kind: string): BatchExportKind {
  switch (kind) {
    case "video":
    case "image":
    case "audio":
    case "text":
      return kind;
    default:
      return "image";
  }
}

export function orderBatchExportCanvasNodes(
  candidates: readonly BatchExportCanvasNodeCandidate[],
): BatchExportCanvasNodeCandidate[] {
  const members = candidates.map((candidate) => ({
    id: candidate.node_id,
    x: candidate.x,
    y: candidate.y,
    width: candidate.width,
    height: candidate.height,
  }));
  const orderedIDs = orderAggregateSourceIDs(
    members,
    candidates.map((candidate) => candidate.node_id),
  );
  const byID = new Map(candidates.map((candidate) => [candidate.node_id, candidate]));
  return orderedIDs.flatMap((id) => {
    const found = byID.get(id);
    return found ? [found] : [];
  });
}

export function toBatchExportCanvasItem(
  candidate: BatchExportCanvasNodeCandidate,
): BatchExportItem {
  return {
    id: candidate.node_id,
    source: "canvas_nodes",
    name: candidate.name,
    kind: normalizeBatchExportKind(candidate.kind),
    assetID: candidate.asset_id,
    blobID: candidate.blob_id,
    textHash: candidate.text_hash,
    textPreview: candidate.text_preview,
    extension: candidate.extension,
    suggestedFileName: candidate.suggested_file_name,
    dedupKey: candidate.dedup_key,
    hasMetadata: candidate.has_metadata,
    versionNumber: candidate.version_number,
    versionCount: candidate.version_count,
    mediaURL: candidate.media_url,
    thumbnailURL: candidate.thumbnail_url,
    mimeType: candidate.mime_type,
    sizeBytes: candidate.size_bytes,
    widthPx: candidate.width_px,
    heightPx: candidate.height_px,
    durationMS: candidate.duration_ms,
    fps: candidate.fps,
  };
}

export function filterBatchExportItems(
  items: readonly BatchExportItem[],
  kindFilter: BatchExportKindFilter,
  onlyGenerated: boolean,
): BatchExportItem[] {
  return items.filter((item) => {
    if (kindFilter !== "all" && item.kind !== kindFilter) return false;
    if (onlyGenerated && !item.hasMetadata) return false;
    return true;
  });
}

export function deriveInitialBatchExportSelection(items: readonly BatchExportItem[]): {
  onlyGenerated: boolean;
  selectedIDs: Set<string>;
} {
  const generated = items.filter((item) => item.hasMetadata);
  if (generated.length > 0) {
    return {
      onlyGenerated: true,
      selectedIDs: new Set(generated.map((item) => item.id)),
    };
  }
  return {
    onlyGenerated: false,
    selectedIDs: new Set(items.map((item) => item.id)),
  };
}

export function deriveInitialCanvasSelection(
  items: readonly BatchExportItem[],
  initialSelectedNodeIDs?: readonly string[],
): {
  onlyGenerated: boolean;
  selectedIDs: Set<string>;
  emptySelectionHint: boolean;
} {
  if (initialSelectedNodeIDs === undefined) {
    return {
      ...deriveInitialBatchExportSelection(items),
      emptySelectionHint: false,
    };
  }
  const targetSet = new Set(initialSelectedNodeIDs);
  const selectedIDs = new Set<string>();
  for (const item of items) {
    if (targetSet.has(item.id)) selectedIDs.add(item.id);
  }
  return {
    onlyGenerated: false,
    selectedIDs,
    emptySelectionHint: selectedIDs.size === 0,
  };
}

export function toggleBatchExportSelection(
  selectedIDs: ReadonlySet<string>,
  itemID: string,
): Set<string> {
  const next = new Set(selectedIDs);
  if (next.has(itemID)) next.delete(itemID);
  else next.add(itemID);
  return next;
}

export function toggleVisibleBatchExportSelection(
  selectedIDs: ReadonlySet<string>,
  visibleItems: readonly BatchExportItem[],
): Set<string> {
  const next = new Set(selectedIDs);
  if (visibleItems.length === 0) return next;
  const allVisibleSelected = visibleItems.every((item) => next.has(item.id));
  for (const item of visibleItems) {
    if (allVisibleSelected) next.delete(item.id);
    else next.add(item.id);
  }
  return next;
}

export function computeBatchExportDedupPlan(
  orderedItems: readonly BatchExportItem[],
  selectedIDs: ReadonlySet<string>,
): BatchExportDedupPlan {
  const orderedSelectedItems: BatchExportItem[] = [];
  const ownerByDedupKey = new Map<string, BatchExportItem>();
  const primaryByID = new Set<string>();
  const duplicateOfByID = new Map<string, BatchExportItem>();

  for (const item of orderedItems) {
    if (!selectedIDs.has(item.id)) continue;
    orderedSelectedItems.push(item);
    const owner = ownerByDedupKey.get(item.dedupKey);
    if (!owner) {
      ownerByDedupKey.set(item.dedupKey, item);
      primaryByID.add(item.id);
    } else {
      duplicateOfByID.set(item.id, owner);
    }
  }

  return {
    orderedSelectedItems,
    primaryByID,
    duplicateOfByID,
    plannedFileCount: primaryByID.size,
    dedupedCount: duplicateOfByID.size,
  };
}

export function buildBatchExportItemRequests(
  orderedSelectedItems: readonly BatchExportItem[],
): BatchExportItemRequest[] {
  return orderedSelectedItems.map((item) => {
    const request: BatchExportItemRequest = {
      id: item.id,
      display_name: item.name || item.suggestedFileName,
    };
    if (item.source === "canvas_nodes") {
      request.expected_asset_id = item.assetID;
      if (item.kind === "text") {
        request.expected_text_hash = item.textHash;
      }
    }
    return request;
  });
}

export function createBatchExportProgressTracker(jobID: string): BatchExportProgressTracker {
  return { jobID, lastSeq: 0, progress: null };
}

export function applyBatchExportProgress(
  tracker: BatchExportProgressTracker,
  incoming: BatchExportProgress,
): BatchExportProgressTracker {
  if (incoming.job_id !== tracker.jobID || incoming.seq <= tracker.lastSeq) {
    return tracker;
  }
  return { jobID: tracker.jobID, lastSeq: incoming.seq, progress: incoming };
}
