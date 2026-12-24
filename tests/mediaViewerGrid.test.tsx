import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createRef } from "react";
import { act, type ComponentProps } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import { bridgeResourceChangesToQueries, createAppQueryClient } from "@/api/queries";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { createBranchVersionFeedback } from "@/components/shared/versionBranchFeedback";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView, taskErrorMessage } from "@/lib/taskState";
import { Nodes, type CanvasNode, type NodeVersion, type Project, type TaskSummary } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeTaskSummary,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
});

const imagePreview = (label: string, url = `/media/${encodeURIComponent(label)}.png`) =>
  makeMediaPreview({
    name: `${label}.png`,
    media_url: url,
    width: 1024,
    height: 576,
    size_bytes: 4096,
  });

const makeCandidate = (
  index: number,
  status: TaskSummary["status"],
  over: Partial<TaskSummary["candidates"][number]> = {},
): TaskSummary["candidates"][number] => ({
  id: `cand-${index}`,
  candidate_index: index,
  status,
  submit_evidence: status === "pending" ? "not_sent" : "accepted",
  allowed_actions: [],
  progress: status === "succeeded" || status === "failed" || status === "cancelled" ? 1 : 0.4,
  error_code: "",
  error_params: {},
  output_asset_id: "",
  version_id: "",
  version_number: 0,
  created_at: index + 1,
  updated_at: index + 1,
  finished_at: status === "succeeded" || status === "failed" || status === "cancelled" ? index + 2 : 0,
  ...over,
});

const batchTask = (over: Partial<TaskSummary> = {}): TaskSummary =>
  makeTaskSummary({
    id: "task-batch-1",
    node_id: "node-1",
    node_kind: "image",
    status: "partial_succeeded",
    submit_evidence: "accepted",
    allowed_actions: [],
    requested_count: 4,
    execution_mode: "native_batch",
    succeeded_count: 1,
    failed_count: 3,
    ...over,
  });

const versionItem = (
  id: string,
  num: number,
  taskID: string,
  candidateIndex = 0,
  nodeID = "node-1",
): NodeVersion =>
  makeVersion({
    id,
    node_id: nodeID,
    task_id: taskID,
    candidate_index: candidateIndex,
    version_number: num,
    output_asset_id: `asset-${id}`,
    created_at: num,
    media: imagePreview(`V${num}`),
  });

function renderWithEvents() {
  const client = createAppQueryClient();
  let dispatch!: (change: ResourceChange) => void;
  const hub = createResourceEventHub((listener) => {
    dispatch = listener;
    return () => {};
  });
  const unsubscribe = bridgeResourceChangesToQueries(client, hub.subscribe);
  const cleanup = () => {
    unsubscribe();
    client.clear();
  };
  const wrap = (nextProps: ComponentProps<typeof MediaViewer>) => (
    <QueryClientProvider client={client}>
      <MediaViewer {...nextProps} />
    </QueryClientProvider>
  );
  return { client, dispatch: (change: ResourceChange) => dispatch(change), cleanup, wrap };
}

