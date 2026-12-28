import { act, createRef } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  createTaskProgressHub,
  subscribeTaskProgress,
  type TaskProgressEventHub,
  type TaskProgressSource,
} from "@/api/events";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CancelTaskResult, CanvasNode, Project, TaskProgressEvent, TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeBatchTaskMembers, makeCanvasNode, makeDerivedTask, makeNode, makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

function installMygo(mygo: unknown): void {
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = mygo;
  registerCleanup(() => {
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
}

describe("taskProgress event bridge", () => {
  test("shares one upstream listener across subscribers and rebinds when runtime key changes", () => {
    let attaches = 0;
    let detaches = 0;
    let upstream: ((event: TaskProgressEvent) => void) | null = null;
    let sourceKey = "runtime-1";
    const source: TaskProgressSource = (listener) => {
      attaches += 1;
      upstream = listener;
      return () => {
        detaches += 1;
        upstream = null;
      };
    };
    const hub: TaskProgressEventHub = createTaskProgressHub(source, () => sourceKey);
    const seenA: TaskProgressEvent[] = [];
    const seenB: TaskProgressEvent[] = [];
    const unsubA = hub.subscribe((event) => seenA.push(event));
    const unsubB = hub.subscribe((event) => seenB.push(event));
    expect(attaches).toBe(1);

    const payload: TaskProgressEvent = { task_id: "t1", seq: 1, phase: "running", percent: 40 };
    upstream!(payload);
    expect(seenA).toEqual([payload]);
    expect(seenB).toEqual([payload]);

    sourceKey = "runtime-2";
    const unsubC = hub.subscribe(() => {});
    expect(attaches).toBe(2);
    expect(detaches).toBe(1);
    unsubA();
    unsubB();
    unsubC();
    expect(detaches).toBe(2);
  });

  test("subscribeTaskProgress binds and unsubscribes on the active mygo runtime", () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    installMygo({
      call: async () => undefined,
      on: (name: string, listener: (payload: unknown) => void) => {
        const set = listeners.get(name) ?? new Set();
        set.add(listener);
        listeners.set(name, set);
        return () => {
          set.delete(listener);
          if (set.size === 0) listeners.delete(name);
        };
      },
    });
    const received: TaskProgressEvent[] = [];
    const unsubscribe = subscribeTaskProgress((payload) => received.push(payload));
    expect(listeners.get("taskProgress")?.size).toBe(1);
    const sample: TaskProgressEvent = { task_id: "t-1", seq: 2, phase: "running", percent: 55 };
    for (const listener of listeners.get("taskProgress") ?? []) {
      listener(sample);
    }
    expect(received).toEqual([sample]);
    unsubscribe();
    expect(listeners.get("taskProgress")).toBeUndefined();
  });
});

describe("CanvasHandle local media reload contract", () => {
  test("exposes serialized reloadCanvas result, showNotice, and independent localMediaReloadError slot", async () => {
    const project: Project = makeProject({ name: "本地重读契约" });
    let canvasNodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "node-src", name: "源视频", type: "video" }),
      }),
    ];
    let failReload = false;
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          if (failReload) {
            throw new Error('kurobako_err:{"code":"internal_error"}');
          }
          return {
            project: structuredClone(project),
            nodes: structuredClone(canvasNodes),
            groups: [],
          };
        }
        return undefined;
      },
    });
    installMygo(backend.mygo);

    const canvasRef = createRef<CanvasHandle>();
    const view = await render(
      <Canvas
        ref={canvasRef}
        projectID={project.id}
        viewport={project.viewport}
        taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={() => {}}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
      >
        <div />
      </Canvas>,
    );
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");

    canvasNodes = [
      ...canvasNodes,
      makeCanvasNode({
        node: makeNode({ id: "node-out", name: "源视频 · 片段", type: "video" }),
        x: 320,
      }),
    ];
    let reloadResult: Awaited<ReturnType<CanvasHandle["reloadCanvas"]>>;
    await act(async () => {
      reloadResult = await canvasRef.current!.reloadCanvas();
    });
    expect(reloadResult!.accepted).toBe(true);
    expect(reloadResult!.projection.get("node-out")?.name).toBe("源视频 · 片段");

    failReload = true;
    let caught = false;
    await act(async () => {
      try {
        await canvasRef.current!.reloadCanvas();
      } catch {
        caught = true;
      }
    });
    expect(caught).toBe(true);
    expect(view.queryTestID("canvas-error")).toBeNull();

    const onRetry = mock(() => {});
    const onDismiss = mock(() => {});
    await act(async () => {
      canvasRef.current!.setLocalMediaReloadError({
        message: "无法刷新画布以显示「源视频 · 片段」",
        retrying: false,
        onRetry,
        onDismiss,
      });
      canvasRef.current!.showNotice("截取视频片段完成：另一个片段", {
        nodeID: "node-out",
        opensConfig: false,
      });
    });

    expect(view.byTestID("canvas-notice").textContent).toContain("另一个片段");
    const errSlot = view.byTestID("local-media-reload-error");
    expect(errSlot.getAttribute("role")).toBe("alert");
    expect(errSlot.textContent).toContain("源视频 · 片段");
    await click(view.byTestID("retry-local-media-reload"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await click(view.byTestID("dismiss-local-media-reload-error"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("useWorkspaceTasks single-source derived tasks", () => {
  test("overlays monotonic taskProgress strictly on active tasks, resets on retry after source deletion, and keeps derived tasks out of node locks", async () => {
    const project = makeProject({ name: "统一任务列表", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({ id: "node-src", project_id: project.id, name: "镜头 01", type: "video" }),
    });
    const outNode = makeCanvasNode({
      node: makeNode({ id: "node-out-retried", project_id: project.id, name: "重试产物", type: "video" }),
      x: 340,
    });
    const cloudDoneMembers = makeBatchTaskMembers("cloud-done", ["succeeded", "failed"], {
      project_id: project.id,
      node_id: "node-src",
      node_kind: "video",
      created_at: 200,
    });
    const derivedRunning = makeDerivedTask({
      id: "task-run",
      project_id: project.id,
      status: "running",
      progress: 0.2,
      source_node_id: "node-src",
      allowed_actions: ["cancel"],
      created_at: 300,
      updated_at: 1000,
    });
    const derivedOldFailed = makeDerivedTask({
      id: "task-old-fail",
      project_id: project.id,
      status: "failed",
      error_code: "local_transcode_failed",
      source_node_id: "node-deleted-src",
      allowed_actions: ["retry"],
      created_at: 10,
      updated_at: 900,
      finished_at: 900,
    });
    const cancelGate = Promise.withResolvers<CancelTaskResult>();
    let failNextCancel = true;
    let serverNodes: CanvasNode[] = [srcNode];
    let serverTasks: TaskSummary[] = [...cloudDoneMembers, derivedRunning, derivedOldFailed];

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      tasks: serverTasks,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          return {
            list_tasks: structuredClone(serverTasks),
            node_latest_tasks: structuredClone(serverTasks.filter((task) => task.target_kind === "node")),
          };
        }
        if (method === "Generation.HideCompletedTasks") {
          serverTasks = serverTasks.map((row) =>
            row.status === "succeeded" || row.status === "cancelled" || row.batch_id === "cloud-done"
              ? { ...row, hidden_at: 1300 }
              : row,
          );
          return serverTasks.length;
        }
        if (method === "Generation.CancelTask") {
          expect(args).toEqual(["task-run"]);
          if (failNextCancel) {
            failNextCancel = false;
            throw new Error('kurobako_err:{"code":"task_state_conflict"}');
          }
          return cancelGate.promise;
        }
        if (method === "Generation.RetryTask") {
          expect(args).toEqual(["task-old-fail"]);
          const retried: TaskSummary = {
            ...derivedOldFailed,
            status: "pending",
            progress: 0,
            error_code: "",
            allowed_actions: ["withdraw"],
            updated_at: 1400,
            finished_at: 0,
          };
          serverTasks = serverTasks.map((row) => (row.id === retried.id ? retried : row));
          return structuredClone(retried);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");

    const countMethod = (name: string) =>
      backend.calls.filter((call) => call.method === name).length;
    const taskFetchesBefore = countMethod("Generation.GetProjectTasksSnapshot");
    const canvasFetchesBefore = countMethod("Projects.GetCanvas");

    expect(document.querySelector('[data-id="node-src"] [data-task-locked="true"]')).toBeNull();
    expect(view.byTestID("task-summary-active").textContent).toContain("1");
    expect(view.byTestID("task-summary-failed").textContent).toContain("1");

    // Monotonic seq overlay + dropping stale seq + dropping unknown task without invalidation.
    await act(async () => {
      backend.emit("taskProgress", { task_id: "task-run", seq: 2, phase: "running", percent: 65 });
      backend.emit("taskProgress", { task_id: "task-run", seq: 1, phase: "running", percent: 10 });
      backend.emit("taskProgress", { task_id: "task-ghost", seq: 1, phase: "running", percent: 50 });
    });
    expect(countMethod("Generation.GetProjectTasksSnapshot")).toBe(taskFetchesBefore);
    expect(countMethod("Projects.GetCanvas")).toBe(canvasFetchesBefore);

    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-task-run")), "derived task row");
    expect(view.byTestID("task-item-task-run").textContent).toContain("生成中 · 65%");
    expect(view.queryTestID("task-item-task-ghost")).toBeNull();

    // Cancel error renders and dismisses; second cancel settles to cancelled.
    await click(view.byTestID("task-action-cancel-task-run"));
    await waitFor(() => Boolean(view.queryTestID("task-action-error-task-run")), "cancel error");
    await click(view.byTestID("task-action-error-dismiss-task-run"));
    expect(view.queryTestID("task-action-error-task-run")).toBeNull();

    await click(view.byTestID("task-action-cancel-task-run"));
    expect(view.byTestID<HTMLButtonElement>("task-action-cancel-task-run").disabled).toBe(true);
    await act(async () => {
      const settled: TaskSummary = {
        ...derivedRunning,
        status: "cancelled",
        progress: 0,
        allowed_actions: [],
        updated_at: 1200,
        finished_at: 1200,
      };
      serverTasks = serverTasks.map((row) => (row.id === settled.id ? settled : row));
      cancelGate.resolve({ outcome: "cancelled", task: settled });
      await cancelGate.promise;
    });
    await flushMicrotasks(3);
    expect(view.queryTestID("task-summary-active")).toBeNull();
    // Late progress for terminal task must never resurrect it.
    await act(async () => {
      backend.emit("taskProgress", { task_id: "task-run", seq: 3, phase: "running", percent: 90 });
    });
    expect(view.queryTestID("task-summary-active")).toBeNull();
    expect(view.byTestID("task-list-recent").textContent).toContain("1/2 成功");

    // Clear finished removes cancelled derived & cloud partial_succeeded, keeping failed derived task.
    await click(view.byTestID("task-clear-all-finished"));
    await flushMicrotasks(3);
    expect(view.queryTestID("task-item-task-run")).toBeNull();
    expect(view.queryTestID("task-item-cloud-done-0")).toBeNull();
    expect(view.queryTestID("task-item-task-old-fail")).not.toBeNull();

    // Retry older failed derived task even though its source node was removed; reset progress on retry.
    await click(view.byTestID("task-action-retry-task-old-fail"));
    await waitFor(() => view.byTestID("task-item-task-old-fail").getAttribute("data-task-status") === "pending", "retried pending");

    // Emit completion with finished_at promotion and output_node_id focus/notice.
    serverNodes = [srcNode, outNode];
    const completedRetried: TaskSummary = {
      ...derivedOldFailed,
      status: "succeeded",
      progress: 1,
      error_code: "",
      allowed_actions: [],
      output_node_id: "node-out-retried",
      updated_at: 1500,
      finished_at: 1500,
    };
    serverTasks = [completedRetried];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        kind: "updated",
        id: completedRetried.id,
        project_id: project.id,
        revision: 20,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("重试产物") ?? false,
      "completion notice after retry",
    );
  });

  test("coordinates succeeded-before-reload, concurrent reload failure retry, ResourceChanged-first, and confirmed-missing output", async () => {
    const project = makeProject({ name: "完成协调", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({ id: "node-src", project_id: project.id, name: "镜头 01", type: "video" }),
    });
    const out1 = makeCanvasNode({
      node: makeNode({ id: "node-out-1", project_id: project.id, name: "镜头 01 · 片段 1", type: "video" }),
      x: 320,
    });
    const out2 = makeCanvasNode({
      node: makeNode({ id: "node-out-2", project_id: project.id, name: "镜头 01 · 片段 2", type: "video" }),
      x: 640,
    });
    let serverNodes: CanvasNode[] = [srcNode];
    let nextReloadError = false;
    let reloadGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
    const task1 = makeDerivedTask({
      id: "task-1",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      created_at: 300,
      updated_at: 1000,
    });
    const task2 = makeDerivedTask({
      id: "task-2",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      created_at: 250,
      updated_at: 1000,
    });
    const taskMissing = makeDerivedTask({
      id: "task-missing",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      created_at: 200,
      updated_at: 1000,
    });
    let serverTasks: TaskSummary[] = [task1, task2, taskMissing];

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      tasks: serverTasks,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          if (reloadGate) {
            const gate = reloadGate;
            reloadGate = null;
            await gate.promise;
          }
          if (nextReloadError) {
            nextReloadError = false;
            throw new Error('kurobako_err:{"code":"internal_error"}');
          }
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          return { list_tasks: structuredClone(serverTasks), node_latest_tasks: [] };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-task-1")), "task-1 row");

    const task1ReloadGate = Promise.withResolvers<void>();
    reloadGate = task1ReloadGate;
    nextReloadError = true;
    serverTasks = [
      { ...task1, status: "succeeded", progress: 1, output_node_id: "node-out-1", allowed_actions: [], updated_at: 1200, finished_at: 1200 },
      task2,
      taskMissing,
    ];
    await act(async () => {
      backend.emit("resourceChanged", { resource: "task", kind: "updated", id: "task-1", project_id: project.id, revision: 1 });
    });
    await flushMicrotasks(3);
    expect(view.byTestID("task-item-task-1").querySelector('[data-testid="task-item-removed"]')).toBeNull();

    await act(async () => {
      task1ReloadGate.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("local-media-reload-error")), "reload error slot");
    expect(view.byTestID("task-item-task-1").querySelector('[data-testid="task-item-removed"]')).toBeNull();

    serverNodes = [srcNode, out2];
    await act(async () => {
      backend.emit("resourceChanged", { resource: "project", kind: "updated", id: project.id, revision: 10 });
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-out-2"]')), "out-2 node");
    serverTasks = [
      serverTasks[0]!,
      { ...task2, status: "succeeded", progress: 1, output_node_id: "node-out-2", allowed_actions: [], updated_at: 1300, finished_at: 1300 },
      taskMissing,
    ];
    await act(async () => {
      backend.emit("resourceChanged", { resource: "task", kind: "updated", id: "task-2", project_id: project.id, revision: 11 });
    });
    await waitFor(() => view.queryTestID("canvas-notice")?.textContent?.includes("镜头 01 · 片段 2") ?? false, "out-2 notice");
    expect(view.queryTestID("local-media-reload-error")).not.toBeNull();

    serverNodes = [srcNode, out1, out2];
    await click(view.byTestID("retry-local-media-reload"));
    await waitFor(() => view.queryTestID("local-media-reload-error") === null, "task-1 error cleared");
    expect(view.byTestID("canvas-notice").textContent).toContain("镜头 01 · 片段 1");

    if (!view.queryTestID("task-list-popover")) {
      await click(view.byTestID("task-list-trigger"));
    }
    await waitFor(() => Boolean(view.queryTestID("task-item-task-missing")), "task-missing row");
    nextReloadError = true;
    serverTasks = [
      serverTasks[0]!,
      serverTasks[1]!,
      { ...taskMissing, status: "succeeded", progress: 1, output_node_id: "node-out-missing", allowed_actions: [], updated_at: 1400, finished_at: 1400 },
    ];
    await act(async () => {
      backend.emit("resourceChanged", { resource: "task", kind: "updated", id: "task-missing", project_id: project.id, revision: 12 });
    });
    await waitFor(() => Boolean(view.queryTestID("local-media-reload-error")), "missing reload err");
    expect(view.byTestID("task-item-task-missing").querySelector('[data-testid="task-item-removed"]')).toBeNull();

    await click(view.byTestID("retry-local-media-reload"));
    await waitFor(() => view.queryTestID("local-media-reload-error") === null, "missing error cleared");
    if (!view.queryTestID("task-list-popover")) {
      await click(view.byTestID("task-list-trigger"));
    }
    await waitFor(
      () => Boolean(view.queryTestID("task-item-task-missing")?.querySelector('[data-testid="task-item-removed"]')),
      "confirmed missing badge",
    );
    expect(view.byTestID("task-item-task-missing").querySelector('button[data-testid="task-item-main"]')).toBeNull();
  });

  test("clicking a succeeded derived task card while pendingSync awaits reload and focuses the output node", async () => {
    const project = makeProject({ name: "待同步点击聚焦", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({ id: "node-src", project_id: project.id, name: "镜头 01", type: "video" }),
    });
    const outNode = makeCanvasNode({
      node: makeNode({ id: "node-out", project_id: project.id, name: "镜头 01 · 片段", type: "video" }),
      x: 340,
    });
    let serverNodes: CanvasNode[] = [srcNode];
    let pendingGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
    const task = makeDerivedTask({
      id: "task-click-sync",
      project_id: project.id,
      status: "running",
      progress: 0.7,
      source_node_id: "node-src",
      created_at: 300,
      updated_at: 1000,
    });
    let serverTasks: TaskSummary[] = [task];

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      tasks: serverTasks,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          if (pendingGate) {
            const gate = pendingGate;
            pendingGate = null;
            await gate.promise;
          }
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          return { list_tasks: structuredClone(serverTasks), node_latest_tasks: [] };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-task-click-sync")), "task row");

    const gate = Promise.withResolvers<void>();
    pendingGate = gate;
    serverNodes = [srcNode, outNode];
    serverTasks = [
      { ...task, status: "succeeded", progress: 1, output_node_id: "node-out", allowed_actions: [], updated_at: 1200, finished_at: 1200 },
    ];
    await act(async () => {
      backend.emit("resourceChanged", { resource: "task", kind: "updated", id: task.id, project_id: project.id, revision: 1 });
    });
    await waitFor(() => view.byTestID("task-item-task-click-sync").getAttribute("data-task-status") === "succeeded", "task succeeded");

    await click(view.byTestID("task-item-task-click-sync").querySelector('[data-testid="task-item-main"]')!);
    expect(view.queryTestID("task-list-popover")).not.toBeNull();

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-out"].selected')), "out node selected");
    expect(view.queryTestID("task-list-popover")).toBeNull();
    expect(view.byTestID("canvas-notice").textContent).toContain("镜头 01 · 片段");
  });
});
