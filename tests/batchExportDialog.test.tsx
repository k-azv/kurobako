import { act } from "react";
import { describe, expect, test } from "bun:test";
import type {
  BatchExportAssetCandidate,
  BatchExportCandidates,
  BatchExportCanvasNodeCandidate,
  BatchExportProgress,
  BatchExportRequest,
  BatchExportResult,
  CanvasNode,
} from "@/mygo";
import { BatchExportDialog } from "@/features/canvas/BatchExportDialog";
import { createTextSaver, type CanvasTextSaver } from "@/features/canvas/canvasStore";
import { SerialQueue } from "@/lib/asyncQueue";
import { setLocaleForTest } from "@/lib/i18n";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeProject, makeTaskSummary } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const project = makeProject({ id: "proj-export", name: "批量导出测试" });

const EXTENSION_BY_KIND: Readonly<Record<string, string>> = {
  text: ".md",
  video: ".mp4",
  audio: ".wav",
  image: ".png",
};

const MIME_BY_KIND: Readonly<Record<string, string>> = {
  text: "text/markdown",
  video: "video/mp4",
  audio: "audio/wav",
  image: "image/png",
};

function makeCanvasCandidate(
  overrides: Partial<BatchExportCanvasNodeCandidate> & { node_id: string },
): BatchExportCanvasNodeCandidate {
  const kind = overrides.kind ?? "image";
  const assetID = overrides.asset_id ?? `asset-${overrides.node_id}`;
  const blobID = overrides.blob_id ?? `blob-${overrides.node_id}`;
  const name = overrides.name ?? overrides.node_id;
  const extension = EXTENSION_BY_KIND[kind] ?? ".png";
  return {
    name,
    kind,
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
    asset_id: assetID,
    blob_id: blobID,
    text_hash: kind === "text" ? `hash-${overrides.node_id}` : "",
    text_preview: kind === "text" ? "第一行分镜剧本" : "",
    extension,
    suggested_file_name: `${name}${extension}`,
    dedup_key: kind === "text" ? `text:${assetID}` : `blob:${blobID}`,
    has_metadata: false,
    version_number: 0,
    version_count: 1,
    media_url: kind === "text" ? "" : `http://local/${overrides.node_id}${extension}`,
    mime_type: MIME_BY_KIND[kind] ?? "image/png",
    size_bytes: 2048,
    width_px: kind === "text" || kind === "audio" ? 0 : 1280,
    height_px: kind === "text" || kind === "audio" ? 0 : 720,
    duration_ms: kind === "video" || kind === "audio" ? 5000 : 0,
    fps: kind === "video" ? 24 : 0,
    ...overrides,
  };
}

function makeWorkspaceNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: {
        id: "node-img-upload",
        project_id: project.id,
        name: "参考图",
        type: "image",
        current_asset_id: "asset-upload",
        media: makeMediaPreview({ name: "参考图.png", media_url: "http://local/upload.png" }),
      },
      x: 400,
      y: 20,
      z_index: 1,
    }),
    makeCanvasNode({
      node: {
        id: "node-video-gen",
        project_id: project.id,
        name: "主镜头",
        type: "video",
        current_asset_id: "asset-video",
        media: makeMediaPreview({
          name: "主镜头.mp4",
          media_url: "http://local/video.mp4",
          has_metadata: true,
        }),
      },
      x: 60,
      y: 20,
      z_index: 2,
    }),
    makeCanvasNode({
      node: {
        id: "node-text",
        project_id: project.id,
        name: "分镜剧本",
        type: "text",
        current_asset_id: "asset-text",
        text_body: "第一行分镜剧本",
      },
      x: 60,
      y: 240,
      z_index: 3,
    }),
  ];
}

function makeDefaultCandidates(): BatchExportCandidates {
  return {
    project_id: project.id,
    canvas_nodes: [
      makeCanvasCandidate({
        node_id: "node-img-dup-b",
        name: "重复图 B",
        kind: "image",
        x: 400,
        y: 240,
        asset_id: "asset-dup-b",
        blob_id: "blob-shared",
        dedup_key: "blob:shared",
        has_metadata: true,
      }),
      makeCanvasCandidate({
        node_id: "node-video-gen",
        name: "主镜头",
        kind: "video",
        x: 60,
        y: 20,
        asset_id: "asset-video",
        blob_id: "blob-video",
        dedup_key: "blob:video",
        has_metadata: true,
        version_number: 2,
        version_count: 3,
      }),
      makeCanvasCandidate({
        node_id: "node-img-upload",
        name: "参考图",
        kind: "image",
        x: 400,
        y: 20,
        asset_id: "asset-upload",
        blob_id: "blob-upload",
        dedup_key: "blob:upload",
        has_metadata: false,
      }),
      makeCanvasCandidate({
        node_id: "node-img-dup-a",
        name: "重复图 A",
        kind: "image",
        x: 60,
        y: 240,
        asset_id: "asset-dup-a",
        blob_id: "blob-shared",
        dedup_key: "blob:shared",
        has_metadata: true,
      }),
      makeCanvasCandidate({
        node_id: "node-text",
        name: "分镜剧本",
        kind: "text",
        x: 700,
        y: 240,
        asset_id: "asset-text",
        blob_id: "",
        dedup_key: "text:asset-text",
        text_hash: "hash-text-v1",
        text_preview: "场次 1：雨夜天台",
        has_metadata: false,
      }),
    ],
    project_assets: [],
  };
}

