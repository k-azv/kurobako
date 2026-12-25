import { act, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import {
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  TaskFailureGuidance,
} from "@/components/tasks/TaskFeedback";
import { TaskListPopover, formatTaskSubmittedAt } from "@/features/workspace/TaskListPopover";
import { ConfigurationTaskFeedback } from "@/features/configuration/configurationPanelView";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView, deriveUnifiedTaskListView, taskStatusLabel } from "@/lib/taskState";
import type { JobSummary, TaskSummary } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, render, type RenderedView } from "./helpers/dom";
import { makeLocalMediaJob, makeMediaPreview, makeTaskSummary } from "./helpers/factories";

const defaultAllowedActions: Partial<Record<TaskSummary["status"], TaskSummary["allowed_actions"]>> = {
  pending: ["withdraw"],
  submitting: [],
  queued: ["cancel", "refresh", "abandon"],
  running: ["refresh", "abandon"],
  archiving: ["abandon"],
  uncertain: ["refresh", "abandon"],
  succeeded: [],
  failed: [],
  cancelled: [],
  abandoned: [],
};

const task = (id: string, status: TaskSummary["status"], over: Partial<TaskSummary> = {}) =>
  makeTaskSummary({
    id,
    node_id: `node-${id}`,
    model_id: "image-model",
    status,
    allowed_actions: defaultAllowedActions[status] ?? [],
    ...over,
  });
const has = (view: RenderedView, id: string, sub: string) =>
  expect(view.byTestID(id).textContent).toContain(sub);
const absent = (view: RenderedView, id: string) => expect(view.queryTestID(id)).toBeNull();
const selText = (el: Element, sel: string) => el.querySelector(sel)?.textContent;

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});
const listBase = {
  open: true,
  onOpenChange: () => {},
  taskListError: "",
  nodeProjection: new Map(),
  canvasReadState: "loading" as const,
};

async function renderList(
  tasks: TaskSummary[],
  overrides: Partial<ComponentProps<typeof TaskListPopover>> & {
    localJobs?: JobSummary[];
    dismissedLocalJobIDs?: ReadonlySet<string>;
    pendingTaskActions?: ComponentProps<typeof TaskListPopover>["taskControl"]["pendingTaskActions"];
    taskActionErrors?: ComponentProps<typeof TaskListPopover>["taskControl"]["taskActionErrors"];
    taskActionNotices?: ComponentProps<typeof TaskListPopover>["taskControl"]["taskActionNotices"];
  } = {},
) {
  await cleanupDom();
  const {
    localJobs = [],
    dismissedLocalJobIDs = new Set<string>(),
    pendingTaskActions,
    taskActionErrors,
    taskActionNotices,
    taskControl: customControl,
    localJobControl: customLocalControl,
    ...rest
  } = overrides;
  const mocks = {
    onRetryTaskList: mock(() => {}),
    onAction: mock(() => {}),
    onDismissActionError: mock((_taskID: string) => {}),
    onDismissTaskActionNotice: mock((_taskID: string) => {}),
    onFocusNode: mock(() => {}),
    onEditConfig: mock(() => {}),
    onOpenProviders: mock(() => {}),
    onDismiss: mock(() => {}),
    onClearFinished: mock(() => {}),
    onCancelLocalJob: mock((_jobID: string) => {}),
    onDismissLocalJobError: mock((_jobID: string) => {}),
    onDismissLocalJob: mock((_jobID: string) => {}),
    onFocusLocalJob: mock((_job: JobSummary) => {}),
  };
  const taskControl = customControl ?? {
    pendingTaskActions: pendingTaskActions ?? {},
    taskActionErrors: taskActionErrors ?? {},
    taskActionNotices: taskActionNotices ?? {},
    onTaskAction: mocks.onAction,
    onDismissTaskFeedback: (id: string) => {
      mocks.onDismissActionError(id);
      mocks.onDismissTaskActionNotice(id);
    },
    pendingCandidateActions: {},
    candidateActionErrors: {},
    candidateActionNotices: {},
    onCandidateAction: mock(() => {}),
    onDismissCandidateFeedback: mock(() => {}),
  };
  const localJobControl = customLocalControl ?? {
    pendingCancelIDs: new Set<string>(),
    actionErrors: {},
    pendingSyncJobIDs: new Set<string>(),
    confirmedMissingOutputJobIDs: new Set<string>(),
    onCancel: mocks.onCancelLocalJob,
    onDismissError: mocks.onDismissLocalJobError,
    onDismiss: mocks.onDismissLocalJob,
    onFocusJob: mocks.onFocusLocalJob,
  };
  const view = await render(
    <TaskListPopover
      {...listBase}
      view={deriveUnifiedTaskListView(
        deriveProjectTaskView(tasks, new Set()),
        localJobs,
        dismissedLocalJobIDs,
      )}
      taskControl={taskControl}
      localJobControl={localJobControl}
      onRetryTaskList={mocks.onRetryTaskList}
      onDismiss={mocks.onDismiss}
      onClearFinished={mocks.onClearFinished}
      onFocusNode={mocks.onFocusNode}
      onEditConfig={mocks.onEditConfig}
      onOpenProviders={mocks.onOpenProviders}
      {...rest}
    />,
  );
  await flushMicrotasks(2);
  return { ...view, ...mocks };
}

