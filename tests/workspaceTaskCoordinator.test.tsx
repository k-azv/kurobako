import { act } from "react";
import { describe, expect, test } from "bun:test";
import type { CanvasNode, Project, TaskSummary, Viewport } from "@/mygo";
import type { TaskAction } from "@/lib/taskState";
import {
  WorkspaceTaskCoordinator,
  type WorkspaceTaskSnapshot,
} from "@/features/workspace/workspaceTaskCoordinator";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeDraft, makeProject, makeTaskSummary } from "./helpers/factories";

type ListHandler = (projectID: string) => Promise<TaskSummary[]>;
type ActionHandler = (action: TaskAction, taskID: string) => Promise<TaskSummary>;
const defer = <Value,>() => Promise.withResolvers<Value>();
const tk = (id: string, status: TaskSummary["status"], createdAt = 1) =>
  makeTaskSummary({
    id,
    node_id: id.replace("task-", "node-"),
    status,
    remote_task_id: "remote",
    supports_cancel: true,
    created_at: createdAt,
    updated_at: createdAt,
  });
const actErr = (action: TaskAction, message: string) => ({ action, message });
const ids = (list: TaskSummary[]) => list.map((entry) => entry.id);

function taskHarness() {
  const listCalls: string[] = [];
  const actionCalls: Array<{ action: TaskAction; taskID: string }> = [];
  let listHandler: ListHandler = async () => [];
  let actionHandler: ActionHandler = async () => {
    throw new Error("未配置任务动作");
  };
  const co = new WorkspaceTaskCoordinator({
    projectID: "project",
    listTasks: async (id) => (listCalls.push(id), listHandler(id)),
    executeTaskAction: async (action, id) => (
      actionCalls.push({ action, taskID: id }),
      actionHandler(action, id)
    ),
    formatError: (cause) => (cause instanceof Error ? cause.message : "未知错误"),
  });
  const snapshots: WorkspaceTaskSnapshot[] = [];
  co.subscribe(() => snapshots.push(co.getSnapshot()));
  return {
    co,
    listCalls,
    actionCalls,
    snapshots,
    snap: () => co.getSnapshot(),
    errs: () => co.getSnapshot().taskActionErrors,
    latestID: (nodeID: string) => co.getSnapshot().taskView.latestTaskByNode.get(nodeID)?.id,
    waitList: (count: number) => waitFor(() => listCalls.length === count, { intervalMs: 5 }),
    setList: (fn: ListHandler) => void (listHandler = fn),
    setAction: (fn: ActionHandler) => void (actionHandler = fn),
  };
}

