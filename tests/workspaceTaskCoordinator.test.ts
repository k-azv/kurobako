import { describe, expect, test } from "bun:test";
import type { TaskSummary } from "@/mygo";
import type { TaskAction } from "@/lib/taskState";
import {
  WorkspaceTaskCoordinator,
  type WorkspaceTaskSnapshot,
} from "@/features/workspace/workspaceTaskCoordinator";

type ListHandler = (projectID: string) => Promise<TaskSummary[]>;
type ActionHandler = (action: TaskAction, taskID: string) => Promise<TaskSummary>;

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("等待条件超时");
    await sleep(5);
  }
}

function defer<Value>(): PromiseWithResolvers<Value> {
  return Promise.withResolvers<Value>();
}

function taskSummary(
  taskID: string,
  nodeID: string,
  status: TaskSummary["status"],
  createdAt: number,
): TaskSummary {
  return {
    id: taskID,
    project_id: "project",
    node_id: nodeID,
    node_kind: "image",
    provider_id: "provider",
    model_id: "model",
    status,
    remote_task_id: "remote",
    supports_cancel: true,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: createdAt,
    updated_at: createdAt,
    finished_at: 0,
  };
}

function createHarness() {
  const listCalls: string[] = [];
  const actionCalls: Array<{ action: TaskAction; taskID: string }> = [];
  let listHandler: ListHandler = async () => [];
  let actionHandler: ActionHandler = async () => {
    throw new Error("未配置任务动作");
  };
  const coordinator = new WorkspaceTaskCoordinator({
    projectID: "project",
    listTasks: async (projectID) => {
      listCalls.push(projectID);
      return listHandler(projectID);
    },
    executeTaskAction: async (action, taskID) => {
      actionCalls.push({ action, taskID });
      return actionHandler(action, taskID);
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : "未知错误"),
  });
  const snapshots: WorkspaceTaskSnapshot[] = [];
  coordinator.subscribe(() => {
    snapshots.push(coordinator.getSnapshot());
  });
  return {
    coordinator,
    listCalls,
    actionCalls,
    snapshots,
    set listHandler(next: ListHandler) {
      listHandler = next;
    },
    set actionHandler(next: ActionHandler) {
      actionHandler = next;
    },
  };
}

describe("WorkspaceTaskCoordinator loading", () => {
  test("loads on mount and refreshes for task, node, and project notifications", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-1", "node-1", "queued", 100),
    ];

    await harness.coordinator.loadTasks();
    expect(harness.listCalls).toEqual(["project"]);
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-1")?.id,
    ).toBe("task-1");

    for (const resource of ["asset", "library", "provider", "canvas-layout"]) {
      harness.coordinator.handleResourceChange({ resource, kind: "updated" });
      expect(harness.listCalls).toHaveLength(1);
    }

    harness.coordinator.handleResourceChange({ resource: "project", kind: "viewport-updated" });
    expect(harness.listCalls).toHaveLength(1);

    for (const [index, resource] of ["task", "node", "project"].entries()) {
      const snapshotCount = harness.snapshots.length;
      harness.listHandler = async () => [
        taskSummary("task-1", "node-1", "running", 100 + index + 1),
      ];
      harness.coordinator.handleResourceChange({ resource, kind: "updated" });
      expect(harness.listCalls).toHaveLength(index + 2);
      await waitUntil(() => harness.snapshots.length > snapshotCount);
    }
    expect(harness.listCalls).toEqual(["project", "project", "project", "project"]);

    const beforeUnchanged = harness.coordinator.getSnapshot();
    const snapshotsBeforeUnchanged = harness.snapshots.length;
    await harness.coordinator.loadTasks();
    expect(harness.coordinator.getSnapshot()).toBe(beforeUnchanged);
    expect(harness.snapshots.length).toBe(snapshotsBeforeUnchanged);
  });

  test("discards late list responses and reads still pending at dispose", async () => {
    const harness = createHarness();
    const firstResponse = defer<TaskSummary[]>();
    const secondResponse = defer<TaskSummary[]>();
    const disposedResponse = defer<TaskSummary[]>();
    const responses = [firstResponse, secondResponse, disposedResponse];
    let responseIndex = 0;
    harness.listHandler = async () => responses[responseIndex++]!.promise;

    const firstLoad = harness.coordinator.loadTasks();
    const secondLoad = harness.coordinator.loadTasks();
    secondResponse.resolve([taskSummary("task-second", "node-second", "running", 200)]);
    await secondLoad;
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-second")?.id,
    ).toBe("task-second");

    firstResponse.resolve([taskSummary("task-first", "node-first", "running", 100)]);
    await firstLoad;
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.has("node-first"),
    ).toBe(false);

    const disposedLoad = harness.coordinator.loadTasks();
    harness.coordinator.dispose();
    disposedResponse.resolve([taskSummary("task-disposed", "node-disposed", "running", 300)]);
    await disposedLoad;
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.has("node-disposed"),
    ).toBe(false);
  });
});

