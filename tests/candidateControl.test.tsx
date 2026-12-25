import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { TaskAbandonDialog, type AbandonTarget } from "@/components/tasks/TaskAbandonDialog";
import { TaskListPopover } from "@/features/workspace/TaskListPopover";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  candidateActionKey,
  deriveProjectTaskView,
  deriveUnifiedTaskListView,
  reconcileTaskActionResult,
  type TaskActionController,
} from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import {
  makeCandidateSummary,
  makeCanvasNode,
  makeConfig,
  makeProject,
  makeTaskSummary,
} from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

function noopController(overrides: Partial<TaskActionController> = {}): TaskActionController {
  return {
    pendingTaskActions: {},
    taskActionErrors: {},
    taskActionNotices: {},
    onTaskAction: mock(() => {}),
    onDismissTaskFeedback: mock(() => {}),
    pendingCandidateActions: {},
    candidateActionErrors: {},
    candidateActionNotices: {},
    onCandidateAction: mock(() => {}),
    onDismissCandidateFeedback: mock(() => {}),
    ...overrides,
  };
}

describe("reconcileTaskActionResult", () => {
  test("blocks stale non-terminal responses and merges concurrent sibling candidate progress", () => {
    const before = makeTaskSummary({
      id: "t1",
      status: "running",
      requested_count: 2,
      updated_at: 1,
      candidates: [
        makeCandidateSummary(0, "running", { updated_at: 1 }),
        makeCandidateSummary(1, "running", { updated_at: 1 }),
      ],
    });
    const terminalCached = {
      ...before,
      status: "partial_succeeded" as const,
      updated_at: 5,
      candidates: [
        makeCandidateSummary(0, "succeeded", { updated_at: 5, version_number: 2 }),
        makeCandidateSummary(1, "cancelled", { updated_at: 4 }),
      ],
    };
    const lateRunning = {
      ...before,
      status: "running" as const,
      updated_at: 4,
      candidates: [
        makeCandidateSummary(0, "running", { updated_at: 1 }),
        makeCandidateSummary(1, "cancelled", { updated_at: 4 }),
      ],
    };
    expect(reconcileTaskActionResult(terminalCached, lateRunning, before)).toBe(terminalCached);

    // 并发兄弟候选：C1 先一步完成 (updated_at=5)，C0 晚返回的快照仍带旧的 C1=running(1)
    const siblingCached = {
      ...before,
      status: "running" as const,
      updated_at: 5,
      candidates: [
        makeCandidateSummary(0, "running", { updated_at: 1 }),
        makeCandidateSummary(1, "succeeded", { updated_at: 5, version_number: 3 }),
      ],
    };
    const siblingLate = {
      ...before,
      status: "running" as const,
      updated_at: 6,
      candidates: [
        makeCandidateSummary(0, "cancelled", { updated_at: 6 }),
        makeCandidateSummary(1, "running", { updated_at: 1 }),
      ],
    };
    const merged = reconcileTaskActionResult(siblingCached, siblingLate, before);
    expect(merged.candidates[0]?.status).toBe("cancelled");
    expect(merged.candidates[1]?.status).toBe("succeeded");
    expect(merged.candidates[1]?.version_number).toBe(3);

    // 更旧的父时间戳不得倒退缓存
    const olderResp = {
      ...before,
      status: "running" as const,
      updated_at: 4,
      candidates: [
        makeCandidateSummary(0, "cancelled", { updated_at: 4 }),
        makeCandidateSummary(1, "running", { updated_at: 1 }),
      ],
    };
    expect(reconcileTaskActionResult(siblingCached, olderResp, before)).toBe(siblingCached);

    // retry allowReopen：缓存仍停留在请求前旧终态快照时允许写入 pending；事件已推进后拒绝迟到 pending 倒退
    const oldPartial = makeTaskSummary({
      id: "t-retry",
      status: "partial_succeeded",
      requested_count: 2,
      updated_at: 10,
      candidates: [
        makeCandidateSummary(0, "succeeded", { updated_at: 10, version_number: 1 }),
        makeCandidateSummary(1, "failed", { updated_at: 9, allowed_actions: ["retry"] }),
      ],
    });
    const reopenedPending = {
      ...oldPartial,
      status: "pending" as const,
      updated_at: 11,
      candidates: [
        oldPartial.candidates[0]!,
        makeCandidateSummary(1, "pending", { updated_at: 11 }),
      ],
    };
    expect(
      reconcileTaskActionResult(oldPartial, reopenedPending, oldPartial, { allowReopen: true }),
    ).toBe(reopenedPending);
    const eventCompleted = {
      ...oldPartial,
      status: "succeeded" as const,
      updated_at: 20,
      candidates: [
        oldPartial.candidates[0]!,
        makeCandidateSummary(1, "succeeded", { updated_at: 20, version_number: 2 }),
      ],
    };
    expect(
      reconcileTaskActionResult(eventCompleted, reopenedPending, oldPartial, { allowReopen: true }),
    ).toBe(eventCompleted);
  });
});

