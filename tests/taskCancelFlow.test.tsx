import { act } from "react";
import { describe, expect, mock, test } from "bun:test";
import { ConfigurationTaskFeedback } from "@/features/configuration/configurationPanelView";
import { setLocaleForTest } from "@/lib/i18n";
import type { CancelOutcome, TaskSummary } from "@/mygo";
import { click, cleanupDom, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { makeCanvasNode, makeConfig, makeProject, makeTaskSummary, makeTaskUnit } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const project = makeProject({ name: "取消四态", node_count: 1 });
const node = makeCanvasNode({
  node: {
    id: "node-1",
    project_id: project.id,
    type: "video",
    name: "镜头 01",
    name_is_auto: false,
  },
});

const cancelableTask = (overrides: Partial<TaskSummary> = {}): TaskSummary =>
  makeTaskSummary({
    id: "task-cancel",
    project_id: project.id,
    node_id: "node-1",
    node_kind: "video",
    model_id: "video-model",
    status: "queued",
    cancel_capability: "queued_only",
    allowed_actions: ["cancel", "refresh", "abandon"],
    remote_task_id: "remote-1",
    ...overrides,
  });

describe("Configuration task cancellation feedback", () => {
  test("renders accepted notice in the active task bar, updates locale, and dismisses", async () => {
    const onDismiss = mock(() => {});
    const task = makeTaskUnit({
      id: "task-1",
      node_id: "node-1",
      model_id: "video-model",
      status: "uncertain",
      error_code: "cancel_timeout",
      remote_task_id: "remote-1",
      allowed_actions: ["refresh", "abandon"],
    });
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={task}
        latestTask={task}
        failureTask={null}
        taskActions={["refresh", "abandon"]}
        pendingTaskAction={undefined}
        onTaskAction={() => {}}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={{ action: "cancel", outcome: "accepted" }}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={onDismiss}
        onOpenProviders={() => {}}
      />,
    );
    const notice = view.byTestID("task-action-notice-task-1");
    expect(notice.textContent).toContain("取消请求已受理，远端状态尚未确认，请重新查询");
    expect(notice.getAttribute("data-cancel-outcome")).toBe("accepted");
    expect(view.byTestID("configuration-task-bar").getAttribute("data-task-status")).toBe(
      "uncertain",
    );
    await click(view.byTestID("task-action-notice-dismiss-task-1"));
    expect(onDismiss).toHaveBeenCalledWith("t:task-1");

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("task-action-notice-task-1").textContent).toContain(
      "Cancellation accepted; remote status is not confirmed yet. Recheck to refresh",
    );
    expect(view.byTestID("task-action-notice-dismiss-task-1").getAttribute("aria-label")).toBe(
      "Dismiss cancellation notice",
    );
  });

  test("renders unsupported notice alongside failure guidance for a terminal failed task", async () => {
    const onDismiss = mock(() => {});
    const failed = makeTaskUnit({
      id: "task-failed",
      node_id: "node-1",
      status: "failed",
      error_code: "remote_deleted",
      finished_at: 9,
      allowed_actions: [],
    });
    const view = await render(
      <ConfigurationTaskFeedback
        activeTask={undefined}
        latestTask={failed}
        failureTask={failed}
        taskActions={[]}
        pendingTaskAction={undefined}
        onTaskAction={undefined}
        taskActionError={undefined}
        taskActionErrorTask={undefined}
        taskActionNotice={{ action: "cancel", outcome: "unsupported_in_state" }}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={onDismiss}
        onOpenProviders={() => {}}
      />,
    );
    expect(view.byTestID("task-action-notice-task-failed").textContent).toContain(
      "远端任务已不可取消，已刷新为最新状态",
    );
    expect(view.queryTestID("task-failure-guidance-task-failed")).not.toBeNull();
    expect(view.queryTestID("configuration-task-bar")).toBeNull();
    await click(view.byTestID("task-action-notice-dismiss-task-failed"));
    expect(onDismiss).toHaveBeenCalledWith("t:task-failed");
  });
});

