import { describe, expect, test } from "bun:test";
import type { TaskSummary } from "@/mygo";
import {
  canRetryTaskAction,
  configurationTaskActionFeedback,
  deriveProjectTaskView,
  hasTaskLockedNode,
  taskAllowedActions,
  taskFailureGuidance,
  taskNodeOverlayState,
} from "@/lib/taskState";

function task(
  id: string,
  nodeID: string,
  status: TaskSummary["status"],
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id,
    project_id: "project-1",
    node_id: nodeID,
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "model-1",
    status,
    remote_task_id: "",
    supports_cancel: false,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
    finished_at: 0,
    ...overrides,
  };
}

describe("taskState node task projection", () => {
  test("keeps dismissed latest failures on nodes while excluding them from handled task summaries", () => {
    const view = deriveProjectTaskView(
      [
        task("running", "node-active", "running", {
          created_at: 1,
          progress: 0.45,
        }),
        task("newer-failed", "node-active", "failed", {
          created_at: 4,
          error_message: "远端任务不存在",
        }),
        task("failed", "node-failed", "failed", {
          created_at: 3,
          error_message: "生成失败",
        }),
        task("succeeded", "node-done", "succeeded", {
          created_at: 2,
        }),
        task("dismissed", "node-dismissed", "failed", {
          created_at: 2,
        }),
      ],
      new Set(["dismissed"]),
    );

    expect([...view.lockedNodeIDs]).toEqual(["node-active"]);
    expect(view.activeTaskByNode.get("node-active")?.id).toBe("running");
    expect(view.latestTaskByNode.get("node-active")?.id).toBe("newer-failed");
    expect(view.nodeDisplayTaskByNode.get("node-active")?.id).toBe("running");
    expect(view.nodeDisplayTaskByNode.get("node-failed")?.id).toBe("failed");
    expect(view.nodeDisplayTaskByNode.has("node-done")).toBe(false);
    expect(view.nodeDisplayTaskByNode.get("node-dismissed")?.id).toBe(
      "dismissed",
    );
    expect(view.unhandledFailedCount).toBe(1);
    expect(view.pinnedTasks.map((task) => task.id)).not.toContain("dismissed");
    expect(view.nonTerminalCount).toBe(1);
  });

  test("detects a locked node in a batch before deleting any canvas state", () => {
    const locked = new Set(["node-locked"]);

    expect(hasTaskLockedNode(["node-free", "node-locked"], locked)).toBe(true);
    expect(hasTaskLockedNode(["node-free"], locked)).toBe(false);
    expect(hasTaskLockedNode([], locked)).toBe(false);
  });
});

describe("taskState task list clearing", () => {
  test("derives batch-clear candidates from undismissed completed tasks only", () => {
    const view = deriveProjectTaskView(
      [
        task("running", "node-active", "running", { created_at: 60 }),
        task("failed-latest", "node-failed", "failed", { created_at: 55 }),
        task("succeeded-superseded", "node-superseded", "succeeded", {
          created_at: 50,
        }),
        task("failed-superseded", "node-superseded", "failed", {
          created_at: 40,
        }),
        task("succeeded", "node-done", "succeeded", { created_at: 30 }),
        task("cancelled", "node-cancelled", "cancelled", { created_at: 20 }),
        task("abandoned", "node-abandoned", "abandoned", { created_at: 10 }),
        task("dismissed", "node-dismissed", "succeeded", { created_at: 5 }),
      ],
      new Set(["dismissed"]),
    );

    expect(view.unhandledFailedCount).toBe(1);
    expect(view.clearableCompletedIDs).toEqual([
      "succeeded-superseded",
      "succeeded",
      "cancelled",
      "abandoned",
    ]);
    expect(view.recentCompletedTasks.map((task) => task.id)).toEqual(
      view.clearableCompletedIDs,
    );
    expect(view.pinnedTasks.map((task) => task.id)).toEqual([
      "running",
      "failed-latest",
    ]);
  });

  test("keeps clearable records beyond the ten visible recent completions", () => {
    const completed = Array.from({ length: 12 }, (unusedValue, index) =>
      task(`completed-${index}`, `node-${index}`, "succeeded", {
        created_at: 100 - index,
      }),
    );
    const view = deriveProjectTaskView(
      [...completed, task("failed", "node-failed", "failed", { created_at: 1 })],
      new Set(),
    );

    expect(view.recentCompletedTasks).toHaveLength(10);
    expect(view.clearableCompletedIDs).toHaveLength(12);
    expect(view.clearableCompletedIDs[11]).toBe("completed-11");
    expect(view.unhandledFailedCount).toBe(1);
  });
});

