import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  canRetryTaskAction,
  configurationTaskActionFeedback,
  deriveProjectTaskView,
  hasTaskLockedNode,
  nodeKindTaskTitle,
  taskFailureGuidance,
  taskNodeOverlayState,
  taskStatusLabel,
  type TaskActionFailure,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";
import { makeTaskSummary } from "./helpers/factories";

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
        ts("cancelled", "node-cancelled", "cancelled", 20),
        ts("abandoned", "node-abandoned", "abandoned", 10),
        ts("dismissed", "node-dismissed", "succeeded", 5),
      ],
      new Set(["dismissed"]),
    );
    const doneIDs = ["succeeded-superseded", "succeeded", "cancelled", "abandoned"];
    expect(clearing.unhandledFailedCount).toBe(1);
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
      ["cancelled", 0, null],
      [null, 0, null],
    ] as const) {
      const nodeTask = status ? ts("t1", "node", status, 1, undefined, { progress }) : null;
      expect(taskNodeOverlayState(nodeTask)).toEqual(
        expected as ReturnType<typeof taskNodeOverlayState>,
      );
    }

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
  });

  test("renders labels, actions, statuses, and guidance in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(TASK_ACTION_LABELS).toMatchObject({
      withdraw: "Withdraw",
      cancel: "Cancel",
      stop: "Stop",
      refresh: "Recheck",
      abandon: "Abandon",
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
