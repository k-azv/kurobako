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

describe("text stop action", () => {
  test("task list stop cancels immediately without opening a decision dialog or attaching stream", async () => {
    const project = makeProject({ id: "project-stop", name: "画布" });
    const running = runningTextTask(project.id);
    let serverTasks = [running];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          const cloned = structuredClone(serverTasks);
          return { list_tasks: cloned, node_latest_tasks: cloned };
        }
        if (method === "Generation.StopTextTask") {
          serverTasks = [cancelledTask(running)];
          return {
            outcome: "cancelled_unchanged",
            task: structuredClone(serverTasks[0]),
          };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => view.queryTestID("task-summary-active") !== null, "active task badge");
    expect(findCall(backend.calls, "Generation.AttachTextTaskStream")).toBeUndefined();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => view.queryTestID("task-action-stop-task-stop") !== null,
      "stop action button",
    );
    await click(view.byTestID("task-action-stop-task-stop"));

    await waitFor(() => view.queryTestID("task-summary-active") === null, "cancelled task summary");
    expect(findCall(backend.calls, "Generation.StopTextTask")?.args).toEqual(["task-stop"]);
    expect(view.queryTestID("text-stop-decision-dialog")).toBeNull();
    expect(findCall(backend.calls, "Generation.ResolveStoppedTextTask")).toBeUndefined();
  });

  test("generation panel task bar shows stop and delegates to the workspace action", async () => {
    const task = makeTaskUnit(
      runningTextTask("project-panel", {
        id: "task-panel",
        node_id: "node-panel",
      }),
    );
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
});