describe("TaskAbandonDialog", () => {
  const vTask = (status: TaskSummary["status"], error_code?: string) =>
    task("1", status, { node_kind: "video", model_id: "video-model", error_code });

  test("refresh stays in dialog, disables pending actions, and handles terminal close or failure", async () => {
    const query = Promise.withResolvers<TaskSummary>();
    const onClose = mock(() => {});
    function Harness() {
      const [cur, setCur] = useState(vTask("running"));
      return (
        <>
          <button
            type="button"
            data-testid="finish-task"
            onClick={() => setCur(vTask("succeeded"))}
          >
            完成
          </button>
          <TaskAbandonDialog
            open
            target={{ kind: "task", taskID: cur.id }}
            task={cur}
            onClose={onClose}
            onRefresh={async () => {
              const next = await query.promise;
              return (setCur(next), { task: next });
            }}
            onConfirm={async () => ({})}
          />
        </>
      );
    }

    const view = await render(<Harness />);
    await flushMicrotasks();
    has(view, "task-abandon-dialog", "视频节点 · video-model");
    const notice = "仅解除当前节点锁定并停止本地跟踪，远端任务可能仍在继续运行与计费";
    has(view, "task-abandon-dialog", notice);

    await click(view.byTestID("task-abandon-refresh"));
    expect(view.byTestID<HTMLButtonElement>("task-abandon-refresh").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("task-abandon-confirm").disabled).toBe(true);

    const resolved = vTask("uncertain", "cancel_timeout");
    await act(async () => (query.resolve(resolved), await query.promise));
    await flushMicrotasks();
    has(view, "task-abandon-dialog", "待确认");
    has(view, "task-abandon-dialog", "等待远端取消确认超时");
    expect(onClose).not.toHaveBeenCalled();

    await click(view.byTestID("finish-task"));
    await flushMicrotasks();
    expect(onClose).toHaveBeenCalledTimes(1);

    await cleanupDom();
    const onFailClose = mock(() => {});
    const failView = await render(
      <TaskAbandonDialog
        open
        target={{ kind: "task", taskID: "1" }}
        task={vTask("uncertain")}
        onClose={onFailClose}
        onRefresh={async () => ({})}
        onConfirm={async () => ({ error: "任务正在处理中，请稍后再试" })}
      />,
    );
    await flushMicrotasks();
    await click(failView.byTestID("task-abandon-confirm"));
    await flushMicrotasks();
    has(failView, "task-abandon-action-error", "放弃跟踪失败：任务正在处理中，请稍后再试");
    expect(onFailClose).not.toHaveBeenCalled();
  });
});