describe("WorkspaceTaskCoordinator errors", () => {
  test("keeps list errors separate and clears them only after a later successful load", async () => {
    const harness = createHarness();
    let calls = 0;
    harness.listHandler = async () => {
      calls += 1;
      if (calls === 1) throw new Error("列表读取失败");
      return [taskSummary("task-1", "node-1", "running", 100)];
    };

    await harness.coordinator.loadTasks();
    expect(harness.coordinator.getSnapshot().taskListError).toBe("列表读取失败");
    expect(harness.coordinator.getSnapshot().taskActionErrors).toEqual({});

    await harness.coordinator.loadTasks();
    expect(harness.coordinator.getSnapshot().taskListError).toBe("");
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-1")?.id,
    ).toBe("task-1");
  });

  test("keeps an action failure after a successful reload and opening the task list", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-1", "node-1", "queued", 100),
    ];
    await harness.coordinator.loadTasks();
    harness.actionHandler = async () => {
      throw new Error("动作失败");
    };

    await harness.coordinator.runTaskAction("cancel", "task-1");
    await waitUntil(() => harness.listCalls.length === 2);

    expect(harness.listCalls).toHaveLength(2);
    expect(harness.coordinator.getSnapshot().taskActionErrors["task-1"]).toEqual({
      action: "cancel",
      message: "动作失败",
    });
    expect(harness.coordinator.getSnapshot().pendingTaskActions).toEqual({});

    harness.coordinator.refreshOnOpen();
    expect(harness.coordinator.getSnapshot().taskActionErrors["task-1"]?.message).toBe(
      "动作失败",
    );
    await waitUntil(() => harness.listCalls.length === 3);
    expect(harness.coordinator.getSnapshot().taskActionErrors["task-1"]?.message).toBe(
      "动作失败",
    );
  });

  test("keeps action failures per task and rechecks an action before retrying it", async () => {
    const harness = createHarness();
    const latest = [
      taskSummary("task-1", "node-1", "queued", 200),
      taskSummary("task-2", "node-2", "queued", 100),
    ];
    harness.listHandler = async () => latest;
    harness.actionHandler = async (_action, taskID) => {
      throw new Error(taskID === "task-1" ? "取消任务一失败" : "取消任务二失败");
    };
    await harness.coordinator.loadTasks();

    await harness.coordinator.runTaskAction("cancel", "task-1");
    await waitUntil(() => harness.listCalls.length === 2);
    await harness.coordinator.runTaskAction("cancel", "task-2");
    await waitUntil(() => harness.listCalls.length === 3);
    expect(harness.coordinator.getSnapshot().taskActionErrors).toEqual({
      "task-1": { action: "cancel", message: "取消任务一失败" },
      "task-2": { action: "cancel", message: "取消任务二失败" },
    });

    latest[0] = taskSummary("task-1", "node-1", "succeeded", 200);
    await harness.coordinator.loadTasks();
    expect(harness.coordinator.getSnapshot().taskActionErrors).toEqual({
      "task-1": { action: "cancel", message: "取消任务一失败" },
      "task-2": { action: "cancel", message: "取消任务二失败" },
    });

    await harness.coordinator.runTaskAction("cancel", "task-1");
    expect(harness.actionCalls).toEqual([
      { action: "cancel", taskID: "task-1" },
      { action: "cancel", taskID: "task-2" },
    ]);
    expect(harness.coordinator.getSnapshot().taskActionErrors["task-1"]).toEqual({
      action: "cancel",
      message: "任务状态已更新，暂时无法取消",
    });

    harness.coordinator.clearTaskActionError("task-1");
    expect(harness.coordinator.getSnapshot().taskActionErrors).toEqual({
      "task-2": { action: "cancel", message: "取消任务二失败" },
    });
  });

  test("clears a task action error only after that action succeeds", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-1", "node-1", "queued", 100),
    ];
    await harness.coordinator.loadTasks();
    harness.actionHandler = async () => {
      throw new Error("动作失败");
    };
    await harness.coordinator.runTaskAction("cancel", "task-1");
    expect(harness.coordinator.getSnapshot().taskActionErrors["task-1"]?.message).toBe(
      "动作失败",
    );

    harness.actionHandler = async () =>
      taskSummary("task-1", "node-1", "cancelled", 100);
    await harness.coordinator.runTaskAction("cancel", "task-1");
    expect(harness.coordinator.getSnapshot().taskActionErrors).toEqual({});
  });
});

