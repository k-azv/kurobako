import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import type { TaskSummary } from "@/mygo";
import type { Root } from "react-dom/client";

let abandonDialog: typeof import("@/components/tasks/TaskAbandonDialog");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  abandonDialog = await import("@/components/tasks/TaskAbandonDialog");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function task(
  status: TaskSummary["status"],
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id: "task-1",
    project_id: "project",
    node_id: "node-1",
    node_kind: "video",
    provider_id: "provider-1",
    model_id: "video-model",
    status,
    remote_task_id: "remote-1",
    supports_cancel: true,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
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

test("refresh stays in the abandon dialog, disables actions while pending, and reports the latest task", async () => {
  const query = Promise.withResolvers<TaskSummary>();
  const onClose = mock(() => {});

  function Harness() {
    const [current, setCurrent] = useState(task("running"));
    return (
      <abandonDialog.TaskAbandonDialog
        open
        task={current}
        onClose={onClose}
        onRefresh={async () => {
          const updated = await query.promise;
          setCurrent(updated);
          return { task: updated };
        }}
        onConfirm={async () => ({})}
      />
    );
  }

  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    await settle();

    expect(byTestID("task-abandon-dialog")?.textContent).toContain("视频节点 · video-model");
    expect(byTestID("task-abandon-dialog")?.textContent).toContain(
      "仅解除当前节点锁定并停止本地跟踪，远端任务可能仍在继续运行与计费",
    );

    await act(async () => {
      byTestID("task-abandon-refresh")!.click();
      await Promise.resolve();
    });
    expect(byTestID<HTMLButtonElement>("task-abandon-refresh")?.disabled).toBe(true);
    expect(byTestID<HTMLButtonElement>("task-abandon-confirm")?.disabled).toBe(true);

    await act(async () => {
      query.resolve(
        task("uncertain", {
          error_message: "等待远端取消确认超时",
        }),
      );
      await query.promise;
    });
    await settle();
    expect(byTestID("task-abandon-dialog")?.textContent).toContain("待确认");
    expect(byTestID("task-abandon-dialog")?.textContent).toContain(
      "等待远端取消确认超时",
    );
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a terminal task closes the confirmation automatically", async () => {
  const onClose = mock(() => {});

  function Harness() {
    const [current, setCurrent] = useState(task("queued"));
    return (
      <>
        <button type="button" data-testid="finish-task" onClick={() => setCurrent(task("succeeded"))}>
          完成
        </button>
        <abandonDialog.TaskAbandonDialog
          open
          task={current}
          onClose={onClose}
          onRefresh={async () => ({ task: current })}
          onConfirm={async () => ({})}
        />
      </>
    );
  }

  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    await settle();
    await act(async () => byTestID("finish-task")!.click());
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("abandon failure stays available in the confirmation", async () => {
  const onClose = mock(() => {});
  const rendered = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = rendered.createRoot(container);
  try {
    await act(async () =>
      root.render(
        <abandonDialog.TaskAbandonDialog
          open
          task={task("uncertain")}
          onClose={onClose}
          onRefresh={async () => ({})}
          onConfirm={async () => ({ error: "任务正在处理中，请稍后再试" })}
        />,
      ),
    );
    await settle();
    await act(async () => {
      byTestID("task-abandon-confirm")!.click();
      await Promise.resolve();
    });
    await settle();
    expect(byTestID("task-abandon-action-error")?.textContent).toContain(
      "放弃跟踪失败：任务正在处理中，请稍后再试",
    );
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
