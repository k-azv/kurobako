import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { CanvasNode, NodeDraft, Project, TaskSummary } from "@/mygo";

let Workspace: typeof import("@/features/workspace/Workspace").Workspace;
let ProviderManagerProvider: typeof import("@/features/providers/ProviderManagerContext").ProviderManagerProvider;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ Workspace } = await import("@/features/workspace/Workspace"));
  ({ ProviderManagerProvider } = await import("@/features/providers/ProviderManagerContext"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

const project: Project = {
  id: "project",
  name: "失败任务",
  viewport: { x: 0, y: 0, zoom: 1 },
  node_count: 1,
  asset_count: 0,
  cover_media_url: "",
  cover_media_kind: "",
};

const canvasNode: CanvasNode = {
  node: {
    id: "node-1",
    project_id: project.id,
    type: "image",
    name: "镜头 01",
    name_is_auto: false,
    type_locked: false,
    current_asset_id: "",
    selected_version_id: "",
    next_version_number: 1,
    version_count: 0,
    text_body: "",
    node_references: [],
    draft_assets: [],
  },
  x: 120,
  y: 120,
  width: 224,
  height: 126,
  z_index: 1,
};

const draft: NodeDraft = {
  revision: 3,
  expected_revision: 3,
  provider_id: "provider",
  provider_name: "服务商",
  provider_available: true,
  model_id: "model",
  model_available: true,
  input_mode: "generate",
  prompt: "上次失败的提示词",
  params: {},
  param_stash: {},
  references: [],
  errors: [],
  warnings: [],
};

function task(status: TaskSummary["status"], overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "failed-task",
    project_id: project.id,
    node_id: "node-1",
    node_kind: "image",
    provider_id: "provider",
    model_id: "model",
    status,
    remote_task_id: "remote-1",
    supports_cancel: false,
    progress: 0,
    error_message: "",
    output_asset_id: "",
    created_at: 1,
    updated_at: 1,
    finished_at: 2,
    ...overrides,
  };
}

function createBackend() {
  const calls: string[] = [];
  const failureTask = task("failed", {
    error_message: "服务商 API Key 无效",
  });
  const mygo = {
    call: async (method: string) => {
      calls.push(method);
      switch (method) {
        case "Projects.GetCanvas":
          return { project, nodes: [structuredClone(canvasNode)] };
        case "Projects.GetCanvasPositions":
          return [];
        case "Generation.ListProjectTasks":
          return [structuredClone(failureTask)];
        case "Assets.RegisterMediaOrigin":
          return undefined;
        case "Nodes.GetNode":
          return structuredClone(canvasNode.node);
        case "Nodes.GetNodeDraft":
          return structuredClone(draft);
        case "Generation.ListModels":
          return [];
        case "Nodes.ValidateNodeDraft":
          return { valid: true, errors: [], warnings: [] };
        case "Nodes.SubmitNodeTask":
          return structuredClone(task("queued"));
        default:
          throw new Error(`unexpected call ${method}`);
      }
    },
    on: () => () => {},
  };
  return { mygo, calls, failureTask };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function mountWorkspace(mygo: unknown) {
  const globals = Object.assign(globalThis, { mygo });
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ProviderManagerProvider>
        <Workspace project={project} onBack={() => {}} />
      </ProviderManagerProvider>,
    );
  });
  return {
    unmount: async () => {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        Reflect.deleteProperty(globals, "mygo");
      }
    },
  };
}

function byTestID(testID: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

test("the failed-task draft entry opens the node without submitting until generate is clicked", async () => {
  const backend = createBackend();
  const mounted = await mountWorkspace(backend.mygo);
  try {
    await waitFor(
      () => Boolean(document.querySelector('[data-id="node-1"]')),
      "canvas node",
    );

    await act(async () => byTestID("task-list-trigger")!.click());
    await waitFor(() => Boolean(byTestID("task-list-popover")), "task list popover");
    const draftEntry = byTestID(`task-failure-edit-draft-${backend.failureTask.id}`);
    expect(draftEntry).not.toBeNull();
    expect(byTestID(`task-failure-resubmit-${backend.failureTask.id}`)).toBeNull();

    await act(async () => draftEntry!.click());
    await waitFor(
      () => byTestID("node-configuration-dock")?.getAttribute("data-node-id") === "node-1",
      "configuration dock for the failed node",
    );
    expect(byTestID("node-configuration-dock")?.getAttribute("data-node-id")).toBe("node-1");
    expect(backend.calls).toContain("Nodes.GetNodeDraft");
    expect(backend.calls).not.toContain("Nodes.ValidateNodeDraft");
    expect(backend.calls).not.toContain("Nodes.SubmitNodeTask");

    await act(async () => {
      document.querySelector<HTMLButtonElement>(".configuration-generate")!.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const validateIndex = backend.calls.indexOf("Nodes.ValidateNodeDraft");
    const submitIndex = backend.calls.indexOf("Nodes.SubmitNodeTask");
    expect(validateIndex).toBeGreaterThan(-1);
    expect(submitIndex).toBeGreaterThan(validateIndex);
  } finally {
    await mounted.unmount();
  }
});
