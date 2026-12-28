import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  canRetryUnitAction,
  configurationTaskActionFeedback,
  deriveProjectTaskView,
  deriveTaskUnit,
  formatLocalMediaCompletedNotice,
  hasTaskLockedNode,
  localMediaOperationLabel,
  nodeKindTaskTitle,
  normalizedProgressPercent,
  taskBatchFailureSummary,
  taskFailureGuidance,
  taskNodeOverlayState,
  taskStatusLabel,
  taskTargetNode,
  type TaskActionFailure,
  type TaskUnit,
} from "@/lib/taskState";
import { formatErrorCode } from "@/lib/errorMessages";
import type { TaskSummary } from "@/mygo";
import { makeBatchTaskMembers, makeDerivedTask, makeTaskSummary } from "./helpers/factories";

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
    finished_at:
      status === "succeeded" || status === "failed" || status === "cancelled" || status === "abandoned"
        ? created_at + 1
        : 0,
    error_code,
    ...over,
  });

const unitIds = (list: TaskUnit[]) => list.map((entry) => entry.id);

describe("taskState flat units", () => {
  test("groups flat tasks into units, prioritizes reopened active batches, and excludes actionable failures from clearable completions", () => {
    const reopenedBatch = makeBatchTaskMembers("reopen", ["succeeded", "pending"], {
      node_id: "node-active",
      created_at: 1,
    });
    const newerFailed = ts("newer-failed", "node-active", "failed", 40, "remote_task_not_found");
    const failedLatest = ts("failed-latest", "node-failed", "failed", 30, "request_failed");
    const hiddenSucceeded = ts("hidden-done", "node-hidden", "succeeded", 50, undefined, {
      hidden_at: 60,
    });
    const partialMembers = makeBatchTaskMembers("partial", ["succeeded", "failed"], {
      node_id: "node-partial",
      created_at: 25,
      finished_at: 35,
    });
    const zeroSuccessMixed = makeBatchTaskMembers("zero-mix", ["failed", "cancelled"], {
      node_id: "node-zero-mix",
      created_at: 20,
      finished_at: 25,
    });
    const succCancelled = makeBatchTaskMembers("sc-mix", ["succeeded", "cancelled"], {
      node_id: "node-sc",
      created_at: 18,
      finished_at: 22,
    });
    const derivedFailed = ts("der-fail", "node-der", "failed", 5, "request_failed", {
      target_kind: "derived",
    });

    const view = deriveProjectTaskView({
      list_tasks: [
        ...reopenedBatch,
        failedLatest,
        ...partialMembers,
        ...zeroSuccessMixed,
        ...succCancelled,
        derivedFailed,
      ],
      node_latest_tasks: [newerFailed, failedLatest, hiddenSucceeded, ...partialMembers, ...zeroSuccessMixed, ...succCancelled],
    });

    expect([...view.lockedNodeIDs]).toEqual(["node-active"]);
    expect(view.activeUnitByNode.get("node-active")?.batch_id).toBe("reopen");
    expect(view.latestUnitByNode.get("node-active")?.id).toBe("newer-failed");
    expect(view.nodeDisplayUnitByNode.get("node-active")?.batch_id).toBe("reopen");
    expect(view.nodeDisplayUnitByNode.get("node-failed")?.id).toBe("failed-latest");
    expect(view.nodeDisplayUnitByNode.get("node-partial")?.status).toBe("partial_succeeded");
    expect(view.nodeDisplayUnitByNode.get("node-zero-mix")?.status).toBe("failed");
    expect(view.nodeDisplayUnitByNode.has("node-hidden")).toBe(false);
    expect(view.latestUnitByNode.get("node-hidden")?.id).toBe("hidden-done");
    expect(view.unhandledFailedCount).toBe(3); // failed-latest, zero-mix, der-fail
    expect(view.nonTerminalCount).toBe(1);
    expect(view.clearableCompletedUnitKeys).toEqual(["b:partial", "b:sc-mix"]);
    expect(view.unitsByKey.get("b:partial")?.allowed_actions).toEqual(["retry_failed"]);
    expect(view.unitsByKey.get("b:zero-mix")?.allowed_actions).toEqual(["retry_failed"]);
    expect(view.unitsByKey.get("b:sc-mix")?.allowed_actions).toEqual([]);
    expect(hasTaskLockedNode(["node-free", "node-active"], view.lockedNodeIDs)).toBe(true);
    expect(hasTaskLockedNode(["node-free"], view.lockedNodeIDs)).toBe(false);

    // Recent completed units are capped at 10 ordered by finished_at DESC.
    const twelve = Array.from({ length: 12 }, (_unused, idx) =>
      ts(`completed-${idx}`, `node-${idx}`, "succeeded", 100 - idx, undefined, {
        finished_at: 200 - idx,
      }),
    );
    const overflow = deriveProjectTaskView({
      list_tasks: [...twelve, ts("failed", "node-failed", "failed", 1)],
      node_latest_tasks: [...twelve, ts("failed", "node-failed", "failed", 1)],
    });
    expect(overflow.recentCompletedUnits).toHaveLength(10);
    expect(overflow.clearableCompletedUnitKeys).toHaveLength(12);
    expect(overflow.clearableCompletedUnitKeys[11]).toBe("t:completed-11");
  });

  test("projects batch progress counts, partial_succeeded summaries, and failure breakdowns", () => {
    const partial = deriveTaskUnit(
      makeBatchTaskMembers("b-part", ["succeeded", "succeeded", "succeeded", "failed"]),
    );
    expect(taskStatusLabel(partial)).toBe("3/4 成功");
    expect(taskBatchFailureSummary(partial)).toBe("1 个失败");
    expect(taskNodeOverlayState(partial)).toEqual({
      tone: "partial",
      badgeLabel: "3/4 成功",
      showProgress: false,
      progress: undefined,
    });

    const mixedActive = deriveTaskUnit(
      makeBatchTaskMembers("b-mix", ["succeeded", "failed", "cancelled", "uncertain"]),
    );
    expect(mixedActive.status).toBe("uncertain");
    expect(taskStatusLabel(mixedActive)).toBe("待确认 · 3/4");
    expect(taskBatchFailureSummary(mixedActive)).toBe("1 个失败，1 个取消，1 个待确认".replace("1 个取消", "1 个已取消"));
    expect(taskNodeOverlayState(mixedActive)).toEqual({
      tone: "uncertain",
      badgeLabel: "待确认 3/4",
      showProgress: false,
      progress: undefined,
    });

    const running = deriveTaskUnit(
      makeBatchTaskMembers("b-run", ["succeeded", "succeeded", "running", "running"], {
        progress: 0.5,
      }),
    );
    expect(taskStatusLabel(running)).toBe("生成中 · 2/4");
    expect(taskNodeOverlayState(running)).toMatchObject({ tone: "active", badgeLabel: "2/4" });

    const allFailed = deriveTaskUnit(makeBatchTaskMembers("b-fail", ["failed", "failed", "failed", "failed"]));
    expect(taskNodeOverlayState(allFailed)).toEqual({
      tone: "failed",
      badgeLabel: "失败 0/4",
      showProgress: false,
      progress: undefined,
    });

    setLocaleForTest("en");
    expect(taskStatusLabel(partial)).toBe("3/4 succeeded");
    expect(taskBatchFailureSummary(mixedActive)).toBe("1 failed, 1 canceled, 1 unconfirmed");
    expect(taskNodeOverlayState(allFailed)).toMatchObject({ badgeLabel: "Failed 0/4" });
  });

  test("maps overlays, failure guidance (suppressing local), and retry eligibility", () => {
    const standalone = deriveTaskUnit([ts("t1", "node", "failed", 1, "auth_failed")]);
    expect(taskFailureGuidance(standalone)).toEqual({
      kind: "credential",
      message: "检查供应商的 API Key 与连接信息后重新提交",
      actions: ["providers", "edit-config"],
    });
    const localFailed = deriveTaskUnit([
      ts("l1", "node", "failed", 1, "local_transcode_failed", { driver_kind: "local" }),
    ]);
    expect(taskFailureGuidance(localFailed)).toBeNull();

    const terminal = ts("terminal", "node-1", "cancelled", 1, undefined, { allowed_actions: [] });
    const view = deriveProjectTaskView({
      list_tasks: [terminal, ts("other", "node-2", "running")],
      node_latest_tasks: [terminal, ts("other", "node-2", "running")],
    });
    const failure: TaskActionFailure = { action: "refresh", message: "远端状态暂不可用" };
    const fb = configurationTaskActionFeedback("node-1", view, {}, { "t:terminal": failure });
    expect(fb.unit?.id).toBe("terminal");
    expect(fb.error).toEqual(failure);
    expect(canRetryUnitAction(fb.unit, failure)).toBe(false);

    const retryErr: TaskActionFailure = { action: "cancel", message: "动作失败" };
    const queued = deriveTaskUnit([
      ts("queued", "node", "queued", 1, undefined, {
        cancel_capability: "queued_only",
        allowed_actions: ["cancel", "refresh", "abandon"],
        remote_task_id: "remote-1",
      }),
    ]);
    expect(canRetryUnitAction(queued, retryErr)).toBe(true);
    expect(canRetryUnitAction(undefined, retryErr)).toBe(false);

    // Active reopened historical batch takes precedence in configurationTaskActionFeedback.
    const reopenedHist = ts("hist-a", "node-shared", "pending", 1);
    const newerDone = ts("newer-b", "node-shared", "succeeded", 10);
    const histFailure: TaskActionFailure = { action: "withdraw", message: "撤回失败" };
    const sharedView = deriveProjectTaskView({
      list_tasks: [reopenedHist],
      node_latest_tasks: [newerDone],
    });
    expect(
      configurationTaskActionFeedback(
        "node-shared",
        sharedView,
        { "t:hist-a": "withdraw" },
        { "t:hist-a": histFailure },
      ).unit?.id,
    ).toBe("hist-a");
    expect(unitIds(sharedView.pinnedUnits)).toEqual(["hist-a"]);
  });

  test("renders action labels and guidance in en and zh-Hans", () => {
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
    expect(nodeKindTaskTitle("video")).toBe("Video Node");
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
    expect(nodeKindTaskTitle("video")).toBe("视频节点");
  });
});