describe("Workspace cancellation outcomes", () => {
  test.each<
    [
      CancelOutcome,
      Partial<TaskSummary>,
      string | null,
      string,
    ]
  >([
    [
      "cancelled",
      { status: "cancelled", allowed_actions: [], finished_at: 9 },
      null,
      "已取消",
    ],
    [
      "accepted",
      {
        status: "uncertain",
        error_code: "cancel_timeout",
        allowed_actions: ["refresh", "abandon"],
      },
      "取消请求已受理，远端状态尚未确认，请重新查询",
      "待确认",
    ],
    [
      "already_completed",
      { status: "archiving", allowed_actions: ["abandon"] },
      "任务已完成，将改为归档产物",
      "归档中",
    ],
    [
      "unsupported_in_state",
      { status: "running", progress: 0.35, allowed_actions: ["refresh", "abandon"] },
      "远端任务已不可取消，已刷新为最新状态",
      "生成中 · 35%",
    ],
  ])(
    "refreshes task cache and shows %s feedback",
    async (outcome, returnedOverrides, noticeText, rowStatus) => {
      const initial = cancelableTask();
      const returned = {
        ...initial,
        ...returnedOverrides,
        updated_at: 2,
        finished_at: returnedOverrides.finished_at ?? 0,
      } as TaskSummary;
      let serverTasks = [initial];
      const backend = createWorkspaceBackend({
        project,
        nodes: [node],
        tasks: [initial],
        configs: { "node-1": makeConfig({ prompt: "取消测试" }) },
        handle: async (method, args) => {
          if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
          if (method === "Generation.CancelTask") {
            expect(args).toEqual([initial.id]);
            serverTasks = [returned];
            return { outcome, task: structuredClone(returned) };
          }
          return undefined;
        },
      });
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await click(view.byTestID("task-list-trigger"));
      await waitFor(
        () => Boolean(view.queryTestID(`task-action-cancel-${initial.id}`)),
        "cancel action",
      );
      await click(view.byTestID(`task-action-cancel-${initial.id}`));
      await waitFor(
        () => view.byTestID(`task-item-${initial.id}`).textContent?.includes(rowStatus) ?? false,
        `${outcome} row status`,
      );
      if (noticeText === null) {
        expect(view.queryTestID(`task-action-notice-${initial.id}`)).toBeNull();
      } else {
        await waitFor(
          () => Boolean(view.queryTestID(`task-action-notice-${initial.id}`)),
          `${outcome} notice`,
        );
        expect(view.byTestID(`task-action-notice-${initial.id}`).textContent).toContain(noticeText);
        if (outcome === "accepted") {
          await act(async () => {
            setLocaleForTest("en");
          });
          expect(view.byTestID(`task-action-notice-${initial.id}`).textContent).toContain(
            "Cancellation accepted; remote status is not confirmed yet. Recheck to refresh",
          );
          await act(async () => {
            setLocaleForTest("zh-Hans");
          });
        }
        await click(view.byTestID(`task-action-notice-dismiss-${initial.id}`));
        await flushMicrotasks(2);
        expect(view.queryTestID(`task-action-notice-${initial.id}`)).toBeNull();
      }
      expect(backend.calls.filter((entry) => entry.method === "Generation.CancelTask")).toHaveLength(
        1,
      );
      await view.unmount();
      await cleanupDom();
    },
  );

  test("failed unsupported outcome also surfaces the notice in the configuration dock", async () => {
    const initial = cancelableTask();
    const failed = cancelableTask({
      status: "failed",
      error_code: "remote_deleted",
      finished_at: 11,
      allowed_actions: [],
      updated_at: 2,
    });
    let serverTasks = [initial];
    const backend = createWorkspaceBackend({
      project,
      nodes: [node],
      tasks: [initial],
      configs: { "node-1": makeConfig({ prompt: "取消失败查看" }) },
      handle: async (method) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.CancelTask") {
          serverTasks = [failed];
          return { outcome: "unsupported_in_state", task: structuredClone(failed) };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID(`task-action-cancel-${initial.id}`)), "cancel");
    await click(view.byTestID(`task-action-cancel-${initial.id}`));
    await waitFor(
      () => Boolean(view.queryTestID(`task-action-notice-${initial.id}`)),
      "failed notice in list",
    );
    await click(view.byTestID(`task-failure-edit-config-${initial.id}`));
    const dock = (): HTMLElement | null => view.queryTestID("node-configuration-dock");
    await waitFor(() => Boolean(dock()), "configuration dock");
    await waitFor(
      () =>
        Boolean(
          dock()?.querySelector(`[data-testid="task-action-notice-${initial.id}"]`),
        ),
      "notice in configuration dock",
    );
    expect(
      dock()?.querySelector(`[data-testid="task-action-notice-${initial.id}"]`)?.textContent,
    ).toContain("远端任务已不可取消，已刷新为最新状态");
    expect(
      dock()?.querySelector(`[data-testid="task-failure-guidance-${initial.id}"]`),
    ).not.toBeNull();
    await click(dock()!.querySelector<HTMLButtonElement>(
      `[data-testid="task-action-notice-dismiss-${initial.id}"]`,
    )!);
    await flushMicrotasks(2);
    expect(
      dock()?.querySelector(`[data-testid="task-action-notice-${initial.id}"]`),
    ).toBeNull();
    await view.unmount();
    await cleanupDom();
  });
});