function makeFakeTextSaver(
  overrides: Partial<CanvasTextSaver> = {},
): CanvasTextSaver {
  return {
    getTextBody: () => undefined,
    setTextBodySnapshot: (_id, body) => body,
    stageText: () => {},
    flushText: () => {},
    flushTextAndWait: async () => {},
    invalidateCleanTextBody: () => {},
    discardTextState: () => {},
    flushAllText: async () => {},
    clearTimers: () => {},
    ...overrides,
  };
}

describe("BatchExportDialog and toolbar flow", () => {
  test("toolbar button opens dialog in 2D order with generated-only preselection, cross-filter accumulation, and live dedup promotion", async () => {
    const backend = createWorkspaceBackend({
      project,
      nodes: makeWorkspaceNodes(),
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-video-gen"]')), "nodes");

    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "batch export list");

    // Generated-only starts enabled when at least one candidate has metadata
    const genChip = view.byTestID("batch-export-generated-only");
    expect(genChip.getAttribute("aria-pressed")).toBe("true");

    // Visible order follows 2D reading order: (60,20) video, (60,240) dup-a, (400,240) dup-b
    const rows = Array.from(
      view.byTestID("batch-export-list").querySelectorAll<HTMLElement>("[data-export-item-id]"),
    );
    expect(rows.map((row) => row.dataset.exportItemId)).toEqual([
      "node-video-gen",
      "node-img-dup-a",
      "node-img-dup-b",
    ]);

    // dup-b shares blob:shared with dup-a -> 2 files planned, 1 duplicate merged
    expect(view.queryTestID("batch-export-dup-node-img-dup-a")).toBeNull();
    expect(view.byTestID("batch-export-dup-node-img-dup-b").textContent).toContain("重复素材");
    expect(view.byTestID("batch-export-summary").textContent).toContain("将导出 2 个文件");
    expect(view.byTestID("batch-export-summary").textContent).toContain("已合并 1 项重复");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    // Unchecking dup-a promotes dup-b as primary owner of blob:shared
    await click(view.byTestID("batch-export-check-node-img-dup-a"));
    expect(view.queryTestID("batch-export-dup-node-img-dup-b")).toBeNull();
    expect(view.byTestID("batch-export-summary").textContent).toContain("将导出 2 个文件");
    expect(view.byTestID("batch-export-summary").textContent).not.toContain("已合并");

    // Turning off generated-only keeps existing selection and reveals text + upload image
    await click(genChip);
    expect(genChip.getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(view.byTestID("batch-export-check-node-img-upload").getAttribute("aria-checked")).toBe(
      "false",
    );

    // Filter to text tab, select all visible -> adds text without dropping video or dup-b
    await click(view.byTestID("batch-export-kind-text"));
    await click(view.byTestID("batch-export-toggle-visible"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（3）");

    // Toggle visible again deselects only text
    await click(view.byTestID("batch-export-toggle-visible"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    // Clear selection disables submit button
    await click(view.byTestID("batch-export-clear-selection"));
    const submit = view.byTestID<HTMLButtonElement>("batch-export-submit");
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("（0）");

    // Never invoked unrelated position/config flushes
    expect(backend.calls.some((call) => call.method === "Projects.UpdateNodePositions")).toBe(
      false,
    );
    expect(backend.calls.some((call) => call.method === "Nodes.UpdateNodeConfig")).toBe(false);
  });

  test("falls back to All and preselects all non-empty items when no item has metadata; shows empty state for empty canvas", async () => {
    const noMetaCandidates: BatchExportCandidates = {
      project_id: project.id,
      canvas_nodes: [
        makeCanvasCandidate({ node_id: "u1", name: "导入图", kind: "image", has_metadata: false }),
        makeCanvasCandidate({ node_id: "t1", name: "剧本", kind: "text", has_metadata: false }),
      ],
      project_assets: [],
    };
    const backend = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") return noMetaCandidates;
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "fallback list");
    expect(view.byTestID("batch-export-generated-only").getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    await view.unmount();

    const emptyBackend = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") {
          return { project_id: project.id, canvas_nodes: [], project_assets: [] };
        }
        return undefined;
      },
    });
    const emptyView = await mountWorkspace({ mygo: emptyBackend.mygo, project });
    await click(emptyView.byTestID("toolbar-export"));
    await waitFor(() => Boolean(emptyView.queryTestID("batch-export-empty")), "empty state");
    expect(emptyView.byTestID<HTMLButtonElement>("batch-export-submit").disabled).toBe(true);
  });

  test("flushes only text drafts on open and pre-export, blocking continue on flush failure", async () => {
    const calls: string[] = [];
    let failAllFlush = true;
    let failOneFlush = false;
    const mygo = createWorkspaceBackend({
      project,
      handle: async (method) => {
        calls.push(method);
        if (method === "Projects.GetBatchExportCandidates") {
          return {
            project_id: project.id,
            canvas_nodes: [
              makeCanvasCandidate({
                node_id: "node-text",
                name: "分镜剧本",
                kind: "text",
                text_hash: "hash-t1",
              }),
            ],
            project_assets: [],
          };
        }
        if (method === "MediaFiles.ChooseExportDirectory") return "/tmp/exports";
        return undefined;
      },
    });
    const textEditorRef = {
      current: {
        flushPendingComposition: () => {
          calls.push("flushIME");
        },
      },
    };
    const textSaver = makeFakeTextSaver({
      flushAllText: async () => {
        calls.push("flushAllText");
        if (failAllFlush) throw new Error("disk full");
      },
      flushTextAndWait: async (id) => {
        calls.push(`flushTextAndWait:${id}`);
        if (failOneFlush) {
          throw new Error('kurobako_err:{"code":"export_failed"}');
        }
      },
    });

    Object.assign(globalThis, { mygo: mygo.mygo });
    try {
      const view = await render(
        <BatchExportDialog
          open
          projectID={project.id}
          textEditorRef={textEditorRef}
          textSaver={textSaver}
          onClose={() => {}}
        />,
      );

      await waitFor(() => Boolean(view.queryRole("alert")), "open flush error");
      expect(calls).toEqual(["flushIME", "flushAllText"]);
      expect(calls).not.toContain("Projects.GetBatchExportCandidates");

      // Retry open flush succeeds and loads candidates
      failAllFlush = false;
      await click(view.byTestID("batch-export-retry-load"));
      await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list after retry");

      // Fail pre-export text flush -> blocks directory picker
      failOneFlush = true;
      await click(view.byTestID("batch-export-submit"));
      await waitFor(() => Boolean(view.queryRole("alert")), "pre-export flush alert");
      expect(calls).toContain("flushTextAndWait:node-text");
      expect(calls).not.toContain("MediaFiles.ChooseExportDirectory");
    } finally {
      Reflect.deleteProperty(globalThis, "mygo");
    }
  });

  test("cancelling directory picker keeps selections intact without starting export", async () => {
    const backend = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        if (method === "MediaFiles.ChooseExportDirectory") return "";
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");

    await click(view.byTestID("batch-export-submit"));
    await flushMicrotasks(2);

    expect(view.queryTestID("batch-export-list")).not.toBeNull();
    expect(view.queryTestID("batch-export-running")).toBeNull();
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    expect(backend.calls.some((call) => call.method === "Projects.ExportProjectBatch")).toBe(false);
  });

  test("isolates progress events by job_id and seq, blocks dismiss while running, opens folder, and closes without duplicate notice", async () => {
    const exportDeferred = Promise.withResolvers<BatchExportResult>();
    let capturedReq: BatchExportRequest | null = null;
    let openDirError: Error | null = null;
    const openedDirs: string[] = [];

    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        if (method === "MediaFiles.ChooseExportDirectory") return "/exports/final";
        if (method === "Projects.ExportProjectBatch") {
          capturedReq = args[0] as BatchExportRequest;
          return exportDeferred.promise;
        }
        if (method === "MediaFiles.OpenExportDirectory") {
          const dir = String(args[0]);
          openedDirs.push(dir);
          if (openDirError) throw openDirError;
          return null;
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");

    await click(view.byTestID("batch-export-submit"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-running")), "running view");
    expect(capturedReq).not.toBeNull();
    const jobID = capturedReq!.job_id;
    expect(jobID.length).toBeGreaterThan(0);
    expect(capturedReq!.source).toBe("canvas_nodes");
    expect(capturedReq!.items.map((item) => item.id)).toEqual([
      "node-video-gen",
      "node-img-dup-a",
      "node-img-dup-b",
    ]);

    const emitProgress = (progress: BatchExportProgress) => {
      backend.emit("batchExportProgress", progress);
    };

    // Wrong job_id is ignored
    await act(async () => {
      emitProgress({
        job_id: "stale-job",
        seq: 99,
        phase: "running",
        total: 2,
        completed: 2,
        exported: 2,
        failed: 0,
        deduped: 0,
        current_name: "错误任务",
      });
    });
    expect(view.byTestID("batch-export-running").textContent).not.toContain("错误任务");

    // Monotonic progress updates; older seq is ignored
    await act(async () => {
      emitProgress({
        job_id: jobID,
        seq: 2,
        phase: "running",
        total: 2,
        completed: 1,
        exported: 1,
        failed: 0,
        deduped: 1,
        current_name: "重复图 A",
      });
    });
    expect(view.byTestID("batch-export-running").textContent).toContain("1 / 2");
    expect(view.byTestID("batch-export-running").textContent).toContain("重复图 A");

    await act(async () => {
      emitProgress({
        job_id: jobID,
        seq: 1,
        phase: "running",
        total: 2,
        completed: 0,
        exported: 0,
        failed: 0,
        deduped: 0,
        current_name: "主镜头",
      });
    });
    expect(view.byTestID("batch-export-running").textContent).toContain("1 / 2");
    expect(view.byTestID("batch-export-running").textContent).toContain("重复图 A");

    // Escape and close button cannot dismiss while running
    await pressKey(view.byTestID("batch-export-dialog"), "Escape");
    await flushMicrotasks();
    expect(view.queryTestID("batch-export-running")).not.toBeNull();
    const closeBtn = view
      .byTestID("batch-export-dialog")
      .querySelector<HTMLButtonElement>(".ui-dialog-close");
    expect(closeBtn?.disabled).toBe(true);

    // Complete export
    await act(async () => {
      exportDeferred.resolve({
        job_id: jobID,
        target_dir: "/exports/final",
        total_selected: 3,
        planned_files: 2,
        exported_count: 2,
        deduped_count: 1,
        failed_count: 0,
        cancelled_count: 0,
        items: [
          {
            id: "node-video-gen",
            display_name: "主镜头",
            status: "exported",
            file_name: "主镜头.mp4",
            file_path: "/exports/final/主镜头.mp4",
          },
          {
            id: "node-img-dup-a",
            display_name: "重复图 A",
            status: "exported",
            file_name: "重复图 A (2).png",
            file_path: "/exports/final/重复图 A (2).png",
          },
          {
            id: "node-img-dup-b",
            display_name: "重复图 B",
            status: "deduped",
            dedup_of_id: "node-img-dup-a",
          },
        ],
      });
    });

    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "result view");
    const resultText = view.byTestID("batch-export-result").textContent ?? "";
    expect(resultText).toContain("成功 2 项");
    expect(resultText).toContain("跳过重复 1 项");
    expect(resultText).toContain("/exports/final");
    expect(resultText).toContain("重复图 A (2).png");

    // Open folder failure renders in-place alert
    openDirError = new Error('kurobako_err:{"code":"export_directory_missing"}');
    await click(view.byTestID("batch-export-open-folder"));
    await waitFor(() => Boolean(view.queryRole("alert")), "open folder error");
    expect(view.byRole("alert").textContent).toContain("导出目录已不存在");
    expect(openedDirs).toEqual(["/exports/final"]);

    // Open folder success clears alert
    openDirError = null;
    await click(view.byTestID("batch-export-open-folder"));
    await waitFor(() => view.queryRole("alert") === null, "alert cleared");
    expect(openedDirs).toEqual(["/exports/final", "/exports/final"]);

    // Done closes dialog with no duplicate bottom canvas notice
    await click(view.byTestID("batch-export-done"));
    await waitFor(() => view.queryTestID("batch-export-dialog") === null, "dialog closed");
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("selection context menu opens canvas view with All filter, preselects only valid chosen nodes even under task lock, and shows empty hint when chosen offscreen text turns out blank", async () => {
    const task = makeTaskSummary({
      id: "task-running",
      project_id: project.id,
      node_id: "node-video-gen",
      node_kind: "video",
      status: "running",
    });
    const backend = createWorkspaceBackend({
      project,
      nodes: makeWorkspaceNodes(),
      tasks: [task],
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-video-gen"]')), "nodes");

    const clickCard = async (id: string, shiftKey = false) => {
      const card = document.querySelector<HTMLElement>(`[data-canvas-main-card="${id}"]`)!;
      if (shiftKey) {
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
          );
        });
      }
      await act(async () => {
        card.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, shiftKey }),
        );
      });
      if (shiftKey) {
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
          );
        });
      }
      await flushMicrotasks();
    };
    await clickCard("node-video-gen");
    await clickCard("node-img-upload", true);
    await waitFor(
      () => document.querySelectorAll(".react-flow__node.selected").length === 2,
      "two nodes selected",
    );

    const lockedCard = document.querySelector<HTMLElement>('[data-canvas-main-card="node-video-gen"]')!;
    await act(async () => {
      lockedCard.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 100,
          clientY: 60,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("selection-context-menu")),
      "selection context menu",
    );
    expect(view.byTestID("selection-context-delete").hasAttribute("data-disabled")).toBe(true);
    expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(false);

    await click(view.byTestID("selection-context-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "batch export list");
    expect(view.byTestID("batch-export-generated-only").getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(view.byTestID("batch-export-check-node-img-upload").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(view.byTestID("batch-export-check-node-text").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(view.byTestID("batch-export-check-node-img-dup-a").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(view.queryTestID("batch-export-empty-selection-hint")).toBeNull();
    // Unselected canvas nodes remain available to add
    await click(view.byTestID("batch-export-check-node-text"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（3）");
    await view.unmount();

    // Offscreen blank text nodes: menu enables initially via current_asset_id, dialog shows hint without auto-checking other nodes
    const blankNodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "blank-a",
          project_id: project.id,
          name: "空剧本 A",
          type: "text",
          current_asset_id: "asset-blank-a",
        },
        x: 60,
        y: 20,
      }),
      makeCanvasNode({
        node: {
          id: "blank-b",
          project_id: project.id,
          name: "空剧本 B",
          type: "text",
          current_asset_id: "asset-blank-b",
        },
        x: 340,
        y: 20,
      }),
      makeCanvasNode({
        node: {
          id: "other-img",
          project_id: project.id,
          name: "其他成图",
          type: "image",
          current_asset_id: "asset-other-img",
          media: makeMediaPreview({ name: "other.png", media_url: "http://local/other.png" }),
        },
        x: 620,
        y: 20,
      }),
    ];
    const blankBackend = createWorkspaceBackend({
      project,
      nodes: blankNodes,
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") {
          return {
            project_id: project.id,
            canvas_nodes: [
              makeCanvasCandidate({
                node_id: "other-img",
                name: "其他成图",
                kind: "image",
                asset_id: "asset-other-img",
              }),
            ],
            project_assets: [],
          };
        }
        return undefined;
      },
    });
    const blankView = await mountWorkspace({ mygo: blankBackend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="blank-b"]')), "blank nodes");
    for (const [index, id] of ["blank-a", "blank-b"].entries()) {
      await clickCard(id, index > 0);
    }
    await waitFor(
      () => document.querySelectorAll(".react-flow__node.selected").length === 2,
      "two blank nodes selected",
    );
    await act(async () => {
      document.querySelector<HTMLElement>('[data-canvas-main-card="blank-a"]')!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 100,
          clientY: 60,
        }),
      );
    });
    await waitFor(
      () => Boolean(blankView.queryTestID("selection-context-export")),
      "export enabled for offscreen text with asset id",
    );
    expect(blankView.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(false);
    await click(blankView.byTestID("selection-context-export"));
    await waitFor(
      () => Boolean(blankView.queryTestID("batch-export-empty-selection-hint")),
      "empty selection hint",
    );
    expect(blankView.byTestID("batch-export-check-other-img").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(blankView.byTestID<HTMLButtonElement>("batch-export-submit").disabled).toBe(true);
  });

  test("does not invoke position saver or entity writers when using textSaver flush directly", async () => {
    const queue = new SerialQueue(() => {});
    const saver = createTextSaver({
      queue,
      isTaskLocked: () => false,
      onError: () => {},
      clearErrorIfCurrent: () => {},
      onRevisionChange: () => {},
    });
    const mygo = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Projects.GetBatchExportCandidates") {
          return { project_id: project.id, canvas_nodes: [], project_assets: [] };
        }
        return undefined;
      },
    });
    Object.assign(globalThis, { mygo: mygo.mygo });
    try {
      const view = await render(
        <BatchExportDialog
          open
          projectID={project.id}
          textEditorRef={{ current: null }}
          textSaver={saver}
          onClose={() => {}}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("batch-export-empty")), "empty");
      expect(mygo.calls.map((call) => call.method)).toEqual(["Projects.GetBatchExportCandidates"]);
    } finally {
      saver.clearTimers();
      Reflect.deleteProperty(globalThis, "mygo");
    }
  });

  test("switches independently between canvas nodes and project assets, exporting historical versions only from the active source", async () => {
    const makeAssetCandidate = (
      overrides: Partial<BatchExportAssetCandidate> & { asset_id: string },
    ): BatchExportAssetCandidate => {
      const kind = overrides.kind ?? "image";
      const extension = EXTENSION_BY_KIND[kind] ?? ".png";
      const name = overrides.name ?? `${overrides.asset_id}${extension}`;
      return {
        name,
        kind,
        blob_id: `blob-${overrides.asset_id}`,
        extension,
        suggested_file_name: name,
        dedup_key: `blob:${overrides.blob_id ?? overrides.asset_id}`,
        has_metadata: false,
        version_number: 0,
        created_at: 1,
        media_url: `http://local/${overrides.asset_id}${extension}`,
        mime_type: MIME_BY_KIND[kind] ?? "image/png",
        size_bytes: 1024,
        width_px: kind === "audio" ? 0 : 1280,
        height_px: kind === "audio" ? 0 : 720,
        duration_ms: kind === "image" ? 0 : 4000,
        fps: kind === "video" ? 24 : 0,
        ...overrides,
      };
    };

    const requests: BatchExportRequest[] = [];
    const candidates: BatchExportCandidates = {
      ...makeDefaultCandidates(),
      project_assets: [
        makeAssetCandidate({
          asset_id: "hist-v2",
          name: "主镜头-V2.mp4",
          kind: "video",
          blob_id: "blob-v2",
          dedup_key: "blob:v2",
          has_metadata: true,
          version_number: 2,
        }),
        makeAssetCandidate({
          asset_id: "hist-v1",
          name: "主镜头-V1.mp4",
          kind: "video",
          blob_id: "blob-v1",
          dedup_key: "blob:v1",
          has_metadata: true,
          version_number: 1,
        }),
        makeAssetCandidate({
          asset_id: "hist-dup",
          name: "主镜头-V1副本.mp4",
          kind: "video",
          blob_id: "blob-v1",
          dedup_key: "blob:v1",
          has_metadata: true,
          version_number: 1,
        }),
        makeAssetCandidate({
          asset_id: "upload-only",
          name: "参考底图.png",
          kind: "image",
          blob_id: "blob-up",
          dedup_key: "blob:up",
          has_metadata: false,
        }),
      ],
    };
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") return candidates;
        if (method === "MediaFiles.ChooseExportDirectory") return "/exports/history";
        if (method === "Projects.ExportProjectBatch") {
          const req = args[0] as BatchExportRequest;
          requests.push(req);
          return {
            job_id: req.job_id,
            target_dir: req.target_dir,
            total_selected: req.items.length,
            planned_files: req.items.length,
            exported_count: req.items.length,
            deduped_count: 0,
            failed_count: 0,
            cancelled_count: 0,
            items: req.items.map((item) => ({
              id: item.id,
              display_name: item.display_name ?? item.id,
              status: "exported" as const,
              file_name: `${item.display_name ?? item.id}`,
              file_path: `${req.target_dir}/${item.display_name ?? item.id}`,
            })),
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "canvas list");

    // Canvas view starts with 2 planned files (video + dup-a/dup-b)
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    expect(view.queryTestID("batch-export-kind-text")).not.toBeNull();

    // Switch to Project Assets: first visit auto-enables generated-only, hides text tab, shows V1/V2 & dedup
    await click(view.byTestID("batch-export-source-assets"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-check-hist-v2")), "assets list");
    expect(view.queryTestID("batch-export-kind-text")).toBeNull();
    expect(view.byTestID("batch-export-generated-only").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("batch-export-list").textContent).toContain("主镜头-V2.mp4");
    expect(view.byTestID("batch-export-list").textContent).toContain("V1");
    expect(view.byTestID("batch-export-list").textContent).toContain("V2");
    expect(view.byTestID("batch-export-dup-hist-dup").textContent).toContain("重复素材");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    // Uncheck hist-v2 in project assets -> switch back to canvas -> canvas selection remains untouched
    await click(view.byTestID("batch-export-check-hist-v2"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（1）");
    await click(view.byTestID("batch-export-source-canvas"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-check-node-video-gen")), "back to canvas");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe("true");

    // Switch back to project assets -> modified selection preserved, export submits project_assets only
    await click(view.byTestID("batch-export-source-assets"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-check-hist-v1")), "assets again");
    expect(view.byTestID("batch-export-check-hist-v2").getAttribute("aria-checked")).toBe("false");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（1）");

    await click(view.byTestID("batch-export-submit"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "assets export result");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.source).toBe("project_assets");
    expect(requests[0]!.items).toEqual([
      { id: "hist-v1", display_name: "主镜头-V1.mp4" },
      { id: "hist-dup", display_name: "主镜头-V1副本.mp4" },
    ]);
  });

  test("handles early cancel returning false by re-sending cancel on matching progress, blocks backdrop/Escape, and preserves successful files", async () => {
    const exportDeferred = Promise.withResolvers<BatchExportResult>();
    const cancelCalls: string[] = [];
    let currentReq: BatchExportRequest | null = null;
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        if (method === "MediaFiles.ChooseExportDirectory") return "/exports/cancel";
        if (method === "Projects.ExportProjectBatch") {
          currentReq = args[0] as BatchExportRequest;
          return exportDeferred.promise;
        }
        if (method === "Projects.CancelBatchExport") {
          cancelCalls.push(String(args[0]));
          // First call simulates startup race window before backend registers activeExport
          return cancelCalls.length > 1;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");
    await click(view.byTestID("batch-export-submit"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-running")), "running");
    const jobID = currentReq!.job_id;

    // Backdrop click and Escape cannot close while running
    const backdrop = document.querySelector<HTMLElement>(".ui-dialog-backdrop");
    if (backdrop) await click(backdrop);
    await pressKey(view.byTestID("batch-export-dialog"), "Escape");
    await flushMicrotasks();
    expect(view.queryTestID("batch-export-running")).not.toBeNull();

    // First cancel returns false -> button enters disabled cancelling state without re-entering on extra clicks
    await click(view.byTestID("batch-export-cancel-job"));
    await waitFor(
      () => view.byTestID<HTMLButtonElement>("batch-export-cancel-job").disabled,
      "cancel button disabled",
    );
    expect(view.byTestID("batch-export-cancel-job").textContent).toContain("正在取消");
    await click(view.byTestID("batch-export-cancel-job"));
    expect(cancelCalls).toEqual([jobID]);

    // Wrong job_id progress does not resend cancel
    await act(async () => {
      backend.emit("batchExportProgress", {
        job_id: "other-job",
        seq: 1,
        phase: "running",
        total: 2,
        completed: 0,
        exported: 0,
        failed: 0,
        deduped: 0,
        current_name: "错误",
      });
    });
    expect(cancelCalls).toEqual([jobID]);

    // Matching job_id progress automatically resends cancel once
    await act(async () => {
      backend.emit("batchExportProgress", {
        job_id: jobID,
        seq: 1,
        phase: "running",
        total: 2,
        completed: 1,
        exported: 1,
        failed: 0,
        deduped: 0,
        current_name: "重复图 A",
      });
    });
    await waitFor(() => cancelCalls.length === 2, "cancel resent on matching progress");
    expect(cancelCalls).toEqual([jobID, jobID]);

    // Subsequent event does not send a third cancel
    await act(async () => {
      backend.emit("batchExportProgress", {
        job_id: jobID,
        seq: 2,
        phase: "running",
        total: 2,
        completed: 1,
        exported: 1,
        failed: 0,
        deduped: 0,
        current_name: "重复图 A",
      });
    });
    await flushMicrotasks();
    expect(cancelCalls).toEqual([jobID, jobID]);

    await act(async () => {
      exportDeferred.resolve({
        job_id: jobID,
        target_dir: "/exports/cancel",
        total_selected: 3,
        planned_files: 2,
        exported_count: 1,
        deduped_count: 1,
        failed_count: 0,
        cancelled_count: 1,
        items: [
          {
            id: "node-video-gen",
            display_name: "主镜头",
            status: "exported",
            file_name: "主镜头.mp4",
            file_path: "/exports/cancel/主镜头.mp4",
          },
          {
            id: "node-img-dup-a",
            display_name: "重复图 A",
            status: "cancelled",
            error_code: "export_cancelled",
          },
          {
            id: "node-img-dup-b",
            display_name: "重复图 B",
            status: "deduped",
            dedup_of_id: "node-img-dup-a",
          },
        ],
      });
    });
    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "cancelled result");
    expect(view.byTestID("batch-export-result").textContent).toContain("成功 1 项");
    expect(view.byTestID("batch-export-result").textContent).toContain("已取消 1 项");
    expect(view.byTestID("batch-export-result").textContent).toContain("导出已取消");
    expect(view.queryTestID("batch-export-open-folder")).not.toBeNull();
  });

  test("retains full submitted request on directory-level error for retry in a new folder and re-renders localized errors on locale switch", async () => {
    const chosenDirs = ["/managed/media", "/exports/safe"];
    const requests: BatchExportRequest[] = [];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        if (method === "MediaFiles.ChooseExportDirectory") return chosenDirs.shift() ?? "";
        if (method === "Projects.ExportProjectBatch") {
          const req = args[0] as BatchExportRequest;
          requests.push(req);
          if (req.target_dir === "/managed/media") {
            throw new Error('kurobako_err:{"code":"export_target_invalid"}');
          }
          return {
            job_id: req.job_id,
            target_dir: req.target_dir,
            total_selected: req.items.length,
            planned_files: 2,
            exported_count: 2,
            deduped_count: 1,
            failed_count: 0,
            cancelled_count: 0,
            items: req.items.slice(0, 2).map((item) => ({
              id: item.id,
              display_name: item.display_name ?? item.id,
              status: "exported" as const,
              file_name: `${item.display_name}.mp4`,
              file_path: `${req.target_dir}/${item.display_name}.mp4`,
            })),
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");
    await click(view.byTestID("batch-export-submit"));

    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "dir error result");
    expect(view.byTestID("batch-export-result").textContent).toContain("导出目标无效");
    expect(view.queryTestID("batch-export-retry-failed")).toBeNull();
    expect(view.queryTestID("batch-export-retry-new-dir")).not.toBeNull();
    expect(view.queryTestID("batch-export-back")).not.toBeNull();

    // Switching locale immediately re-renders directory-level error
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("batch-export-result").textContent).toContain(
      "Cannot overwrite the managed media file",
    );

    // Retry with new directory resubmits full ordered request with fingerprints
    await click(view.byTestID("batch-export-retry-new-dir"));
    await waitFor(() => requests.length === 2, "retried with full request");
    expect(requests[1]!.target_dir).toBe("/exports/safe");
    expect(requests[1]!.items).toEqual(requests[0]!.items);
  });

  test("retries only failed subset in-place with result merge, retries remaining subset in new folder, and refreshes fingerprints on back to list", async () => {
    let textHash = "hash-text-v1";
    const chosenDirs = ["/exports/a", "/exports/b"];
    const requests: BatchExportRequest[] = [];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") {
          const base = makeDefaultCandidates();
          return {
            ...base,
            canvas_nodes: base.canvas_nodes.map((node) =>
              node.node_id === "node-text" ? { ...node, text_hash: textHash } : node,
            ),
          };
        }
        if (method === "MediaFiles.ChooseExportDirectory") return chosenDirs.shift() ?? "";
        if (method === "Projects.ExportProjectBatch") {
          const req = args[0] as BatchExportRequest;
          requests.push(req);
          if (requests.length === 1) {
            return {
              job_id: req.job_id,
              target_dir: req.target_dir,
              total_selected: 3,
              planned_files: 3,
              exported_count: 1,
              deduped_count: 0,
              failed_count: 2,
              cancelled_count: 0,
              items: [
                {
                  id: "node-video-gen",
                  display_name: "主镜头",
                  status: "exported" as const,
                  file_name: "主镜头.mp4",
                  file_path: "/exports/a/主镜头.mp4",
                },
                {
                  id: "node-img-dup-a",
                  display_name: "重复图 A",
                  status: "failed" as const,
                  error_code: "export_source_missing",
                },
                {
                  id: "node-text",
                  display_name: "分镜剧本",
                  status: "failed" as const,
                  error_code: "export_source_changed",
                },
              ],
            };
          }
          if (requests.length === 2) {
            // Same-directory retry fixes image; text still has drifted hash
            return {
              job_id: req.job_id,
              target_dir: req.target_dir,
              total_selected: 2,
              planned_files: 2,
              exported_count: 1,
              deduped_count: 0,
              failed_count: 1,
              cancelled_count: 0,
              items: [
                {
                  id: "node-img-dup-a",
                  display_name: "重复图 A",
                  status: "exported" as const,
                  file_name: "重复图 A.png",
                  file_path: "/exports/a/重复图 A.png",
                },
                {
                  id: "node-text",
                  display_name: "分镜剧本",
                  status: "failed" as const,
                  error_code: "export_source_changed",
                },
              ],
            };
          }
          return {
            job_id: req.job_id,
            target_dir: req.target_dir,
            total_selected: 1,
            planned_files: 1,
            exported_count: 1,
            deduped_count: 0,
            failed_count: 0,
            cancelled_count: 0,
            items: [
              {
                id: "node-text",
                display_name: "分镜剧本",
                status: "exported" as const,
                file_name: "分镜剧本.md",
                file_path: `${req.target_dir}/分镜剧本.md`,
              },
            ],
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");
    // Uncheck duplicate B and turn off generated-only to include text
    await click(view.byTestID("batch-export-check-node-img-dup-b"));
    await click(view.byTestID("batch-export-generated-only"));
    await click(view.byTestID("batch-export-check-node-text"));
    await click(view.byTestID("batch-export-submit"));

    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "partial failure");
    expect(view.byTestID("batch-export-result").textContent).toContain("源素材缺少受管媒体文件");
    expect(view.byTestID("batch-export-result").textContent).toContain("源内容已变化");

    // Locale switch re-renders item-level errors including export_source_changed
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("batch-export-result").textContent).toContain(
      "Source asset has no managed file",
    );
    expect(view.byTestID("batch-export-result").textContent).toContain(
      "Source content changed. Return to the list and verify before exporting",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // Same-dir retry does NOT re-open folder picker and merges previous success
    await click(view.byTestID("batch-export-retry-failed"));
    await waitFor(() => requests.length === 2, "same-dir retry");
    expect(
      backend.calls.filter((call) => call.method === "MediaFiles.ChooseExportDirectory"),
    ).toHaveLength(1);
    expect(requests[1]!.target_dir).toBe("/exports/a");
    expect(requests[1]!.items).toEqual([
      { id: "node-img-dup-a", display_name: "重复图 A", expected_asset_id: "asset-dup-a" },
      {
        id: "node-text",
        display_name: "分镜剧本",
        expected_asset_id: "asset-text",
        expected_text_hash: "hash-text-v1",
      },
    ]);
    await waitFor(
      () => view.byTestID("batch-export-result").textContent?.includes("成功 2 项") ?? false,
      "merged result has 2 exported",
    );
    expect(view.byTestID("batch-export-result").textContent).toContain("主镜头.mp4");
    expect(view.byTestID("batch-export-result").textContent).toContain("重复图 A.png");
    expect(view.byTestID("batch-export-result").textContent).toContain("失败 1 项");
    expect(view.queryTestID("batch-export-open-folder")).not.toBeNull();

    // Back to list refreshes latest candidate fingerprint while keeping surviving selections
    textHash = "hash-text-v2";
    await click(view.byTestID("batch-export-back"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "back to refreshed list");
    expect(view.byTestID("batch-export-check-node-text").getAttribute("aria-checked")).toBe("true");
    await click(view.byTestID("batch-export-submit"));
    await waitFor(() => requests.length === 3, "submitted refreshed hash");
    expect(requests[2]!.target_dir).toBe("/exports/b");
    expect(requests[2]!.items.find((item) => item.id === "node-text")?.expected_text_hash).toBe(
      "hash-text-v2",
    );
  });

  test("retrying in a new folder from partial failure submits only the remaining failed subset", async () => {
    const chosenDirs = ["/exports/old", "/exports/new"];
    const requests: BatchExportRequest[] = [];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") return makeDefaultCandidates();
        if (method === "MediaFiles.ChooseExportDirectory") return chosenDirs.shift() ?? "";
        if (method === "Projects.ExportProjectBatch") {
          const req = args[0] as BatchExportRequest;
          requests.push(req);
          if (requests.length === 1) {
            return {
              job_id: req.job_id,
              target_dir: req.target_dir,
              total_selected: 3,
              planned_files: 2,
              exported_count: 1,
              deduped_count: 1,
              failed_count: 1,
              cancelled_count: 0,
              items: [
                {
                  id: "node-video-gen",
                  display_name: "主镜头",
                  status: "exported" as const,
                  file_name: "主镜头.mp4",
                  file_path: "/exports/old/主镜头.mp4",
                },
                {
                  id: "node-img-dup-a",
                  display_name: "重复图 A",
                  status: "failed" as const,
                  error_code: "export_source_missing",
                },
                {
                  id: "node-img-dup-b",
                  display_name: "重复图 B",
                  status: "deduped" as const,
                  dedup_of_id: "node-img-dup-a",
                },
              ],
            };
          }
          return {
            job_id: req.job_id,
            target_dir: req.target_dir,
            total_selected: 1,
            planned_files: 1,
            exported_count: 1,
            deduped_count: 0,
            failed_count: 0,
            cancelled_count: 0,
            items: [
              {
                id: "node-img-dup-a",
                display_name: "重复图 A",
                status: "exported" as const,
                file_name: "重复图 A.png",
                file_path: "/exports/new/重复图 A.png",
              },
            ],
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("toolbar-export"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list");
    await click(view.byTestID("batch-export-submit"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "partial failure");

    await click(view.byTestID("batch-export-retry-new-dir"));
    await waitFor(() => requests.length === 2, "new dir retry");
    expect(requests[1]!.target_dir).toBe("/exports/new");
    expect(requests[1]!.items).toEqual([
      { id: "node-img-dup-a", display_name: "重复图 A", expected_asset_id: "asset-dup-a" },
    ]);
    await waitFor(
      () => view.byTestID("batch-export-result").textContent?.includes("/exports/new") ?? false,
      "new folder result",
    );
    expect(view.byTestID("batch-export-result").textContent).toContain("成功 1 项");
    expect(view.byTestID("batch-export-result").textContent).not.toContain("主镜头.mp4");
  });
});
