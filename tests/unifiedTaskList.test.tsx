import { act, createRef } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, JobSummary, Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeLocalMediaJob, makeNode, makeProject, makeTaskSummary } from "./helpers/factories";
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
        taskView={deriveProjectTaskView([], new Set<string>())}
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

describe("useWorkspaceTasks unified local media coordination", () => {
  test("updates progress monotonically without invalidation, does not lock source node, and handles cancel + clear", async () => {
    const project = makeProject({ name: "统一任务列表", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({ id: "node-src", project_id: project.id, name: "镜头 01", type: "video" }),
    });
    const cloudDone = makeTaskSummary({
      id: "cloud-done",
      project_id: project.id,
      node_id: "node-src",
      node_kind: "video",
      status: "partial_succeeded",
      requested_count: 2,
      succeeded_count: 1,
      failed_count: 1,
      created_at: 200,
    });
    const localRunning = makeLocalMediaJob({
      id: "job-run",
      project_id: project.id,
      status: "running",
      progress: 0.2,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 300,
      updated_at: 1000,
    });
    const localFailed = makeLocalMediaJob({
      id: "job-fail",
      project_id: project.id,
      status: "failed",
      error_code: "local_transcode_failed",
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 250,
      updated_at: 900,
      finished_at: 900,
    });
    const cancelGate = Promise.withResolvers<JobSummary>();
    let failNextCancel = true;

    const backend = createWorkspaceBackend({
      project,
      nodes: [srcNode],
      tasks: [cloudDone],
      localJobs: [localRunning, localFailed],
      handle: async (method, args) => {
        if (method === "MediaJobs.CancelJob") {
          expect(args).toEqual(["job-run"]);
          if (failNextCancel) {
            failNextCancel = false;
            throw new Error('kurobako_err:{"code":"local_job_state_conflict"}');
          }
          return cancelGate.promise;
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");

    const countMethod = (name: string) =>
      backend.calls.filter((call) => call.method === name).length;
    const taskFetchesBefore = countMethod("Generation.ListProjectTasks");
    const canvasFetchesBefore = countMethod("Projects.GetCanvas");
    const jobFetchesBefore = countMethod("MediaJobs.ListProjectJobs");

    // Local active job must never lock source node or overwrite its cloud overlay.
    expect(document.querySelector('[data-id="node-src"] [data-task-locked="true"]')).toBeNull();
    expect(view.byTestID("task-summary-active").textContent).toContain("1");
    expect(view.byTestID("task-summary-failed").textContent).toContain("1");

    // Emit progress advance + stale regression + cross-project event.
    await act(async () => {
      backend.emit("localMediaJobEvent", { ...localRunning, progress: 0.65, updated_at: 1100 });
      backend.emit("localMediaJobEvent", { ...localRunning, progress: 0.1, updated_at: 1050 });
      backend.emit("localMediaJobEvent", {
        ...localRunning,
        id: "other-project-job",
        project_id: "other-project",
      });
    });
    expect(countMethod("Generation.ListProjectTasks")).toBe(taskFetchesBefore);
    expect(countMethod("Projects.GetCanvas")).toBe(canvasFetchesBefore);

    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-run")), "local job row");
    expect(countMethod("MediaJobs.ListProjectJobs")).toBe(jobFetchesBefore + 1);
    expect(view.byTestID("local-job-item-job-run").textContent).toContain("处理中 · 65%");
    expect(view.queryTestID("local-job-item-other-project-job")).toBeNull();

    // Cancel error renders and can be dismissed.
    await click(view.byTestID("local-job-cancel-job-run"));
    await waitFor(
      () => Boolean(view.queryTestID("local-job-action-error-job-run")),
      "cancel error",
    );
    await click(view.byTestID("local-job-action-error-dismiss-job-run"));
    expect(view.queryTestID("local-job-action-error-job-run")).toBeNull();

    // Second cancel disables button while in flight, then settles to cancelled.
    await click(view.byTestID("local-job-cancel-job-run"));
    expect(view.byTestID<HTMLButtonElement>("local-job-cancel-job-run").disabled).toBe(true);
    await act(async () => {
      cancelGate.resolve({ ...localRunning, status: "cancelled", updated_at: 1200, finished_at: 1200 });
      await cancelGate.promise;
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("task-summary-active")).toBeNull();
    expect(view.byTestID("task-list-recent").textContent).toContain("镜头 01");
    expect(view.byTestID("task-list-recent").textContent).toContain("1/2 成功");

    // Clear finished clears both local cancelled & cloud partial_succeeded, keeping local failed.
    await click(view.byTestID("task-clear-all-finished"));
    await flushMicrotasks(2);
    expect(view.queryTestID("local-job-item-job-run")).toBeNull();
    expect(view.queryTestID("task-item-cloud-done")).toBeNull();
    expect(view.queryTestID("local-job-item-job-fail")).not.toBeNull();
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
    const job1 = makeLocalMediaJob({
      id: "job-1",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 300,
      updated_at: 1000,
    });
    const job2 = makeLocalMediaJob({
      id: "job-2",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 250,
      updated_at: 1000,
    });
    const jobMissing = makeLocalMediaJob({
      id: "job-missing",
      project_id: project.id,
      status: "running",
      progress: 0.5,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 200,
      updated_at: 1000,
    });

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      localJobs: [job1, job2, jobMissing],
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
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-1")), "job-1 row");

    // Case B + C: job-1 succeeds before reload; hold reload first to confirm no false "节点已移除".
    const job1ReloadGate = Promise.withResolvers<void>();
    reloadGate = job1ReloadGate;
    nextReloadError = true;
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...job1,
        status: "succeeded",
        progress: 1,
        output_node_id: "node-out-1",
        output_node_name: "镜头 01 · 片段 1",
        output_node_kind: "video",
        updated_at: 1200,
        finished_at: 1200,
      });
    });
    await flushMicrotasks(2);
    expect(
      view.byTestID("local-job-item-job-1").querySelector('[data-testid="task-item-removed"]'),
    ).toBeNull();
    expect(view.byTestID("local-job-item-job-1").textContent).toContain("镜头 01 · 片段 1");

    // Release reload -> throws -> independent error slot appears and card stays pendingSync.
    await act(async () => {
      job1ReloadGate.resolve();
    });
    await waitFor(() => Boolean(view.queryTestID("local-media-reload-error")), "reload error slot");
    expect(
      view.byTestID("local-job-item-job-1").querySelector('[data-testid="task-item-removed"]'),
    ).toBeNull();

    // Case A: ResourceChanged brings out-2 (without out-1) before job-2 succeeds -> direct toast without swallowing job-1's reload error!
    serverNodes = [srcNode, out2];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        kind: "updated",
        id: project.id,
        revision: 10,
      });
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-out-2"]')), "out-2 node");
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...job2,
        status: "succeeded",
        progress: 1,
        output_node_id: "node-out-2",
        output_node_name: "镜头 01 · 片段 2",
        output_node_kind: "video",
        updated_at: 1300,
        finished_at: 1300,
      });
    });
    await flushMicrotasks(2);
    expect(view.byTestID("canvas-notice").textContent).toContain("镜头 01 · 片段 2");
    expect(view.queryTestID("local-media-reload-error")).not.toBeNull();

    // Retry resolves job-1 once out-1 is present on server.
    serverNodes = [srcNode, out1, out2];
    await click(view.byTestID("retry-local-media-reload"));
    await waitFor(() => view.queryTestID("local-media-reload-error") === null, "job-1 error cleared");
    expect(view.byTestID("canvas-notice").textContent).toContain("镜头 01 · 片段 1");

    // Verify Case D: reload fails for missing output, then retry succeeds with accepted: true and output still absent.
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-missing")), "job-missing row");
    nextReloadError = true;
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...jobMissing,
        status: "succeeded",
        progress: 1,
        output_node_id: "node-out-missing",
        output_node_name: "已删片段",
        output_node_kind: "video",
        updated_at: 1400,
        finished_at: 1400,
      });
    });
    await waitFor(() => Boolean(view.queryTestID("local-media-reload-error")), "missing job reload err");
    expect(
      view.byTestID("local-job-item-job-missing").querySelector('[data-testid="task-item-removed"]'),
    ).toBeNull();

    // Retry succeeds with accepted: true and node-out-missing still absent -> now shows "节点已移除".
    await click(view.byTestID("retry-local-media-reload"));
    await waitFor(() => view.queryTestID("local-media-reload-error") === null, "missing job error cleared");
    if (!view.queryTestID("task-list-popover")) {
      await click(view.byTestID("task-list-trigger"));
    }
    await waitFor(
      () =>
        Boolean(
          view
            .queryTestID("local-job-item-job-missing")
            ?.querySelector('[data-testid="task-item-removed"]'),
        ),
      "confirmed missing badge",
    );
    expect(
      view
        .byTestID("local-job-item-job-missing")
        .querySelector('button[data-testid="task-item-main"]'),
    ).toBeNull();
  });

  test("clicking a succeeded local job card while pendingSync awaits reload and focuses the new node", async () => {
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
    const job = makeLocalMediaJob({
      id: "job-click-sync",
      project_id: project.id,
      status: "running",
      progress: 0.7,
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 300,
      updated_at: 1000,
    });

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      localJobs: [job],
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
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-click-sync")), "job row");

    const gate = Promise.withResolvers<void>();
    pendingGate = gate;
    serverNodes = [srcNode, outNode];
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...job,
        status: "succeeded",
        progress: 1,
        output_node_id: "node-out",
        output_node_name: "镜头 01 · 片段",
        output_node_kind: "video",
        updated_at: 1200,
        finished_at: 1200,
      });
    });
    await flushMicrotasks(2);

    // Click card while reload is still in flight; popover closes only after node-out is loaded & focused.
    await click(
      view.byTestID("local-job-item-job-click-sync").querySelector('[data-testid="task-item-main"]')!,
    );
    expect(view.queryTestID("task-list-popover")).not.toBeNull();

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-out"].selected')), "out node selected");
    expect(view.queryTestID("task-list-popover")).toBeNull();
    expect(view.byTestID("canvas-notice").textContent).toContain("镜头 01 · 片段");
  });

  test("preserves new terminal event arriving while ListProjectJobs snapshot is in flight while still evicting older terminal records", async () => {
    const project = makeProject({ name: "快照序号保护", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({ id: "node-src", project_id: project.id, name: "镜头 01", type: "video" }),
    });
    const oldDone = makeLocalMediaJob({
      id: "job-old-done",
      project_id: project.id,
      status: "cancelled",
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 100,
      updated_at: 500,
      finished_at: 500,
    });
    const fastFail = makeLocalMediaJob({
      id: "job-fast-fail",
      project_id: project.id,
      status: "failed",
      error_code: "local_transcode_failed",
      source_node_id: "node-src",
      source_node_name: "镜头 01",
      created_at: 400,
      updated_at: 1200,
      finished_at: 1200,
    });

    let listCalls = 0;
    let heldListGate: ReturnType<typeof Promise.withResolvers<JobSummary[]>> | null = null;
    const backend = createWorkspaceBackend({
      project,
      nodes: [srcNode],
      localJobs: [oldDone],
      handle: async (method) => {
        if (method === "MediaJobs.ListProjectJobs") {
          listCalls += 1;
          if (listCalls === 2) {
            heldListGate = Promise.withResolvers<JobSummary[]>();
            return heldListGate.promise;
          }
          return [oldDone];
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-src"]')), "source node");

    // Opening popover triggers second ListProjectJobs (held in flight); oldDone was seen before this request.
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => heldListGate !== null, "second list request held");

    // While snapshot is in flight, a brand-new job fails immediately without being seen as active first.
    await act(async () => {
      backend.emit("localMediaJobEvent", fastFail);
    });
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-fast-fail")), "fast fail row");
    expect(view.byTestID("task-summary-failed").textContent).toContain("1");

    // Old snapshot returns missing both oldDone (evicted by backend) and fastFail (not created when snapshot ran).
    await act(async () => {
      heldListGate!.resolve([]);
    });
    await flushMicrotasks(3);

    expect(view.queryTestID("local-job-item-job-fast-fail")).not.toBeNull();
    expect(view.byTestID("task-summary-failed").textContent).toContain("1");
    expect(view.queryTestID("local-job-item-job-old-done")).toBeNull();
  });
});
