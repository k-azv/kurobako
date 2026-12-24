import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import { bridgeResourceChangesToQueries, createAppQueryClient } from "@/api/queries";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import { createBranchVersionFeedback } from "@/components/shared/versionBranchFeedback";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { candidateActionKey, type TaskActionController } from "@/lib/taskState";
import { Nodes, type NodeVersion, type TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import {
  makeCandidateSummary,
  makeCanvasNode,
  makeConfig,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeTaskSummary,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

const imagePreview = (label: string, url = `/media/${encodeURIComponent(label)}.png`) =>
  makeMediaPreview({
    name: `${label}.png`,
    media_url: url,
    width: 1024,
    height: 576,
    size_bytes: 4096,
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

function makeController(overrides: Partial<TaskActionController> = {}): TaskActionController {
  return {
    pendingTaskActions: {},
    taskActionErrors: {},
    taskActionNotices: {},
    onTaskAction: mock(() => {}),
    onDismissTaskFeedback: mock(() => {}),
    pendingCandidateActions: {},
    candidateActionErrors: {},
    candidateActionNotices: {},
    onCandidateAction: mock(() => {}),
    onDismissCandidateFeedback: mock(() => {}),
    ...overrides,
  };
}

function renderWithQueryEvents() {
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
  const wrap = (props: ComponentProps<typeof MediaViewer>) => (
    <QueryClientProvider client={client}>
      <MediaViewer {...props} />
    </QueryClientProvider>
  );
  return { client, dispatch: (change: ResourceChange) => dispatch(change), cleanup, wrap };
}

describe("MediaViewer grid per-candidate controls and retry", () => {
  test("renders toolbar retry_failed, pre-flight error/notice dismiss, nodeAvailable gating, and mutual exclusion", async () => {
    const partial = makeTaskSummary({
      id: "task-grid-toolbar",
      node_id: "node-1",
      node_kind: "image",
      status: "partial_succeeded",
      requested_count: 3,
      execution_mode: "fanout",
      succeeded_count: 1,
      failed_count: 2,
      allowed_actions: ["retry_failed"],
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          version_id: "v1",
          version_number: 1,
          output_asset_id: "asset-v1",
        }),
        makeCandidateSummary(1, "failed", {
          error_code: "request_timeout",
          allowed_actions: ["retry"],
        }),
        makeCandidateSummary(2, "failed", {
          error_code: "content_safety_rejected",
          allowed_actions: ["retry"],
        }),
      ],
    });
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      versionItem("v1", 1, partial.id, 0),
    ]);
    const onTaskAction = mock(() => {});
    const onDismissTaskFeedback = mock(() => {});
    const onCandidateAction = mock(() => {});
    const baseProps: ComponentProps<typeof MediaViewer> = {
      value: {
        nodeID: "node-1",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: imagePreview("V1"),
        versionID: "v1",
        selectedVersionID: "v1",
      },
      tasksByID: new Map([[partial.id, partial]]),
      latestTask: partial,
      close: () => {},
      exportMedia: () => {},
      exportState: { status: "idle" },
    };

    try {
      const view = await render(
        <MediaViewer
          {...baseProps}
          nodeAvailable
          taskControl={makeController({
            taskActionErrors: {
              [partial.id]: { action: "retry_failed", message: "冻结输入素材已删除" },
            },
            taskActionNotices: {
              [partial.id]: { action: "cancel", outcome: "accepted" },
            },
            onTaskAction,
            onDismissTaskFeedback,
            onCandidateAction,
          })}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));

      const retryBtn = view.byTestID<HTMLButtonElement>(
        `viewer-grid-retry-failed-${partial.id}`,
      );
      expect(retryBtn.textContent).toBe("重试失败");
      expect(retryBtn.disabled).toBe(false);
      await click(retryBtn);
      expect(onTaskAction).toHaveBeenCalledWith("retry_failed", partial.id);

      // 工具栏/网格顶部承接任务级预检错误与取消结果通知，并可关闭
      expect(view.byTestID(`task-action-error-${partial.id}`).textContent).toContain(
        "冻结输入素材已删除",
      );
      expect(view.byTestID(`task-action-notice-${partial.id}`).textContent).toContain(
        "取消请求已受理",
      );
      await click(view.byTestID(`task-action-error-dismiss-${partial.id}`));
      expect(onDismissTaskFeedback).toHaveBeenCalledWith(partial.id);

      // 单候选动作在途时任务级重试失败禁用；任务级动作在途时候选动作禁用
      await view.rerender(
        <MediaViewer
          {...baseProps}
          nodeAvailable
          taskControl={makeController({
            pendingCandidateActions: { [candidateActionKey(partial.id, 1)]: "retry" },
            onTaskAction,
            onDismissTaskFeedback,
            onCandidateAction,
          })}
        />,
      );
      expect(
        view.byTestID<HTMLButtonElement>(`viewer-grid-retry-failed-${partial.id}`).disabled,
      ).toBe(true);
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-retry-1").disabled,
      ).toBe(true);
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-retry-2").disabled,
      ).toBe(false);

      await view.rerender(
        <MediaViewer
          {...baseProps}
          nodeAvailable
          taskControl={makeController({
            pendingTaskActions: { [partial.id]: "retry_failed" },
            onTaskAction,
            onDismissTaskFeedback,
            onCandidateAction,
          })}
        />,
      );
      expect(
        view
          .byTestID<HTMLButtonElement>(`viewer-grid-retry-failed-${partial.id}`)
          .getAttribute("aria-busy"),
      ).toBe("true");
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-retry-1").disabled,
      ).toBe(true);
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-retry-2").disabled,
      ).toBe(true);

      // 节点不可用时隐藏工具栏 retry_failed、单候选 retry 及错误条内重试入口
      await view.rerender(
        <MediaViewer
          {...baseProps}
          nodeAvailable={false}
          taskControl={makeController({
            taskActionErrors: {
              [partial.id]: { action: "retry_failed", message: "节点已删除" },
            },
            onTaskAction,
            onDismissTaskFeedback,
            onCandidateAction,
          })}
        />,
      );
      expect(view.queryTestID(`viewer-grid-retry-failed-${partial.id}`)).toBeNull();
      expect(view.queryTestID("viewer-grid-candidate-action-retry-1")).toBeNull();
      expect(view.queryTestID(`task-action-error-retry-${partial.id}`)).toBeNull();
    } finally {
      listSpy.mockRestore();
    }
  });

  test("renders placeholder candidate index, allowed pill controls, pending spinner, and dismissible inline feedback without altering succeeded tiles", async () => {
    const batch = makeTaskSummary({
      id: "task-grid-actions",
      node_id: "node-1",
      node_kind: "video",
      status: "running",
      requested_count: 4,
      execution_mode: "fanout",
      succeeded_count: 1,
      failed_count: 1,
      uncertain_count: 1,
      allowed_actions: ["cancel", "refresh", "abandon"],
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          version_id: "v1",
          version_number: 1,
          output_asset_id: "asset-v1",
        }),
        makeCandidateSummary(1, "pending", {
          allowed_actions: ["withdraw"],
        }),
        makeCandidateSummary(2, "running", {
          allowed_actions: ["cancel", "refresh", "abandon", "open_settings"],
        }),
        makeCandidateSummary(3, "uncertain", {
          error_code: "cancel_timeout",
          allowed_actions: ["refresh", "abandon"],
        }),
      ],
    });
    const v1 = makeVersion({
      id: "v1",
      node_id: "node-1",
      task_id: batch.id,
      candidate_index: 0,
      version_number: 1,
      output_asset_id: "asset-v1",
      media: makeMediaPreview({
        mime_type: "video/mp4",
        name: "V1.mp4",
        media_url: "/media/v1.mp4",
        width: 1280,
        height: 720,
        fps: 24,
        duration_ms: 4000,
      }),
    });
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([v1]);
    const onCandidateAction = mock(() => {});
    const onDismissCandidateFeedback = mock(() => {});
    const key2 = candidateActionKey(batch.id, 2);

    try {
      const view = await render(
        <MediaViewer
          value={{
            nodeID: "node-1",
            source: "project-asset",
            assetID: "asset-v1",
            kind: "video",
            media: v1.media!,
            versionID: "v1",
            selectedVersionID: "v1",
          }}
          tasksByID={new Map([[batch.id, batch]])}
          latestTask={batch}
          nodeAvailable
          taskControl={makeController({
            pendingCandidateActions: { [key2]: "cancel" },
            candidateActionErrors: {
              [key2]: { action: "refresh", message: "远端超时" },
            },
            candidateActionNotices: {
              [key2]: { action: "cancel", outcome: "accepted" },
            },
            onCandidateAction,
            onDismissCandidateFeedback,
          })}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
        />,
      );
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));

      // 成功版本卡片保持不变（无候选操作按钮，仅单处 V1 徽标）
      const succeededTile = view.byTestID("viewer-grid-tile-v1");
      expect(succeededTile.textContent?.match(/V1/g)?.length).toBe(1);
      expect(succeededTile.querySelector('[data-testid^="viewer-grid-candidate-action-"]')).toBeNull();

      // 占位卡片展示等宽 候选 #N 标识与严格对应 allowed_actions 的按钮
      const slot1 = view.byTestID("viewer-grid-placeholder-1");
      expect(slot1.textContent).toContain("候选 #2");
      expect(view.byTestID("viewer-grid-candidate-action-withdraw-1").textContent).toBe("撤回");
      expect(view.queryTestID("viewer-grid-candidate-action-cancel-1")).toBeNull();
      await click(view.byTestID("viewer-grid-candidate-action-withdraw-1"));
      expect(onCandidateAction).toHaveBeenCalledWith("withdraw", batch.id, 1);

      const slot2 = view.byTestID("viewer-grid-placeholder-2");
      expect(slot2.textContent).toContain("候选 #3");
      expect(
        view
          .byTestID<HTMLButtonElement>("viewer-grid-candidate-action-cancel-2")
          .getAttribute("aria-busy"),
      ).toBe("true");
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-refresh-2").disabled,
      ).toBe(true);
      expect(view.byTestID("viewer-grid-candidate-action-open_settings-2").textContent).toBe(
        "打开供应商",
      );
      expect(view.byTestID("viewer-grid-candidate-notice-2").textContent).toContain(
        "取消请求已受理",
      );
      expect(view.byTestID("viewer-grid-candidate-error-2").textContent).toContain("远端超时");
      expect(
        view.byTestID("viewer-grid-candidate-notice-dismiss-2").getAttribute("data-media-focus"),
      ).toBe("outer");
      expect(
        view.byTestID("viewer-grid-candidate-error-dismiss-2").getAttribute("data-media-focus"),
      ).toBe("outer");
      await click(view.byTestID("viewer-grid-candidate-notice-dismiss-2"));
      expect(onDismissCandidateFeedback).toHaveBeenCalledWith(batch.id, 2);

      // 兄弟候选 #4 仍保持可操作
      const slot3 = view.byTestID("viewer-grid-placeholder-3");
      expect(slot3.textContent).toContain("候选 #4");
      expect(slot3.textContent).toContain("等待远端取消确认超时");
      expect(
        view.byTestID<HTMLButtonElement>("viewer-grid-candidate-action-abandon-3").disabled,
      ).toBe(false);
    } finally {
      listSpy.mockRestore();
    }
  });

  test("opens shared TaskAbandonDialog above MediaViewer from a placeholder tile without closing the viewer, and updates the tile in place", async () => {
    const project = makeProject({ name: "网格放弃", node_count: 1 });
    const v1 = versionItem("v1", 1, "task-abandon-grid", 0, "node-1");
    const initialTask = makeTaskSummary({
      id: "task-abandon-grid",
      project_id: project.id,
      node_id: "node-1",
      node_kind: "image",
      model_id: "img-pro",
      status: "uncertain",
      requested_count: 2,
      execution_mode: "fanout",
      succeeded_count: 1,
      uncertain_count: 1,
      allowed_actions: ["refresh", "abandon"],
      updated_at: 1,
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          version_id: "v1",
          version_number: 1,
          output_asset_id: "asset-v1",
        }),
        makeCandidateSummary(1, "uncertain", {
          error_code: "cancel_timeout",
          allowed_actions: ["refresh", "abandon"],
        }),
      ],
    });
    const abandonedTask: TaskSummary = {
      ...initialTask,
      status: "partial_succeeded",
      uncertain_count: 0,
      allowed_actions: [],
      updated_at: 2,
      candidates: [
        initialTask.candidates[0]!,
        makeCandidateSummary(1, "abandoned", {
          allowed_actions: [],
          updated_at: 2,
          error_code: "cancel_timeout",
        }),
      ],
    };
    const node = makeCanvasNode({
      node: makeNode({
        id: "node-1",
        project_id: project.id,
        type: "image",
        name: "分镜 A",
        media: imagePreview("V1"),
        current_asset_id: "asset-v1",
        version_count: 1,
        selected_version_id: "v1",
      }),
    });
    let serverTasks = [initialTask];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: serverTasks,
      configs: { "node-1": makeConfig({ prompt: "放弃候选" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Nodes.ListNodeVersions") return structuredClone([v1]);
        if (method === "Generation.AbandonCandidate") {
          expect(args).toEqual([initialTask.id, 1]);
          serverTasks = [abandonedTask];
          return structuredClone(abandonedTask);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-canvas-main-card="node-1"]')),
      "canvas node card mounted",
    );
    await act(async () => {
      document
        .querySelector('[data-canvas-main-card="node-1"]')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle appeared");
    await click(view.byTestID("viewer-grid-toggle"));

    expect(view.byTestID("viewer-grid-placeholder-1").textContent).toContain(
      "等待远端取消确认超时",
    );
    await click(view.byTestID("viewer-grid-candidate-action-abandon-1"));
    await waitFor(() => Boolean(view.queryTestID("task-abandon-dialog")), "abandon dialog opened");

    const dialog = view.byTestID("task-abandon-dialog");
    expect(dialog.textContent).toContain("放弃跟踪候选 #2？");
    expect(dialog.closest(".ui-dialog-viewport")?.className).toContain("z-[115]");
    expect(view.queryTestID("media-viewer")).not.toBeNull();

    await click(view.byTestID("task-abandon-confirm"));
    await waitFor(() => !view.queryTestID("task-abandon-dialog"), "abandon dialog closed");
    expect(view.queryTestID("media-viewer")).not.toBeNull();
    await waitFor(
      () =>
        view.queryTestID("viewer-grid-placeholder-1")?.getAttribute("data-candidate-status") ===
        "abandoned",
      "placeholder tile updated in place to abandoned",
    );
    const abandonedTile = view.byTestID("viewer-grid-placeholder-1");
    expect(abandonedTile.textContent).not.toContain("等待远端取消确认超时");
    expect(abandonedTile.querySelector("p")).toBeNull();
    expect(view.queryTestID("viewer-grid-candidate-action-abandon-1")).toBeNull();
    await view.unmount();
  });

  test("transitions retried placeholder live into a previewable, branchable, unlock-gated V<n> tile with same-batch direct switch and cross-batch confirm", async () => {
    const batchID = "task-live-retry";
    const v1 = versionItem("v1", 1, batchID, 0);
    const v2 = versionItem("v2", 2, batchID, 1);
    const crossV3 = versionItem("v3", 3, "other-batch", 0);
    const partialTask = makeTaskSummary({
      id: batchID,
      node_id: "node-1",
      node_kind: "image",
      status: "partial_succeeded",
      requested_count: 2,
      execution_mode: "native_batch",
      succeeded_count: 1,
      failed_count: 1,
      allowed_actions: ["retry_failed"],
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          version_id: "v1",
          version_number: 1,
          output_asset_id: "asset-v1",
        }),
        makeCandidateSummary(1, "failed", {
          error_code: "request_timeout",
          allowed_actions: ["retry"],
        }),
      ],
    });
    const runningTask: TaskSummary = {
      ...partialTask,
      status: "running",
      failed_count: 0,
      allowed_actions: ["abandon"],
      candidates: [
        partialTask.candidates[0]!,
        makeCandidateSummary(1, "running", { progress: 0.5, allowed_actions: ["abandon"] }),
      ],
    };
    const archivedWhileStillRunning: TaskSummary = {
      ...partialTask,
      status: "archiving",
      succeeded_count: 2,
      failed_count: 0,
      allowed_actions: [],
      candidates: [
        partialTask.candidates[0]!,
        makeCandidateSummary(1, "succeeded", {
          version_id: "v2",
          version_number: 2,
          output_asset_id: "asset-v2",
        }),
      ],
    };
    const settledTask: TaskSummary = {
      ...archivedWhileStillRunning,
      status: "succeeded",
    };

    let serverVersions: NodeVersion[] = [v1, crossV3];
    const listSpy = spyOn(Nodes, "listNodeVersions").mockImplementation(async () => serverVersions);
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
    const switchCalls: Array<{ nodeID: string; versionID: string; applyConfig: boolean }> = [];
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
    const harness = renderWithQueryEvents();
    const onCandidateAction = mock(() => {});
    const taskControl = makeController({ onCandidateAction });
    const renderProps = (task: TaskSummary, taskLocked: boolean) => ({
      value: {
        nodeID: "node-1",
        source: "project-asset" as const,
        assetID: "asset-v1",
        kind: "image" as const,
        media: imagePreview("V1"),
        versionID: "v1",
        selectedVersionID: "v1",
        taskLocked,
      },
      tasksByID: new Map([[task.id, task]]),
      latestTask: task,
      nodeAvailable: true,
      taskControl,
      onBranchVersion,
      versionSwitchFlow: switchFlow,
      close: () => {},
      exportMedia: () => {},
      exportState: { status: "idle" as const },
    });

    try {
      const view = await render(harness.wrap(renderProps(partialTask, false)));
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-toggle")), "grid toggle ready");
      await click(view.byTestID("viewer-grid-toggle"));

      // 点击占位卡片「重试」
      await click(view.byTestID("viewer-grid-candidate-action-retry-1"));
      expect(onCandidateAction).toHaveBeenCalledWith("retry", batchID, 1);

      // 重开后占位卡片实时进入 running 且任务锁定
      await view.rerender(harness.wrap(renderProps(runningTask, true)));
      expect(
        view.byTestID("viewer-grid-placeholder-1").getAttribute("data-candidate-status"),
      ).toBe("running");

      // 候选归档但父任务尚未终态释放锁：占位卡立即替换为 V2，可立即拉出与预览，但「选用此版本」保持禁用
      serverVersions = [v1, v2, crossV3];
      await view.rerender(harness.wrap(renderProps(archivedWhileStillRunning, true)));
      await waitFor(() => Boolean(view.queryTestID("viewer-grid-tile-v2")), "live V2 tile appeared");
      expect(view.queryTestID("viewer-grid-placeholder-1")).toBeNull();
      expect(view.byTestID<HTMLButtonElement>("viewer-grid-branch-v2").disabled).toBe(false);
      expect(view.byTestID<HTMLButtonElement>("viewer-grid-use-v2").disabled).toBe(true);

      await click(view.byTestID("viewer-grid-branch-v2"));
      await flushMicrotasks(2);
      expect(onBranchVersion).toHaveBeenCalledTimes(1);
      expect(onBranchVersion.mock.calls[0]![0].id).toBe("v2");

      // 父任务终态释放锁：「选用此版本」自动启用，同非空 task_id 免确认直切
      await view.rerender(harness.wrap(renderProps(settledTask, false)));
      expect(view.byTestID<HTMLButtonElement>("viewer-grid-use-v2").disabled).toBe(false);
      await click(view.byTestID("viewer-grid-use-v2"));
      await flushMicrotasks(2);
      expect(view.queryTestID("version-switch-dialog")).toBeNull();
      expect(switchCalls).toEqual([{ nodeID: "node-1", versionID: "v2", applyConfig: false }]);

      // 新归档的 V2 可直接双击切回单图预览，再回网格切到「全部」验证跨批 V3 仍保留确认框
      await act(async () => {
        view
          .byTestID("viewer-grid-tile-v2")
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await flushMicrotasks(2);
      expect(view.queryTestID("media-viewer-stage")).not.toBeNull();
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 3 版");

      await click(view.byTestID("viewer-grid-toggle"));
      await click(view.byTestID("viewer-grid-scope-all"));
      await click(view.byTestID("viewer-grid-use-v3"));
      await flushMicrotasks(2);
      expect(view.queryTestID("version-switch-dialog")).not.toBeNull();
      await click(view.byTestID("version-switch-cancel"));
      await flushMicrotasks(2);
    } finally {
      listSpy.mockRestore();
      harness.cleanup();
    }
  });
});

