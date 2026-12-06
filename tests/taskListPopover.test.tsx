import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { MediaPreview, TaskSummary } from "@/mygo";
import { deriveProjectTaskView, taskStatusLabel } from "@/lib/taskState";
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

test("the task list shows per-task action errors and failed-task draft entry points", async () => {
  const active = task("active", "queued", 200);
  const failed = task("failed", "failed", 100, {
    node_id: "node-failed",
    error_message: "服务商 API Key 无效",
  });
  const inputFailed = task("input-failed", "failed", 50, {
    node_id: "node-input-failed",
    error_message: "参考图数量超出上限",
  });
  const connectionFailed = task("connection-failed", "failed", 25, {
    node_id: "node-connection-failed",
    error_message: "网络连接超时",
  });
  const view = deriveProjectTaskView(
    [active, failed, inputFailed, connectionFailed],
    new Set(),
  );
  const onAction = mock(() => {});
  const onDismissActionError = mock(() => {});
  const onFocusNode = mock(() => {});
  const onEditDraft = mock(() => {});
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
          nodeProjection={new Map()}
          canvasReadState="loading"
          onEditDraft={onEditDraft}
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
    await act(async () => byTestID("task-failure-edit-draft-failed")!.click());
    expect(onEditDraft).toHaveBeenLastCalledWith("node-failed");
    await act(async () => byTestID("task-failure-edit-draft-input-failed")!.click());
    expect(onEditDraft).toHaveBeenLastCalledWith("node-input-failed");
    await act(async () => byTestID("task-failure-edit-draft-connection-failed")!.click());
    expect(onEditDraft).toHaveBeenLastCalledWith("node-connection-failed");
    expect(byTestID("task-failure-resubmit-failed")).toBeNull();
    expect(byTestID("task-failure-resubmit-input-failed")).toBeNull();
    expect(byTestID("task-failure-resubmit-connection-failed")).toBeNull();
    expect(onFocusNode).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the batch clear action follows clearable completed records only", async () => {
  const succeeded = task("succeeded", "succeeded", 200);
  const failed = task("failed", "failed", 100);
  const view = deriveProjectTaskView([succeeded, failed], new Set());
  const onClearFinished = mock(() => {});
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
          taskActionErrors={{}}
          taskListError=""
          onAction={() => {}}
          onDismissActionError={() => {}}
          onDismiss={() => {}}
          onClearFinished={onClearFinished}
          onFocusNode={() => {}}
          nodeProjection={new Map()}
          canvasReadState="loading"
          onEditDraft={() => {}}
          onOpenProviders={() => {}}
        />,
      ),
    );
    await settle();

    const clearButton = byTestID("task-clear-all-finished");
    expect(clearButton).not.toBeNull();
    await act(async () => clearButton!.click());
    expect(onClearFinished).toHaveBeenCalledTimes(1);
    expect(byTestID("task-dismiss-failed")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("keeps per-task dismissal for failures without offering batch clear", async () => {
  const failed = task("failed", "failed", 100);
  const view = deriveProjectTaskView([failed], new Set());
  const onDismiss = mock((_taskID: string) => {});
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
          taskActionErrors={{}}
          taskListError=""
          onAction={() => {}}
          onDismissActionError={() => {}}
          onDismiss={onDismiss}
          onClearFinished={() => {}}
          onFocusNode={() => {}}
          nodeProjection={new Map()}
          canvasReadState="loading"
          onEditDraft={() => {}}
          onOpenProviders={() => {}}
        />,
      ),
    );
    await settle();

    expect(byTestID("task-clear-all-finished")).toBeNull();
    expect(byTestID("task-summary-failed")?.textContent).toContain("1");
    const dismiss = byTestID("task-dismiss-failed");
    expect(dismiss).not.toBeNull();
    await act(async () => dismiss!.click());
    expect(onDismiss).toHaveBeenCalledWith("failed");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

function mediaPreview(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: "http://127.0.0.1:41000/media/scene.png",
    size_bytes: 2048,
    width: 640,
    height: 360,
    has_metadata: false,
  };
}

