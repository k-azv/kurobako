import { describe, expect, test } from "bun:test";
import type { BatchExportCanvasNodeCandidate, BatchExportProgress } from "@/api/client";
import {
  applyBatchExportProgress,
  buildBatchExportItemRequests,
  computeBatchExportDedupPlan,
  createBatchExportProgressTracker,
  deriveInitialBatchExportSelection,
  filterBatchExportItems,
  orderBatchExportCanvasNodes,
  toggleBatchExportSelection,
  toggleVisibleBatchExportSelection,
  toBatchExportCanvasItem,
  BATCH_EXPORT_KIND_ORDER,
} from "@/features/canvas/batchExportState";

function makeCanvasCandidate(
  overrides: Partial<BatchExportCanvasNodeCandidate> & { node_id: string },
): BatchExportCanvasNodeCandidate {
  const kind = overrides.kind ?? "image";
  const assetID = overrides.asset_id ?? `asset-${overrides.node_id}`;
  const blobID = overrides.blob_id ?? `blob-${overrides.node_id}`;
  return {
    name: overrides.node_id,
    kind,
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
    asset_id: assetID,
    blob_id: blobID,
    text_hash: kind === "text" ? `hash-${overrides.node_id}` : "",
    text_preview: kind === "text" ? "Preview line" : "",
    extension: kind === "text" ? ".md" : ".png",
    suggested_file_name: `${overrides.name ?? overrides.node_id}${kind === "text" ? ".md" : ".png"}`,
    dedup_key: kind === "text" ? `text:${assetID}` : `blob:${blobID}`,
    has_metadata: false,
    version_number: 0,
    version_count: 1,
    media_url: kind === "text" ? "" : `http://local/${overrides.node_id}.png`,
    mime_type: kind === "text" ? "text/markdown" : "image/png",
    size_bytes: 1024,
    width_px: kind === "text" ? 0 : 1280,
    height_px: kind === "text" ? 0 : 720,
    duration_ms: 0,
    fps: 0,
    ...overrides,
  };
}

function makeProgress(
  seq: number,
  overrides: Partial<BatchExportProgress> = {},
): BatchExportProgress {
  return {
    job_id: "job-current",
    seq,
    phase: "running",
    total: 3,
    completed: seq - 1,
    exported: seq - 1,
    failed: 0,
    deduped: 0,
    current_name: `item-${seq}`,
    ...overrides,
  };
}

