import { describe, expect, test } from "bun:test";
import {
  canRetryTaskAction,
  configurationTaskActionFeedback,
  deriveProjectTaskView,
  hasTaskLockedNode,
  taskAllowedActions,
  taskFailureGuidance,
  taskNodeOverlayState,
  type TaskActionFailure,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";
import { makeTaskSummary } from "./helpers/factories";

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

    for (const [status, over, expected] of [
      ["local_queued", {}, ["withdraw"]],
      ["queued", { supports_cancel: true, remote_task_id: "remote-1" }, ["cancel"]],
      ["uncertain", {}, ["abandon"]],
      ["uncertain", { remote_task_id: "remote-1" }, ["refresh", "abandon"]],
    ] as const)
      expect(taskAllowedActions(ts("t1", "node", status, 1, undefined, over))).toEqual([
        ...expected,
      ]);

    const checkGuide = (code: string, kind: string, message: string, actions: string[]) =>
      expect(taskFailureGuidance(ts("failed", "node", "failed", 1, code))).toEqual({
        kind,
        message,
        actions,
      } as ReturnType<typeof taskFailureGuidance>);
    checkGuide("model_max_reference_images", "input", "检查提示词、输入模式与参考素材配额后重新提交", [
      "edit-config",
    ]);
    checkGuide("auth_failed", "credential", "检查服务商的 API Key 与连接信息后重新提交", [
      "providers",
      "edit-config",
    ]);
    checkGuide("request_timeout", "connection", "检查服务商连接或稍后重新提交", ["edit-config"]);
    checkGuide("unknown", "unknown", "检查当前配置后重新提交", ["edit-config"]);
    expect(taskFailureGuidance(ts("running", "node", "running"))).toBeNull();

    const retryErr: TaskActionFailure = { action: "cancel", message: "动作失败" };
    const queued = ts("queued", "node", "queued", 1, undefined, {
      supports_cancel: true,
      remote_task_id: "remote-1",
    });
    expect(canRetryTaskAction(queued, retryErr)).toBe(true);
    expect(canRetryTaskAction(ts("done", "node", "succeeded"), retryErr)).toBe(false);
    expect(canRetryTaskAction(undefined, retryErr)).toBe(false);
  });
});
