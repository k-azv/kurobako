import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type {
  CanvasNode,
  Project,
  RestoreCanvasSnapshot,
  RestoreNodesResult,
} from "@/mygo";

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
  name: "空画布",
  viewport: { x: 0, y: 0, zoom: 1 },
  node_count: 0,
  asset_count: 0,
  cover_media_url: "",
  cover_media_kind: "",
};

function nodeRecord(id: string, type = "text"): CanvasNode {
  return {
    node: {
      id,
      project_id: project.id,
      type,
      type_locked: false,
      current_asset_id: "",
      selected_version_id: "",
      next_version_number: 1,
      version_count: 0,
      text_body: "",
      node_references: [],
      draft_assets: [],
    },
    x: 100,
    y: 100,
    width: 224,
    height: 126,
    z_index: 1,
  };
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

function createCanvasBackend(
  initialCanvas: Promise<{ project: Project; nodes: CanvasNode[] }> | Error,
) {
  let canvasNodes: CanvasNode[] = [];
  let initialRead = true;
  const mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Projects.GetCanvas":
          if (initialRead) {
            initialRead = false;
            if (initialCanvas instanceof Error) throw initialCanvas;
            return initialCanvas;
          }
          return { project, nodes: structuredClone(canvasNodes) };
        case "Projects.CreateCanvasNode": {
          const created = nodeRecord("node-1", String(args[1]));
          canvasNodes = [created];
          return structuredClone(created);
        }
        case "Projects.DeleteCanvasSelection": {
          const ids = new Set(args[1] as string[]);
          const removed = canvasNodes.filter((value) => ids.has(value.node.id));
          canvasNodes = canvasNodes.filter((value) => !ids.has(value.node.id));
          const snapshot: RestoreCanvasSnapshot = {
            nodes: removed.map((value) => ({ ...value, versions: [] })),
            references: [],
          };
          return structuredClone(snapshot);
        }
        case "Projects.RestoreCanvasNodes": {
          const snapshot = args[1] as RestoreCanvasSnapshot;
          canvasNodes = snapshot.nodes.map(({ versions: _versions, ...value }) => value);
          const result: RestoreNodesResult = {
            restored_node_ids: canvasNodes.map((value) => value.node.id),
            updated_node_ids: [],
            skipped_asset_count: 0,
            skipped_version_count: 0,
            skipped_reference_count: 0,
            skipped_node_count: 0,
          };
          return result;
        }
        case "Projects.GetCanvasPositions":
          return [];
        case "Generation.ListProjectTasks":
          return [];
        case "Assets.RegisterMediaOrigin":
          return undefined;
        default:
          throw new Error(`unexpected call ${method}`);
      }
    },
    on: () => () => {},
  };
  return mygo;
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

async function createFromGuide(): Promise<void> {
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="empty-canvas-add"]')?.click();
  });
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="add-text"]')),
    "node creation menu",
  );
  await act(async () => {
    document.querySelector<HTMLElement>('[data-testid="add-text"]')?.click();
  });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "created node");
  await waitFor(
    () => !document.querySelector('[data-testid="empty-canvas-guide"]'),
    "guide removal after create",
  );
}

async function deleteNodeAndUndo(): Promise<void> {
  await act(async () => {
    document.querySelector('[data-id="node-1"] .node-main-card')?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 120,
      }),
    );
  });
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="node-context-delete"]')),
    "node delete action",
  );
  await act(async () => {
    document.querySelector<HTMLElement>('[data-testid="node-context-delete"]')?.click();
  });
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="empty-canvas-guide"]')),
    "guide after deleting the last node",
  );
  await act(async () => {
    const canvas = document.querySelector<HTMLElement>(".ticket-canvas");
    canvas?.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "restored node");
  await waitFor(
    () => !document.querySelector('[data-testid="empty-canvas-guide"]'),
    "guide removal after undo",
  );
}

describe("empty canvas onboarding", () => {
  test("waits for the first snapshot and hands focus to the new canvas content", async () => {
    const initialCanvas = Promise.withResolvers<{ project: Project; nodes: CanvasNode[] }>();
    const mounted = await mountWorkspace(createCanvasBackend(initialCanvas.promise));

    try {
      await flush();
      expect(document.querySelector('[data-testid="empty-canvas-guide"]')).toBeNull();
      await act(async () => {
        initialCanvas.resolve({ project, nodes: [] });
        await initialCanvas.promise;
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="empty-canvas-guide"]')),
        "empty canvas guide",
      );
      await createFromGuide();
      await waitFor(
        () =>
          document.activeElement?.matches('[data-canvas-main-card="node-1"], .ticket-canvas') ??
          false,
        "focus handoff after create",
      );
    } finally {
      await mounted.unmount();
    }
  });

  test("shows again after deleting the last node and hides after undo", async () => {
    const mounted = await mountWorkspace(
      createCanvasBackend(Promise.resolve({ project, nodes: [] })),
    );

    try {
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="empty-canvas-guide"]')),
        "empty canvas guide",
      );
      await createFromGuide();
      await deleteNodeAndUndo();
    } finally {
      await mounted.unmount();
    }
  });

  test("does not offer onboarding when the initial canvas read fails", async () => {
    const mounted = await mountWorkspace(createCanvasBackend(new Error("canvas unavailable")));

    try {
      await waitFor(
        () => Boolean(document.querySelector(".canvas-error[role=alert]")),
        "canvas load error",
      );
      expect(document.querySelector('[data-testid="empty-canvas-guide"]')).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });
});