describe("WorkspaceTaskCoordinator", () => {
  test("loads on mount, refreshes on task/node/project changes, and discards stale/disposed reads", async () => {
    const { co, listCalls, snapshots, snap, latestID, setList } = taskHarness();
    setList(async () => [tk("task-1", "queued", 100)]);
    await co.loadTasks();
    expect(listCalls).toEqual(["project"]);
    expect(latestID("node-1")).toBe("task-1");

    for (const resource of ["asset", "library", "provider", "canvas-layout"])
      co.handleResourceChange({ resource, kind: "updated" });
    co.handleResourceChange({ resource: "project", kind: "viewport-updated" });
    expect(listCalls).toHaveLength(1);

    for (const [index, resource] of ["task", "node", "project"].entries()) {
      const count = snapshots.length;
      setList(async () => [tk("task-1", "running", 101 + index)]);
      co.handleResourceChange({ resource, kind: "updated" });
      await waitFor(() => snapshots.length > count, { intervalMs: 5 });
    }
    expect(listCalls).toEqual(["project", "project", "project", "project"]);

    const stable = snap();
    await co.loadTasks();
    expect(snap()).toBe(stable);

    const responses = [defer<TaskSummary[]>(), defer<TaskSummary[]>(), defer<TaskSummary[]>()];
    let idx = 0;
    setList(async () => responses[idx++]!.promise);
    const first = co.loadTasks();
    const second = co.loadTasks();
    responses[1]!.resolve([tk("task-second", "running", 200)]);
    await second;
    expect(latestID("node-second")).toBe("task-second");
    responses[0]!.resolve([tk("task-first", "running", 100)]);
    await first;
    expect(latestID("node-first")).toBeUndefined();

    const disposed = co.loadTasks();
    co.dispose();
    responses[2]!.resolve([tk("task-disposed", "running", 300)]);
    await disposed;
    expect(latestID("node-disposed")).toBeUndefined();
  });

  test("isolates list/action errors, preserves failure across reload/open, rechecks retry, and clears on success", async () => {
    const kit = taskHarness();
    let calls = 0;
    const errMsg = "取消任务一失败";
    const errMsg2 = "取消任务二失败";
    kit.setList(async () =>
      ++calls === 1
        ? Promise.reject(new Error("列表读取失败"))
        : [tk("task-1", "queued", 100), tk("task-2", "queued", 90)],
    );
    await kit.co.loadTasks();
    expect(kit.snap().taskListError).toBe("列表读取失败");
    expect(kit.errs()).toEqual({});
    await kit.co.loadTasks();
    expect(kit.snap().taskListError).toBe("");

    kit.setAction(async (_act, id) => {
      throw new Error(id === "task-1" ? errMsg : errMsg2);
    });
    await kit.co.runTaskAction("cancel", "task-1");
    await kit.waitList(3);
    expect(kit.errs()["task-1"]).toEqual(actErr("cancel", errMsg));
    expect(kit.snap().pendingTaskActions).toEqual({});

    kit.co.refreshOnOpen();
    await kit.waitList(4);
    expect(kit.errs()["task-1"]?.message).toBe(errMsg);

    await kit.co.runTaskAction("cancel", "task-2");
    await kit.waitList(5);
    kit.setList(async () => [tk("task-1", "succeeded", 100), tk("task-2", "queued", 90)]);
    await kit.co.loadTasks();
    await kit.co.runTaskAction("cancel", "task-1");
    expect(kit.actionCalls).toEqual([
      { action: "cancel", taskID: "task-1" },
      { action: "cancel", taskID: "task-2" },
    ]);
    expect(kit.errs()["task-1"]).toEqual(actErr("cancel", "任务状态已更新，暂时无法取消"));

    kit.co.clearTaskActionError("task-1");
    expect(kit.errs()).toEqual({ "task-2": actErr("cancel", errMsg2) });
    kit.setAction(async () => tk("task-2", "cancelled", 90));
    await kit.co.runTaskAction("cancel", "task-2");
    expect(kit.errs()).toEqual({});
  });

  test("deduplicates actions per task, runs distinct tasks concurrently, and keeps dismissal/clear snapshots stable", async () => {
    const kit = taskHarness();
    kit.setList(async () => [tk("task-1", "queued", 100)]);
    await kit.co.loadTasks();

    const r1 = defer<TaskSummary>();
    const r2 = defer<TaskSummary>();
    const reload = defer<TaskSummary[]>();
    kit.setAction(async (_act, id) => (id === "task-1" ? r1.promise : r2.promise));
    kit.setList(async () => reload.promise);

    const first = kit.co.runTaskAction("cancel", "task-1");
    await waitFor(() => kit.snap().pendingTaskActions["task-1"] === "cancel", { intervalMs: 5 });
    await kit.co.runTaskAction("withdraw", "task-1");
    const second = kit.co.runTaskAction("withdraw", "task-2");
    await waitFor(() => Object.keys(kit.snap().pendingTaskActions).length === 2, { intervalMs: 5 });
    expect(kit.actionCalls).toEqual([
      { action: "cancel", taskID: "task-1" },
      { action: "withdraw", taskID: "task-2" },
    ]);

    r1.resolve(tk("task-1", "succeeded", 100));
    await first;
    expect(kit.snap().pendingTaskActions).toEqual({ "task-2": "withdraw" });
    r2.resolve(tk("task-2", "cancelled", 200));
    await second;
    expect(kit.snap().pendingTaskActions).toEqual({});
    expect(kit.listCalls).toHaveLength(3);

    const prev = kit.snap();
    reload.resolve([tk("task-1", "succeeded", 100), tk("task-2", "cancelled", 200)]);
    await flushMicrotasks();
    expect(kit.snap()).toBe(prev);

    const dm = taskHarness();
    dm.setList(async () => [
      tk("task-running", "running", 400),
      tk("task-succeeded", "succeeded", 300),
      tk("task-failed", "failed", 200),
      tk("task-cancelled", "cancelled", 100),
    ]);
    await dm.co.loadTasks();
    const initial = dm.snap();
    expect(ids(initial.taskView.recentCompletedTasks)).toEqual([
      "task-succeeded",
      "task-cancelled",
    ]);

    dm.co.dismissTask("task-succeeded");
    const dismissed = dm.snap();
    expect(dismissed).not.toBe(initial);
    dm.co.dismissTask("task-succeeded");
    expect(dm.snap()).toBe(dismissed);

    dm.co.clearFinishedTasks();
    const cleared = dm.snap();
    expect(cleared).not.toBe(dismissed);
    expect(cleared.taskView.unhandledFailedCount).toBe(1);
    expect(cleared.taskView.clearableCompletedIDs).toEqual([]);
    expect(ids(cleared.taskView.pinnedTasks)).toEqual(["task-running", "task-failed"]);
    dm.co.clearFinishedTasks();
    expect(dm.snap()).toBe(cleared);

    dm.co.dismissTask("task-failed");
    expect(dm.snap().taskView.unhandledFailedCount).toBe(0);
    expect(ids(dm.snap().taskView.pinnedTasks)).toEqual(["task-running"]);
  });
});