// 单独保留一个干净的断言确认 Workspace 中 TaskAbandonDialog 与 MediaViewer 可并存且不会因 Escape 误关 MediaViewer
describe("MediaViewer + TaskAbandonDialog layering", () => {
  test("Escape closes TaskAbandonDialog without closing underlying MediaViewer", async () => {
    const batch = makeTaskSummary({
      id: "task-layer",
      node_id: "node-1",
      node_kind: "image",
      status: "uncertain",
      requested_count: 2,
      candidates: [
        makeCandidateSummary(0, "succeeded", { version_id: "v1", version_number: 1 }),
        makeCandidateSummary(1, "uncertain", { allowed_actions: ["abandon"] }),
      ],
    });
    const onCloseViewer = mock(() => {});
    const onCloseAbandon = mock(() => {});
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([
      versionItem("v1", 1, batch.id, 0),
    ]);
    try {
      const view = await render(
        <>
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
            tasksByID={new Map([[batch.id, batch]])}
            latestTask={batch}
            close={onCloseViewer}
            exportMedia={() => {}}
            exportState={{ status: "idle" }}
          />
          <TaskAbandonDialog
            open
            target={{ kind: "candidate", taskID: batch.id, candidateIndex: 1 }}
            task={batch}
            onClose={onCloseAbandon}
            onRefresh={async () => ({})}
            onConfirm={async () => ({})}
          />
        </>,
      );
      await flushMicrotasks(3);
      await act(async () => {
        view
          .byTestID("task-abandon-dialog")
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await flushMicrotasks(2);
      expect(onCloseAbandon).toHaveBeenCalledTimes(1);
      expect(onCloseViewer).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });
});
