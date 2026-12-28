import { act } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ConfigurationTaskBar } from "@/features/configuration/configurationPanelView";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, render, waitFor } from "./helpers/dom";
import { makeProject, makeTaskSummary, makeTaskUnit } from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(async () => {
  await cleanupDom();
  await act(async () => {
    resetLocaleForTest();
  });
});

function runningTextTask(projectID: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return makeTaskSummary({
    id: "task-stop",
    project_id: projectID,
    node_id: "node-text",
    node_kind: "text",
    model_id: "text-model",
    status: "running",
    submit_evidence: "accepted",
    allowed_actions: ["stop"],
    ...overrides,
  });
}

function cancelledTask(task: TaskSummary): TaskSummary {
  return {
    ...task,
    status: "cancelled",
    allowed_actions: [],
    finished_at: 42,
    updated_at: 42,
  };
}

function findCall(calls: Array<{ method: string; args: unknown[] }>, method: string) {
  return calls.find((entry) => entry.method === method);
}

describe("text stop decision dialog", () => {
  test("task list stop opens the decision dialog and keep resolves through IPC", async () => {
    const project = makeProject({ id: "project-stop", name: "画布" });
    const running = runningTextTask(project.id);
    let serverTasks = [running];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.StopTextTask") {
          return {
            outcome: "awaiting_decision",
            task: structuredClone(running),
            frozen_text: "完整生成正文",
          };
        }
        if (method === "Generation.ResolveStoppedTextTask") {
          if (String(args[1]) === "keep") {
            serverTasks = [cancelledTask(running)];
            return structuredClone(serverTasks[0]);
          }
          return structuredClone(running);
        }
        if (method === "Generation.AttachTextTaskStream") {
          return {
            attached: false,
            task_id: String(args[0]),
            node_id: "",
            phase: "closed",
            snapshot_seq: 0,
            text: "",
            reasoning: "",
            started_at: 0,
          };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => view.queryTestID("task-summary-active") !== null, "active task badge");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => view.queryTestID("task-action-stop-task-stop") !== null,
      "stop action button",
    );
    await click(view.byTestID("task-action-stop-task-stop"));

    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") !== null,
      "stop decision dialog",
    );
    expect(view.byTestID("text-stop-decision-dialog").textContent).toContain("保留生成的正文？");
    expect(view.byTestID("text-stop-decision-preview").textContent).toBe("完整生成正文");
    expect(view.byTestID("text-stop-decision-keep").textContent).toBe("保留并覆盖");
    expect(view.byTestID("text-stop-decision-restore").textContent).toBe("还原原正文");
    expect(findCall(backend.calls, "Generation.StopTextTask")?.args).toEqual(["task-stop"]);

    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("text-stop-decision-dialog").textContent).toContain(
      "Keep the generated text?",
    );
    expect(view.byTestID("text-stop-decision-keep").textContent).toBe("Keep and overwrite");
    expect(view.byTestID("text-stop-decision-restore").textContent).toBe("Restore original");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    await click(view.byTestID("text-stop-decision-keep"));
    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") === null,
      "stop decision dialog close",
    );
    expect(findCall(backend.calls, "Generation.ResolveStoppedTextTask")?.args).toEqual([
      "task-stop",
      "keep",
    ]);
    await waitFor(() => view.queryTestID("task-summary-active") === null, "cancelled task summary");
  });

  test("resolve failure stays open and retry can restore the original text", async () => {
    const project = makeProject({ id: "project-restore", name: "画布" });
    const running = runningTextTask(project.id, { id: "task-restore", node_id: "node-restore" });
    let serverTasks = [running];
    let resolveAttempts = 0;
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.StopTextTask") {
          return {
            outcome: "awaiting_decision",
            task: structuredClone(running),
            frozen_text: "待决定的生成正文",
          };
        }
        if (method === "Generation.ResolveStoppedTextTask") {
          resolveAttempts += 1;
          if (resolveAttempts === 1) {
            throw new Error('kurobako_err:{"code":"task_state_conflict"}');
          }
          if (String(args[1]) === "restore") {
            serverTasks = [cancelledTask(running)];
            return structuredClone(serverTasks[0]);
          }
          return structuredClone(running);
        }
        if (method === "Generation.AttachTextTaskStream") {
          return {
            attached: false,
            task_id: String(args[0]),
            node_id: "",
            phase: "closed",
            snapshot_seq: 0,
            text: "",
            reasoning: "",
            started_at: 0,
          };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => view.queryTestID("task-summary-active") !== null, "active task badge");
    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => view.queryTestID("task-action-stop-task-restore") !== null,
      "stop action button",
    );
    await click(view.byTestID("task-action-stop-task-restore"));
    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") !== null,
      "stop decision dialog",
    );
    expect(view.byTestID("text-stop-decision-preview").textContent).toBe("待决定的生成正文");

    await click(view.byTestID("text-stop-decision-restore"));
    await waitFor(
      () => view.queryTestID("text-stop-decision-error") !== null,
      "resolve error alert",
    );
    expect(view.byTestID("text-stop-decision-error").textContent).toBe("任务状态已更新");
    expect(view.queryTestID("text-stop-decision-dialog")).not.toBeNull();
    expect(view.byTestID<HTMLButtonElement>("text-stop-decision-restore").disabled).toBe(false);

    await click(view.byTestID("text-stop-decision-restore"));
    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") === null,
      "stop decision dialog close after retry",
    );
    const resolveCalls = backend.calls.filter(
      (entry) => entry.method === "Generation.ResolveStoppedTextTask",
    );
    expect(resolveCalls.map((entry) => entry.args)).toEqual([
      ["task-restore", "restore"],
      ["task-restore", "restore"],
    ]);
    expect(resolveAttempts).toBe(2);
    await waitFor(() => view.queryTestID("task-summary-active") === null, "cancelled task summary");
  });

  test("generation panel task bar shows stop and delegates to the workspace action", async () => {
    const task = makeTaskUnit(runningTextTask("project-panel", {
      id: "task-panel",
      node_id: "node-panel",
    }));
    const onTaskAction = mock(() => {});
    const view = await render(
      <ConfigurationTaskBar
        task={task}
        taskActions={["stop"]}
        pendingTaskAction={undefined}
        onTaskAction={onTaskAction}
        taskActionError={undefined}
        onTaskActionErrorDismiss={() => {}}
        onTaskActionNoticeDismiss={() => {}}
      />,
    );
    const stopButton = view.byTestID("dock-task-action-stop");
    expect(stopButton.textContent).toBe("停止");
    await click(stopButton);
    expect(onTaskAction).toHaveBeenCalledWith("stop", task);
  });

  test("re-entering a project restores the awaiting decision dialog from AttachTextTaskStream", async () => {
    const firstProject = makeProject({ id: "project-first", name: "项目一" });
    const firstBackend = createWorkspaceBackend({ project: firstProject });
    const firstView = await mountWorkspace({ mygo: firstBackend.mygo, project: firstProject });
    await waitFor(
      () => firstView.queryTestID("task-list-trigger") !== null,
      "first project mounted",
    );
    await firstView.unmount();

    const project = makeProject({ id: "project-reenter", name: "项目二" });
    const running = runningTextTask(project.id, {
      id: "task-reenter",
      node_id: "node-reenter",
    });
    let serverTasks = [running];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.AttachTextTaskStream") {
          return {
            attached: true,
            task_id: String(args[0]),
            node_id: "node-reenter",
            phase: "awaiting_decision",
            snapshot_seq: 3,
            text: "已发布片段",
            reasoning: "",
            started_at: 1,
            frozen_text: "跨项目重进的完整冻结正文",
          };
        }
        if (method === "Generation.ResolveStoppedTextTask") {
          if (String(args[1]) === "restore") {
            serverTasks = [cancelledTask(running)];
            return structuredClone(serverTasks[0]);
          }
          return structuredClone(running);
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") !== null,
      "restored stop decision dialog",
    );
    expect(
      findCall(backend.calls, "Generation.AttachTextTaskStream")?.args,
    ).toEqual(["task-reenter"]);
    expect(view.byTestID("text-stop-decision-preview").textContent).toBe(
      "跨项目重进的完整冻结正文",
    );
    expect(findCall(backend.calls, "Generation.StopTextTask")).toBeUndefined();
    expect(view.byTestID("text-stop-decision-dialog").textContent).toContain("保留生成的正文？");

    await click(view.byTestID("text-stop-decision-restore"));
    await waitFor(
      () => view.queryTestID("text-stop-decision-dialog") === null,
      "restored dialog resolved",
    );
    expect(findCall(backend.calls, "Generation.ResolveStoppedTextTask")?.args).toEqual([
      "task-reenter",
      "restore",
    ]);
    await waitFor(() => view.queryTestID("task-summary-active") === null, "cancelled task summary");
  });
});