describe("derived tasks in ProjectTaskView", () => {
  test("keeps derived tasks out of node locks, avoids collapsing empty node_id failures, and resolves target nodes", () => {
    const cloudRunning = ts("c-run", "node-c1", "running", 400);
    const derivedRunning = makeDerivedTask({
      id: "d-run",
      source_node_id: "node-local-src",
      status: "running",
      created_at: 500,
    });
    const derivedFail1 = makeDerivedTask({
      id: "d-fail-1",
      source_node_id: "node-local-src",
      status: "failed",
      error_code: "local_transcode_failed",
      allowed_actions: ["retry"],
      created_at: 300,
      finished_at: 300,
    });
    const derivedFail2 = makeDerivedTask({
      id: "d-fail-2",
      source_node_id: "node-local-src",
      status: "failed",
      error_code: "ffmpeg_not_found",
      allowed_actions: ["retry"],
      created_at: 290,
      finished_at: 290,
    });
    const derivedDone = makeDerivedTask({
      id: "d-done",
      source_node_id: "node-local-src",
      output_node_id: "node-out",
      status: "succeeded",
      progress: 1,
      allowed_actions: [],
      created_at: 200,
      finished_at: 600,
    });
    const view = deriveProjectTaskView({
      list_tasks: [cloudRunning, derivedRunning, derivedFail1, derivedFail2, derivedDone],
      node_latest_tasks: [cloudRunning],
    });
    expect(view.lockedNodeIDs.has("node-c1")).toBe(true);
    expect(view.lockedNodeIDs.has("node-local-src")).toBe(false);
    expect(view.nonTerminalCount).toBe(2);
    expect(view.unhandledFailedCount).toBe(2);
    expect(unitIds(view.pinnedUnits)).toEqual(["d-run", "c-run", "d-fail-1", "d-fail-2"]);
    expect(unitIds(view.recentCompletedUnits)).toEqual(["d-done"]);
    expect(taskTargetNode(derivedFail1)).toEqual({ nodeID: "node-local-src", isOutput: false });
    expect(taskTargetNode(derivedDone)).toEqual({ nodeID: "node-out", isOutput: true });
    expect(localMediaOperationLabel("video_trim")).toBe("截取视频片段");
    expect(normalizedProgressPercent(0.424)).toBe(42);
    expect(formatLocalMediaCompletedNotice("video_trim", "镜头 1")).toBe("截取视频片段完成：镜头 1");
    expect(formatErrorCode("ffmpeg_not_found")).toBe("未找到 FFmpeg，请安装 FFmpeg 后重试");
  });
});