test("task rows show live node identity, media, model and local submission time", async () => {
  const now = Date.now();
  const running = task("running", "running", now - 5_000, {
    node_id: "node-scene",
    model_id: "seedance-1.5",
    progress: 0.42,
  });
  const deletedNode = task("deleted-node", "failed", now - 60_000, {
    node_id: "node-deleted",
    error_message: "生成失败",
  });
  const view = deriveProjectTaskView([running, deletedNode], new Set());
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
          taskActionErrors={{}}
          taskListError=""
          onAction={() => {}}
          onDismissActionError={() => {}}
          onDismiss={() => {}}
          onClearFinished={() => {}}
          onFocusNode={() => {}}
          nodeProjection={
            new Map([
              [
                "node-scene",
                {
                  name: "镜头 02 · 转场推镜",
                  kind: "image" as const,
                  media: mediaPreview("镜头 02.png"),
                },
              ],
            ])
          }
          canvasReadState="ready"
          onEditDraft={() => {}}
          onOpenProviders={() => {}}
        />,
      ),
    );
    await settle();

    const runningRow = byTestID("task-item-running");
    expect(runningRow).not.toBeNull();
    expect(runningRow?.querySelector(".task-item-title")?.textContent).toBe("镜头 02 · 转场推镜");
    expect(runningRow?.querySelector(".task-item-model")?.textContent).toBe("seedance-1.5");
    expect(runningRow?.querySelector("time")?.textContent).toBe(
      taskList.formatTaskSubmittedAt(running.created_at),
    );
    expect(runningRow?.querySelector(".task-node-thumbnail img")?.getAttribute("src")).toBe(
      "http://127.0.0.1:41000/media/scene.png",
    );
    expect(runningRow?.querySelector(".task-node-thumbnail img")?.getAttribute("alt")).toBe("");

    const runningLabel = runningRow?.querySelector(".task-item-main")?.getAttribute("aria-label");
    expect(runningLabel).toContain("镜头 02 · 转场推镜");
    expect(runningLabel).toContain(taskStatusLabel(running));
    expect(runningLabel).toContain("seedance-1.5");

    const deletedRow = byTestID("task-item-deleted-node");
    expect(deletedRow?.querySelector(".task-item-title")?.textContent).toBe("图片节点");
    expect(deletedRow?.querySelector(".task-node-thumbnail")).not.toBeNull();
    expect(deletedRow?.querySelector(".task-item-removed")?.textContent).toBe("节点已移除");
    expect(deletedRow?.querySelector("button.task-item-main")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("removed nodes become read-only rows once the canvas projection is ready", async () => {
  const failed = task("failed", "failed", 100, {
    node_id: "node-gone",
    error_message: "服务商 API Key 无效",
  });
  const active = task("active", "queued", 200, {
    node_id: "node-gone-active",
    supports_cancel: true,
  });
  const view = deriveProjectTaskView([failed, active], new Set());
  const onFocusNode = mock(() => {});
  const onEditDraft = mock(() => {});
  const onOpenProviders = mock(() => {});
  const onDismiss = mock(() => {});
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
          taskActionErrors={{}}
          taskListError=""
          onAction={() => {}}
          onDismissActionError={() => {}}
          onDismiss={onDismiss}
          onClearFinished={() => {}}
          onFocusNode={onFocusNode}
          nodeProjection={new Map()}
          canvasReadState="ready"
          onEditDraft={onEditDraft}
          onOpenProviders={onOpenProviders}
        />,
      ),
    );
    await settle();

    const failedRow = byTestID("task-item-failed")!;
    const main = failedRow.querySelector(".task-item-main");
    expect(main?.tagName).toBe("DIV");
    expect(main?.textContent).toContain("节点已移除");
    expect(failedRow.querySelector(".task-item-status")?.textContent).toBe("失败");
    expect(failedRow.querySelector("button.task-item-main")).toBeNull();
    expect(byTestID("task-failure-guidance-failed")).not.toBeNull();
    expect(byTestID("task-failure-details-failed")?.textContent).toContain("服务商 API Key 无效");
    expect(byTestID("task-failure-edit-draft-failed")).toBeNull();
    expect(byTestID("task-failure-providers-failed")).not.toBeNull();
    expect(byTestID("task-action-cancel-active")).not.toBeNull();
    expect(byTestID("task-dismiss-failed")).not.toBeNull();

    await act(async () => failedRow.click());
    expect(onFocusNode).not.toHaveBeenCalled();
    expect(onEditDraft).not.toHaveBeenCalled();

    await act(async () => byTestID("task-failure-providers-failed")!.click());
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
    await act(async () => byTestID("task-dismiss-failed")!.click());
    expect(onDismiss).toHaveBeenCalledWith("failed");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("an unready projection keeps locate and draft entry available", async () => {
  const failed = task("failed", "failed", 100, {
    node_id: "node-pending",
    error_message: "参考图数量超出上限",
  });
  const view = deriveProjectTaskView([failed], new Set());
  const onFocusNode = mock(() => {});
  const onEditDraft = mock(() => {});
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
          taskActionErrors={{}}
          taskListError=""
          onAction={() => {}}
          onDismissActionError={() => {}}
          onDismiss={() => {}}
          onClearFinished={() => {}}
          onFocusNode={onFocusNode}
          nodeProjection={new Map()}
          canvasReadState="loading"
          onEditDraft={onEditDraft}
          onOpenProviders={() => {}}
        />,
      ),
    );
    await settle();

    const row = byTestID("task-item-failed")!;
    expect(row.querySelector(".task-item-removed")).toBeNull();
    const locate = row.querySelector<HTMLButtonElement>("button.task-item-main");
    expect(locate).not.toBeNull();
    await act(async () => locate!.click());
    expect(onFocusNode).toHaveBeenCalledWith("node-pending");
    await act(async () => byTestID("task-failure-edit-draft-failed")!.click());
    expect(onEditDraft).toHaveBeenCalledWith("node-pending");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("formats task submission time with a same-day or cross-day local pattern", () => {
  const now = new Date(2026, 4, 2, 12, 0).getTime();
  expect(taskList.formatTaskSubmittedAt(new Date(2026, 4, 2, 9, 5).getTime(), now)).toBe(
    "09:05",
  );
  expect(taskList.formatTaskSubmittedAt(new Date(2026, 4, 1, 23, 59).getTime(), now)).toBe(
    "05-01 23:59",
  );
});

test("video node thumbnail falls back to a metadata video preview when no poster URL is present", async () => {
  const { NodeThumbnail } = await import("@/components/NodeThumbnail");
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <NodeThumbnail
          kind="video"
          media={{
            name: "clip.mp4",
            mime_type: "video/mp4",
            media_url: "http://127.0.0.1:41000/media/clip.mp4",
            size_bytes: 1024,
            width: 1280,
            height: 720,
            duration_ms: 4000,
            fps: 24,
            has_metadata: false,
          }}
        />,
      ),
    );
    const video = container.querySelector<HTMLVideoElement>("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("http://127.0.0.1:41000/media/clip.mp4");
    expect(video?.getAttribute("preload")).toBe("metadata");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
