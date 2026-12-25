import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  canRetryTaskAction,
  configurationTaskActionFeedback,
  deriveProjectTaskView,
  deriveUnifiedTaskListView,
  hasTaskLockedNode,
  nodeKindTaskTitle,
  taskBatchFailureSummary,
  taskFailureGuidance,
  taskNodeOverlayState,
  taskStatusLabel,
  type TaskActionFailure,
} from "@/lib/taskState";
import { localMediaJobErrorMessage } from "@/lib/errorMessages";
import {
  canCancelLocalMediaJob,
  localMediaJobStatusLabel,
  localMediaOperationLabel,
  mergeLocalMediaJob,
  mergeLocalMediaJobSnapshot,
} from "@/lib/localMediaJobs";
import type { TaskSummary } from "@/mygo";
import { makeLocalMediaJob, makeTaskSummary } from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

const ts = (
  id: string,
  nodeID: string,
  status: TaskSummary["status"],
  created_at = 1,
  error_code?: string,
  over: Partial<TaskSummary> = {},
) =>
  makeTaskSummary({
    id,
    project_id: "project-1",
    node_id: nodeID,
    provider_id: "provider-1",
    model_id: "model-1",
    remote_task_id: "",
    status,
    created_at,
    error_code,
    ...over,
  });
const ids = (list: TaskSummary[]) => list.map((entry) => entry.id);