describe("TaskFeedback", () => {
  test("task action errors offer retry and dismissal only while phase allows, and guidance handles all failure types", async () => {
    const onRetry = mock(() => {});
    const onDismiss = mock(() => {});
    const failure = { action: "cancel" as const, message: "任务正在处理中，请稍后再试" };
    const notice = (status: TaskSummary["status"]) => (
      <TaskActionErrorNotice
        task={task("1", status, { node_id: "node-1" })}
        failure={failure}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />
    );
    const errView = await render(notice("queued"));
    has(errView, "task-action-error-1", "取消失败：任务正在处理中，请稍后再试");
    await click(errView.byTestID("task-action-error-retry-1"));
    expect(onRetry).toHaveBeenCalledWith("cancel", "1");
    await click(errView.byTestID("task-action-error-dismiss-1"));
    expect(onDismiss).toHaveBeenCalledWith("1");

    await errView.rerender(notice("succeeded"));
    absent(errView, "task-action-error-retry-1");
    expect(errView.queryTestID("task-action-error-dismiss-1")).not.toBeNull();

    const apiMsg = "检查供应商的 API Key 与连接信息后重新提交";
    for (const [code, params, detail, guide, prov, config] of [
      ["model_max_reference_images", { max: "16" }, "当前型号最多支持 16 张参考图片", "检查提示词、输入模式与参考素材配额后重新提交", false, true],
      ["auth_failed", {}, "鉴权失败或 API Key 无效", apiMsg, true, true],
      ["request_timeout", {}, "远端请求超时", "检查供应商连接或稍后重新提交", false, true],
      ["auth_failed", {}, "鉴权失败或 API Key 无效", apiMsg, true, false],
    ] as const) {
      await cleanupDom();
      const onEditConfig = mock(() => {});
      const onOpenProviders = mock(() => {});
      const view = await render(
        <TaskFailureGuidance
          task={task("1", "failed", { node_id: "node-1", error_code: code, error_params: params })}
          onEditConfig={config ? onEditConfig : undefined}
          onOpenProviders={prov ? onOpenProviders : undefined}
        />,
      );
      has(view, "task-failure-guidance-1", guide);
      has(view, "task-failure-details-1", detail);
      absent(view, "task-failure-resubmit-1");
      if (config) {
        await click(view.byTestID("task-failure-edit-config-1"));
        expect(onEditConfig).toHaveBeenCalledWith("node-1");
      } else absent(view, "task-failure-edit-config-1");
      if (prov) {
        await click(view.byTestID("task-failure-providers-1"));
        expect(onOpenProviders).toHaveBeenCalledTimes(1);
      } else absent(view, "task-failure-providers-1");
    }
  });
});

