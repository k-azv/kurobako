import { act } from "react";
import { describe, expect, test } from "bun:test";
import type { BatchExportCandidates, BatchExportRequest, BatchExportResult } from "@/mygo";
import { setLocaleForTest } from "@/lib/i18n";
import {
  batchExportTestProject as project,
  makeBatchExportAssetCandidate,
  makeDefaultBatchExportCandidates,
} from "./helpers/batchExport";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

describe("BatchExportDialog sources, cancellation, and retry flows", () => {
  test("switches independently between canvas nodes and project assets, exporting historical versions only from the active source", async () => {
    const requests: BatchExportRequest[] = [];
    const candidates: BatchExportCandidates = {
      ...makeDefaultBatchExportCandidates(),
      project_assets: [
        makeBatchExportAssetCandidate({
          asset_id: "hist-v2",
          name: "主镜头-V2.mp4",
          kind: "video",
          blob_id: "blob-v2",
          dedup_key: "blob:v2",
          has_metadata: true,
          version_number: 2,
        }),
        makeBatchExportAssetCandidate({
          asset_id: "hist-v1",
          name: "主镜头-V1.mp4",
          kind: "video",
          blob_id: "blob-v1",
          dedup_key: "blob:v1",
          has_metadata: true,
          version_number: 1,
        }),
        makeBatchExportAssetCandidate({
          asset_id: "hist-dup",
          name: "主镜头-V1副本.mp4",
          kind: "video",
          blob_id: "blob-v1",
          dedup_key: "blob:v1",
          has_metadata: true,
          version_number: 1,
        }),
        makeBatchExportAssetCandidate({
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

    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    expect(view.queryTestID("batch-export-kind-text")).not.toBeNull();

    // First switch to Project Assets auto-enables generated-only, hides text tab, shows V1/V2 & dedup
    await click(view.byTestID("batch-export-source-assets"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-check-hist-v2")), "assets list");
    expect(view.queryTestID("batch-export-kind-text")).toBeNull();
    expect(view.byTestID("batch-export-generated-only").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("batch-export-list").textContent).toContain("主镜头-V2.mp4");
    expect(view.byTestID("batch-export-list").textContent).toContain("V1");
    expect(view.byTestID("batch-export-list").textContent).toContain("V2");
    expect(view.byTestID("batch-export-dup-hist-dup").textContent).toContain("重复素材");
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");

    // Independent selection: editing assets does not touch canvas selection
    await click(view.byTestID("batch-export-check-hist-v2"));
    expect(view.byTestID("batch-export-submit").textContent).toContain("（1）");
    await click(view.byTestID("batch-export-source-canvas"));
    await waitFor(
      () => Boolean(view.queryTestID("batch-export-check-node-video-gen")),
      "back to canvas",
    );
    expect(view.byTestID("batch-export-submit").textContent).toContain("（2）");
    expect(view.byTestID("batch-export-check-node-video-gen").getAttribute("aria-checked")).toBe(
      "true",
    );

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
        if (method === "Projects.GetBatchExportCandidates") {
          return makeDefaultBatchExportCandidates();
        }
        if (method === "MediaFiles.ChooseExportDirectory") return "/exports/cancel";
        if (method === "Projects.ExportProjectBatch") {
          currentReq = args[0] as BatchExportRequest;
          return exportDeferred.promise;
        }
        if (method === "Projects.CancelBatchExport") {
          cancelCalls.push(String(args[0]));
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

    // First cancel returns false -> button enters disabled cancelling state without re-entering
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
    const retryDirDeferred = Promise.withResolvers<BatchExportResult>();
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") {
          return makeDefaultBatchExportCandidates();
        }
        if (method === "MediaFiles.ChooseExportDirectory") return chosenDirs.shift() ?? "";
        if (method === "Projects.ExportProjectBatch") {
          const req = args[0] as BatchExportRequest;
          requests.push(req);
          if (req.target_dir === "/managed/media") {
            throw new Error('kurobako_err:{"code":"export_target_invalid"}');
          }
          return retryDirDeferred.promise;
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

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("batch-export-result").textContent).toContain(
      "Cannot overwrite the managed media file",
    );

    await click(view.byTestID("batch-export-retry-new-dir"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-running")), "retry dir running");
    // 3 项中含 1 项重复，换目录重提在首条进度到达前应显示去重后的 0 / 2
    expect(view.byTestID("batch-export-running").textContent).toContain("0 / 2");
    await waitFor(() => requests.length === 2, "retried with full request");
    expect(requests[1]!.target_dir).toBe("/exports/safe");
    expect(requests[1]!.items).toEqual(requests[0]!.items);
    await act(async () => {
      retryDirDeferred.resolve({
        job_id: requests[1]!.job_id,
        target_dir: requests[1]!.target_dir,
        total_selected: requests[1]!.items.length,
        planned_files: 2,
        exported_count: 2,
        deduped_count: 1,
        failed_count: 0,
        cancelled_count: 0,
        items: requests[1]!.items.slice(0, 2).map((item) => ({
          id: item.id,
          display_name: item.display_name ?? item.id,
          status: "exported" as const,
          file_name: `${item.display_name}.mp4`,
          file_path: `${requests[1]!.target_dir}/${item.display_name}.mp4`,
        })),
      });
    });
    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "retry dir result");
  });

  test("retries only failed subset in-place with result merge, refreshes fingerprints on back to list, and retries remaining subset in new folder", async () => {
    let textHash = "hash-text-v1";
    const chosenDirs = ["/exports/a", "/exports/b"];
    const requests: BatchExportRequest[] = [];
    const secondRetryDeferred = Promise.withResolvers<BatchExportResult>();
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") {
          const base = makeDefaultBatchExportCandidates();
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
            return secondRetryDeferred.promise;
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
    await click(view.byTestID("batch-export-check-node-img-dup-b"));
    await click(view.byTestID("batch-export-generated-only"));
    await click(view.byTestID("batch-export-check-node-text"));
    await click(view.byTestID("batch-export-submit"));

    await waitFor(() => Boolean(view.queryTestID("batch-export-result")), "partial failure");
    expect(view.byTestID("batch-export-result").textContent).toContain("源素材缺少受管媒体文件");
    expect(view.byTestID("batch-export-result").textContent).toContain("源内容已变化");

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

    await click(view.byTestID("batch-export-retry-failed"));
    await waitFor(() => Boolean(view.queryTestID("batch-export-running")), "same-dir retry running");
    // 首条进度事件到达前应显示本次重试子集数 0 / 2，而非原整批 0 / 3
    expect(view.byTestID("batch-export-running").textContent).toContain("0 / 2");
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
    await act(async () => {
      secondRetryDeferred.resolve({
        job_id: requests[1]!.job_id,
        target_dir: requests[1]!.target_dir,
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
      });
    });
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
    const newDirDeferred = Promise.withResolvers<BatchExportResult>();
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetBatchExportCandidates") {
          return makeDefaultBatchExportCandidates();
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
          return newDirDeferred.promise;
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
    await waitFor(() => Boolean(view.queryTestID("batch-export-running")), "new dir retry running");
    // 首条进度到达前应立即显示 0 / 1 而非原整批 0 / 2
    expect(view.byTestID("batch-export-running").textContent).toContain("0 / 1");
    await waitFor(() => requests.length === 2, "new dir retry");
    expect(requests[1]!.target_dir).toBe("/exports/new");
    expect(requests[1]!.items).toEqual([
      { id: "node-img-dup-a", display_name: "重复图 A", expected_asset_id: "asset-dup-a" },
    ]);
    await act(async () => {
      newDirDeferred.resolve({
        job_id: requests[1]!.job_id,
        target_dir: requests[1]!.target_dir,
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
      });
    });
    await waitFor(
      () => view.byTestID("batch-export-result").textContent?.includes("/exports/new") ?? false,
      "new folder result",
    );
    expect(view.byTestID("batch-export-result").textContent).toContain("成功 1 项");
    expect(view.byTestID("batch-export-result").textContent).not.toContain("主镜头.mp4");
  });
});
