import type {
  BatchExportAssetCandidate,
  BatchExportCanvasNodeCandidate,
  BatchExportItemRequest,
  BatchExportItemResult,
  BatchExportProgress,
  BatchExportResult,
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

export const BATCH_EXPORT_ASSET_KIND_ORDER: readonly BatchExportKind[] = [
  "video",
  "image",
  "audio",
];

export interface BatchExportSourceState {
  readonly initialized: boolean;
  readonly kindFilter: BatchExportKindFilter;
  readonly onlyGenerated: boolean;
  readonly selectedIDs: Set<string>;
  readonly emptySelectionHint: boolean;
}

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

export function toBatchExportAssetItem(candidate: BatchExportAssetCandidate): BatchExportItem {
  return {
    id: candidate.asset_id,
    source: "project_assets",
    name: candidate.name,
    kind: normalizeBatchExportKind(candidate.kind),
    assetID: candidate.asset_id,
    blobID: candidate.blob_id,
    textHash: "",
    textPreview: "",
    extension: candidate.extension,
    suggestedFileName: candidate.suggested_file_name,
    dedupKey: candidate.dedup_key,
    hasMetadata: candidate.has_metadata,
    versionNumber: candidate.version_number,
    versionCount: 0,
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

export function createEmptySourceState(): BatchExportSourceState {
  return {
    initialized: false,
    kindFilter: "all",
    onlyGenerated: false,
    selectedIDs: new Set<string>(),
    emptySelectionHint: false,
  };
}

export function reconcileBatchExportSourceState(
  state: BatchExportSourceState,
  nextItems: readonly BatchExportItem[],
): BatchExportSourceState {
  if (!state.initialized) return state;
  const liveIDs = new Set(nextItems.map((item) => item.id));
  const selectedIDs = new Set<string>();
  for (const id of state.selectedIDs) {
    if (liveIDs.has(id)) selectedIDs.add(id);
  }
  return {
    ...state,
    selectedIDs,
    emptySelectionHint: state.emptySelectionHint && selectedIDs.size === 0,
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

export function extractFailedRetryItems(
  submittedItems: readonly BatchExportItemRequest[],
  result: BatchExportResult,
): BatchExportItemRequest[] {
  const retryableIDs = new Set<string>();
  for (const item of result.items) {
    if (item.status === "failed" || item.status === "cancelled") {
      retryableIDs.add(item.id);
    }
  }
  if (retryableIDs.size === 0) return [];
  return submittedItems.filter((item) => retryableIDs.has(item.id));
}

export function mergeSameDirBatchExportResult(
  previous: BatchExportResult,
  retry: BatchExportResult,
): BatchExportResult {
  const retryByID = new Map<string, BatchExportItemResult>();
  for (const item of retry.items) {
    retryByID.set(item.id, item);
  }
  const mergedItems = previous.items.map((item) => {
    if (item.status === "exported" || item.status === "deduped") return item;
    return retryByID.get(item.id) ?? item;
  });

  let exportedCount = 0;
  let dedupedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  for (const item of mergedItems) {
    switch (item.status) {
      case "exported":
        exportedCount += 1;
        break;
      case "deduped":
        dedupedCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "cancelled":
        cancelledCount += 1;
        break;
    }
  }
  return {
    job_id: retry.job_id,
    target_dir: retry.target_dir || previous.target_dir,
    total_selected: mergedItems.length,
    planned_files: previous.planned_files,
    exported_count: exportedCount,
    deduped_count: dedupedCount,
    failed_count: failedCount,
    cancelled_count: cancelledCount,
    items: mergedItems,
  };
}