describe("Task cancellation outcome notices", () => {
  test("render each non-cancelled outcome in zh-Hans and en and dismiss", async () => {
    const outcomes = [
      [
        "accepted",
        "取消请求已受理，远端状态尚未确认，请重新查询",
        "Cancellation accepted; remote status is not confirmed yet. Recheck to refresh",
      ],
      [
        "already_completed",
        "任务已完成，将改为归档产物",
        "Task already completed; its output will be archived instead",
      ],
      [
        "unsupported_in_state",
        "远端任务已不可取消，已刷新为最新状态",
        "Remote task can no longer be cancelled; status refreshed",
      ],
    ] as const;
    const onDismiss = mock(() => {});
    let view: RenderedView | null = null;
    for (const [outcome, zh, en] of outcomes) {
      await cleanupDom();
      setLocaleForTest("zh-Hans");
      view = await render(
        <TaskActionOutcomeNotice
          taskID="task-1"
          notice={{ action: "cancel", outcome }}
          onDismiss={onDismiss}
        />,
      );
      const notice = view.byTestID("task-action-notice-task-1");
      expect(notice.textContent).toContain(zh);
      expect(notice.getAttribute("data-cancel-outcome")).toBe(outcome);
      expect(notice.getAttribute("data-task-action")).toBe("cancel");
      await act(async () => {
        setLocaleForTest("en");
      });
      expect(view.byTestID("task-action-notice-task-1").textContent).toContain(en);
      expect(view.byTestID("task-action-notice-dismiss-task-1").getAttribute("aria-label")).toBe(
        "Dismiss cancellation notice",
      );
      expect(view.byTestID("task-action-notice-dismiss-task-1").getAttribute("title")).toBe(
        "Dismiss cancellation notice",
      );
    }
    await click(view!.byTestID("task-action-notice-dismiss-task-1"));
    expect(onDismiss).toHaveBeenCalledWith("task-1");
  });

  test("task list renders notices on active and failed rows and dismisses per task", async () => {
    const accepted = task("accepted", "queued", { status: "queued" });
    const deleted = task("deleted", "failed", { status: "failed", error_code: "remote_deleted" });
    const view = await renderList([accepted, deleted], {
      taskActionNotices: {
        accepted: { action: "cancel", outcome: "accepted" },
        deleted: { action: "cancel", outcome: "unsupported_in_state" },
      },
    });
    has(view, "task-action-notice-accepted", "取消请求已受理，远端状态尚未确认，请重新查询");
    has(view, "task-action-notice-deleted", "远端任务已不可取消，已刷新为最新状态");
    expect(view.queryTestID("task-failure-guidance-deleted")).not.toBeNull();
    await click(view.byTestID("task-action-notice-dismiss-accepted"));
    expect(view.onDismissTaskActionNotice).toHaveBeenCalledWith("accepted");

    await act(async () => {
      setLocaleForTest("en");
    });
    has(view, "task-action-notice-accepted", "Cancellation accepted");
    has(view, "task-action-notice-deleted", "Remote task can no longer be cancelled");
    expect(view.byTestID("task-action-notice-dismiss-deleted").getAttribute("aria-label")).toBe(
      "Dismiss cancellation notice",
    );
  });
});

