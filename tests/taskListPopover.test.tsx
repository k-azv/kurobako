import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { TaskSummary } from "@/mygo";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { Root } from "react-dom/client";

let taskList: typeof import("@/features/workspace/TaskListPopover");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  taskList = await import("@/features/workspace/TaskListPopover");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function task(
  id: string,
  status: TaskSummary["status"],
  createdAt: number,
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id,
    project_id: "project",
    node_id: `node-${id}`,
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "image-model",
    status,
    remote_task_id: "remote-1",
    supports_cancel: true,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: createdAt,
    updated_at: createdAt,
    finished_at: 0,
    ...overrides,
  };
}

function byTestID(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

test("the task list shows per-task action errors and failed-task recovery entry points", async () => {
  const active = task("active", "queued", 200);
  const failed = task("failed", "failed", 100, {
    node_id: "node-failed",
    error_message: "服务商 API Key 无效",
  });
  const inputFailed = task("input-failed", "failed", 50, {
    node_id: "node-input-failed",
    error_message: "参考图数量超出上限",
  });
  const view = deriveProjectTaskView([active, failed, inputFailed], new Set());
  const onAction = mock(() => {});
  const onDismissActionError = mock(() => {});
  const onFocusNode = mock(() => {});
  const onEditDraft = mock(() => {});
  const onRetryGeneration = mock(() => {});
  const onOpenProviders = mock(() => {});
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <taskList.TaskListPopover
          open
          onOpenChange={() => {}}
          view={view}
          pendingTaskActions={{}}
          taskActionErrors={{
            active: { action: "cancel", message: "任务正在处理中，请稍后再试" },
          }}
          taskListError=""
          onAction={onAction}
          onDismissActionError={onDismissActionError}
          onDismiss={() => {}}
          onClearFinished={() => {}}
          onFocusNode={onFocusNode}
          onEditDraft={onEditDraft}
          onRetryGeneration={onRetryGeneration}
          onOpenProviders={onOpenProviders}
        />,
      ),
    );
    await settle();

    expect(byTestID("task-action-error-active")?.textContent).toContain(
      "取消失败：任务正在处理中，请稍后再试",
    );
    await act(async () => byTestID("task-action-error-retry-active")!.click());
    expect(onAction).toHaveBeenCalledWith("cancel", "active");
    expect(onFocusNode).not.toHaveBeenCalled();
    await act(async () => byTestID("task-action-error-dismiss-active")!.click());
    expect(onDismissActionError).toHaveBeenCalledWith("active");

    expect(byTestID("task-failure-guidance-failed")?.textContent).toContain(
      "检查服务商的 API Key 与连接信息后重新提交",
    );
    await act(async () => byTestID("task-failure-providers-failed")!.click());
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
    await act(async () => byTestID("task-failure-edit-draft-input-failed")!.click());
    expect(onEditDraft).toHaveBeenCalledWith("node-input-failed");
    await act(async () => byTestID("task-failure-resubmit-failed")!.click());
    expect(onRetryGeneration).toHaveBeenCalledWith("node-failed");
    expect(onFocusNode).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
