import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { CanvasNode, Project, TaskSummary, Viewport } from "@/mygo";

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
  name: "任务定位",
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

function task(
  id: string,
  status: TaskSummary["status"],
  nodeID: string,
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id,
    project_id: project.id,
    node_id: nodeID,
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
    finished_at: 0,
    ...overrides,
  };
}

function createBackend() {
  const canvas = Promise.withResolvers<{ project: Project; nodes: CanvasNode[] }>();
  const tasks = [
    task("live", "running", "node-1"),
    task("missing", "failed", "node-missing", {
      error_message: "服务商 API Key 无效",
      finished_at: 2,
    }),
  ];
  let initialRead = true;
  const mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Projects.GetCanvas":
          if (initialRead) {
            initialRead = false;
            return canvas.promise;
          }
          return { project, nodes: [structuredClone(canvasNode)] };
        case "Projects.GetCanvasPositions":
          return [];
        case "Projects.UpdateViewport":
          return { viewport: structuredClone(args[1] as Viewport) };
        case "Generation.ListProjectTasks":
          return structuredClone(tasks);
        case "Assets.RegisterMediaOrigin":
          return undefined;
        default:
          throw new Error(`unexpected call ${method}`);
      }
    },
    on: () => () => {},
  };
  return { mygo, canvas };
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

function locateButton(taskID: string): HTMLButtonElement | null {
  return byTestID(`task-item-${taskID}`)?.querySelector<HTMLButtonElement>(
    "button.task-item-main",
  ) ?? null;
}

test("task locate keeps the list and focus while the projection is unready, then closes on a hit", async () => {
  const backend = createBackend();
  const mounted = await mountWorkspace(backend.mygo);
  try {
    await act(async () => byTestID("task-list-trigger")!.click());
    await waitFor(() => Boolean(byTestID("task-list-popover")), "task list popover");
    await waitFor(() => Boolean(byTestID("task-item-live")), "live task row");

    const pendingLocate = locateButton("live")!;
    expect(pendingLocate).not.toBeNull();
    pendingLocate.focus();
    expect(document.activeElement).toBe(pendingLocate);

    await act(async () => pendingLocate.click());
    await flush();
    expect(byTestID("task-list-popover")).not.toBeNull();
    expect(document.activeElement).toBe(pendingLocate);
    expect(byTestID("task-item-missing")?.querySelector(".task-item-removed")).toBeNull();

    await act(async () => {
      backend.canvas.resolve({ project, nodes: [structuredClone(canvasNode)] });
      await backend.canvas.promise;
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
    await waitFor(
      () => Boolean(byTestID("task-item-missing")?.querySelector(".task-item-removed")),
      "removed task row",
    );

    const removedRow = byTestID("task-item-missing")!;
    expect(removedRow.textContent).toContain("节点已移除");
    expect(removedRow.querySelector("button.task-item-main")).toBeNull();
    expect(byTestID("task-failure-edit-draft-missing")).toBeNull();

    const liveLocate = locateButton("live")!;
    await act(async () => liveLocate.click());
    await waitFor(() => !byTestID("task-list-popover"), "task list close after locate");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
      "canvas card focus",
    );
  } finally {
    await mounted.unmount();
  }
});