describe("taskState node overlays", () => {
  test("maps running progress into a determinate active overlay", () => {
    expect(
      taskNodeOverlayState(
        task("task", "node", "running", { progress: 0.456 }),
      ),
    ).toEqual({
      tone: "active",
      badgeLabel: "46%",
      showProgress: true,
      progress: 46,
    });
  });

  test("keeps queued jobs indeterminate and marks uncertain and failed states", () => {
    expect(
      taskNodeOverlayState(task("queued", "node", "queued")),
    ).toEqual({
      tone: "active",
      badgeLabel: "排队中",
      showProgress: true,
      progress: undefined,
    });
    expect(
      taskNodeOverlayState(task("uncertain", "node", "uncertain")),
    ).toEqual({
      tone: "uncertain",
      badgeLabel: "待确认",
      showProgress: false,
      progress: undefined,
    });
    expect(
      taskNodeOverlayState(task("failed", "node", "failed")),
    ).toEqual({
      tone: "failed",
      badgeLabel: "失败",
      showProgress: false,
      progress: undefined,
    });
  });

  test("does not persist an overlay for terminal success or cancellation", () => {
    expect(
      taskNodeOverlayState(task("succeeded", "node", "succeeded")),
    ).toBeNull();
    expect(
      taskNodeOverlayState(task("cancelled", "node", "cancelled")),
    ).toBeNull();
    expect(taskNodeOverlayState(null)).toBeNull();
  });
});

describe("taskState action and failure presentation", () => {
  test("keeps a terminal task action error attached to its own latest task", () => {
    const terminal = task("terminal", "node-1", "cancelled");
    const other = task("other", "node-2", "running");
    const view = deriveProjectTaskView([terminal, other], new Set());
    const failure = { action: "refresh" as const, message: "远端状态暂不可用" };

    expect(
      configurationTaskActionFeedback(
        "node-1",
        view,
        {},
        { terminal: failure },
      ),
    ).toEqual({ task: terminal, pendingAction: undefined, error: failure });
    expect(
      configurationTaskActionFeedback(
        "node-2",
        view,
        {},
        { terminal: failure },
      ).error,
    ).toBeUndefined();
    expect(
      canRetryTaskAction(terminal, failure),
    ).toBe(false);
  });

  test("offers only the actions valid for each task phase", () => {
    expect(taskAllowedActions(task("local", "node", "local_queued"))).toEqual([
      "withdraw",
    ]);
    expect(
      taskAllowedActions(
        task("queued-cancel", "node", "queued", {
          supports_cancel: true,
          remote_task_id: "remote-1",
        }),
      ),
    ).toEqual(["cancel"]);
    expect(
      taskAllowedActions(
        task("uncertain-new", "node", "uncertain"),
      ),
    ).toEqual(["abandon"]);
    expect(
      taskAllowedActions(
        task("uncertain-tracked", "node", "uncertain", {
          remote_task_id: "remote-1",
        }),
      ),
    ).toEqual(["refresh", "abandon"]);
  });

  test("classifies safe generation failures into actionable recovery guidance", () => {
    expect(
      taskFailureGuidance(
        task("input", "node", "failed", {
          error_message: "参考图数量超出上限",
        }),
      ),
    ).toEqual({
      kind: "input",
      message: "检查提示词、输入模式与参考素材配额后重新提交",
      actions: ["edit-draft"],
    });
    expect(
      taskFailureGuidance(
        task("credential", "node", "failed", {
          error_message: "服务商 API Key 无效",
        }),
      ),
    ).toEqual({
      kind: "credential",
      message: "检查服务商的 API Key 与连接信息后重新提交",
      actions: ["providers", "edit-draft"],
    });
    expect(
      taskFailureGuidance(
        task("connection", "node", "failed", {
          error_message: "连接服务商超时",
        }),
      ),
    ).toEqual({
      kind: "connection",
      message: "检查服务商连接或稍后重新提交",
      actions: ["edit-draft"],
    });
    expect(
      taskFailureGuidance(
        task("unknown", "node", "failed", {
          error_message: "生成未完成",
        }),
      ),
    ).toEqual({
      kind: "unknown",
      message: "检查当前草稿后重新提交",
      actions: ["edit-draft"],
    });
    expect(taskFailureGuidance(task("running", "node", "running"))).toBeNull();
  });

  test("retries an action only while the latest task phase still allows it", () => {
    const failure = { action: "cancel" as const, message: "动作失败" };
    expect(
      canRetryTaskAction(
        task("queued", "node", "queued", {
          supports_cancel: true,
          remote_task_id: "remote-1",
        }),
        failure,
      ),
    ).toBe(true);
    expect(
      canRetryTaskAction(task("done", "node", "succeeded"), failure),
    ).toBe(false);
    expect(canRetryTaskAction(undefined, failure)).toBe(false);
  });
});
