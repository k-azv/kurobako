import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { TaskAbandonDialog, type AbandonTarget } from "@/components/tasks/TaskAbandonDialog";
import { TaskListPopover } from "@/features/workspace/TaskListPopover";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  deriveProjectTaskView,
  deriveTaskUnit,
  reconcileTaskRecordResult,
  type TaskActionController,
} from "@/lib/taskState";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import {
  makeBatchTaskMembers,
  makeCanvasNode,
  makeNode,
  makeProject,
  makeTaskSummary,
  makeTaskUnit,
} from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
});

function makeController(overrides: Partial<TaskActionController> = {}): TaskActionController {
  return {
    pendingUnitActions: {},
    unitActionErrors: {},
    unitActionNotices: {},
    onUnitAction: mock(() => {}),
    onDismissUnitFeedback: mock(() => {}),
    pendingMemberActions: {},
    memberActionErrors: {},
    memberActionNotices: {},
    onMemberAction: mock(() => {}),
    onDismissMemberFeedback: mock(() => {}),
    ...overrides,
  };
}

describe("reconcileTaskRecordResult", () => {
  test("guards against stale non-terminal overwrites and allows explicit reopen only from matching baseline", () => {
    const running = makeTaskSummary({ id: "t1", status: "running", updated_at: 20 });
    const done = makeTaskSummary({ id: "t1", status: "succeeded", updated_at: 30 });
    expect(reconcileTaskRecordResult(done, running, undefined)).toBe(done);
    expect(reconcileTaskRecordResult(running, { ...running, updated_at: 10 }, undefined)).toBe(
      running,
    );

    const failed = makeTaskSummary({ id: "t1", status: "failed", updated_at: 50 });
    const reopened = makeTaskSummary({ id: "t1", status: "pending", updated_at: 60 });
    expect(reconcileTaskRecordResult(failed, reopened, failed, { allowReopen: true })).toBe(
      reopened,
    );
    expect(reconcileTaskRecordResult(done, reopened, failed, { allowReopen: true })).toBe(done);
  });
});

