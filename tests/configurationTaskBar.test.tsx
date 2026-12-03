import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { TaskSummary } from "@/mygo";
import type { Root } from "react-dom/client";

let taskBar: typeof import("@/features/configuration/ConfigurationTaskBar");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  taskBar = await import("@/features/configuration/ConfigurationTaskBar");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function task(): TaskSummary {
  return {
    id: "task-1",
    project_id: "project",
    node_id: "node-1",
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "image-model",
    status: "running",
    remote_task_id: "remote-1",
    supports_cancel: true,
    progress: 0.2,
    error_message: "",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
    finished_at: 0,
  };
}

function byTestID(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

test("the configuration task bar shows its own action failure and retries in place", async () => {
  const onTaskAction = mock(() => {});
  const onDismiss = mock(() => {});
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <taskBar.ConfigurationTaskBar
          task={task()}
          taskActions={["refresh", "abandon"]}
          pendingTaskAction={undefined}
          onTaskAction={onTaskAction}
          taskActionError={{ action: "refresh", message: "远端状态暂不可用" }}
          onTaskActionErrorDismiss={onDismiss}
        />,
      ),
    );
    expect(byTestID("task-action-error-task-1")?.textContent).toContain(
      "重新查询失败：远端状态暂不可用",
    );
    expect(byTestID("task-action-error-retry-task-1")?.textContent).toBe("重新查询");
    await act(async () => byTestID("task-action-error-retry-task-1")!.click());
    expect(onTaskAction).toHaveBeenCalledWith("refresh", "task-1");
    await act(async () => byTestID("task-action-error-dismiss-task-1")!.click());
    expect(onDismiss).toHaveBeenCalledWith("task-1");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("keeps a terminal task action error visible with dismiss but without an invalid retry", async () => {
  const onTaskAction = mock(() => {});
  const onDismiss = mock(() => {});
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <taskBar.ConfigurationTaskBar
          task={{ ...task(), status: "cancelled" }}
          taskActions={[]}
          pendingTaskAction={undefined}
          onTaskAction={onTaskAction}
          taskActionError={{ action: "refresh", message: "远端状态暂不可用" }}
          onTaskActionErrorDismiss={onDismiss}
        />,
      ),
    );
    expect(byTestID("task-action-error-task-1")?.textContent).toContain(
      "重新查询失败：远端状态暂不可用",
    );
    expect(byTestID("task-action-error-retry-task-1")).toBeNull();
    await act(async () => byTestID("task-action-error-dismiss-task-1")!.click());
    expect(onDismiss).toHaveBeenCalledWith("task-1");
    expect(onTaskAction).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
