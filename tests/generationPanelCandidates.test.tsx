import { act } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ConfigurationTaskFeedback } from "@/features/configuration/configurationPanelView";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { TaskActionController } from "@/lib/taskState";
import type { TaskSummary } from "@/mygo";
import { clickCard } from "./helpers/canvasConnectionFeedback";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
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

async function openNodeDock(nodeID: string): Promise<HTMLElement> {
  await waitFor(() => Boolean(document.querySelector(`[data-id="${nodeID}"]`)), `node ${nodeID}`);
  await clickCard(nodeID);
  let dock: HTMLElement | null = null;
  await waitFor(() => {
    dock = document.querySelector<HTMLElement>('[data-testid="node-configuration-dock"]');
    return dock?.dataset.nodeId === nodeID;
  }, `configuration dock for ${nodeID}`);
  return dock!;
}

function queryIn(root: Element, testID: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

function byIn<El extends HTMLElement = HTMLElement>(root: Element, testID: string): El {
  const element = root.querySelector<El>(`[data-testid="${testID}"]`);
  if (!element) throw new Error(`Missing element with data-testid="${testID}" inside container`);
  return element;
}

describe("Generation Panel per-candidate controls", () => {
  test("active multi-candidate task shows strip, collapsed breakdown, concurrent candidate actions, inline feedback, and single-candidate abandon dialog", async () => {
    const project = makeProject({ name: "面板候选控制", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-video",
        project_id: project.id,
        type: "video",
        name: "镜头 01",
        name_is_auto: false,
      },
    });
    const initial = makeTaskSummary({
      id: "batch-active",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "video",
      model_id: "video-pro",
      status: "running",
      requested_count: 4,
      execution_mode: "fanout",
      succeeded_count: 1,
      uncertain_count: 1,
      allowed_actions: ["cancel", "refresh", "abandon"],
      updated_at: 1,
      candidates: [
        makeCandidateSummary(0, "succeeded", {
          updated_at: 1,
          version_id: "v-1",
          version_number: 1,
          allowed_actions: [],
        }),
        makeCandidateSummary(1, "running", {
          updated_at: 1,
          allowed_actions: ["cancel", "refresh", "abandon"],
        }),
        makeCandidateSummary(2, "pending", {
          updated_at: 1,
          allowed_actions: ["withdraw"],
        }),
        makeCandidateSummary(3, "uncertain", {
          updated_at: 1,
          error_code: "cancel_timeout",
          allowed_actions: ["refresh", "abandon"],
        }),
      ],
    });

    const cancelGate = Promise.withResolvers<TaskSummary>();
    let serverTasks = [initial];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [initial],
      configs: { "node-video": makeConfig({ prompt: "面板候选控制" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Generation.CancelCandidate") {
          expect(args).toEqual(["batch-active", 1]);
          const next = await cancelGate.promise;
          return { outcome: "accepted", task: structuredClone(next) };
        }
        if (method === "Generation.WithdrawCandidate") {
          expect(args).toEqual(["batch-active", 2]);
          const next: TaskSummary = {
            ...serverTasks[0]!,
            updated_at: 2,
            cancelled_count: 1,
            candidates: serverTasks[0]!.candidates.map((cand) =>
              cand.candidate_index === 2
                ? makeCandidateSummary(2, "cancelled", { updated_at: 2, allowed_actions: [] })
                : cand,
            ),
          };
          serverTasks = [next];
          return structuredClone(next);
        }
        if (method === "Generation.RefreshCandidate") {
          expect(args).toEqual(["batch-active", 3]);
          throw new Error('kurobako_err:{"code":"task_operation_failed"}');
        }
        if (method === "Generation.AbandonCandidate") {
          expect(args).toEqual(["batch-active", 3]);
          const next: TaskSummary = {
            ...serverTasks[0]!,
            updated_at: 4,
            uncertain_count: 0,
            candidates: serverTasks[0]!.candidates.map((cand) =>
              cand.candidate_index === 3
                ? makeCandidateSummary(3, "abandoned", { updated_at: 4, allowed_actions: [] })
                : cand,
            ),
          };
          serverTasks = [next];
          return structuredClone(next);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    const dock = await openNodeDock("node-video");

    await waitFor(
      () => Boolean(queryIn(dock, "configuration-task-candidate-strip-batch-active")),
      "candidate status strip in active task bar",
    );
    expect(queryIn(dock, "task-candidate-batch-active-0")).toBeNull();

    await click(byIn(dock, "task-candidates-toggle-batch-active"));
    await waitFor(
      () => Boolean(queryIn(dock, "task-candidate-batch-active-0")),
      "expanded candidate rows",
    );
    expect(byIn(dock, "task-candidate-batch-active-0").textContent).toContain("V1");
    expect(byIn(dock, "task-candidate-batch-active-3").textContent).toContain(
      "等待远端取消确认超时",
    );

    // 发起候选 #2 取消后，任务级取消按钮须禁用；兄弟候选 #3 的撤回仍可并发执行
    await click(byIn(dock, "task-candidate-action-cancel-batch-active-1"));
    await waitFor(
      () => byIn<HTMLButtonElement>(dock, "dock-task-action-cancel").disabled,
      "task-level cancel disabled while candidate action in flight",
    );
    expect(
      byIn<HTMLButtonElement>(dock, "task-candidate-action-withdraw-batch-active-2").disabled,
    ).toBe(false);

    await click(byIn(dock, "task-candidate-action-withdraw-batch-active-2"));
    await waitFor(
      () =>
        byIn(dock, "task-candidate-batch-active-2").getAttribute("data-candidate-status") ===
        "cancelled",
      "candidate 2 withdrawn concurrently",
    );

    // 候选 #4 刷新失败显示行内错误并可单独关闭
    await click(byIn(dock, "task-candidate-action-refresh-batch-active-3"));
    await waitFor(
      () => Boolean(queryIn(dock, "task-candidate-error-batch-active-3")),
      "candidate 3 inline refresh error",
    );
    expect(byIn(dock, "task-candidate-error-batch-active-3").textContent).toContain(
      "重新查询失败：任务操作失败，请重试",
    );
    await click(
      byIn(dock, "task-candidate-error-batch-active-3").querySelector<HTMLButtonElement>(
        "button[aria-label^='关闭']",
      )!,
    );
    await waitFor(
      () => queryIn(dock, "task-candidate-error-batch-active-3") === null,
      "candidate 3 error dismissed",
    );

    // 完成候选 #2 取消，验证行内受理提示
    const afterCancel: TaskSummary = {
      ...serverTasks[0]!,
      updated_at: 3,
      candidates: serverTasks[0]!.candidates.map((cand) =>
        cand.candidate_index === 1
          ? makeCandidateSummary(1, "running", {
              updated_at: 3,
              allowed_actions: ["refresh", "abandon"],
            })
          : cand,
      ),
    };
    serverTasks = [afterCancel];
    await act(async () => {
      cancelGate.resolve(afterCancel);
      await cancelGate.promise;
    });
    await waitFor(
      () => Boolean(queryIn(dock, "task-candidate-notice-batch-active-1")),
      "candidate 1 cancel accepted notice",
    );
    expect(byIn(dock, "task-candidate-notice-batch-active-1").textContent).toContain("取消请求已受理");
    await click(
      byIn(dock, "task-candidate-notice-batch-active-1").querySelector<HTMLButtonElement>(
        "button[aria-label^='关闭']",
      )!,
    );
    await flushMicrotasks(2);
    expect(queryIn(dock, "task-candidate-notice-batch-active-1")).toBeNull();

    // 候选 #4 放弃打开共享单候选弹窗并仅放弃候选 #4
    await click(byIn(dock, "task-candidate-action-abandon-batch-active-3"));
    await waitFor(
      () => Boolean(view.queryTestID("task-abandon-dialog")),
      "shared abandon dialog opened",
    );
    expect(view.byTestID("task-abandon-dialog").textContent).toContain("候选 #4");
    await click(view.byTestID("task-abandon-confirm"));
    await waitFor(() => view.queryTestID("task-abandon-dialog") === null, "abandon dialog closed");
    await waitFor(
      () =>
        byIn(dock, "task-candidate-batch-active-3").getAttribute("data-candidate-status") ===
        "abandoned",
      "candidate 3 abandoned",
    );
    expect(
      byIn(dock, "task-candidate-batch-active-1").getAttribute("data-candidate-status"),
    ).toBe("running");

    await view.unmount();
  });

  test("partial_succeeded summary bar shows strip, breakdown, retry_failed with inline error, and preserves expansion on reopen", async () => {
    const project = makeProject({ name: "部分成功重试", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-img",
        project_id: project.id,
        type: "image",
        name: "海报 01",
        name_is_auto: false,
      },
    });
    const partial = makeTaskSummary({
      id: "batch-partial",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "image",
      model_id: "image-pro",
      status: "partial_succeeded",
      requested_count: 2,
      execution_mode: "native_batch",
      succeeded_count: 1,
      failed_count: 1,
      error_code: "request_timeout",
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

    let serverTasks = [partial];
    let retryAttempt = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: serverTasks,
      configs: { "node-img": makeConfig({ prompt: "部分成功重试" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Generation.RetryFailedCandidates") {
          expect(args).toEqual(["batch-partial"]);
          retryAttempt += 1;
          if (retryAttempt === 1) {
            throw new Error('kurobako_err:{"code":"retry_model_binding_changed"}');
          }
          const reopened: TaskSummary = {
            ...partial,
            status: "pending",
            failed_count: 0,
            error_code: "",
            allowed_actions: ["withdraw"],
            updated_at: 11,
            candidates: [
              partial.candidates[0]!,
              makeCandidateSummary(1, "pending", { updated_at: 11, allowed_actions: ["withdraw"] }),
            ],
          };
          serverTasks = [reopened];
          return structuredClone(reopened);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    const dock = await openNodeDock("node-img");

    await waitFor(
      () => Boolean(queryIn(dock, "configuration-task-partial-summary")),
      "partial summary bar",
    );
    const partialBar = byIn(dock, "configuration-task-partial-summary");
    expect(queryIn(partialBar, "configuration-task-candidate-strip-batch-partial")).not.toBeNull();
    expect(queryIn(partialBar, "task-candidate-batch-partial-0")).toBeNull();
    expect(byIn(partialBar, "dock-task-action-retry_failed").textContent).toBe("重试失败");

    await click(byIn(partialBar, "task-candidates-toggle-batch-partial"));
    await waitFor(
      () => Boolean(queryIn(partialBar, "task-candidate-batch-partial-1")),
      "expanded partial candidates",
    );
    expect(byIn(partialBar, "task-candidates-toggle-batch-partial").textContent).toContain(
      "1/2 成功",
    );
    expect(byIn(partialBar, "task-candidate-action-retry-batch-partial-1").textContent).toBe("重试");

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(byIn(partialBar, "dock-task-action-retry_failed").textContent).toBe("Retry failed");
    expect(byIn(partialBar, "task-candidates-toggle-batch-partial").textContent).toContain(
      "Candidates",
    );
    expect(byIn(partialBar, "task-candidates-toggle-batch-partial").textContent).toContain(
      "1/2 succeeded",
    );
    expect(byIn(partialBar, "task-candidate-action-retry-batch-partial-1").textContent).toBe(
      "Retry",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 首次重试预检失败：保留部分成功摘要条、重试失败按钮与已展开候选明细
    await click(byIn(partialBar, "dock-task-action-retry_failed"));
    await waitFor(
      () => Boolean(queryIn(dock, "task-action-error-batch-partial")),
      "inline retry_failed error",
    );
    expect(queryIn(dock, "configuration-task-partial-summary")).not.toBeNull();
    expect(queryIn(dock, "dock-task-action-retry_failed")).not.toBeNull();
    expect(queryIn(dock, "task-candidate-batch-partial-1")).not.toBeNull();

    // 再次重试成功：原地重开为 pending 并保持候选明细展开
    await click(byIn(dock, "dock-task-action-retry_failed"));
    await waitFor(
      () => queryIn(dock, "configuration-task-bar")?.getAttribute("data-task-status") === "pending",
      "reopened active task bar",
    );
    expect(queryIn(dock, "task-candidate-batch-partial-1")).not.toBeNull();
    expect(
      byIn(dock, "task-candidate-batch-partial-1").getAttribute("data-candidate-status"),
    ).toBe("pending");

    await view.unmount();
  });

  test("multi-candidate failed task shows failed summary bar, retry_failed, guidance, and single-candidate retry", async () => {
    const project = makeProject({ name: "多候选全败重试", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-fail",
        project_id: project.id,
        type: "image",
        name: "海报 02",
        name_is_auto: false,
      },
    });
    const failed = makeTaskSummary({
      id: "batch-failed",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "image",
      model_id: "image-pro",
      status: "failed",
      requested_count: 2,
      execution_mode: "fanout",
      succeeded_count: 0,
      failed_count: 2,
      error_code: "auth_failed",
      allowed_actions: ["retry_failed"],
      updated_at: 20,
      candidates: [
        makeCandidateSummary(0, "failed", {
          updated_at: 20,
          error_code: "auth_failed",
          allowed_actions: ["retry"],
        }),
        makeCandidateSummary(1, "failed", {
          updated_at: 19,
          error_code: "auth_failed",
          allowed_actions: ["retry"],
        }),
      ],
    });

    let serverTasks = [failed];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: serverTasks,
      configs: { "node-fail": makeConfig({ prompt: "全败重试" }) },
      handle: async (method, args) => {
        if (method === "Generation.ListProjectTasks") return structuredClone(serverTasks);
        if (method === "Generation.RetryFailedCandidates") {
          throw new Error('kurobako_err:{"code":"retry_model_binding_changed"}');
        }
        if (method === "Generation.RetryCandidate") {
          expect(args).toEqual(["batch-failed", 0]);
          const reopened: TaskSummary = {
            ...failed,
            status: "pending",
            failed_count: 1,
            error_code: "",
            allowed_actions: ["withdraw"],
            updated_at: 21,
            candidates: [
              makeCandidateSummary(0, "pending", { updated_at: 21, allowed_actions: ["withdraw"] }),
              failed.candidates[1]!,
            ],
          };
          serverTasks = [reopened];
          return structuredClone(reopened);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    const dock = await openNodeDock("node-fail");

    await waitFor(
      () => Boolean(queryIn(dock, "configuration-task-failed-summary")),
      "multi-candidate failed summary bar",
    );
    const failedBar = byIn(dock, "configuration-task-failed-summary");
    expect(queryIn(dock, "configuration-task-candidate-strip-batch-failed")).not.toBeNull();
    expect(queryIn(dock, "task-candidate-batch-failed-0")).toBeNull();
    expect(byIn(dock, "dock-task-action-retry_failed").textContent).toBe("重试失败");

    // 固定顶区仅保留紧凑失败汇总条，失败指引随表单滚动并保持全部交互
    const guidance = byIn(dock, "task-failure-guidance-batch-failed");
    expect(guidance.closest(".configuration-scroll-body")).not.toBeNull();
    expect(failedBar.contains(guidance)).toBe(false);
    expect(guidance.textContent).toContain("检查供应商的 API Key 与连接信息后重新提交");
    const detailsToggle = byIn(guidance, "task-failure-details-batch-failed").querySelector<HTMLButtonElement>(
      "button",
    )!;
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    await click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(byIn(guidance, "task-failure-details-batch-failed").textContent).toContain(
      "鉴权失败或 API Key 无效",
    );
    await click(byIn(guidance, "task-failure-providers-batch-failed"));
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="settings-modal"]')),
      "provider settings opened from inline failure guidance",
    );
    expect(
      document
        .querySelector('[data-testid="settings-nav-providers"]')
        ?.getAttribute("aria-current"),
    ).toBe("page");
    await click(document.querySelector<HTMLElement>('[data-testid="settings-close-button"]')!);
    await waitFor(
      () => !document.querySelector('[data-testid="settings-modal"]'),
      "provider settings closed",
    );

    // 任务级重试失败预检报错后，摘要条、明细与失败指引均保持挂载
    await click(byIn(dock, "dock-task-action-retry_failed"));
    await waitFor(
      () => Boolean(queryIn(dock, "task-action-error-batch-failed")),
      "inline error on failed batch",
    );
    expect(queryIn(dock, "configuration-task-failed-summary")).not.toBeNull();
    expect(queryIn(dock, "dock-task-action-retry_failed")).not.toBeNull();
    expect(queryIn(dock, "task-failure-guidance-batch-failed")).not.toBeNull();

    // 展开并仅重试候选 #1
    await click(byIn(dock, "task-candidates-toggle-batch-failed"));
    await waitFor(
      () => Boolean(queryIn(dock, "task-candidate-action-retry-batch-failed-0")),
      "candidate 0 retry button",
    );
    await click(byIn(dock, "task-candidate-action-retry-batch-failed-0"));
    await waitFor(
      () => queryIn(dock, "configuration-task-bar")?.getAttribute("data-task-status") === "pending",
      "failed batch reopened via single-candidate retry",
    );
    expect(
      byIn(dock, "task-candidate-batch-failed-0").getAttribute("data-candidate-status"),
    ).toBe("pending");
    expect(
      byIn(dock, "task-candidate-batch-failed-1").getAttribute("data-candidate-status"),
    ).toBe("failed");

    await view.unmount();
  });

  test("single-candidate failed task keeps failure guidance in the fixed panel header", async () => {
    const project = makeProject({ name: "单候选失败指引", node_count: 1 });
    const node = makeCanvasNode({
      node: {
        id: "node-single-fail",
        project_id: project.id,
        type: "image",
        name: "海报 03",
        name_is_auto: false,
      },
    });
    const failed = makeTaskSummary({
      id: "single-dock-failed",
      project_id: project.id,
      node_id: node.node.id,
      node_kind: "image",
      model_id: "image-pro",
      status: "failed",
      requested_count: 1,
      failed_count: 1,
      error_code: "auth_failed",
      allowed_actions: [],
      updated_at: 20,
      candidates: [
        makeCandidateSummary(0, "failed", {
          updated_at: 20,
          error_code: "auth_failed",
          allowed_actions: [],
        }),
      ],
    });
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [failed],
      configs: { "node-single-fail": makeConfig({ prompt: "单候选失败" }) },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    const dock = await openNodeDock("node-single-fail");
    await waitFor(
      () => Boolean(queryIn(dock, "task-failure-guidance-single-dock-failed")),
      "single-candidate failure guidance",
    );
    expect(queryIn(dock, "configuration-task-failed-summary")).toBeNull();
    const guidance = byIn(dock, "task-failure-guidance-single-dock-failed");
    expect(guidance.closest(".configuration-scroll-body")).toBeNull();
    expect(guidance.closest(".node-configuration")).toBe(dock);

    await view.unmount();
  });

  test("single-candidate and text-node tasks omit candidate strip, breakdown, and retry_failed", async () => {
    const taskControl: TaskActionController = {
      pendingTaskActions: {},
      taskActionErrors: {},
      taskActionNotices: {},
      onTaskAction: () => {},
      onDismissTaskFeedback: () => {},
      pendingCandidateActions: {},
      candidateActionErrors: {},
      candidateActionNotices: {},
      onCandidateAction: () => {},
      onDismissCandidateFeedback: () => {},
    };

    const singleRunning = makeTaskSummary({
      id: "single-run",
      node_kind: "image",
      status: "running",
      requested_count: 1,
      allowed_actions: ["refresh", "abandon"],
      candidates: [makeCandidateSummary(0, "running", { allowed_actions: ["refresh", "abandon"] })],
    });
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={singleRunning}
        latestTask={singleRunning}
        failureTask={null}
        taskActions={singleRunning.allowed_actions}
        pendingTaskAction={undefined}
        taskControl={taskControl}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("configuration-task-bar")).not.toBeNull();
    expect(view.queryTestID("configuration-task-candidate-strip-single-run")).toBeNull();
    expect(view.queryTestID("task-candidates-toggle-single-run")).toBeNull();
    expect(view.queryTestID("dock-task-action-retry_failed")).toBeNull();

    const singleFailed = makeTaskSummary({
      id: "single-fail",
      node_kind: "image",
      status: "failed",
      requested_count: 1,
      error_code: "request_timeout",
      allowed_actions: [],
      candidates: [makeCandidateSummary(0, "failed", { error_code: "request_timeout" })],
    });
    await view.rerender(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={singleFailed}
        failureTask={singleFailed}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={taskControl}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("configuration-task-failed-summary")).toBeNull();
    expect(view.queryTestID("configuration-task-candidate-strip-single-fail")).toBeNull();
    expect(view.queryTestID("task-candidates-toggle-single-fail")).toBeNull();
    expect(view.queryTestID("dock-task-action-retry_failed")).toBeNull();
    expect(view.queryTestID("task-failure-guidance-single-fail")).not.toBeNull();
    expect(
      view.queryTestID("task-failure-guidance-single-fail")?.closest(".configuration-scroll-body"),
    ).toBeNull();

    const textDone = makeTaskSummary({
      id: "text-done",
      node_kind: "text",
      status: "succeeded",
      requested_count: 1,
      finish_reason: "length",
      allowed_actions: [],
    });
    await view.rerender(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={textDone}
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={taskControl}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("configuration-task-bar")).toBeNull();
    expect(view.queryTestID("text-length-hint")).not.toBeNull();

    const partialLocked = makeTaskSummary({
      id: "partial-locked",
      node_kind: "image",
      status: "partial_succeeded",
      requested_count: 2,
      succeeded_count: 1,
      failed_count: 1,
      allowed_actions: [],
      candidates: [
        makeCandidateSummary(0, "succeeded", { version_number: 1 }),
        makeCandidateSummary(1, "failed", { error_code: "request_timeout", allowed_actions: [] }),
      ],
    });
    await view.rerender(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={partialLocked}
        failureTask={null}
        taskActions={[]}
        pendingTaskAction={undefined}
        taskControl={taskControl}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.queryTestID("configuration-task-partial-summary")).not.toBeNull();
    expect(view.queryTestID("configuration-task-candidate-strip-partial-locked")).not.toBeNull();
    expect(view.queryTestID("task-candidates-toggle-partial-locked")).not.toBeNull();
    expect(view.queryTestID("dock-task-action-retry_failed")).toBeNull();
  });

  test("renders reopened historical task A cancel notice once and dismisses task A when newer completed task B exists", async () => {
    const notice = { action: "cancel" as const, outcome: "accepted" as const };
    const taskA = makeTaskSummary({
      id: "task-A",
      node_id: "node-1",
      node_kind: "video",
      status: "uncertain",
      requested_count: 2,
      created_at: 1,
      allowed_actions: ["refresh", "abandon"],
      candidates: [
        makeCandidateSummary(0, "succeeded", { version_number: 1 }),
        makeCandidateSummary(1, "uncertain", { allowed_actions: ["refresh", "abandon"] }),
      ],
    });
    const taskB = makeTaskSummary({
      id: "task-B",
      node_id: "node-1",
      node_kind: "video",
      status: "succeeded",
      requested_count: 1,
      created_at: 20,
      allowed_actions: [],
    });
    const onDismissTaskFeedback = mock(() => {});
    const onTaskActionNoticeDismiss = mock(() => {});
    const taskControl: TaskActionController = {
      pendingTaskActions: {},
      taskActionErrors: {},
      taskActionNotices: { [taskA.id]: notice },
      onTaskAction: () => {},
      onDismissTaskFeedback,
      pendingCandidateActions: {},
      candidateActionErrors: {},
      candidateActionNotices: {},
      onCandidateAction: () => {},
      onDismissCandidateFeedback: () => {},
    };

    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={taskA}
        latestTask={taskB}
        failureTask={null}
        taskActions={taskA.allowed_actions}
        pendingTaskAction={undefined}
        taskControl={taskControl}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={notice}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={onTaskActionNoticeDismiss}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.container.querySelectorAll('[role="status"][data-cancel-outcome]')).toHaveLength(1);
    expect(view.queryTestID("task-action-notice-task-A")).not.toBeNull();
    expect(view.queryTestID("task-action-notice-task-B")).toBeNull();
    await click(view.byTestID("task-action-notice-dismiss-task-A"));
    expect(onDismissTaskFeedback).toHaveBeenCalledWith("task-A");
    expect(onDismissTaskFeedback).not.toHaveBeenCalledWith("task-B");

    await view.rerender(
      <ConfigurationTaskFeedback
        activeTask={taskA}
        latestTask={taskB}
        failureTask={null}
        taskActions={taskA.allowed_actions}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={notice}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={onTaskActionNoticeDismiss}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.container.querySelectorAll('[role="status"][data-cancel-outcome]')).toHaveLength(1);
    expect(view.queryTestID("task-action-notice-task-A")).not.toBeNull();
    expect(view.queryTestID("task-action-notice-task-B")).toBeNull();
    await click(view.byTestID("task-action-notice-dismiss-task-A"));
    expect(onTaskActionNoticeDismiss).toHaveBeenCalledWith("task-A");
    expect(onTaskActionNoticeDismiss).not.toHaveBeenCalledWith("task-B");
  });
});
