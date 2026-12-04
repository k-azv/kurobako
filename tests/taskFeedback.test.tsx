import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { TaskSummary } from "@/mygo";
import type { Root } from "react-dom/client";

let feedback: typeof import("@/components/tasks/TaskFeedback");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  feedback = await import("@/components/tasks/TaskFeedback");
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
    node_kind: "image",
    provider_id: "provider-1",
    model_id: "image-model",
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

async function render(element: React.ReactNode): Promise<{
  container: HTMLElement;
  root: Root;
}> {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(element));
  return { container, root };
}

async function unmount(container: HTMLElement, root: Root): Promise<void> {
  await act(async () => root.unmount());
  container.remove();
}

function byTestID(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

test("task action errors show the failed action and offer retry plus explicit dismissal", async () => {
  const onRetry = mock(() => {});
  const onDismiss = mock(() => {});
  const rendered = await render(
    <feedback.TaskActionErrorNotice
      task={task("queued")}
      failure={{ action: "cancel", message: "任务正在处理中，请稍后再试" }}
      onRetry={onRetry}
      onDismiss={onDismiss}
    />,
  );
  try {
    expect(byTestID("task-action-error-task-1")?.textContent).toContain(
      "取消失败：任务正在处理中，请稍后再试",
    );
    await act(async () => byTestID("task-action-error-retry-task-1")!.click());
    expect(onRetry).toHaveBeenCalledWith("cancel", "task-1");
    await act(async () => byTestID("task-action-error-dismiss-task-1")!.click());
    expect(onDismiss).toHaveBeenCalledWith("task-1");
  } finally {
    await unmount(rendered.container, rendered.root);
  }
});

test("task action errors stop offering retry once the task phase no longer allows the action", async () => {
  const rendered = await render(
    <feedback.TaskActionErrorNotice
      task={task("succeeded")}
      failure={{ action: "cancel", message: "任务正在处理中，请稍后再试" }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  try {
    expect(byTestID("task-action-error-retry-task-1")).toBeNull();
    expect(byTestID("task-action-error-dismiss-task-1")).not.toBeNull();
  } finally {
    await unmount(rendered.container, rendered.root);
  }
});

test("input failures open the draft without a resubmit action", async () => {
  const onEditDraft = mock(() => {});
  const rendered = await render(
    <feedback.TaskFailureGuidance
      task={task("failed", { error_message: "参考图数量超出上限" })}
      onEditDraft={onEditDraft}
      onOpenProviders={() => {}}
    />,
  );
  try {
    expect(byTestID("task-failure-guidance-task-1")?.textContent).toContain(
      "检查提示词、输入模式与参考素材配额后重新提交",
    );
    expect(byTestID("task-failure-providers-task-1")).toBeNull();
    expect(byTestID("task-failure-resubmit-task-1")).toBeNull();
    expect(byTestID("task-failure-details-task-1")?.textContent).toContain(
      "参考图数量超出上限",
    );
    await act(async () => byTestID("task-failure-edit-draft-task-1")!.click());
    expect(onEditDraft).toHaveBeenCalledWith("node-1");
  } finally {
    await unmount(rendered.container, rendered.root);
  }
});

test("credential and connection failures also open the draft", async () => {
  const credentialDraft = mock(() => {});
  const credential = await render(
    <feedback.TaskFailureGuidance
      task={task("failed", { error_message: "服务商 API Key 无效" })}
      onEditDraft={credentialDraft}
      onOpenProviders={() => {}}
    />,
  );
  const connectionDraft = mock(() => {});
  const connection = await render(
    <feedback.TaskFailureGuidance
      task={task("failed", { error_message: "网络连接超时" })}
      onEditDraft={connectionDraft}
    />,
  );
  try {
    const credentialButton = credential.container.querySelector<HTMLButtonElement>(
      '[data-testid="task-failure-edit-draft-task-1"]',
    );
    const connectionButton = connection.container.querySelector<HTMLButtonElement>(
      '[data-testid="task-failure-edit-draft-task-1"]',
    );
    expect(credential.container.querySelector('[data-testid="task-failure-resubmit-task-1"]'))
      .toBeNull();
    expect(connectionButton).not.toBeNull();
    await act(async () => credentialButton!.click());
    await act(async () => connectionButton!.click());
    expect(credentialDraft).toHaveBeenCalledWith("node-1");
    expect(connectionDraft).toHaveBeenCalledWith("node-1");
  } finally {
    await unmount(credential.container, credential.root);
    await unmount(connection.container, connection.root);
  }
});

test("credential failures link to provider management", async () => {
  const onOpenProviders = mock(() => {});
  const rendered = await render(
    <feedback.TaskFailureGuidance
      task={task("failed", { error_message: "服务商 API Key 无效" })}
      onEditDraft={() => {}}
      onOpenProviders={onOpenProviders}
    />,
  );
  try {
    expect(byTestID("task-failure-guidance-task-1")?.textContent).toContain(
      "检查服务商的 API Key 与连接信息后重新提交",
    );
    expect(byTestID("task-failure-edit-draft-task-1")).not.toBeNull();
    await act(async () => byTestID("task-failure-providers-task-1")!.click());
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
  } finally {
    await unmount(rendered.container, rendered.root);
  }
});

test("the configuration dock shows failure guidance without draft or resubmit actions", async () => {
  const rendered = await render(
    <feedback.TaskFailureGuidance
      task={task("failed", { error_message: "服务商 API Key 无效" })}
      onOpenProviders={() => {}}
    />,
  );
  try {
    expect(byTestID("task-failure-guidance-task-1")?.textContent).toContain(
      "检查服务商的 API Key 与连接信息后重新提交",
    );
    expect(byTestID("task-failure-edit-draft-task-1")).toBeNull();
    expect(byTestID("task-failure-resubmit-task-1")).toBeNull();
    expect(byTestID("task-failure-providers-task-1")).not.toBeNull();
  } finally {
    await unmount(rendered.container, rendered.root);
  }
});