describe("Workspace task DOM integration", () => {
  const project = makeProject({ name: "任务工作区", node_count: 1 });
  const node = makeCanvasNode({
    node: { id: "node-1", project_id: project.id, name: "镜头 01", name_is_auto: false },
  });
  const waitID = (view: Awaited<ReturnType<typeof mountWorkspace>>, id: string, label: string) =>
    waitFor(() => Boolean(view.queryTestID(id)), label);
  const waitNode = () =>
    waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "node");
  const domTask = (id: string, nodeID: string, status: TaskSummary["status"], err?: string) =>
    makeTaskSummary({
      id,
      project_id: project.id,
      node_id: nodeID,
      status,
      error_message: err,
      finished_at: err ? 2 : 0,
    });

  test("failed-task draft entry opens the node without submitting until generate is clicked", async () => {
    const failure = domTask("failed-task", "node-1", "failed", "服务商 API Key 无效");
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [failure],
      drafts: { "node-1": makeDraft({ revision: 3, prompt: "上次失败的提示词" }) },
      handle: async (method) =>
        method === "Nodes.SubmitNodeTask"
          ? structuredClone({ ...failure, status: "queued" })
          : undefined,
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });

    await waitNode();
    await click(view.byTestID("task-list-trigger"));
    await waitID(view, "task-list-popover", "popover");
    expect(view.queryTestID("task-failure-resubmit-failed-task")).toBeNull();
    await click(view.byTestID("task-failure-edit-draft-failed-task"));
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.getAttribute("data-node-id") === "node-1",
      "dock",
    );
    const methods = () => backend.calls.map((entry) => entry.method);
    expect(methods()).toContain("Nodes.GetNodeDraft");
    expect(methods()).not.toContain("Nodes.ValidateNodeConfig");
    expect(methods()).not.toContain("Nodes.SubmitNodeTask");

    await click(document.querySelector<HTMLButtonElement>(".configuration-generate")!);
    await flushMicrotasks(2);
    const validateIndex = methods().indexOf("Nodes.ValidateNodeConfig");
    expect(validateIndex).toBeGreaterThan(-1);
    expect(methods().indexOf("Nodes.SubmitNodeTask")).toBeGreaterThan(validateIndex);
  });

  test("task locate keeps the list and focus while projection is unready, then closes on a hit", async () => {
    const canvas = defer<{ project: Project; nodes: CanvasNode[] }>();
    const readyCanvas = () => ({ project, nodes: [structuredClone(node)] });
    let initialRead = true;
    const backend = createWorkspaceBackend({
      project,
      tasks: [
        domTask("live", "node-1", "running"),
        domTask("missing", "node-missing", "failed", "服务商 API Key 无效"),
      ],
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas")
          return initialRead ? ((initialRead = false), canvas.promise) : readyCanvas();
        if (method !== "Projects.UpdateViewport") return undefined;
        return { viewport: structuredClone(args[1] as Viewport) };
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });

    await click(view.byTestID("task-list-trigger"));
    await waitID(view, "task-item-live", "live row");
    const locate = (id: string) =>
      view.byTestID(`task-item-${id}`).querySelector<HTMLButtonElement>("button.task-item-main");
    const pending = locate("live")!;
    pending.focus();
    expect(document.activeElement).toBe(pending);
    await click(pending);
    await flushMicrotasks(2);
    expect(view.queryTestID("task-list-popover")).not.toBeNull();
    expect(document.activeElement).toBe(pending);
    const missingRow = () => view.byTestID("task-item-missing");
    expect(missingRow().querySelector(".task-item-removed")).toBeNull();

    await act(async () => (canvas.resolve(readyCanvas()), await canvas.promise));
    await waitNode();
    await waitFor(() => Boolean(missingRow().querySelector(".task-item-removed")), "removed row");
    expect(missingRow().textContent).toContain("节点已移除");
    expect(locate("missing")).toBeNull();
    expect(view.queryTestID("task-failure-edit-draft-missing")).toBeNull();

    await click(locate("live")!);
    await waitFor(() => !view.queryTestID("task-list-popover"), "task list close");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
      "canvas focus",
    );
  });
});