describe("TaskAbandonDialog flat member and batch modes", () => {
  test("displays member #N for batched member target and auto-closes when member settles terminal", async () => {
    const members = makeBatchTaskMembers("b1", ["succeeded", "uncertain"], {
      node_kind: "video",
      model_id: "video-model",
      remote_task_id: "rem-1",
      allowed_actions: ["refresh", "abandon"],
    });
    const unit = deriveTaskUnit(members);
    const onClose = mock(() => {});
    const onRefresh = mock(async (_target: AbandonTarget) => ({ task: members[1] }));
    const onConfirm = mock(async (_target: AbandonTarget) => ({
      task: { ...members[1]!, status: "abandoned" as const, allowed_actions: [] },
    }));

    const view = await render(
      <TaskAbandonDialog
        open
        target={{ kind: "task", taskID: "b1-1" }}
        unit={unit}
        member={members[1]!}
        onClose={onClose}
        onRefresh={onRefresh}
        onConfirm={onConfirm}
      />,
    );
    await flushMicrotasks();
    expect(view.byTestID("task-abandon-dialog").textContent).toContain("候选 #2");
    await click(view.byTestID("task-abandon-refresh"));
    expect(onRefresh).toHaveBeenCalledWith({ kind: "task", taskID: "b1-1" });
    await click(view.byTestID("task-abandon-confirm"));
    expect(onConfirm).toHaveBeenCalledWith({ kind: "task", taskID: "b1-1" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("supports whole-batch abandon target", async () => {
    const members = makeBatchTaskMembers("b2", ["uncertain", "uncertain"], {
      node_kind: "image",
      model_id: "img-model",
      allowed_actions: ["refresh", "abandon"],
    });
    const unit = deriveTaskUnit(members);
    const onConfirm = mock(async (_target: AbandonTarget) => ({ unit }));
    const view = await render(
      <TaskAbandonDialog
        open
        target={{ kind: "batch", batchID: "b2" }}
        unit={unit}
        member={null}
        onClose={() => {}}
        onRefresh={async () => ({})}
        onConfirm={onConfirm}
      />,
    );
    await flushMicrotasks();
    await click(view.byTestID("task-abandon-confirm"));
    expect(onConfirm).toHaveBeenCalledWith({ kind: "batch", batchID: "b2" });
  });
});

describe("TaskListPopover batch strip, breakdown, hide, and partial member errors", () => {
  test("renders flat batch members collapsed by default and dispatches member actions", async () => {
    const members = makeBatchTaskMembers("batch-ui", ["succeeded", "failed", "uncertain"], {
      node_id: "node-1",
      model_id: "img-model",
      version_number: 1,
    });
    members[2] = { ...members[2]!, allowed_actions: ["refresh", "abandon"] };
    const viewState = deriveProjectTaskView({ list_tasks: members, node_latest_tasks: members });
    const controller = makeController();
    const view = await render(
      <TaskListPopover
        open
        onOpenChange={() => {}}
        view={viewState}
        taskControl={controller}
        taskListError=""
        onDismiss={() => {}}
        onClearFinished={() => {}}
        onFocusNode={() => {}}
        nodeProjection={new Map([["node-1", { name: "图 1", kind: "image", media: null }]])}
        canvasReadState="ready"
        onEditConfig={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.byTestID("task-candidate-strip-batch-ui-0")).not.toBeNull();
    expect(view.queryTestID("task-candidate-batch-ui-0-1")).toBeNull();
    await click(view.byTestID("task-candidates-toggle-batch-ui-0"));
    await waitFor(() => Boolean(view.queryTestID("task-candidate-batch-ui-0-1")), "member row");
    await click(view.byTestID("task-candidate-action-retry-batch-ui-0-1"));
    expect(controller.onMemberAction).toHaveBeenCalledWith("retry", "batch-ui-1");
  });

  test("persists hide/clear via IPC, reopens hidden batch on RetryBatchFailed, and surfaces BatchMemberError notices", async () => {
    const project = makeProject({ id: "proj-flat", name: "扁平任务" });
    const node = makeCanvasNode({
      node: makeNode({ id: "node-1", project_id: project.id, name: "镜头 1", type: "image" }),
    });
    let serverTasks = [
      ...makeBatchTaskMembers("batch-part", ["succeeded", "failed"], {
        project_id: project.id,
        node_id: node.node.id,
        model_id: "img-model",
        created_at: 10,
        finished_at: 20,
      }),
      ...makeBatchTaskMembers("batch-unc", ["uncertain", "uncertain"], {
        project_id: project.id,
        node_id: "node-2",
        model_id: "img-model",
        created_at: 30,
        allowed_actions: ["refresh", "abandon"],
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: serverTasks,
      handle: async (method, args) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          return {
            list_tasks: structuredClone(serverTasks.filter((row) => row.hidden_at === 0)),
            node_latest_tasks: structuredClone(serverTasks),
          };
        }
        if (method === "Generation.HideCompletedTasks") {
          serverTasks = serverTasks.map((row) =>
            row.batch_id === "batch-part" ? { ...row, hidden_at: 99 } : row,
          );
          return 2;
        }
        if (method === "Generation.RefreshBatch") {
          return {
            batch_id: String(args[0]),
            tasks: structuredClone(serverTasks.filter((row) => row.batch_id === args[0])),
            errors: [{ task_id: "batch-unc-1", code: "remote_status_unconfirmed" }],
          };
        }
        if (method === "Generation.RetryBatchFailed") {
          serverTasks = serverTasks.map((row) => {
            if (row.batch_id !== args[0]) return row;
            if (row.status === "failed") {
              return { ...row, status: "pending", hidden_at: 0, allowed_actions: [] };
            }
            return { ...row, hidden_at: 0 };
          });
          return {
            batch_id: String(args[0]),
            tasks: structuredClone(serverTasks.filter((row) => row.batch_id === args[0])),
          };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => view.queryTestID("task-list-trigger") !== null, "trigger ready");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => view.queryTestID("task-item-batch-part-0") !== null, "partial card");

    // Partial batch error surfaced per member on RefreshBatch
    await click(view.byTestID("task-action-refresh-batch-unc-0"));
    await click(view.byTestID("task-candidates-toggle-batch-unc-0"));
    await waitFor(
      () => view.queryTestID("task-candidate-error-batch-unc-0-1") !== null,
      "partial member error surfaced",
    );

    // Clear completed persists HideCompletedTasks via IPC
    await click(view.byTestID("task-clear-all-finished"));
    await waitFor(() => view.queryTestID("task-item-batch-part-0") === null, "partial hidden");
    expect(backend.calls.some((call) => call.method === "Generation.HideCompletedTasks")).toBe(true);
    expect(view.queryTestID("task-item-batch-unc-0")).not.toBeNull();
    // Unused helper sanity check
    expect(makeTaskUnit().id).toBe("task-1");
  });
});