describe("WorkspaceTaskCoordinator actions", () => {
  test("deduplicates actions for one task and reloads after success", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-1", "node-1", "queued", 100),
    ];
    await harness.coordinator.loadTasks();

    const actionResult = defer<TaskSummary>();
    harness.actionHandler = async () => actionResult.promise;
    const firstAction = harness.coordinator.runTaskAction("cancel", "task-1");
    await waitUntil(
      () => harness.coordinator.getSnapshot().pendingTaskActions["task-1"] === "cancel",
    );
    await harness.coordinator.runTaskAction("withdraw", "task-1");
    expect(harness.actionCalls).toEqual([{ action: "cancel", taskID: "task-1" }]);

    const finalReload = defer<TaskSummary[]>();
    harness.listHandler = async () => finalReload.promise;
    actionResult.resolve(taskSummary("task-1", "node-1", "succeeded", 100));
    await firstAction;

    expect(harness.coordinator.getSnapshot().pendingTaskActions).toEqual({});
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-1")?.status,
    ).toBe("succeeded");
    expect(harness.listCalls).toHaveLength(2);

    const beforeReload = harness.coordinator.getSnapshot();
    finalReload.resolve([taskSummary("task-1", "node-1", "succeeded", 100)]);
    await sleep(20);
    expect(harness.coordinator.getSnapshot()).toBe(beforeReload);
  });

  test("runs different task IDs concurrently, updates in place, prepends, and reloads", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-1", "node-1", "queued", 100),
    ];
    await harness.coordinator.loadTasks();

    const firstResult = defer<TaskSummary>();
    const secondResult = defer<TaskSummary>();
    const finalReload = defer<TaskSummary[]>();
    harness.actionHandler = async (_action, taskID) =>
      taskID === "task-1" ? firstResult.promise : secondResult.promise;
    harness.listHandler = async () => finalReload.promise;

    const firstAction = harness.coordinator.runTaskAction("cancel", "task-1");
    const secondAction = harness.coordinator.runTaskAction("withdraw", "task-2");
    await waitUntil(() => Object.keys(harness.coordinator.getSnapshot().pendingTaskActions).length === 2);
    expect(harness.actionCalls).toEqual([
      { action: "cancel", taskID: "task-1" },
      { action: "withdraw", taskID: "task-2" },
    ]);

    firstResult.resolve(taskSummary("task-1", "node-1", "succeeded", 100));
    await firstAction;
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-1")?.status,
    ).toBe("succeeded");
    expect(harness.coordinator.getSnapshot().pendingTaskActions).toEqual({
      "task-2": "withdraw",
    });

    secondResult.resolve(taskSummary("task-2", "node-2", "cancelled", 200));
    await secondAction;
    expect(
      harness.coordinator.getSnapshot().taskView.latestTaskByNode.get("node-2")?.status,
    ).toBe("cancelled");
    expect(harness.coordinator.getSnapshot().pendingTaskActions).toEqual({});
    expect(harness.listCalls).toHaveLength(3);

    const beforeReload = harness.coordinator.getSnapshot();
    finalReload.resolve([
      taskSummary("task-1", "node-1", "succeeded", 100),
      taskSummary("task-2", "node-2", "cancelled", 200),
    ]);
    await sleep(20);
    expect(harness.coordinator.getSnapshot()).toBe(beforeReload);
  });
});