describe("taskState", () => {
  test("projects dismissed failures on nodes, checks locked batches, and derives clearable completions", () => {
    const view = deriveProjectTaskView(
      [
        ts("running", "node-active", "running", 1),
        ts("newer-failed", "node-active", "failed", 4, "remote_task_not_found"),
        ts("failed", "node-failed", "failed", 3, "request_failed"),
        ts("succeeded", "node-done", "succeeded", 2),
        ts("dismissed", "node-dismissed", "failed", 2),
      ],
      new Set(["dismissed"]),
    );
    expect([...view.lockedNodeIDs]).toEqual(["node-active"]);
    expect(view.activeTaskByNode.get("node-active")?.id).toBe("running");
    expect(view.latestTaskByNode.get("node-active")?.id).toBe("newer-failed");
    expect(view.nodeDisplayTaskByNode.get("node-active")?.id).toBe("running");
    expect(view.nodeDisplayTaskByNode.get("node-failed")?.id).toBe("failed");
    expect(view.nodeDisplayTaskByNode.has("node-done")).toBe(false);
    expect(view.nodeDisplayTaskByNode.get("node-dismissed")?.id).toBe("dismissed");
    expect(view.unhandledFailedCount).toBe(1);
    expect(ids(view.pinnedTasks)).not.toContain("dismissed");
    expect(view.nonTerminalCount).toBe(1);

    expect(hasTaskLockedNode(["node-free", "node-locked"], new Set(["node-locked"]))).toBe(true);
    expect(hasTaskLockedNode(["node-free"], new Set(["node-locked"]))).toBe(false);
    expect(hasTaskLockedNode([], new Set(["node-locked"]))).toBe(false);

    const clearing = deriveProjectTaskView(
      [
        ts("running", "node-active", "running", 60),
        ts("failed-latest", "node-failed", "failed", 55),
        ts("succeeded-superseded", "node-superseded", "succeeded", 50),
        ts("failed-superseded", "node-superseded", "failed", 40),
        ts("succeeded", "node-done", "succeeded", 30),
        ts("partial", "node-partial", "partial_succeeded", 25),
        ts("cancelled", "node-cancelled", "cancelled", 20),
        ts("abandoned", "node-abandoned", "abandoned", 10),
        ts("dismissed", "node-dismissed", "succeeded", 5),
      ],
      new Set(["dismissed"]),
    );
    const doneIDs = ["succeeded-superseded", "succeeded", "partial", "cancelled", "abandoned"];
    expect(clearing.unhandledFailedCount).toBe(1);
    expect(clearing.lockedNodeIDs.has("node-partial")).toBe(false);
    expect(clearing.nodeDisplayTaskByNode.get("node-partial")?.id).toBe("partial");
    expect(clearing.clearableCompletedIDs).toEqual(doneIDs);
    expect(ids(clearing.recentCompletedTasks)).toEqual(doneIDs);
    expect(ids(clearing.pinnedTasks)).toEqual(["running", "failed-latest"]);

    const twelve = Array.from({ length: 12 }, (_unused, idx) =>
      ts(`completed-${idx}`, `node-${idx}`, "succeeded", 100 - idx),
    );
    const overflow = deriveProjectTaskView(
      [...twelve, ts("failed", "node-failed", "failed", 1)],
      new Set(),
    );
    expect(overflow.recentCompletedTasks).toHaveLength(10);
    expect(overflow.clearableCompletedIDs).toHaveLength(12);
    expect(overflow.clearableCompletedIDs[11]).toBe("completed-11");
    expect(overflow.tasksByID.size).toBe(13);
    expect(overflow.tasksByID.get("completed-11")?.id).toBe("completed-11");
    expect(overflow.tasksByID.get("failed")?.id).toBe("failed");
  });

  test("projects multi-candidate progress counts, partial_succeeded summaries, and failure breakdowns", () => {
    const batch = (status: TaskSummary["status"], over: Partial<TaskSummary> = {}) =>
      ts("batch-1", "node-1", status, 1, undefined, { requested_count: 4, ...over });

    expect(taskStatusLabel(batch("pending"))).toBe("本地排队中 · 0/4");
    expect(taskStatusLabel(batch("submitting"))).toBe("提交中 · 0/4");
    expect(taskStatusLabel(batch("queued"))).toBe("远端排队中 · 0/4");
    expect(taskStatusLabel(batch("running", { succeeded_count: 2, progress: 0.5 }))).toBe(
      "生成中 · 2/4",
    );
    expect(taskStatusLabel(batch("archiving", { succeeded_count: 1, failed_count: 1 }))).toBe(
      "归档中 · 2/4",
    );
    expect(
      taskStatusLabel(batch("uncertain", { succeeded_count: 2, failed_count: 1, uncertain_count: 1 })),
    ).toBe("待确认 · 3/4");
    expect(taskStatusLabel(batch("partial_succeeded", { succeeded_count: 3, failed_count: 1 }))).toBe(
      "3/4 成功",
    );
    expect(taskBatchFailureSummary(batch("partial_succeeded", { succeeded_count: 3, failed_count: 1 }))).toBe(
      "1 个失败",
    );
    expect(
      taskBatchFailureSummary(
        batch("partial_succeeded", {
          succeeded_count: 0,
          failed_count: 1,
          cancelled_count: 2,
          uncertain_count: 1,
        }),
      ),
    ).toBe("1 个失败，2 个已取消，1 个待确认");
    expect(taskBatchFailureSummary(batch("succeeded", { succeeded_count: 4 }))).toBe("");

    expect(taskNodeOverlayState(batch("queued"))).toEqual({
      tone: "active",
      badgeLabel: "排队中 0/4",
      showProgress: true,
      progress: undefined,
    });
    expect(taskNodeOverlayState(batch("submitting"))).toEqual({
      tone: "active",
      badgeLabel: "提交中 0/4",
      showProgress: true,
      progress: undefined,
    });
    expect(taskNodeOverlayState(batch("running", { succeeded_count: 2, progress: 0.5 }))).toEqual({
      tone: "active",
      badgeLabel: "2/4",
      showProgress: true,
      progress: 50,
    });
    expect(taskNodeOverlayState(batch("archiving", { succeeded_count: 2, progress: 0.75 }))).toEqual({
      tone: "active",
      badgeLabel: "归档中 2/4",
      showProgress: true,
      progress: 75,
    });
    expect(
      taskNodeOverlayState(
        batch("uncertain", { succeeded_count: 2, failed_count: 1, uncertain_count: 1 }),
      ),
    ).toEqual({
      tone: "uncertain",
      badgeLabel: "待确认 3/4",
      showProgress: false,
      progress: undefined,
    });
    expect(taskNodeOverlayState(batch("failed", { failed_count: 4 }))).toEqual({
      tone: "failed",
      badgeLabel: "失败 0/4",
      showProgress: false,
      progress: undefined,
    });
    expect(
      taskNodeOverlayState(batch("partial_succeeded", { succeeded_count: 3, failed_count: 1 })),
    ).toEqual({
      tone: "partial",
      badgeLabel: "3/4 成功",
      showProgress: false,
      progress: undefined,
    });

    setLocaleForTest("en");
    expect(taskStatusLabel(batch("running", { succeeded_count: 2, progress: 0.5 }))).toBe(
      "Generating · 2/4",
    );
    expect(taskStatusLabel(batch("partial_succeeded", { succeeded_count: 3, failed_count: 1 }))).toBe(
      "3/4 succeeded",
    );
    expect(
      taskBatchFailureSummary(
        batch("partial_succeeded", { failed_count: 1, cancelled_count: 2, uncertain_count: 1 }),
      ),
    ).toBe("1 failed, 2 canceled, 1 unconfirmed");
    expect(taskNodeOverlayState(batch("running", { succeeded_count: 2, progress: 0.5 }))).toMatchObject({
      badgeLabel: "2/4",
    });
    expect(taskNodeOverlayState(batch("failed", { failed_count: 4 }))).toMatchObject({
      badgeLabel: "Failed 0/4",
    });
  });

  test("maps overlays, allowed actions, failure guidance, and retry eligibility", () => {
    const ov = (tone: string, badgeLabel: string, showProgress: boolean, progress?: number) => ({
      tone,
      badgeLabel,
      showProgress,
      progress,
    });
    for (const [status, progress, expected] of [
      ["running", 0.456, ov("active", "46%", true, 46)],
      ["queued", 0, ov("active", "排队中", true)],
      ["uncertain", 0, ov("uncertain", "待确认", false)],
      ["failed", 0, ov("failed", "失败", false)],
      ["succeeded", 0, null],
      ["partial_succeeded", 1, ov("partial", "部分成功", false)],
      ["cancelled", 0, null],
      [null, 0, null],
    ] as const) {
      const nodeTask = status ? ts("t1", "node", status, 1, undefined, { progress }) : null;
      expect(taskNodeOverlayState(nodeTask)).toEqual(
        expected as ReturnType<typeof taskNodeOverlayState>,
      );
    }
    expect(taskStatusLabel(ts("partial", "node", "partial_succeeded", 1))).toBe("部分成功");

    const terminal = ts("terminal", "node-1", "cancelled");
    const view = deriveProjectTaskView([terminal, ts("other", "node-2", "running")], new Set());
    const failure: TaskActionFailure = { action: "refresh", message: "远端状态暂不可用" };
    const fb = (node: string) =>
      configurationTaskActionFeedback(node, view, {}, { terminal: failure });
    expect(fb("node-1")).toEqual({ task: terminal, pendingAction: undefined, error: failure });
    expect(fb("node-2").error).toBeUndefined();
    expect(canRetryTaskAction(terminal, failure)).toBe(false);

    const checkGuide = (code: string, kind: string, message: string, actions: string[]) =>
      expect(taskFailureGuidance(ts("failed", "node", "failed", 1, code))).toEqual({
        kind,
        message,
        actions,
      } as ReturnType<typeof taskFailureGuidance>);
    checkGuide("model_max_reference_images", "input", "检查提示词、输入模式与参考素材配额后重新提交", [
      "edit-config",
    ]);
    checkGuide("auth_failed", "credential", "检查供应商的 API Key 与连接信息后重新提交", [
      "providers",
      "edit-config",
    ]);
    checkGuide("request_timeout", "connection", "检查供应商连接或稍后重新提交", ["edit-config"]);
    checkGuide("direct_output_url_expired", "connection", "检查供应商连接或稍后重新提交", [
      "edit-config",
    ]);
    checkGuide("unknown", "unknown", "检查当前配置后重新提交", ["edit-config"]);
    expect(taskFailureGuidance(ts("running", "node", "running"))).toBeNull();

    const retryErr: TaskActionFailure = { action: "cancel", message: "动作失败" };
    const queued = ts("queued", "node", "queued", 1, undefined, {
      cancel_capability: "queued_only",
      allowed_actions: ["cancel", "refresh", "abandon"],
      remote_task_id: "remote-1",
    });
    expect(canRetryTaskAction(queued, retryErr)).toBe(true);
    expect(canRetryTaskAction(ts("pending", "node", "pending"), retryErr)).toBe(false);
    expect(canRetryTaskAction(ts("done", "node", "succeeded"), retryErr)).toBe(false);
    expect(canRetryTaskAction(undefined, retryErr)).toBe(false);

    // 同节点存在较新已完成任务 B 时，重开历史任务 A 的反馈必须优先指向活动任务 A
    const reopenedHist = ts("hist-a", "node-shared", "pending", 1);
    const newerDone = ts("newer-b", "node-shared", "succeeded", 10);
    const histFailure: TaskActionFailure = { action: "withdraw", message: "撤回失败" };
    const sharedView = deriveProjectTaskView([reopenedHist, newerDone], new Set());
    expect(
      configurationTaskActionFeedback(
        "node-shared",
        sharedView,
        { "hist-a": "withdraw" },
        { "hist-a": histFailure },
      ),
    ).toEqual({
      task: reopenedHist,
      pendingAction: "withdraw",
      error: histFailure,
    });
  });

  test("renders labels, actions, statuses, and guidance in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(TASK_ACTION_LABELS).toMatchObject({
      withdraw: "Withdraw",
      cancel: "Cancel",
      stop: "Stop",
      refresh: "Recheck",
      abandon: "Abandon",
      retry_failed: "Retry failed",
      retry: "Retry",
      open_settings: "Open Providers",
    });
    expect(taskStatusLabel(ts("a", "node", "pending"))).toBe("Queued locally");
    expect(taskStatusLabel(ts("b", "node", "queued"))).toBe("Queued remotely");
    expect(taskStatusLabel(ts("c", "node", "running", 1, undefined, { progress: 0.45 }))).toBe(
      "Generating · 45%",
    );
    expect(taskStatusLabel(ts("d", "node", "succeeded"))).toBe("Completed");
    expect(taskStatusLabel(ts("e", "node", "cancelled"))).toBe("Canceled");
    expect(taskNodeOverlayState(ts("f", "node", "running", 1, undefined, { progress: 0.45 })))
      .toMatchObject({ badgeLabel: "45%" });
    expect(taskNodeOverlayState(ts("g", "node", "uncertain"))).toMatchObject({
      badgeLabel: "Unconfirmed",
    });
    expect(taskFailureGuidance(ts("h", "node", "failed", 1, "auth_failed"))?.message).toBe(
      "Check the provider API key and connection settings, then resubmit",
    );
    expect(nodeKindTaskTitle("video")).toBe("Video Node");
    expect(nodeKindTaskTitle("unknown")).toBe("Node");

    setLocaleForTest("zh-Hans");
    expect(TASK_ACTION_LABELS).toMatchObject({
      withdraw: "撤回",
      cancel: "取消",
      stop: "停止",
      refresh: "重新查询",
      abandon: "放弃跟踪",
      retry_failed: "重试失败",
      retry: "重试",
      open_settings: "打开供应商",
    });
    expect(taskStatusLabel(ts("archiving-task", "node", "archiving"))).toBe("归档中");
    expect(taskStatusLabel(ts("i", "node", "running", 1, undefined, { progress: 0.45 }))).toBe(
      "生成中 · 45%",
    );
    expect(taskNodeOverlayState(ts("j", "node", "uncertain"))).toMatchObject({
      badgeLabel: "待确认",
    });
    expect(taskFailureGuidance(ts("k", "node", "failed", 1, "auth_failed"))?.message).toBe(
      "检查供应商的 API Key 与连接信息后重新提交",
    );
    expect(nodeKindTaskTitle("video")).toBe("视频节点");
  });
});

