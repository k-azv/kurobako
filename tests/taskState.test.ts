import { describe, expect, test } from "bun:test";
import type { TaskSummary } from "../src/mygo";
import {
  deriveProjectTaskView,
  hasTaskLockedNode,
  taskAllowedActions,
  taskFailureMessage,
  taskNodeOverlayState,
  translateSubmitError,
} from "../src/taskState";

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

  test("uses the safe backend failure message and a retry fallback", () => {
    expect(
      taskFailureMessage(
        task("failed", "node", "failed", {
          error_message: "远端任务已过期",
        }),
      ),
    ).toBe("远端任务已过期");
    expect(
      taskFailureMessage(task("failed", "node", "failed")),
    ).toBe("生成任务失败，请重试");
    expect(
      taskFailureMessage(task("running", "node", "running")),
    ).toBe("");
  });

  test("translates submit failures into actionable Chinese messages", () => {
    expect(
      translateSubmitError(
        new Error("generation: node has non-terminal tasks: node-1"),
      ),
    ).toBe("节点已有未结束的生成任务");
    expect(
      translateSubmitError(
        new Error("generation: execution driver unavailable: provider/model"),
      ),
    ).toBe("所选模型的执行服务不可用");
    expect(
      translateSubmitError(new Error("node: 请选择本项目媒体素材")),
    ).toBe("请选择本项目媒体素材");
    expect(translateSubmitError(new Error("opaque internal failure"))).toBe(
      "生成任务提交失败，请重试",
    );
  });
});