describe("WorkspaceTaskCoordinator dismissal snapshots", () => {
  test("dismisses and clears finished tasks while keeping snapshot references stable", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-running", "node-running", "running", 400),
      taskSummary("task-succeeded", "node-succeeded", "succeeded", 300),
      taskSummary("task-failed", "node-failed", "failed", 200),
      taskSummary("task-cancelled", "node-cancelled", "cancelled", 100),
    ];
    await harness.coordinator.loadTasks();

    const initial = harness.coordinator.getSnapshot();
    expect(harness.coordinator.getSnapshot()).toBe(initial);
    expect(initial.taskView.unhandledFailedCount).toBe(1);
    expect(initial.taskView.recentCompletedTasks.map((task) => task.id)).toEqual([
      "task-succeeded",
      "task-cancelled",
    ]);

    harness.coordinator.dismissTask("task-succeeded");
    const dismissed = harness.coordinator.getSnapshot();
    expect(dismissed).not.toBe(initial);
    expect(dismissed.taskView.recentCompletedTasks.map((task) => task.id)).toEqual([
      "task-cancelled",
    ]);
    harness.coordinator.dismissTask("task-succeeded");
    expect(harness.coordinator.getSnapshot()).toBe(dismissed);

    harness.coordinator.clearFinishedTasks();
    const cleared = harness.coordinator.getSnapshot();
    expect(cleared).not.toBe(dismissed);
    expect(cleared.taskView.unhandledFailedCount).toBe(1);
    expect(cleared.taskView.clearableCompletedIDs).toEqual([]);
    expect(cleared.taskView.recentCompletedTasks).toEqual([]);
    expect(cleared.taskView.pinnedTasks.map((task) => task.id)).toEqual([
      "task-running",
      "task-failed",
    ]);
    harness.coordinator.clearFinishedTasks();
    expect(harness.coordinator.getSnapshot()).toBe(cleared);

    harness.coordinator.dismissTask("task-failed");
    const failureDismissed = harness.coordinator.getSnapshot();
    expect(failureDismissed.taskView.unhandledFailedCount).toBe(0);
    expect(failureDismissed.taskView.pinnedTasks.map((task) => task.id)).toEqual([
      "task-running",
    ]);
  });

  test("keeps batch clear a no-op while only failed tasks remain", async () => {
    const harness = createHarness();
    harness.listHandler = async () => [
      taskSummary("task-failed", "node-failed", "failed", 100),
    ];
    await harness.coordinator.loadTasks();

    const initial = harness.coordinator.getSnapshot();
    expect(initial.taskView.clearableCompletedIDs).toEqual([]);
    expect(initial.taskView.unhandledFailedCount).toBe(1);

    harness.coordinator.clearFinishedTasks();
    expect(harness.coordinator.getSnapshot()).toBe(initial);
    expect(harness.coordinator.getSnapshot().taskView.pinnedTasks.map((task) => task.id)).toEqual([
      "task-failed",
    ]);

    harness.coordinator.dismissTask("task-failed");
    expect(harness.coordinator.getSnapshot().taskView.unhandledFailedCount).toBe(0);
  });
});