describe("TaskListPopover and NodeThumbnail", () => {
  test("shows per-task action errors, failed-task config entry points, and batch clear behavior", async () => {
    const failed = (id: string, created_at: number, error_code: string) =>
      task(id, "failed", { created_at, error_code });
    const view = await renderList(
      [
        task("active", "queued", { created_at: 200 }),
        failed("failed", 100, "auth_failed"),
        failed("input-failed", 50, "model_max_reference_images"),
        failed("connection-failed", 25, "request_timeout"),
      ],
      { taskActionErrors: { active: { action: "cancel", message: "任务正在处理中，请稍后再试" } } },
    );
    has(view, "task-action-error-active", "取消失败：任务正在处理中，请稍后再试");
    await click(view.byTestID("task-action-error-retry-active"));
    expect(view.onAction).toHaveBeenCalledWith("cancel", "active");
    await click(view.byTestID("task-action-error-dismiss-active"));
    expect(view.onDismissActionError).toHaveBeenCalledWith("active");

    await click(view.byTestID("task-failure-providers-failed"));
    expect(view.onOpenProviders).toHaveBeenCalledTimes(1);
    for (const id of ["failed", "input-failed", "connection-failed"]) {
      await click(view.byTestID(`task-failure-edit-config-${id}`));
      expect(view.onEditConfig).toHaveBeenLastCalledWith(`node-${id}`);
      absent(view, `task-failure-resubmit-${id}`);
    }
    expect(view.onFocusNode).not.toHaveBeenCalled();

    const clearView = await renderList([
      task("succeeded", "succeeded", { created_at: 200 }),
      task("failed", "failed", { created_at: 100 }),
    ]);
    await click(clearView.byTestID("task-clear-all-finished"));
    expect(clearView.onClearFinished).toHaveBeenCalledTimes(1);
    expect(clearView.queryTestID("task-dismiss-failed")).not.toBeNull();

    const failView = await renderList([task("failed", "failed", { created_at: 100 })]);
    absent(failView, "task-clear-all-finished");
    has(failView, "task-summary-failed", "1");
    await click(failView.byTestID("task-dismiss-failed"));
    expect(failView.onDismiss).toHaveBeenCalledWith("failed");
  });

  test("shows live node identity, media, model, local time, and toggles removed-node state", async () => {
    const now = Date.now();
    const running = task("running", "running", {
      node_id: "node-scene",
      model_id: "seedance-1.5",
      progress: 0.42,
      created_at: now - 5_000,
    });
    const deleted = task("deleted-node", "failed", {
      node_id: "node-deleted",
      error_code: "auth_failed",
      created_at: now - 60_000,
    });
    const active = task("active", "queued", {
      node_id: "node-gone-active",
      created_at: now - 1_000,
    });
    const url = "http://127.0.0.1:41000/media/scene.png";
    const media = makeMediaPreview({ name: "镜头 02.png", media_url: url, has_metadata: false });
    const proj = new Map([
      ["node-scene", { name: "镜头 02 · 转场推镜", kind: "image" as const, media }],
    ]);
    const ready = await renderList([running, deleted, active], {
      canvasReadState: "ready",
      nodeProjection: proj,
    });

    const row = ready.byTestID("task-item-running");
    expect(selText(row, '[data-testid="task-item-title"]')).toBe("镜头 02 · 转场推镜");
    expect(selText(row, '[data-testid="task-item-model"]')).toBe("seedance-1.5");
    expect(selText(row, "time")).toBe(formatTaskSubmittedAt(running.created_at));
    const thumb = row.querySelector('[data-testid="task-node-thumbnail"] img');
    expect(thumb?.getAttribute("src")).toBe(url);
    expect(thumb?.getAttribute("alt")).toBe("");
    const label =
      row.querySelector('[data-testid="task-item-main"]')?.getAttribute("aria-label") ?? "";
    for (const part of ["镜头 02 · 转场推镜", taskStatusLabel(running), "seedance-1.5"])
      expect(label).toContain(part);

    const delRow = ready.byTestID("task-item-deleted-node");
    expect(selText(delRow, '[data-testid="task-item-title"]')).toBe("图片节点");
    expect(selText(delRow, '[data-testid="task-item-removed"]')).toBe("节点已移除");
    expect(delRow.querySelector('button[data-testid="task-item-main"]')).toBeNull();
    absent(ready, "task-failure-edit-config-deleted-node");
    expect(ready.queryTestID("task-action-cancel-active")).not.toBeNull();
    await click(delRow);
    expect(ready.onFocusNode).not.toHaveBeenCalled();
    await click(ready.byTestID("task-failure-providers-deleted-node"));
    expect(ready.onOpenProviders).toHaveBeenCalledTimes(1);
    await click(ready.byTestID("task-dismiss-deleted-node"));
    expect(ready.onDismiss).toHaveBeenCalledWith("deleted-node");

    const loading = await renderList([deleted], { canvasReadState: "loading" });
    const loadRow = loading.byTestID("task-item-deleted-node");
    expect(loadRow.querySelector('[data-testid="task-item-removed"]')).toBeNull();
    await click(loadRow.querySelector<HTMLButtonElement>('button[data-testid="task-item-main"]')!);
    expect(loading.onFocusNode).toHaveBeenCalledWith("node-deleted");
    await click(loading.byTestID("task-failure-edit-config-deleted-node"));
    expect(loading.onEditConfig).toHaveBeenCalledWith("node-deleted");
  });

  test("formats submission time and falls back to metadata video preview in NodeThumbnail", async () => {
    const now = new Date(2026, 4, 2, 12, 0).getTime();
    expect(formatTaskSubmittedAt(new Date(2026, 4, 2, 9, 5).getTime(), now)).toBe("09:05");
    expect(formatTaskSubmittedAt(new Date(2026, 4, 1, 23, 59).getTime(), now)).toBe(
      "05/01 23:59",
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(formatTaskSubmittedAt(new Date(2026, 4, 2, 9, 5).getTime(), now)).toBe("09:05 AM");
    expect(formatTaskSubmittedAt(new Date(2026, 4, 1, 23, 59).getTime(), now)).toBe(
      "05/01, 11:59 PM",
    );

    const clip = "http://127.0.0.1:41000/media/clip.mp4";
    const media = makeMediaPreview({
      mime_type: "video/mp4",
      media_url: clip,
      has_metadata: false,
    });
    const view = await render(<NodeThumbnail kind="video" media={media} />);
    const video = view.container.querySelector<HTMLVideoElement>("video");
    expect(video?.getAttribute("src")).toBe(clip);
    expect(video?.getAttribute("preload")).toBe("metadata");
  });

  test("renders task list trigger, rows, and feedback in en and zh-Hans and updates live", async () => {
    const running = task("running", "running", {
      node_id: "node-running",
      model_id: "model-en",
      progress: 0.45,
      created_at: Date.now() - 3_000,
    });
    const failed = task("failed", "failed", {
      node_id: "node-failed",
      error_code: "auth_failed",
      created_at: Date.now() - 60_000,
    });
    const completed = task("done", "succeeded", {
      node_id: "node-done",
      created_at: Date.now() - 120_000,
    });
    const nodeProjection = new Map([
      ["node-running", { name: "Run Node", kind: "image" as const, media: null }],
      ["node-done", { name: "Done Node", kind: "image" as const, media: null }],
    ]);
    const view = await renderList([running, failed, completed], {
      canvasReadState: "ready",
      nodeProjection,
    });
    expect(view.byTestID("task-list-trigger").getAttribute("aria-label")).toBe(
      "任务列表，1 个未结束任务，1 个失败任务",
    );
    expect(view.byTestID("task-item-running").textContent).toContain("生成中 · 45%");
    expect(view.byTestID("task-item-failed").textContent).toContain("图片节点");
    expect(view.byTestID("task-item-failed").textContent).toContain("节点已移除");
    expect(view.byTestID("task-clear-all-finished").textContent).toBe("清除已结束任务");
    expect(view.byTestID("task-list-popover").textContent).toContain("最近完成");
    expect(view.queryTestID("task-action-cancel-running")).toBeNull();
    expect(view.queryTestID("task-failure-edit-config-running")).toBeNull();

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("task-list-trigger").getAttribute("aria-label")).toBe(
      "Tasks, 1 active task, 1 failed task",
    );
    expect(view.byTestID("task-item-running").textContent).toContain("Generating · 45%");
    expect(view.byTestID("task-item-failed").textContent).toContain("Image Node");
    expect(view.byTestID("task-item-failed").textContent).toContain("Node removed");
    expect(view.byTestID("task-clear-all-finished").textContent).toBe("Clear finished");
    expect(view.byTestID("task-list-popover").textContent).toContain("Recently completed");
    const progress = view.byTestID("task-item-running").querySelector('[role="progressbar"]');
    expect(progress?.getAttribute("aria-label")).toBe("Task progress");
    expect(view.byTestID("task-failure-providers-failed").textContent).toBe("Open Providers");
    expect(
      view
        .byTestID("task-item-running")
        .querySelector('[data-testid="task-item-main"]')
        ?.getAttribute("aria-label"),
    ).toContain("Focus Run Node");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.byTestID("task-list-trigger").getAttribute("aria-label")).toBe(
      "任务列表，1 个未结束任务，1 个失败任务",
    );
    expect(view.byTestID("task-item-running").textContent).toContain("生成中 · 45%");
  });

  test("toggles TaskListPopover trigger open styling cleanly and hides empty inline state", async () => {
    const closedView = await renderList([], { open: false });
    const closedClasses = closedView.byTestID("task-list-trigger").className.split(/\s+/);
    expect(closedClasses).toContain("bg-glass-hud");
    expect(closedClasses).toContain("text-ink-secondary");
    expect(closedClasses).not.toContain("bg-well");

    const openView = await renderList([], { open: true });
    const openClasses = openView.byTestID("task-list-trigger").className.split(/\s+/);
    expect(openClasses).toContain("bg-well");
    expect(openClasses).toContain("text-ink-primary");
    expect(openClasses).not.toContain("bg-glass-hud");
  });

  test("renders a single unified error card on empty list and busy retry banner with tasks", async () => {
    const view = await renderList([], { open: true, taskListError: "任务列表加载失败" });
    expect(view.byTestID("task-list-error-state").getAttribute("role")).toBe("alert");
    expect(view.queryTestID("task-list-empty")).toBeNull();
    expect(view.byTestID("task-list-popover").querySelectorAll('[role="alert"]')).toHaveLength(1);
    await click(view.byTestID("task-list-retry-button"));
    expect(view.onRetryTaskList).toHaveBeenCalledTimes(1);

    const bannerView = await renderList([task("active", "queued", { created_at: 200 })], {
      open: true,
      taskListError: "刷新任务失败",
      isRetryingTaskList: true,
    });
    expect(bannerView.byTestID("task-list-error-banner").getAttribute("role")).toBe("alert");
    const busyRetry = bannerView.byTestID<HTMLButtonElement>("task-list-banner-retry-button");
    expect(busyRetry.disabled).toBe(true);
    expect(busyRetry.getAttribute("aria-busy")).toBe("true");
  });

  test("renders multi-candidate counts and partial_succeeded failure summaries in task list and generation panel", async () => {
    const runningBatch = task("batch-run", "running", {
      requested_count: 4,
      execution_mode: "fanout",
      succeeded_count: 1,
      failed_count: 1,
      progress: 0.5,
      created_at: 300,
    });
    const partialBatch = task("batch-partial", "partial_succeeded", {
      requested_count: 4,
      execution_mode: "native_batch",
      succeeded_count: 3,
      failed_count: 1,
      error_code: "request_timeout",
      created_at: 200,
    });
    const view = await renderList([runningBatch, partialBatch]);
    has(view, "task-item-batch-run", "生成中 · 2/4");
    has(view, "task-batch-summary-batch-run", "1 个失败");
    expect(view.byTestID("task-list-pinned").querySelector('[data-testid="task-item-batch-run"]')).not.toBeNull();
    expect(view.byTestID("task-list-recent").querySelector('[data-testid="task-item-batch-partial"]')).not.toBeNull();
    absent(view, "task-summary-failed");
    expect(view.queryTestID("task-clear-all-finished")).not.toBeNull();
    has(view, "task-item-batch-partial", "3/4 成功");
    has(view, "task-batch-summary-batch-partial", "1 个失败");
    has(view, "task-batch-summary-batch-partial", "远端请求超时");

    await act(async () => {
      setLocaleForTest("en");
    });
    has(view, "task-item-batch-partial", "3/4 succeeded");
    has(view, "task-batch-summary-batch-partial", "1 failed");

    await cleanupDom();
    setLocaleForTest("zh-Hans");
    const panelActive = await render(
      <ConfigurationTaskFeedback
        activeTask={runningBatch}
        latestTask={runningBatch}
        failureTask={null}
        taskActions={["refresh", "abandon"]}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    has(panelActive, "configuration-task-bar", "生成中 · 2/4");
    has(panelActive, "configuration-task-batch-summary", "1 个失败");

    await panelActive.rerender(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={partialBatch}
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    has(panelActive, "configuration-task-partial-summary", "3/4 成功");
    has(panelActive, "configuration-task-partial-summary", "1 个失败");
    has(panelActive, "configuration-task-partial-summary", "远端请求超时");

    await act(async () => {
      setLocaleForTest("en");
    });
    has(panelActive, "configuration-task-partial-summary", "3/4 succeeded");
    has(panelActive, "configuration-task-partial-summary", "1 failed");
  });

  test("mixes generation and local media job cards without tabs, internal source labels, or cloud recovery actions", async () => {
    const cloudPartial = task("cloud-partial", "partial_succeeded", {
      requested_count: 2,
      succeeded_count: 1,
      failed_count: 1,
      created_at: 350,
    });
    const localQueued = makeLocalMediaJob({
      id: "local-queued",
      status: "queued",
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 500,
      updated_at: 500,
    });
    const localArchiving = makeLocalMediaJob({
      id: "local-archiving",
      status: "archiving",
      progress: 0.99,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 450,
      updated_at: 450,
    });
    const localFailed = makeLocalMediaJob({
      id: "local-failed",
      status: "failed",
      error_code: "ffmpeg_not_found",
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 400,
      updated_at: 400,
      finished_at: 400,
    });
    const localPendingSync = makeLocalMediaJob({
      id: "local-done-sync",
      status: "succeeded",
      progress: 1,
      output_node_id: "node-out-pending",
      output_node_name: "镜头 01 · 片段",
      output_node_kind: "video",
      created_at: 380,
      updated_at: 380,
      finished_at: 380,
    });
    const localConfirmedMissing = makeLocalMediaJob({
      id: "local-done-missing",
      status: "succeeded",
      progress: 1,
      output_node_id: "node-out-deleted",
      output_node_name: "旧片段",
      output_node_kind: "video",
      created_at: 300,
      updated_at: 300,
      finished_at: 300,
    });
    const nodeProjection = new Map([
      ["node-src", { name: "镜头 01", kind: "video" as const, media: null }],
    ]);
    const view = await renderList([cloudPartial], {
      canvasReadState: "ready",
      nodeProjection,
      localJobs: [
        localQueued,
        localArchiving,
        localFailed,
        localPendingSync,
        localConfirmedMissing,
      ],
      localJobControl: {
        pendingCancelIDs: new Set<string>(),
        actionErrors: { "local-queued": "取消失败，请重试" },
        pendingSyncJobIDs: new Set(["local-done-sync"]),
        confirmedMissingOutputJobIDs: new Set(["local-done-missing"]),
        onCancel: mock(() => {}),
        onDismissError: mock(() => {}),
        onDismiss: mock(() => {}),
        onFocusJob: mock(() => {}),
      },
    });

    const popover = view.byTestID("task-list-popover");
    expect(popover.querySelector('[role="tablist"]')).toBeNull();
    expect(popover.textContent).not.toContain("云端");
    expect(popover.textContent).not.toContain("本地");

    has(view, "task-summary-active", "2");
    has(view, "task-summary-failed", "1");

    const pinnedOrder = Array.from(view.byTestID("task-list-pinned").children).map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(pinnedOrder).toEqual([
      "local-job-item-local-queued",
      "local-job-item-local-archiving",
      "local-job-item-local-failed",
    ]);
    const recentOrder = Array.from(view.byTestID("task-list-recent").children).map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(recentOrder).toEqual([
      "local-job-item-local-done-sync",
      "task-item-cloud-partial",
      "local-job-item-local-done-missing",
    ]);

    expect(view.queryTestID("local-job-cancel-local-queued")).not.toBeNull();
    expect(view.queryTestID("local-job-cancel-local-archiving")).toBeNull();
    has(view, "local-job-item-local-archiving", "归档中 · 99%");
    has(view, "local-job-item-local-queued", "截取视频片段");
    has(view, "local-job-error-local-failed", "未找到 FFmpeg");
    absent(view, "task-failure-guidance-local-failed");
    absent(view, "task-failure-edit-config-local-failed");
    absent(view, "task-failure-providers-local-failed");
    has(view, "local-job-action-error-local-queued", "取消失败，请重试");

    const syncRow = view.byTestID("local-job-item-local-done-sync");
    expect(syncRow.querySelector('[data-testid="task-item-removed"]')).toBeNull();
    expect(syncRow.querySelector('button[data-testid="task-item-main"]')).not.toBeNull();
    has(view, "local-job-item-local-done-sync", "镜头 01 · 片段");

    const missingRow = view.byTestID("local-job-item-local-done-missing");
    expect(missingRow.querySelector('[data-testid="task-item-removed"]')?.textContent).toBe(
      "节点已移除",
    );
    expect(missingRow.querySelector('button[data-testid="task-item-main"]')).toBeNull();
  });
});