describe("TaskAbandonDialog candidate mode", () => {
  test("displays candidate #N, stacks at z-[115], refreshes and auto-closes on candidate terminal", async () => {
    const target: AbandonTarget = { kind: "candidate", taskID: "batch-1", candidateIndex: 1 };
    const makeBatch = (c1Status: TaskSummary["status"], error_code = "") =>
      makeTaskSummary({
        id: "batch-1",
        node_kind: "video",
        model_id: "video-model",
        status: "running",
        requested_count: 2,
        execution_mode: "fanout",
        allowed_actions: ["cancel", "refresh", "abandon"],
        candidates: [
          makeCandidateSummary(0, "running", { allowed_actions: ["cancel", "refresh", "abandon"] }),
          makeCandidateSummary(1, c1Status, {
            error_code,
            allowed_actions:
              c1Status === "uncertain" || c1Status === "running"
                ? ["refresh", "abandon"]
                : [],
          }),
        ],
      });

    const onClose = mock(() => {});
    const onRefresh = mock(async (received: AbandonTarget) => {
      expect(received).toEqual(target);
      return { task: makeBatch("uncertain", "cancel_timeout") };
    });
    const onConfirm = mock(async (received: AbandonTarget) => {
      expect(received).toEqual(target);
      return { task: makeBatch("abandoned") };
    });

    function Harness() {
      const [task, setTask] = useState(makeBatch("uncertain", "cancel_timeout"));
      return (
        <>
          <button
            type="button"
            data-testid="finish-c1"
            onClick={() => setTask(makeBatch("abandoned"))}
          >
            完成候选2
          </button>
          <TaskAbandonDialog
            open
            target={target}
            task={task}
            onClose={onClose}
            onRefresh={async (nextTarget) => {
              const res = await onRefresh(nextTarget);
              if (res.task) setTask(res.task);
              return res;
            }}
            onConfirm={onConfirm}
          />
        </>
      );
    }

    const view = await render(<Harness />);
    await flushMicrotasks();
    const dialog = view.byTestID("task-abandon-dialog");
    expect(dialog.textContent).toContain("放弃跟踪候选 #2？");
    expect(dialog.textContent).toContain("视频节点 · video-model");
    expect(dialog.textContent).not.toContain("视频节点 · 候选 #2 · video-model");
    expect(dialog.textContent).toContain("等待远端取消确认超时");
    const viewport = dialog.closest(".ui-dialog-viewport");
    expect(viewport?.className).toContain("z-[115]");

    await click(view.byTestID("task-abandon-refresh"));
    await flushMicrotasks();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // 仅候选 #2 进入终态即可自动关闭弹窗，即便兄弟 #1 仍在运行
    await click(view.byTestID("finish-c1"));
    await flushMicrotasks();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("isolates late refresh and abandon responses across reopened candidate dialog sessions", async () => {
    const makeBatch = (
      c0Status: TaskSummary["status"],
      c1Status: TaskSummary["status"],
    ) =>
      makeTaskSummary({
        id: "batch-seq",
        node_kind: "video",
        model_id: "video-model",
        status: "running",
        requested_count: 2,
        execution_mode: "fanout",
        allowed_actions: ["refresh", "abandon"],
        candidates: [
          makeCandidateSummary(0, c0Status, {
            error_code: c0Status === "uncertain" ? "cancel_timeout" : "",
            allowed_actions: c0Status === "uncertain" ? ["refresh", "abandon"] : [],
          }),
          makeCandidateSummary(1, c1Status, {
            error_code: c1Status === "uncertain" ? "cancel_timeout" : "",
            allowed_actions: c1Status === "uncertain" ? ["refresh", "abandon"] : [],
          }),
        ],
      });

    const refreshGate = Promise.withResolvers<{ task?: TaskSummary; error?: string }>();
    const abandonGate = Promise.withResolvers<{ task?: TaskSummary; error?: string }>();
    const onClose = mock(() => {});

    function Harness() {
      const [task, setTask] = useState(makeBatch("uncertain", "uncertain"));
      const [open, setOpen] = useState(true);
      const [target, setTarget] = useState<AbandonTarget | null>({
        kind: "candidate",
        taskID: "batch-seq",
        candidateIndex: 0,
      });
      return (
        <>
          <button
            type="button"
            data-testid="finish-c0"
            onClick={() => setTask((current) => makeBatch("abandoned", current.candidates[1]!.status))}
          >
            完成候选1
          </button>
          <button
            type="button"
            data-testid="reset-c0"
            onClick={() => {
              setTask(makeBatch("uncertain", "uncertain"));
              setTarget({ kind: "candidate", taskID: "batch-seq", candidateIndex: 0 });
              setOpen(true);
            }}
          >
            重开候选1
          </button>
          <button
            type="button"
            data-testid="open-c1"
            onClick={() => {
              setTarget({ kind: "candidate", taskID: "batch-seq", candidateIndex: 1 });
              setOpen(true);
            }}
          >
            打开候选2
          </button>
          <TaskAbandonDialog
            open={open}
            target={target}
            task={task}
            onClose={() => {
              onClose();
              setOpen(false);
            }}
            onRefresh={() => refreshGate.promise}
            onConfirm={() => abandonGate.promise}
          />
        </>
      );
    }

    const view = await render(<Harness />);
    await flushMicrotasks();

    // 1) 候选 #1 刷新在途 -> 候选 #1 变终态弹窗关闭 -> 打开候选 #2 -> #1 迟到错误返回不得污染 #2
    await click(view.byTestID("task-abandon-refresh"));
    await click(view.byTestID("finish-c0"));
    await flushMicrotasks();
    expect(onClose).toHaveBeenCalledTimes(1);

    await click(view.byTestID("open-c1"));
    await flushMicrotasks();
    expect(view.byTestID("task-abandon-dialog").textContent).toContain("放弃跟踪候选 #2？");

    await act(async () => {
      refreshGate.resolve({ error: "候选1迟到刷新错误" });
      await refreshGate.promise;
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("task-abandon-query-error")).toBeNull();
    expect(view.byTestID("task-abandon-dialog").getAttribute("aria-busy")).toBe("false");
    expect(view.byTestID<HTMLButtonElement>("task-abandon-refresh").disabled).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2) 候选 #1 放弃在途 -> 候选 #1 变终态弹窗关闭 -> 打开候选 #2 -> #1 迟到终态响应不得误关 #2
    await click(view.byTestID("reset-c0"));
    await flushMicrotasks();
    await click(view.byTestID("task-abandon-confirm"));
    await click(view.byTestID("finish-c0"));
    await flushMicrotasks();
    expect(onClose).toHaveBeenCalledTimes(2);

    await click(view.byTestID("open-c1"));
    await flushMicrotasks();
    await act(async () => {
      abandonGate.resolve({ task: makeBatch("abandoned", "abandoned") });
      await abandonGate.promise;
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("task-abandon-dialog")).not.toBeNull();
    expect(view.queryTestID("task-abandon-action-error")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("task-abandon-confirm").disabled).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("TaskListPopover candidate strip and collapsible breakdown", () => {
  test("renders compact strip, keeps breakdown collapsed by default, and dispatches candidate controls without focusing node", async () => {
    const batch = makeTaskSummary({
      id: "batch-ui",
      node_id: "node-batch",
      node_kind: "video",
      model_id: "video-pro",
      status: "partial_succeeded",
      requested_count: 3,
      execution_mode: "fanout",
      succeeded_count: 1,
      failed_count: 1,
      uncertain_count: 0,
      allowed_actions: [],
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          version_id: "v1",
          version_number: 2,
          allowed_actions: [],
        }),
        makeCandidateSummary(1, "failed", {
          error_code: "request_timeout",
          allowed_actions: [],
        }),
        makeCandidateSummary(2, "uncertain", {
          error_code: "cancel_timeout",
          allowed_actions: ["refresh", "abandon"],
        }),
      ],
    });
    const onFocusNode = mock(() => {});
    const taskControl = noopController({
      pendingCandidateActions: { [candidateActionKey("batch-ui", 2)]: "refresh" },
      candidateActionErrors: {
        [candidateActionKey("batch-ui", 2)]: { action: "refresh", message: "远端超时" },
      },
      candidateActionNotices: {
        [candidateActionKey("batch-ui", 2)]: { action: "cancel", outcome: "accepted" },
      },
    });
    const view = await render(
      <TaskListPopover
        open
        onOpenChange={() => {}}
        view={deriveUnifiedTaskListView(deriveProjectTaskView([batch], new Set()), [])}
        taskControl={taskControl}
        taskListError=""
        onDismiss={() => {}}
        onClearFinished={() => {}}
        onFocusNode={onFocusNode}
        nodeProjection={new Map()}
        canvasReadState="loading"
        onEditConfig={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    await flushMicrotasks(2);

    expect(view.queryTestID("task-candidate-strip-batch-ui")).not.toBeNull();
    expect(view.queryTestID("task-candidate-batch-ui-0")).toBeNull();
    expect(view.byTestID("task-candidates-toggle-batch-ui").textContent).toContain("1/3 成功");

    // 展开候选明细不触发卡片定位
    await click(view.byTestID("task-candidates-toggle-batch-ui"));
    await flushMicrotasks(2);
    expect(onFocusNode).not.toHaveBeenCalled();

    expect(view.byTestID("task-candidate-batch-ui-0").textContent).toContain("V2");
    expect(view.byTestID("task-candidate-batch-ui-1").textContent).toContain("远端请求超时");
    expect(view.byTestID("task-candidate-batch-ui-2").textContent).toContain("等待远端取消确认超时");
    expect(view.byTestID("task-candidate-notice-batch-ui-2").textContent).toContain("取消请求已受理");
    expect(view.byTestID("task-candidate-error-batch-ui-2").textContent).toContain("远端超时");
    expect(
      view.byTestID<HTMLButtonElement>("task-candidate-action-refresh-batch-ui-2").disabled,
    ).toBe(true);
    expect(
      view.byTestID<HTMLButtonElement>("task-candidate-action-abandon-batch-ui-2").disabled,
    ).toBe(true);

    // 切换为可点击状态后点击不触发节点聚焦
    await view.rerender(
      <TaskListPopover
        open
        onOpenChange={() => {}}
        view={deriveUnifiedTaskListView(deriveProjectTaskView([batch], new Set()), [])}
        taskControl={noopController({
          onCandidateAction: taskControl.onCandidateAction,
          onDismissCandidateFeedback: taskControl.onDismissCandidateFeedback,
        })}
        taskListError=""
        onDismiss={() => {}}
        onClearFinished={() => {}}
        onFocusNode={onFocusNode}
        nodeProjection={new Map()}
        canvasReadState="loading"
        onEditConfig={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    await click(view.byTestID("task-candidate-action-refresh-batch-ui-2"));
    expect(taskControl.onCandidateAction).toHaveBeenCalledWith("refresh", "batch-ui", 2);
    expect(onFocusNode).not.toHaveBeenCalled();

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("task-candidates-toggle-batch-ui").textContent).toContain("Candidates");
    expect(view.byTestID("task-candidates-toggle-batch-ui").textContent).toContain("1/3 succeeded");
    expect(view.byTestID("task-candidate-batch-ui-2").textContent).toContain("Candidate #3");
  });
});

describe("useWorkspaceTasks candidate concurrency and mutual exclusion", () => {
  test("runs sibling candidate actions concurrently and blocks task-level actions while a candidate action is in flight", async () => {
    const project = makeProject({ name: "候选并发", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-1",
        project_id: project.id,
        type: "video",
        name: "镜头 01",
        name_is_auto: false,
      },
    });
    const initial = makeTaskSummary({
      id: "task-batch",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "video",
      status: "running",
      requested_count: 2,
      execution_mode: "fanout",
      allowed_actions: ["cancel", "refresh", "abandon"],
      updated_at: 1,
      candidates: [
        makeCandidateSummary(0, "running", {
          updated_at: 1,
          allowed_actions: ["cancel", "refresh", "abandon"],
        }),
        makeCandidateSummary(1, "running", {
          updated_at: 1,
          allowed_actions: ["cancel", "refresh", "abandon"],
        }),
      ],
    });

    const cancelGate = Promise.withResolvers<TaskSummary>();
    const refreshGate = Promise.withResolvers<TaskSummary>();
    let serverTasks = [initial];

    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [initial],
      configs: { "node-1": makeConfig({ prompt: "并发控制" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Generation.CancelCandidate") {
          expect(args).toEqual(["task-batch", 0]);
          const next = await cancelGate.promise;
          return { outcome: "accepted", task: structuredClone(next) };
        }
        if (method === "Generation.RefreshCandidate") {
          expect(args).toEqual(["task-batch", 1]);
          const next = await refreshGate.promise;
          return structuredClone(next);
        }
        if (method === "Generation.CancelTask") {
          throw new Error("task-level cancel must stay blocked while candidate action is in flight");
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("task-candidates-toggle-task-batch")),
      "candidate toggle",
    );
    await click(view.byTestID("task-candidates-toggle-task-batch"));
    await waitFor(
      () => Boolean(view.queryTestID("task-candidate-action-cancel-task-batch-0")),
      "candidate 0 cancel button",
    );

    // 发起候选 #0 取消，此时任务级取消被禁用，但兄弟候选 #1 的刷新按钮仍可并发点击
    await click(view.byTestID("task-candidate-action-cancel-task-batch-0"));
    await waitFor(
      () => view.byTestID<HTMLButtonElement>("task-action-cancel-task-batch").disabled,
      "task-level cancel blocked",
    );
    expect(
      view.byTestID<HTMLButtonElement>("task-candidate-action-refresh-task-batch-1").disabled,
    ).toBe(false);

    await click(view.byTestID("task-candidate-action-refresh-task-batch-1"));
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Generation.RefreshCandidate"),
      "sibling refresh started concurrently",
    );

    // 先完成 #1（updated_at=5），再让 #0 返回较旧兄弟态（updated_at=6，C1 仍 running(1)），不得倒退 #1
    const afterRefresh: TaskSummary = {
      ...initial,
      updated_at: 5,
      candidates: [
        initial.candidates[0]!,
        makeCandidateSummary(1, "succeeded", {
          updated_at: 5,
          version_id: "v-1",
          version_number: 1,
          allowed_actions: [],
        }),
      ],
    };
    const afterCancel: TaskSummary = {
      ...initial,
      updated_at: 6,
      candidates: [
        makeCandidateSummary(0, "uncertain", {
          updated_at: 6,
          error_code: "cancel_timeout",
          allowed_actions: ["refresh", "abandon"],
        }),
        initial.candidates[1]!,
      ],
    };
    serverTasks = [
      {
        ...initial,
        updated_at: 6,
        succeeded_count: 1,
        uncertain_count: 1,
        candidates: [afterCancel.candidates[0]!, afterRefresh.candidates[1]!],
      },
    ];
    await act(async () => {
      refreshGate.resolve(afterRefresh);
      await refreshGate.promise;
    });
    await flushMicrotasks(4);
    await act(async () => {
      cancelGate.resolve(afterCancel);
      await cancelGate.promise;
    });
    await waitFor(
      () => Boolean(view.queryTestID("task-candidate-notice-task-batch-0")),
      "candidate 0 accepted notice",
    );
    expect(view.byTestID("task-candidate-task-batch-1").textContent).toContain("V1");
    expect(
      backend.calls.filter((entry) => entry.method === "Generation.CancelTask"),
    ).toHaveLength(0);

    await view.unmount();
  });

  test("triggers retry actions, auto-undismisses, prevents stale pending overwrite, and hides retry on removed nodes", async () => {
    const project = makeProject({ name: "重试列表", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-1",
        project_id: project.id,
        type: "image",
        name: "海报 01",
        name_is_auto: false,
      },
    });
    const partial = makeTaskSummary({
      id: "task-partial",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "image",
      status: "partial_succeeded",
      requested_count: 2,
      execution_mode: "native_batch",
      succeeded_count: 1,
      failed_count: 1,
      allowed_actions: ["retry_failed"],
      updated_at: 10,
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          updated_at: 10,
          version_id: "v-1",
          version_number: 1,
          allowed_actions: [],
        }),
        makeCandidateSummary(1, "failed", {
          updated_at: 9,
          error_code: "request_timeout",
          allowed_actions: ["retry"],
        }),
      ],
    });
    const removedNodeTask = makeTaskSummary({
      id: "task-removed",
      project_id: project.id,
      node_id: "deleted-node",
      node_kind: "image",
      status: "failed",
      requested_count: 2,
      execution_mode: "fanout",
      failed_count: 2,
      allowed_actions: ["retry_failed"],
      updated_at: 8,
      candidates: [
        makeCandidateSummary(0, "failed", { allowed_actions: ["retry"] }),
        makeCandidateSummary(1, "failed", { allowed_actions: ["retry"] }),
      ],
    });

    const retryGate = Promise.withResolvers<TaskSummary>();
    let serverTasks = [partial, removedNodeTask];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: serverTasks,
      configs: { "node-1": makeConfig({ prompt: "重试" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Generation.RetryFailedCandidates") {
          expect(args).toEqual(["task-partial"]);
          return structuredClone(await retryGate.promise);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("task-action-retry_failed-task-partial")),
      "retry_failed button",
    );

    // 已删除节点任务即使后端数据仍含 retry_failed/retry，任务列表也隐藏重试按钮
    expect(view.queryTestID("task-action-retry_failed-task-removed")).toBeNull();
    await click(view.byTestID("task-candidates-toggle-task-removed"));
    await flushMicrotasks(2);
    expect(view.queryTestID("task-candidate-action-retry-task-removed-0")).toBeNull();

    // 展开正常批次候选明细应可见单候选重试按钮，随后先清除再通过任务级重试自动 un-dismiss
    await click(view.byTestID("task-candidates-toggle-task-partial"));
    await flushMicrotasks(2);
    expect(view.byTestID("task-candidate-action-retry-task-partial-1").textContent).toBe("重试");
    expect(view.byTestID("task-action-retry_failed-task-partial").textContent).toBe("重试失败");

    await click(view.byTestID("task-action-retry_failed-task-partial"));
    await click(view.byTestID("task-dismiss-task-partial"));
    await waitFor(() => !view.queryTestID("task-item-task-partial"), "task dismissed");

    // 模拟事件流先将重开任务推进到已完成，再让迟到 pending IPC 响应返回：不得倒退为 pending 且须自动 un-dismiss
    const eventDone: TaskSummary = {
      ...partial,
      status: "succeeded",
      succeeded_count: 2,
      failed_count: 0,
      allowed_actions: [],
      updated_at: 30,
      candidates: [
        partial.candidates[0]!,
        makeCandidateSummary(1, "succeeded", {
          updated_at: 30,
          version_id: "v-2",
          version_number: 2,
          allowed_actions: [],
        }),
      ],
    };
    const latePending: TaskSummary = {
      ...partial,
      status: "pending",
      succeeded_count: 1,
      failed_count: 0,
      allowed_actions: ["withdraw"],
      updated_at: 11,
      candidates: [partial.candidates[0]!, makeCandidateSummary(1, "pending", { updated_at: 11 })],
    };
    serverTasks = [eventDone, removedNodeTask];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        id: "task-partial",
        kind: "updated",
        revision: 2,
      });
    });
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Generation.ListProjectTasks").length >= 2,
      "refetched eventDone before late pending response",
    );
    await flushMicrotasks(6);
    await act(async () => {
      retryGate.resolve(latePending);
      await retryGate.promise;
    });
    await waitFor(
      () =>
        view.queryTestID("task-item-task-partial")?.getAttribute("data-task-status") ===
        "succeeded",
      "retried task auto-undismissed without regressing to pending",
    );

    await view.unmount();
  });
});
