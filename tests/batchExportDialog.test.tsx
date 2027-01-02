import { act } from "react";
import { describe, expect, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import type {
  BatchExportCandidates,
  BatchExportProgress,
  BatchExportRequest,
  BatchExportResult,
  CanvasNode,
} from "@/mygo";
import { BatchExportDialog } from "@/features/canvas/BatchExportDialog";
import { createTextSaver, type CanvasTextSaver } from "@/features/canvas/canvasStore";
import { TextDocumentContext } from "@/features/canvas/contexts";
import { TextNode } from "@/features/canvas/nodes/TextNode";
import { SerialQueue } from "@/lib/asyncQueue";
import {
  batchExportTestProject as project,
  makeBatchExportCanvasCandidate as makeCanvasCandidate,
  makeDefaultBatchExportCandidates as makeDefaultCandidates,
} from "./helpers/batchExport";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeTaskSummary } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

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

function makeFakeTextSaver(overrides: Partial<CanvasTextSaver> = {}): CanvasTextSaver {
  return {
    getTextBody: () => undefined,
    getReadableTextBody: () => undefined,
    setLoadedTextBody: () => {},
    setTextBodySnapshot: (_id, body) => body,
    stageText: () => {},
    flushText: () => {},
    flushTextAndWait: async () => {},
    invalidateCleanTextBody: () => {},
    applyExternalTextBody: () => false,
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

    const genChip = view.byTestID("batch-export-generated-only");
    expect(genChip.getAttribute("aria-pressed")).toBe("true");

    const rows = Array.from(
      view.byTestID("batch-export-list").querySelectorAll<HTMLElement>("[data-export-item-id]"),
    );
    expect(rows.map((row) => row.dataset.exportItemId)).toEqual([
      "node-video-gen",
      "node-img-dup-a",
      "node-img-dup-b",
    ]);

    expect(view.queryTestID("batch-export-dup-node-img-dup-a")).toBeNull();
    expect(view.byTestID("batch-export-dup-node-img-dup-b").textContent).toContain("重复素材");
    expect(view.byTestID("batch-export-summary").textContent).toContain("将导出 2 个文件");
    expect(view.byTestID("batch-export-summary").textContent).toContain("已合并 1 项重复");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    await click(view.byTestID("batch-export-check-node-img-dup-a"));
    expect(view.queryTestID("batch-export-dup-node-img-dup-b")).toBeNull();
    expect(view.byTestID("batch-export-summary").textContent).toContain("将导出 2 个文件");
    expect(view.byTestID("batch-export-summary").textContent).not.toContain("已合并");

    await click(genChip);
    expect(genChip.getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(view.byTestID("batch-export-check-node-img-upload").getAttribute("aria-checked")).toBe(
      "false",
    );

    await click(view.byTestID("batch-export-kind-text"));
    await click(view.byTestID("batch-export-toggle-visible"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（3）");

    await click(view.byTestID("batch-export-toggle-visible"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    await click(view.byTestID("batch-export-clear-selection"));
    const submit = view.byTestID<HTMLButtonElement>("batch-export-submit");
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("（0）");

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
        applyExternalBody: () => false,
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

      failAllFlush = false;
      await click(view.byTestID("batch-export-retry-load"));
      await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "list after retry");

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

    await pressKey(view.byTestID("batch-export-dialog"), "Escape");
    await flushMicrotasks();
    expect(view.queryTestID("batch-export-running")).not.toBeNull();
    const closeBtn = view
      .byTestID("batch-export-dialog")
      .querySelector<HTMLButtonElement>(".ui-dialog-close");
    expect(closeBtn?.disabled).toBe(true);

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
    expect(view.queryTestID("batch-export-back")).not.toBeNull();

    openDirError = new Error('kurobako_err:{"code":"export_directory_missing"}');
    await click(view.byTestID("batch-export-open-folder"));
    await waitFor(() => Boolean(view.queryRole("alert")), "open folder error");
    expect(view.byRole("alert").textContent).toContain("导出目录已不存在");
    expect(openedDirs).toEqual(["/exports/final"]);

    openDirError = null;
    await click(view.byTestID("batch-export-open-folder"));
    await waitFor(() => view.queryRole("alert") === null, "alert cleared");
    expect(openedDirs).toEqual(["/exports/final", "/exports/final"]);

    // 全部成功态点击「返回清单」可回到选单继续补导（保留未失效勾选并刷新候选）
    await click(view.byTestID("batch-export-back"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-list")), "back to list after success");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe(
      "true",
    );
    const cancelBtn = Array.from(
      view.byTestID("batch-export-dialog").querySelectorAll("button"),
    ).find((btn) => btn.textContent?.trim() === "取消")!;
    await click(cancelBtn);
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

    const lockedCard = document.querySelector<HTMLElement>(
      '[data-canvas-main-card="node-video-gen"]',
    )!;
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
    await click(view.byTestID("batch-export-check-node-text"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（3）");
    await view.unmount();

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
    expect(blankView.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(
      false,
    );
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

  test("lazy-loaded blank text nodes disable selection export, refresh on remote update, and clear on unmount", async () => {
    const origObserver = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe() {
        this.cb(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    const textBodies: Record<string, string> = {
      "blank-a": "   \n\u3000",
      "blank-b": "   ",
    };
    const fetchedIDs: string[] = [];
    let pendingBlankA: PromiseWithResolvers<CanvasNode["node"]> | null = null;
    let currentNodes: CanvasNode[] = [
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
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes: currentNodes,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return { project, nodes: currentNodes };
        }
        if (method === "Nodes.GetNode") {
          const id = String(args[0]);
          fetchedIDs.push(id);
          if (id === "blank-a" && pendingBlankA) {
            return pendingBlankA.promise;
          }
          const match = currentNodes.find((item) => item.node.id === id)!.node;
          return { ...match, text_body: textBodies[id] ?? "" };
        }
        return undefined;
      },
    });

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(
        () => fetchedIDs.includes("blank-a") && fetchedIDs.includes("blank-b"),
        "both text nodes lazy-loaded",
      );
      await flushMicrotasks(4);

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
      const openSelectionMenu = async () => {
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
          () => Boolean(view.queryTestID("selection-context-export")),
          "selection export menu item",
        );
      };

      await clickCard("blank-a");
      await clickCard("blank-b", true);
      await waitFor(
        () => document.querySelectorAll(".react-flow__node.selected").length === 2,
        "two text nodes selected",
      );

      await openSelectionMenu();
      expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(true);
      await pressKey(view.byTestID("selection-context-menu"), "Escape");
      await waitFor(() => view.queryTestID("selection-context-menu") === null, "menu closed");

      // 远端更新将 blank-a 改为非空正文：invalidateCleanTextBody 清掉旧空白缓存，TextNode 重读后启用导出
      textBodies["blank-a"] = "远端新正文";
      fetchedIDs.length = 0;
      await act(async () => {
        backend.emit("resourceChanged", {
          resource: "node",
          kind: "updated",
          id: "blank-a",
          revision: 2,
        });
      });
      await waitFor(() => fetchedIDs.includes("blank-a"), "blank-a refetched");
      await waitFor(
        () =>
          document
            .querySelector('[data-canvas-main-card="blank-a"]')
            ?.textContent?.includes("远端新正文") ?? false,
        "blank-a displays refreshed body",
      );
      await openSelectionMenu();
      expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(false);
      await pressKey(view.byTestID("selection-context-menu"), "Escape");
      await waitFor(() => view.queryTestID("selection-context-menu") === null, "menu closed 2");

      // 远端更新改回空白后再次禁用；随后进入挂起更新期间应清理旧空白缓存而非沿用陈旧结果
      textBodies["blank-a"] = "   ";
      fetchedIDs.length = 0;
      await act(async () => {
        backend.emit("resourceChanged", {
          resource: "node",
          kind: "updated",
          id: "blank-a",
          revision: 3,
        });
      });
      await waitFor(() => fetchedIDs.includes("blank-a"), "blank-a refetched blank");
      await waitFor(
        () =>
          !(
            document
              .querySelector('[data-canvas-main-card="blank-a"]')
              ?.textContent?.includes("远端新正文") ?? false
          ),
        "blank-a cleared",
      );
      await openSelectionMenu();
      expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(true);
      await pressKey(view.byTestID("selection-context-menu"), "Escape");
      await waitFor(() => view.queryTestID("selection-context-menu") === null, "menu closed 3");

      pendingBlankA = Promise.withResolvers<CanvasNode["node"]>();
      await act(async () => {
        backend.emit("resourceChanged", {
          resource: "node",
          kind: "updated",
          id: "blank-a",
          revision: 4,
        });
      });
      await flushMicrotasks(4);
      // 移除 blank-a 时清理缓存，不残留旧条目；若未移除则在拉取完成前已清掉旧空白缓存
      await openSelectionMenu();
      expect(view.byTestID("selection-context-export").hasAttribute("data-disabled")).toBe(false);
      pendingBlankA.resolve({
        ...currentNodes[0]!.node,
        text_body: "最终正文",
      });
      pendingBlankA = null;
      await flushMicrotasks(2);
      await view.unmount();

      // 验证 TextNode 卸载时会清除已上报的懒加载正文缓存
      const reported: Array<[string, string | undefined]> = [];
      const standaloneBackend = createWorkspaceBackend({
        project,
        handle: async (method, args) => {
          if (method === "Nodes.GetNode" && args[0] === "txt-unmount") {
            return { ...currentNodes[0]!.node, id: "txt-unmount", text_body: "   " };
          }
          return undefined;
        },
      });
      Object.assign(globalThis, { mygo: standaloneBackend.mygo });
      try {
        const nodeView = await render(
          <ReactFlowProvider>
            <TextDocumentContext
              value={{
                body: () => undefined,
                change: () => {},
                flush: () => {},
                revision: () => 0,
                reportLoadedBody: (id, body) => reported.push([id, body]),
              }}
            >
              <TextNode id="txt-unmount" data={{ name: "待卸载", currentAssetID: "asset-u" }} />
            </TextDocumentContext>
          </ReactFlowProvider>,
        );
        await waitFor(
          () => reported.some(([id, body]) => id === "txt-unmount" && body === "   "),
          "reported loaded blank body",
        );
        await nodeView.unmount();
        expect(reported.at(-1)).toEqual(["txt-unmount", undefined]);
      } finally {
        Reflect.deleteProperty(globalThis, "mygo");
      }
    } finally {
      globalThis.IntersectionObserver = origObserver;
    }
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
});