describe("MediaViewer grid comparison view", () => {
  test("loads node versions on direct node-card open, preserves previewed version, refreshes live on node events, and gates toggle visibility", async () => {
    setLocaleForTest("zh-Hans");
    const v1 = versionItem("v1", 1, "task-single-1", 0);
    const v2 = versionItem("v2", 2, "task-batch-1", 0);
    const v3 = versionItem("v3", 3, "task-batch-1", 1);
    let serverVersions: NodeVersion[] = [v1, v2];
    const listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async () => serverVersions);
    const harness = renderWithEvents();

    try {
      const view = await render(
        harness.wrap({
          value: {
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-v2",
            kind: "image",
            media: imagePreview("V2"),
            versionID: "v2",
            selectedVersionID: "v2",
          },
          close: () => {},
          exportMedia: () => {},
          exportState: { status: "idle" },
        }),
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle appeared");
      expect(listSpy).toHaveBeenCalledWith("node-1");
      // 直接双击当前显示 V2 的节点卡，异步拉回 [V1, V2] 后必须保持在 V2，不得跳回 V1
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 2 版");
      expect(view.byTestID("viewer-grid-toggle").getAttribute("aria-label")).toBe("网格视图");
      expect(view.byTestID("viewer-grid-toggle").getAttribute("aria-pressed")).toBe("false");
      // 默认仍以单图视图打开，且不新增顶部标题栏
      expect(view.queryTestID("media-viewer-stage")).not.toBeNull();
      expect(view.queryTestID("media-viewer-grid")).toBeNull();
      expect(view.byTestID("media-viewer").querySelector(":scope > header")).toBeNull();

      // 查看器打开期间新候选 V3 归档并触发 node 变更事件，实时刷新版本列表且不跳走当前预览
      serverVersions = [v1, v2, v3];
      await act(async () => {
        harness.dispatch({ resource: "node", id: "node-1", kind: "updated", revision: 2 });
      });
      await waitFor(
        () => view.byTestID("viewer-version-status").textContent?.includes("共 3 版") ?? false,
        "live version refresh",
      );
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 3 版");

      // 资源库素材无 nodeID，隐藏网格开关且不拉取版本
      listSpy.mockClear();
      await cleanupDom();
      const libView = await render(
        <MediaViewer
          value={{
            source: "library-item",
            blobID: "blob-1",
            kind: "image",
            media: imagePreview("Lib"),
          }}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await flushMicrotasks(2);
      expect(libView.queryTestID("viewer-grid-toggle")).toBeNull();
      expect(listSpy).not.toHaveBeenCalled();

      // 节点仅 1 个版本且属单候选任务时，隐藏网格开关
      const singleTask = makeTaskSummary({
        id: "task-only-1",
        node_id: "node-single",
        status: "succeeded",
        requested_count: 1,
        succeeded_count: 1,
        candidates: [makeCandidate(0, "succeeded", { version_id: "sv1" })],
      });
      listSpy.mockResolvedValue([versionItem("sv1", 1, "task-only-1", 0, "node-single")]);
      await cleanupDom();
      const singleView = await render(
        <MediaViewer
          value={{
            nodeID: "node-single",
            source: "project-asset",
            assetID: "asset-sv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "sv1",
            selectedVersionID: "sv1",
          }}
          tasksByID={new Map([[singleTask.id, singleTask]])}
          latestTask={singleTask}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await flushMicrotasks(3);
      expect(singleView.queryTestID("viewer-grid-toggle")).toBeNull();

      // 空节点 1 成功 + 3 失败批次：虽只有 1 个已归档版本，仍显示网格开关
      const partialTask = batchTask({
        id: "task-partial-empty",
        node_id: "node-partial",
        candidates: [
          makeCandidate(0, "succeeded", { version_id: "pv1", output_asset_id: "asset-pv1" }),
          makeCandidate(1, "failed", { error_code: "content_safety_rejected" }),
          makeCandidate(2, "failed", { error_code: "request_timeout" }),
          makeCandidate(3, "cancelled"),
        ],
      });
      listSpy.mockResolvedValue([versionItem("pv1", 1, partialTask.id, 0, "node-partial")]);
      await cleanupDom();
      const partialView = await render(
        <MediaViewer
          value={{
            nodeID: "node-partial",
            source: "project-asset",
            assetID: "asset-pv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "pv1",
            selectedVersionID: "pv1",
          }}
          tasksByID={new Map([[partialTask.id, partialTask]])}
          latestTask={partialTask}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(
        () => Boolean(partialView.queryTestID("viewer-grid-toggle")),
        "grid toggle shown for 1-succeeded + 3-failed batch",
      );
      await click(partialView.byTestID("viewer-grid-toggle"));
      expect(partialView.byTestID("viewer-grid-toggle").getAttribute("aria-pressed")).toBe("true");
      expect(partialView.queryTestID("media-viewer-grid")).not.toBeNull();
    } finally {
      listSpy.mockRestore();
      harness.cleanup();
    }
  });

  test("filters 本次 / 全部 for normal, 1-succeeded-3-failed, historical, cloned empty-task, and single-candidate batches, and refreshes on task archive updates", async () => {
    setLocaleForTest("zh-Hans");
    const olderV1 = versionItem("v1", 1, "task-old", 0);
    const olderV2 = versionItem("v2", 2, "task-old", 1);
    const newerV3 = versionItem("v3", 3, "task-new", 0);
    const newerV4 = versionItem("v4", 4, "task-new", 1);
    const olderBatch = batchTask({
      id: "task-old",
      succeeded_count: 2,
      failed_count: 0,
      requested_count: 2,
      status: "succeeded",
      created_at: 10,
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "v1" }),
        makeCandidate(1, "succeeded", { version_id: "v2" }),
      ],
    });
    const newerBatch = batchTask({
      id: "task-new",
      succeeded_count: 2,
      failed_count: 0,
      requested_count: 2,
      status: "succeeded",
      created_at: 20,
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "v3" }),
        makeCandidate(1, "succeeded", { version_id: "v4" }),
      ],
    });
    const allTasks = new Map([
      [olderBatch.id, olderBatch],
      [newerBatch.id, newerBatch],
    ]);

    // 1. 普通多候选批次 + 历史批次：从 V1（历史批次）打开时，本次解析为 task-old 而非最新 task-new
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      olderV1,
      olderV2,
      newerV3,
      newerV4,
    ]);
    try {
      const view = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-v1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "v1",
            selectedVersionID: "v4",
          }}
          tasksByID={allTasks}
          latestTask={newerBatch}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));
      expect(view.byTestID("viewer-grid-scope-batch").textContent).toBe("本次 (2)");
      expect(view.byTestID("viewer-grid-scope-all").textContent).toBe("全部 (4)");
      expect(view.queryTestID("viewer-grid-tile-v1")).not.toBeNull();
      expect(view.queryTestID("viewer-grid-tile-v2")).not.toBeNull();
      expect(view.queryTestID("viewer-grid-tile-v3")).toBeNull();

      // 切换「全部」查看全部 4 个已归档版本
      await click(view.byTestID("viewer-grid-scope-all"));
      expect(view.queryTestID("viewer-grid-tile-v1")).not.toBeNull();
      expect(view.queryTestID("viewer-grid-tile-v4")).not.toBeNull();

      // 切回「本次」再切换语言到 en，校验文案与占位实时更新
      await click(view.byTestID("viewer-grid-scope-batch"));
      await act(async () => {
        setLocaleForTest("en");
      });
      expect(view.byTestID("viewer-grid-toggle").getAttribute("aria-label")).toBe("Grid View");
      expect(view.byTestID("viewer-grid-scope-batch").textContent).toBe("This batch (2)");
      expect(view.byTestID("viewer-grid-scope-all").textContent).toBe("All (4)");
      await act(async () => {
        setLocaleForTest("zh-Hans");
      });

      // 2. 1 成功 + 3 失败/取消批次：展示 1 张已归档卡 + 3 张结构化占位卡（无重试按钮）
      const partial = batchTask({
        id: "task-1-3",
        succeeded_count: 1,
        failed_count: 2,
        cancelled_count: 1,
        candidates: [
          makeCandidate(0, "succeeded", { version_id: "pv1", output_asset_id: "asset-pv1" }),
          makeCandidate(1, "failed", { error_code: "content_safety_rejected" }),
          makeCandidate(2, "failed", { error_code: "request_timeout" }),
          makeCandidate(3, "cancelled"),
        ],
      });
      let partialVersions = [versionItem("pv1", 1, partial.id, 0)];
      listSpy.mockImplementation(async () => partialVersions);
      await cleanupDom();
      const partialView = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-pv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "pv1",
            selectedVersionID: "pv1",
          }}
          tasksByID={new Map([[partial.id, partial]])}
          latestTask={partial}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(partialView.queryTestID("viewer-grid-toggle")), "partial toggle");
      await click(partialView.byTestID("viewer-grid-toggle"));
      expect(partialView.byTestID("viewer-grid-scope-batch").textContent).toBe("本次 (4)");
      expect(partialView.byTestID("viewer-grid-scope-all").textContent).toBe("全部 (1)");
      const failedSlot1 = partialView.byTestID("viewer-grid-placeholder-1");
      expect(failedSlot1.getAttribute("data-candidate-status")).toBe("failed");
      expect(failedSlot1.textContent).toContain(
        taskErrorMessage({ error_code: "content_safety_rejected", error_params: {} }),
      );
      expect(failedSlot1.querySelector("button")).toBeNull();
      const cancelledSlot3 = partialView.byTestID("viewer-grid-placeholder-3");
      expect(cancelledSlot3.getAttribute("data-candidate-status")).toBe("cancelled");
      expect(cancelledSlot3.textContent).toContain("已取消");
      expect(cancelledSlot3.querySelector("button")).toBeNull();

      // 仅任务摘要更新（无 node 资源事件）时也自动重拉并出现新归档候选 V2
      partialVersions = [
        versionItem("pv1", 1, partial.id, 0),
        versionItem("pv2", 2, partial.id, 1),
      ];
      const updatedPartial = batchTask({
        ...partial,
        succeeded_count: 2,
        failed_count: 1,
        candidates: [
          makeCandidate(0, "succeeded", { version_id: "pv1", output_asset_id: "asset-pv1" }),
          makeCandidate(1, "succeeded", { version_id: "pv2", output_asset_id: "asset-pv2" }),
          makeCandidate(2, "failed", { error_code: "request_timeout" }),
          makeCandidate(3, "cancelled"),
        ],
      });
      await partialView.rerender(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-pv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "pv1",
            selectedVersionID: "pv1",
          }}
          tasksByID={new Map([[updatedPartial.id, updatedPartial]])}
          latestTask={updatedPartial}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(
        () => Boolean(partialView.queryTestID("viewer-grid-tile-pv2")),
        "new archived candidate appeared from task update",
      );
      expect(partialView.byTestID("viewer-grid-scope-all").textContent).toBe("全部 (2)");
      expect(partialView.queryTestID("viewer-grid-placeholder-1")).toBeNull();

      // 3. 克隆项目（task_id === ""）：直接展示全部已归档版本，不渲染空的「本次」筛选项
      listSpy.mockResolvedValue([versionItem("cv1", 1, "", 0), versionItem("cv2", 2, "", 0)]);
      await cleanupDom();
      const clonedView = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-cv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "cv1",
            selectedVersionID: "cv2",
          }}
          tasksByID={allTasks}
          latestTask={newerBatch}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(clonedView.queryTestID("viewer-grid-toggle")), "cloned toggle");
      await click(clonedView.byTestID("viewer-grid-toggle"));
      expect(clonedView.queryTestID("viewer-grid-scope-batch")).toBeNull();
      expect(clonedView.queryTestID("viewer-grid-scope-all")).toBeNull();
      expect(clonedView.queryTestID("viewer-grid-tile-cv1")).not.toBeNull();
      expect(clonedView.queryTestID("viewer-grid-tile-cv2")).not.toBeNull();

      // 4. 预览单候选任务（无失败兄弟）：不渲染空的「本次」筛选项，直接展示全部版本
      const singleTask = makeTaskSummary({
        id: "task-single-x",
        node_id: "node-1",
        status: "succeeded",
        requested_count: 1,
        succeeded_count: 1,
        candidates: [makeCandidate(0, "succeeded", { version_id: "sv2" })],
      });
      listSpy.mockResolvedValue([
        versionItem("sv1", 1, "task-single-0", 0),
        versionItem("sv2", 2, "task-single-x", 0),
      ]);
      await cleanupDom();
      const singleHistoryView = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-sv2",
            kind: "image",
            media: imagePreview("V2"),
            versionID: "sv2",
            selectedVersionID: "sv2",
          }}
          tasksByID={new Map([[singleTask.id, singleTask]])}
          latestTask={singleTask}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(
        () => Boolean(singleHistoryView.queryTestID("viewer-grid-toggle")),
        "single-candidate history toggle",
      );
      await click(singleHistoryView.byTestID("viewer-grid-toggle"));
      expect(singleHistoryView.queryTestID("viewer-grid-scope-batch")).toBeNull();
      expect(singleHistoryView.queryTestID("viewer-grid-tile-sv1")).not.toBeNull();
      expect(singleHistoryView.queryTestID("viewer-grid-tile-sv2")).not.toBeNull();
    } finally {
      listSpy.mockRestore();
    }
  });

  test("supports click-select, double-click back to single view with crop, same-batch direct switch vs cross/empty-task confirm, task lock, and branch on 1-succeeded batch", async () => {
    setLocaleForTest("zh-Hans");
    const sameV1 = versionItem("v1", 1, "batch-a", 0);
    const sameV2 = versionItem("v2", 2, "batch-a", 1);
    const crossV3 = versionItem("v3", 3, "batch-b", 0);
    const clonedV4 = versionItem("v4", 4, "", 0);
    const batchA = batchTask({
      id: "batch-a",
      requested_count: 2,
      succeeded_count: 2,
      failed_count: 0,
      status: "succeeded",
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "v1" }),
        makeCandidate(1, "succeeded", { version_id: "v2" }),
      ],
    });
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      sameV1,
      sameV2,
      crossV3,
      clonedV4,
    ]);
    const switchCalls: Array<{ nodeID: string; versionID: string; applyConfig: boolean }> = [];
    const onEditImage = mock(() => {});
    const onBranchVersion = mock(async (version: NodeVersion) => ({
      status: "branched" as const,
      feedback: createBranchVersionFeedback(
        {
          node: makeCanvasNode({
            node: makeNode({ id: `br-${version.id}`, name: `分镜 V${version.version_number}` }),
          }),
          config_restored: true,
          skipped_removed_count: 0,
          skipped_removed_names: [],
          skipped_unwired_text_count: 0,
          skipped_unwired_text_names: [],
        },
        version.version_number,
      ),
    }));
    const switchFlow = {
      onRequestSwitchVersion: async (nodeID: string, version: NodeVersion, applyConfig: boolean) => {
        switchCalls.push({ nodeID, versionID: version.id, applyConfig });
        return { apply: null };
      },
      onPreviewVersionConfig: async () => ({
        basis: { revision: 0, wire_signature: "[]" },
        preview: null,
        versionNumber: 1,
      }),
      onRetryVersionConfig: async () => ({ status: "applied" as const, message: "" }),
      onRetryVersionCanvasReload: async () => ({ status: "applied" as const, message: "" }),
    };
    try {
      const view = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-v1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "v1",
            selectedVersionID: "v1",
          }}
          tasksByID={new Map([[batchA.id, batchA]])}
          latestTask={batchA}
          onEditImage={onEditImage}
          onBranchVersion={onBranchVersion}
          versionSwitchFlow={switchFlow}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));
      // 网格视图隐藏裁剪、批注与改变视角入口，双击卡片回到单图视图后恢复入口
      expect(view.queryTestID("viewer-crop-button")).toBeNull();
      expect(view.queryTestID("viewer-annotate-button")).toBeNull();
      expect(view.queryTestID("viewer-angle-button")).toBeNull();
      // 单击 V2 更新底栏元数据与操作
      await click(view.byTestID("viewer-grid-tile-v2"));
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 4 版");

      // 同非空 task_id（batch-a）点击「选用此版本」免确认一键直切
      await click(view.byTestID("viewer-grid-use-v2"));
      await flushMicrotasks(2);
      expect(view.queryTestID("version-switch-dialog")).toBeNull();
      expect(switchCalls).toEqual([{ nodeID: "node-1", versionID: "v2", applyConfig: false }]);
      expect(view.byTestID("viewer-grid-tile-selected-v2").textContent).toContain("当前选用");

      // 跨任务 V3 与空 task_id V4 均走原有 VersionSwitchDialog 确认框
      await click(view.byTestID("viewer-grid-scope-all"));
      await click(view.byTestID("viewer-grid-use-v3"));
      await flushMicrotasks(2);
      expect(view.queryTestID("version-switch-dialog")).not.toBeNull();
      await click(view.byTestID("version-switch-cancel"));
      await flushMicrotasks(2);

      await click(view.byTestID("viewer-grid-use-v4"));
      await flushMicrotasks(2);
      expect(view.queryTestID("version-switch-dialog")).not.toBeNull();
      await click(view.byTestID("version-switch-confirm"));
      await flushMicrotasks(2);
      expect(switchCalls.at(-1)).toEqual({ nodeID: "node-1", versionID: "v4", applyConfig: false });

      // 双击已归档卡片 V3 切回单图视图，恢复完整检视与裁剪
      await act(async () => {
        view
          .byTestID("viewer-grid-tile-v3")
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await flushMicrotasks(2);
      expect(view.queryTestID("media-viewer-grid")).toBeNull();
      expect(view.queryTestID("media-viewer-stage")).not.toBeNull();
      expect(view.byTestID("viewer-version-status").textContent).toContain("V3 / 共 4 版");
      expect(view.queryTestID("viewer-crop-button")).not.toBeNull();
      expect(view.queryTestID("viewer-annotate-button")).not.toBeNull();
      expect(view.queryTestID("viewer-angle-button")).not.toBeNull();
      await click(view.byTestID("viewer-crop-button"));
      await click(view.byTestID("viewer-annotate-button"));
      await click(view.byTestID("viewer-angle-button"));
      expect(onEditImage).toHaveBeenCalledTimes(3);
      // 任务锁定态：禁用网格内「选用此版本」，仍允许「拉出为独立节点」
      await cleanupDom();
      const lockedView = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-v1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "v1",
            selectedVersionID: "v1",
            taskLocked: true,
          }}
          tasksByID={new Map([[batchA.id, batchA]])}
          latestTask={batchA}
          onBranchVersion={onBranchVersion}
          versionSwitchFlow={switchFlow}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(lockedView.queryTestID("viewer-grid-toggle")), "locked toggle");
      await click(lockedView.byTestID("viewer-grid-toggle"));
      expect(lockedView.byTestID<HTMLButtonElement>("viewer-grid-use-v2").disabled).toBe(true);
      expect(lockedView.byTestID<HTMLButtonElement>("viewer-grid-branch-v2").disabled).toBe(false);

      // 1 成功 + 3 失败批次（versions.length === 1）仍可在网格卡片直接「拉出为独立节点」
      const partialOne = batchTask({
        id: "batch-one",
        succeeded_count: 1,
        failed_count: 3,
        candidates: [
          makeCandidate(0, "succeeded", { version_id: "ov1" }),
          makeCandidate(1, "failed", { error_code: "request_timeout" }),
          makeCandidate(2, "failed", { error_code: "request_timeout" }),
          makeCandidate(3, "failed", { error_code: "request_timeout" }),
        ],
      });
      listSpy.mockResolvedValue([versionItem("ov1", 1, partialOne.id, 0)]);
      onBranchVersion.mockClear();
      await cleanupDom();
      const oneView = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-ov1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "ov1",
            selectedVersionID: "ov1",
          }}
          tasksByID={new Map([[partialOne.id, partialOne]])}
          latestTask={partialOne}
          onBranchVersion={onBranchVersion}
          versionSwitchFlow={switchFlow}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(oneView.queryTestID("viewer-grid-toggle")), "one toggle");
      await click(oneView.byTestID("viewer-grid-toggle"));
      await click(oneView.byTestID("viewer-grid-branch-ov1"));
      await flushMicrotasks(2);
      expect(onBranchVersion).toHaveBeenCalledTimes(1);
      expect(onBranchVersion.mock.calls[0]![0].id).toBe("ov1");
      expect(oneView.byTestID("viewer-branch-feedback").textContent).toContain("分镜 V1");
    } finally {
      listSpy.mockRestore();
    }
  });

  test("enforces strict single-stream audio playback exclusivity across grid tiles and single/grid transitions", async () => {
    setLocaleForTest("zh-Hans");
    const audioPreview = (id: string) =>
      makeMediaPreview({
        name: `${id}.mp3`,
        mime_type: "audio/mpeg",
        media_url: `/audio/${id}.mp3`,
        width: 0,
        height: 0,
        duration_ms: 6000,
      });
    const a1 = makeVersion({
      id: "a1",
      node_id: "node-audio",
      task_id: "batch-audio",
      candidate_index: 0,
      version_number: 1,
      output_asset_id: "asset-a1",
      media: audioPreview("a1"),
    });
    const a2 = makeVersion({
      id: "a2",
      node_id: "node-audio",
      task_id: "batch-audio",
      candidate_index: 1,
      version_number: 2,
      output_asset_id: "asset-a2",
      media: audioPreview("a2"),
    });
    const audioBatch = batchTask({
      id: "batch-audio",
      node_id: "node-audio",
      node_kind: "audio",
      requested_count: 2,
      succeeded_count: 2,
      failed_count: 0,
      status: "succeeded",
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "a1" }),
        makeCandidate(1, "succeeded", { version_id: "a2" }),
      ],
    });
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([a1, a2]);
    const playSpy = spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { configurable: true, value: false });
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    const pauseSpy = spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { configurable: true, value: true });
      this.dispatchEvent(new Event("pause"));
    });

    try {
      const view = await render(
        <MediaViewer
          value={{
            nodeID: "node-audio",
            source: "project-asset",
            assetID: "asset-a1",
            kind: "audio",
            media: audioPreview("a1"),
            versionID: "a1",
            selectedVersionID: "a1",
          }}
          tasksByID={new Map([[audioBatch.id, audioBatch]])}
          latestTask={audioBatch}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "audio grid toggle");

      // 单图播放中切换到网格视图，单图音频立即暂停
      await click(view.byTestID("viewer-audio-play"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-audio-play").getAttribute("aria-label")).toBe("暂停音频");
      await click(view.byTestID("viewer-grid-toggle"));
      await flushMicrotasks(2);
      expect(pauseSpy).toHaveBeenCalled();

      // 网格中依次播放 V1 与 V2，同一时刻至多 1 条处于播放态
      await click(view.byTestID("viewer-grid-audio-play-a1"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-grid-audio-play-a1").getAttribute("aria-label")).toBe(
        "暂停音频",
      );
      expect(view.byTestID("viewer-grid-audio-play-a2").getAttribute("aria-label")).toBe(
        "播放音频",
      );

      await click(view.byTestID("viewer-grid-audio-play-a2"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-grid-audio-play-a1").getAttribute("aria-label")).toBe(
        "播放音频",
      );
      expect(view.byTestID("viewer-grid-audio-play-a2").getAttribute("aria-label")).toBe(
        "暂停音频",
      );

      // 切回单图视图时网格音频立即暂停
      pauseSpy.mockClear();
      await click(view.byTestID("viewer-grid-toggle"));
      await flushMicrotasks(2);
      expect(pauseSpy).toHaveBeenCalled();
      expect(view.queryTestID("media-viewer-grid")).toBeNull();
    } finally {
      listSpy.mockRestore();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  test("wires Canvas double-click on a 1-succeeded-3-failed node card through to MediaViewer grid view", async () => {
    setLocaleForTest("zh-Hans");
    const project: Project = makeProject({ id: "proj-grid", viewport: { x: 0, y: 0, zoom: 1 } });
    const partial = batchTask({
      id: "task-canvas-partial",
      project_id: project.id,
      node_id: "node-c1",
      succeeded_count: 1,
      failed_count: 3,
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "cv1", output_asset_id: "asset-cv1" }),
        makeCandidate(1, "failed", { error_code: "content_safety_rejected" }),
        makeCandidate(2, "failed", { error_code: "request_timeout" }),
        makeCandidate(3, "failed", { error_code: "request_timeout" }),
      ],
    });
    const versions = [versionItem("cv1", 1, partial.id, 0, "node-c1")];
    const node: CanvasNode = makeCanvasNode({
      node: makeNode({
        id: "node-c1",
        project_id: project.id,
        type: "image",
        name: "分镜一",
        media: imagePreview("V1"),
        current_asset_id: "asset-cv1",
        version_count: 1,
        selected_version_id: "cv1",
      }),
    });
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return structuredClone(versions);
        if (method === "Projects.GetCanvas") {
          return { project: structuredClone(project), nodes: structuredClone([node]) };
        }
        return undefined;
      },
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const canvasRef = createRef<CanvasHandle>();
    const taskView = deriveProjectTaskView([partial], new Set());
    let lastSlot: CanvasOverlaySlotProps | null = null;
    const view = await render(
      <Canvas
        ref={canvasRef}
        projectID={project.id}
        viewport={project.viewport}
        taskView={taskView}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={() => {}}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
        renderOverlays={(slot) => {
          lastSlot = slot;
          return slot.viewer ? (
            <MediaViewer
              value={slot.viewer}
              close={() => slot.setViewer(null)}
              exportMedia={slot.exportViewerMedia}
              exportState={slot.exportState}
              tasksByID={slot.viewerTasksByID}
              latestTask={slot.viewerLatestTask}
              versionSwitchFlow={slot.versionSwitchFlow}
              onBranchVersion={
                slot.viewer.nodeID
                  ? (version) =>
                      slot.branchVersionToNode(slot.viewer!.nodeID!, version, { source: "viewer" })
                  : undefined
              }
            />
          ) : null;
        }}
      >
        {null}
      </Canvas>,
    );
    await waitFor(
      () => Boolean(document.querySelector('[data-canvas-main-card="node-c1"]')),
      "canvas node card mounted",
    );
    await act(async () => {
      document
        .querySelector('[data-canvas-main-card="node-c1"]')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "canvas viewer grid orb");
    expect(lastSlot!.viewerTasksByID?.get(partial.id)?.id).toBe(partial.id);
    expect(lastSlot!.viewerLatestTask?.id).toBe(partial.id);
    await click(view.byTestID("viewer-grid-toggle"));
    expect(view.byTestID("viewer-grid-scope-batch").textContent).toBe("本次 (4)");
    expect(view.queryTestID("viewer-grid-tile-cv1")).not.toBeNull();
    expect(view.queryTestID("viewer-grid-placeholder-1")).not.toBeNull();
    expect(view.queryTestID("viewer-grid-branch-cv1")).not.toBeNull();
  });

  test("keeps replaced node media when selectedVersionID is empty and allows grid and branch during an in-flight batch", async () => {
    setLocaleForTest("zh-Hans");
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      versionItem("old-v1", 1, "old-task", 0, "node-replaced"),
    ]);
    try {
      const replacedView = await render(
        <MediaViewer
          value={{
            nodeID: "node-replaced",
            source: "project-asset",
            assetID: "asset-import",
            kind: "image",
            media: imagePreview("import", "/media/import.png"),
            versionID: undefined,
            selectedVersionID: "",
          }}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await flushMicrotasks(4);
      const stageImg = replacedView.byTestID("media-viewer-stage").querySelector("img");
      expect(stageImg?.getAttribute("src")).toBe("/media/import.png");
      expect(replacedView.queryTestID("viewer-branch-version")).toBeNull();

      // 替换素材 + 0 个历史版本 + 节点存在历史多候选终态任务时，不得绑定历史任务或显示空网格入口
      const staleTerminalBatch = batchTask({
        id: "old-terminal-batch",
        node_id: "node-replaced-empty",
        status: "partial_succeeded",
        requested_count: 4,
        succeeded_count: 1,
        failed_count: 3,
        output_asset_id: "asset-old-batch-0",
        candidates: [
          makeCandidate(0, "succeeded", {
            version_id: "old-batch-v1",
            output_asset_id: "asset-old-batch-0",
          }),
          makeCandidate(1, "failed", { error_code: "request_timeout" }),
          makeCandidate(2, "failed", { error_code: "request_timeout" }),
          makeCandidate(3, "failed", { error_code: "request_timeout" }),
        ],
      });
      listSpy.mockResolvedValue([]);
      await cleanupDom();
      const replacedEmptyView = await render(
        <MediaViewer
          value={{
            nodeID: "node-replaced-empty",
            source: "project-asset",
            assetID: "asset-import",
            kind: "image",
            media: imagePreview("import", "/media/import.png"),
            versionID: undefined,
            selectedVersionID: "",
          }}
          tasksByID={new Map([[staleTerminalBatch.id, staleTerminalBatch]])}
          latestTask={staleTerminalBatch}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await flushMicrotasks(4);
      expect(
        replacedEmptyView.byTestID("media-viewer-stage").querySelector("img")?.getAttribute("src"),
      ).toBe("/media/import.png");
      expect(replacedEmptyView.queryTestID("viewer-grid-toggle")).toBeNull();

      // 批次进行中（1 成功 + 3 运行中）：网格开关与单图底栏「拉出为独立节点」均立即可用
      const runningBatch = batchTask({
        id: "task-inflight-4",
        node_id: "node-inflight",
        status: "running",
        requested_count: 4,
        succeeded_count: 1,
        failed_count: 0,
        cancelled_count: 0,
        candidates: [
          makeCandidate(0, "succeeded", { version_id: "iv1", output_asset_id: "asset-iv1" }),
          makeCandidate(1, "running"),
          makeCandidate(2, "queued"),
          makeCandidate(3, "pending"),
        ],
      });
      const iv1 = versionItem("iv1", 1, runningBatch.id, 0, "node-inflight");
      listSpy.mockResolvedValue([iv1]);
      const onBranchVersion = mock(async (_version: NodeVersion) => ({
        status: "failed" as const,
        message: "noop",
      }));
      await cleanupDom();
      const inflightView = await render(
        <MediaViewer
          value={{
            nodeID: "node-inflight",
            source: "project-asset",
            assetID: "asset-iv1",
            kind: "image",
            media: imagePreview("V1"),
            versionID: "iv1",
            selectedVersionID: "iv1",
          }}
          tasksByID={new Map([[runningBatch.id, runningBatch]])}
          latestTask={runningBatch}
          onBranchVersion={onBranchVersion}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(
        () => Boolean(inflightView.queryTestID("viewer-grid-toggle")),
        "grid toggle available during in-flight batch",
      );
      const branchBtn = inflightView.byTestID<HTMLButtonElement>("viewer-branch-version");
      expect(branchBtn.disabled).toBe(false);
      expect(branchBtn.textContent).toContain("拉出为独立节点");

      await click(inflightView.byTestID("viewer-grid-toggle"));
      const tile = inflightView.byTestID("viewer-grid-tile-iv1");
      const mediaBox = tile.querySelector("img")!.parentElement!;
      // 图片/视频卡片左上角不得叠加重复的 Vn 徽标，仅底栏保留一处
      expect(mediaBox.textContent?.trim()).toBe("");
      expect(tile.textContent?.match(/V1/g)?.length).toBe(1);
      expect(inflightView.queryTestID("viewer-grid-placeholder-1")).not.toBeNull();
    } finally {
      listSpy.mockRestore();
    }
  });

  test("orders 本次 grid tiles by ascending version number before unsucceeded placeholders", async () => {
    setLocaleForTest("zh-Hans");
    const task = batchTask({
      id: "task-ooo", requested_count: 3, succeeded_count: 2, failed_count: 1,
      candidates: [
        makeCandidate(0, "succeeded", { version_id: "idx0-v2", output_asset_id: "asset-v2" }),
        makeCandidate(1, "succeeded", { version_id: "idx1-v1", output_asset_id: "asset-v1" }),
        makeCandidate(2, "failed", { error_code: "request_timeout" }),
      ],
    });
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      versionItem("idx0-v2", 2, task.id, 0), versionItem("idx1-v1", 1, task.id, 1),
    ]);
    try {
      const value = { nodeID: "node-1", source: "project-asset" as const, assetID: "asset-v1",
        kind: "image" as const, media: imagePreview("V1"), versionID: "idx1-v1", selectedVersionID: "idx1-v1" };
      const view = await render(
        <MediaViewer value={value} tasksByID={new Map([[task.id, task]])} latestTask={task}
          close={() => {}} exportMedia={() => {}} exportState={{ status: "idle" }} />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));
      const ids = Array.from(view.byTestID("media-viewer-grid-items").children).map((el) => el.getAttribute("data-testid"));
      expect(ids).toEqual(["viewer-grid-tile-idx1-v1", "viewer-grid-tile-idx0-v2", "viewer-grid-placeholder-2"]);
      expect(view.byTestID("viewer-grid-tile-idx1-v1").textContent).toContain("V1");
      expect(view.byTestID("viewer-grid-tile-idx0-v2").textContent).toContain("V2");
    } finally { listSpy.mockRestore(); }
  });
});