describe("batchExportState", () => {
  test("uses canonical four-kind order video -> image -> audio -> text", () => {
    expect(BATCH_EXPORT_KIND_ORDER).toEqual(["video", "image", "audio", "text"]);
  });

  test("orders canvas node candidates by 2D row-clustered reading order", () => {
    const ordered = orderBatchExportCanvasNodes([
      makeCanvasCandidate({ node_id: "bottom-right", x: 500, y: 300 }),
      makeCanvasCandidate({ node_id: "top-right", x: 500, y: 10 }),
      makeCanvasCandidate({ node_id: "top-left", x: 100, y: 20 }),
      makeCanvasCandidate({ node_id: "bottom-left", x: 100, y: 292 }),
    ]);
    expect(ordered.map((entry) => entry.node_id)).toEqual([
      "top-left",
      "top-right",
      "bottom-left",
      "bottom-right",
    ]);
  });

  test("defaults toolbar selection to generated-only when metadata exists and falls back to all otherwise", () => {
    const withGenerated = [
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "gen-video", kind: "video", has_metadata: true }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "upload-img", kind: "image", has_metadata: false }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "script", kind: "text", has_metadata: false }),
      ),
    ];
    const generatedInit = deriveInitialBatchExportSelection(withGenerated);
    expect(generatedInit.onlyGenerated).toBe(true);
    expect(Array.from(generatedInit.selectedIDs)).toEqual(["gen-video"]);

    const withoutGenerated = [
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "upload-img", kind: "image", has_metadata: false }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "script", kind: "text", has_metadata: false }),
      ),
    ];
    const fallbackInit = deriveInitialBatchExportSelection(withoutGenerated);
    expect(fallbackInit.onlyGenerated).toBe(false);
    expect(Array.from(fallbackInit.selectedIDs)).toEqual(["upload-img", "script"]);
  });

  test("accumulates selections across filters and toggles only visible items", () => {
    const items = [
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "v1", kind: "video", has_metadata: true }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "i1", kind: "image", has_metadata: false }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "i2", kind: "image", has_metadata: true }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "t1", kind: "text", has_metadata: false }),
      ),
    ];

    let selected = new Set<string>(["v1"]);
    const images = filterBatchExportItems(items, "image", false);
    expect(images.map((item) => item.id)).toEqual(["i1", "i2"]);

    // Select all visible images keeps video selection intact
    selected = toggleVisibleBatchExportSelection(selected, images);
    expect(Array.from(selected).sort()).toEqual(["i1", "i2", "v1"]);

    // Deselect all visible images leaves video selected
    selected = toggleVisibleBatchExportSelection(selected, images);
    expect(Array.from(selected)).toEqual(["v1"]);

    // Generated-only filter combines with kind filter
    expect(filterBatchExportItems(items, "all", true).map((item) => item.id)).toEqual(["v1", "i2"]);
    expect(filterBatchExportItems(items, "image", true).map((item) => item.id)).toEqual(["i2"]);

    selected = toggleBatchExportSelection(selected, "t1");
    expect(Array.from(selected).sort()).toEqual(["t1", "v1"]);
  });

  test("computes dedup primary/duplicate states and promotes the next item when primary is unchecked", () => {
    const items = [
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "img-a", name: "镜头 A", dedup_key: "blob:shared" }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "img-b", name: "镜头 B", dedup_key: "blob:unique" }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "img-c", name: "镜头 C", dedup_key: "blob:shared" }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({ node_id: "img-d", name: "镜头 D", dedup_key: "blob:shared" }),
      ),
    ];

    const initialPlan = computeBatchExportDedupPlan(
      items,
      new Set(["img-a", "img-b", "img-c", "img-d"]),
    );
    expect(initialPlan.plannedFileCount).toBe(2);
    expect(initialPlan.dedupedCount).toBe(2);
    expect(initialPlan.primaryByID.has("img-a")).toBe(true);
    expect(initialPlan.primaryByID.has("img-b")).toBe(true);
    expect(initialPlan.duplicateOfByID.get("img-c")?.id).toBe("img-a");
    expect(initialPlan.duplicateOfByID.get("img-d")?.id).toBe("img-a");

    // Unchecking img-a promotes img-c to primary owner of blob:shared
    const promotedPlan = computeBatchExportDedupPlan(items, new Set(["img-b", "img-c", "img-d"]));
    expect(promotedPlan.plannedFileCount).toBe(2);
    expect(promotedPlan.dedupedCount).toBe(1);
    expect(promotedPlan.primaryByID.has("img-c")).toBe(true);
    expect(promotedPlan.duplicateOfByID.has("img-c")).toBe(false);
    expect(promotedPlan.duplicateOfByID.get("img-d")?.id).toBe("img-c");
  });

  test("builds ordered item requests with expected asset ID and text hash for canvas nodes", () => {
    const items = [
      toBatchExportCanvasItem(
        makeCanvasCandidate({
          node_id: "shot-1",
          name: "开场镜头",
          kind: "video",
          asset_id: "asset-v1",
        }),
      ),
      toBatchExportCanvasItem(
        makeCanvasCandidate({
          node_id: "script-1",
          name: "分镜剧本",
          kind: "text",
          asset_id: "asset-t1",
          text_hash: "sha256-abc",
        }),
      ),
    ];
    expect(buildBatchExportItemRequests(items)).toEqual([
      { id: "shot-1", display_name: "开场镜头", expected_asset_id: "asset-v1" },
      {
        id: "script-1",
        display_name: "分镜剧本",
        expected_asset_id: "asset-t1",
        expected_text_hash: "sha256-abc",
      },
    ]);
  });

  test("ignores progress events from other jobs or non-monotonic sequence numbers", () => {
    let tracker = createBatchExportProgressTracker("job-current");
    const wrongJob = applyBatchExportProgress(
      tracker,
      makeProgress(1, { job_id: "job-previous" }),
    );
    expect(wrongJob).toBe(tracker);

    tracker = applyBatchExportProgress(tracker, makeProgress(2, { completed: 1 }));
    expect(tracker.lastSeq).toBe(2);
    expect(tracker.progress?.completed).toBe(1);

    const staleSeq = applyBatchExportProgress(tracker, makeProgress(2, { completed: 0 }));
    expect(staleSeq).toBe(tracker);

    const olderSeq = applyBatchExportProgress(tracker, makeProgress(1, { completed: 0 }));
    expect(olderSeq).toBe(tracker);

    tracker = applyBatchExportProgress(
      tracker,
      makeProgress(3, { phase: "completed", completed: 3, exported: 3, current_name: "" }),
    );
    expect(tracker.lastSeq).toBe(3);
    expect(tracker.progress?.phase).toBe("completed");
  });
});