describe("localMediaJobs and UnifiedTaskListView", () => {
  test("merges local media job events monotonically and prevents terminal regression", () => {
    const queued = makeLocalMediaJob({ id: "j1", status: "queued", progress: 0, updated_at: 100 });
    const runningSameMs = makeLocalMediaJob({
      id: "j1",
      status: "running",
      progress: 0.2,
      updated_at: 100,
    });
    const runningHigherProgress = makeLocalMediaJob({
      id: "j1",
      status: "running",
      progress: 0.5,
      updated_at: 100,
    });
    const runningLowerProgress = makeLocalMediaJob({
      id: "j1",
      status: "running",
      progress: 0.3,
      updated_at: 100,
    });
    const archivingSameMs = makeLocalMediaJob({
      id: "j1",
      status: "archiving",
      progress: 0.99,
      updated_at: 100,
    });
    const staleRunning = makeLocalMediaJob({
      id: "j1",
      status: "running",
      progress: 0.8,
      updated_at: 99,
    });
    const succeeded = makeLocalMediaJob({
      id: "j1",
      status: "succeeded",
      progress: 1,
      output_node_id: "node-out",
      updated_at: 120,
      finished_at: 120,
    });
    const lateArchiving = makeLocalMediaJob({
      id: "j1",
      status: "archiving",
      progress: 0.99,
      updated_at: 500,
    });

    expect(mergeLocalMediaJob(undefined, queued)).toBe(queued);
    expect(mergeLocalMediaJob(queued, runningSameMs)).toBe(runningSameMs);
    expect(mergeLocalMediaJob(runningSameMs, queued)).toBe(runningSameMs);
    expect(mergeLocalMediaJob(runningSameMs, runningHigherProgress)).toBe(runningHigherProgress);
    expect(mergeLocalMediaJob(runningHigherProgress, runningLowerProgress)).toBe(
      runningHigherProgress,
    );
    expect(mergeLocalMediaJob(runningHigherProgress, archivingSameMs)).toBe(archivingSameMs);
    expect(mergeLocalMediaJob(archivingSameMs, staleRunning)).toBe(archivingSameMs);
    expect(mergeLocalMediaJob(archivingSameMs, succeeded)).toBe(succeeded);
    expect(mergeLocalMediaJob(succeeded, lateArchiving)).toBe(succeeded);

    const snapshot = mergeLocalMediaJobSnapshot(
      [
        makeLocalMediaJob({ id: "j-live", status: "running", progress: 0.5, updated_at: 200 }),
        makeLocalMediaJob({ id: "j-old-done", status: "succeeded", updated_at: 50, finished_at: 50 }),
        makeLocalMediaJob({ id: "j-race", status: "queued", updated_at: 10 }),
      ],
      [
        makeLocalMediaJob({ id: "j-live", status: "succeeded", progress: 1, updated_at: 250, finished_at: 250 }),
        makeLocalMediaJob({ id: "j-new-done", status: "succeeded", progress: 1, updated_at: 300, finished_at: 300 }),
      ],
    );
    expect(snapshot.newlySucceeded.map((job) => job.id)).toEqual(["j-live"]);
    expect(snapshot.jobs.map((job) => job.id).sort()).toEqual(["j-live", "j-new-done", "j-race"]);
  });

  test("renders operation registry labels, status badges, cancellation eligibility, and error codes", () => {
    expect(localMediaOperationLabel("video_trim")).toBe("截取视频片段");
    expect(localMediaOperationLabel("future_unregistered_op")).toBe("媒体处理");
    expect(localMediaJobStatusLabel({ status: "queued", progress: 0 })).toBe("排队中");
    expect(localMediaJobStatusLabel({ status: "running", progress: 0.42 })).toBe("处理中 · 42%");
    expect(localMediaJobStatusLabel({ status: "archiving", progress: 0.99 })).toBe("归档中 · 99%");
    expect(canCancelLocalMediaJob("queued")).toBe(true);
    expect(canCancelLocalMediaJob("running")).toBe(true);
    expect(canCancelLocalMediaJob("archiving")).toBe(false);
    expect(canCancelLocalMediaJob("succeeded")).toBe(false);
    expect(localMediaJobErrorMessage({ error_code: "ffmpeg_not_found" })).toBe(
      "未找到 FFmpeg，请安装 FFmpeg 后重试",
    );

    setLocaleForTest("en");
    expect(localMediaOperationLabel("video_trim")).toBe("Trim Video");
    expect(localMediaJobStatusLabel({ status: "running", progress: 0.42 })).toBe("Processing · 42%");
    expect(localMediaJobStatusLabel({ status: "archiving", progress: 0.99 })).toBe(
      "Archiving · 99%",
    );
  });

  test("combines ProjectTaskView and local jobs without polluting ProjectTaskView or partial_succeeded", () => {
    const cloudRunning = ts("c-run", "node-c1", "running", 400);
    const cloudPartial = ts("c-partial", "node-c2", "partial_succeeded", 250, "request_timeout", {
      requested_count: 2,
      succeeded_count: 1,
      failed_count: 1,
    });
    const cloudDoneList = Array.from({ length: 10 }, (_unused, idx) =>
      ts(`c-done-${idx}`, `node-cd-${idx}`, "succeeded", 100 - idx),
    );
    const cloudView = deriveProjectTaskView([cloudRunning, cloudPartial, ...cloudDoneList], new Set());
    const localRunning = makeLocalMediaJob({
      id: "l-run",
      source_node_id: "node-local-src",
      status: "running",
      created_at: 500,
      updated_at: 500,
    });
    const localFailed = makeLocalMediaJob({
      id: "l-fail",
      status: "failed",
      error_code: "local_transcode_failed",
      created_at: 300,
      updated_at: 300,
      finished_at: 300,
    });
    const localDone = makeLocalMediaJob({
      id: "l-done",
      status: "succeeded",
      progress: 1,
      created_at: 260,
      updated_at: 260,
      finished_at: 260,
    });
    const localDismissed = makeLocalMediaJob({
      id: "l-dismissed",
      status: "cancelled",
      created_at: 280,
      updated_at: 280,
      finished_at: 280,
    });

    const unified = deriveUnifiedTaskListView(cloudView, [
      localRunning,
      localFailed,
      localDone,
      localDismissed,
    ], new Set(["l-dismissed"]));

    expect(cloudView.lockedNodeIDs.has("node-local-src")).toBe(false);
    expect(cloudView.activeTaskByNode.has("node-local-src")).toBe(false);
    expect(cloudView.latestTaskByNode.has("node-local-src")).toBe(false);
    expect(cloudView.nodeDisplayTaskByNode.has("node-local-src")).toBe(false);

    expect(unified.nonTerminalCount).toBe(2);
    expect(unified.unhandledFailedCount).toBe(1);
    expect(unified.pinnedItems.map((item) => item.key)).toEqual([
      "local_media:l-run",
      "generation:c-run",
      "local_media:l-fail",
    ]);
    expect(unified.recentCompletedItems).toHaveLength(10);
    expect(unified.recentCompletedItems.slice(0, 3).map((item) => item.key)).toEqual([
      "local_media:l-done",
      "generation:c-partial",
      "generation:c-done-0",
    ]);
    expect(unified.clearableCompletedKeys).toContain("generation:c-partial");
    expect(unified.clearableCompletedKeys).toContain("local_media:l-done");
    expect(unified.clearableCompletedKeys).not.toContain("local_media:l-fail");
    expect(unified.clearableCompletedKeys).not.toContain("local_media:l-dismissed");
    expect(unified.clearableCompletedKeys).toHaveLength(12);
  });
});
