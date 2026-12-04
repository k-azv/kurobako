import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { CanvasNode, Project } from "@/mygo";

function callsWithoutMediaOrigin(calls: string[]): string[] {
  return [...new Set(calls)]
    .filter((call) => call !== "Assets.RegisterMediaOrigin")
    .sort();
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  }
  throw new Error(`等待超时：${label}`);
}

function saveStatus(): string | null {
  return document.querySelector('[data-testid="save-status"]')?.getAttribute("data-state") ?? null;
}

function createTextCanvasBackend(project: Project) {
  let canvasNodes: CanvasNode[] = [
    {
      node: {
        id: "node-1",
        project_id: project.id,
        type: "text",
        type_locked: false,
        current_asset_id: "",
        selected_version_id: "",
        next_version_number: 1,
        version_count: 0,
        text_body: "开头",
        node_references: [],
        draft_assets: [],
      },
      x: 0,
      y: 0,
      width: 224,
      height: 126,
      z_index: 1,
    },
  ];
  const state = { failTextSave: true, saveAttempts: 0 };
  const mygo = {
    call: async (method: string, ...args: unknown[]) => {
      switch (method) {
        case "Projects.GetCanvas":
          return { project, nodes: structuredClone(canvasNodes) };
        case "Projects.GetCanvasPositions":
          return [];
        case "Generation.ListProjectTasks":
          return [];
        case "Assets.RegisterMediaOrigin":
          throw new Error("media server unavailable in DOM test");
        case "Nodes.GetNode":
          return structuredClone(canvasNodes[0]!.node);
        case "Nodes.UpdateTextNodeBody": {
          state.saveAttempts += 1;
          if (state.failTextSave) throw new Error("正文写入失败");
          const nodeID = String(args[0]);
          const body = String(args[1]);
          canvasNodes = canvasNodes.map((record) =>
            record.node.id === nodeID
              ? { ...record, node: { ...record.node, text_body: body } }
              : record,
          );
          return structuredClone(canvasNodes[0]!.node);
        }
        default:
          throw new Error("未预期的 MyGo 调用 " + method);
      }
    },
    on: () => () => {},
  };
  return { mygo, state };
}

async function captureEditorViews() {
  const viewModule = await import("@tiptap/pm/view");
  const prototype = viewModule.EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = prototype.updatePluginViews;
  const views = new Set<InstanceType<typeof viewModule.EditorView>>();
  prototype.updatePluginViews = function (
    this: InstanceType<typeof viewModule.EditorView>,
    ...args
  ) {
    views.add(this);
    return original.apply(this, args);
  };
  return {
    views,
    restore: () => {
      prototype.updatePluginViews = original;
    },
  };
}

test("desktop flush and project return both wait for a pending toolbar write", async () => {
  GlobalRegistrator.register();
  const project: Project = {
    id: "project",
    name: "画布",
    viewport: { x: 0, y: 0, zoom: 1 },
    node_count: 0,
    asset_count: 0,
    cover_media_url: "",
    cover_media_kind: "",
  };
  const createNode = Promise.withResolvers<CanvasNode>();
  const createdNode: CanvasNode = {
    node: {
      id: "node",
      project_id: project.id,
      type: "text",
      type_locked: false,
      current_asset_id: "",
      selected_version_id: "",
      next_version_number: 1,
      version_count: 0,
      text_body: "",
      node_references: [],
      draft_assets: [],
    },
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 1,
  };
  const calls: string[] = [];
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: {
      call: async (method: string) => {
        calls.push(method);
        switch (method) {
          case "Projects.GetCanvas":
            return { project, nodes: [] };
          case "Projects.CreateCanvasNode":
            return createNode.promise;
          case "Assets.RegisterMediaOrigin":
            throw new Error("media server unavailable in DOM test");
          case "Generation.ListProjectTasks":
            return [];
          default:
            throw new Error("未预期的 MyGo 调用 " + method);
        }
      },
      on: () => () => {},
    },
  });
  let root: Root | undefined;

  try {
    const { createRoot } = await import("react-dom/client");
    const { Workspace } = await import("@/features/workspace/Workspace");
    const app = createRoot(document.body.appendChild(document.createElement("div")));
    root = app;
    const click = (testID: string) =>
      act(async () => {
        const button = document.querySelector<HTMLButtonElement>(`[data-testid="${testID}"]`);
        expect(button).not.toBeNull();
        button!.click();
      });
    let returned = false;
    await act(async () => {
      app.render(
        <Workspace
          project={project}
          onBack={() => {
            returned = true;
            app.render(null);
          }}
        />,
      );
    });
    await click("toolbar-add");
    await click("add-text");
    expect(calls).toContain("Projects.CreateCanvasNode");

    expect(window.kurobakoFlushPending).toBeFunction();
    let flushed = false;
    const flush = window.kurobakoFlushPending!().then(() => {
      flushed = true;
    });
    await click("back-to-projects");
    expect(flushed).toBe(false);
    expect(returned).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid="back-to-projects"]')?.disabled,
    ).toBe(true);

    await act(async () => {
      createNode.resolve(createdNode);
      await flush;
    });
    expect(callsWithoutMediaOrigin(calls)).toEqual(
      ["Generation.ListProjectTasks", "Projects.CreateCanvasNode", "Projects.GetCanvas"].sort(),
    );
    expect(returned).toBe(true);
    expect(window.kurobakoFlushPending).toBeUndefined();
  } finally {
    try {
      await act(async () => {
        createNode.resolve(createdNode);
        root?.unmount();
      });
    } finally {
      Reflect.deleteProperty(globals, "mygo");
      Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});

test("HUD retry re-runs the canvas flush and stays failed until the text write succeeds", async () => {
  GlobalRegistrator.register();
  const project: Project = {
    id: "project",
    name: "画布",
    viewport: { x: 0, y: 0, zoom: 1 },
    node_count: 1,
    asset_count: 0,
    cover_media_url: "",
    cover_media_kind: "",
  };
  const backend = createTextCanvasBackend(project);
  const editor = await captureEditorViews();
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: backend.mygo,
  });
  let root: Root | undefined;

  try {
    const { createRoot } = await import("react-dom/client");
    const { Workspace } = await import("@/features/workspace/Workspace");
    const app = createRoot(document.body.appendChild(document.createElement("div")));
    root = app;
    let returned = false;
    await act(async () => {
      app.render(
        <Workspace
          project={project}
          onBack={() => {
            returned = true;
            app.render(null);
          }}
        />,
      );
    });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "画布节点");

    await act(async () => {
      document
        .querySelector('[data-id="node-1"]')
        ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(document.querySelector('[role="textbox"]')), "正文编辑器");
    const view = [...editor.views][0];
    if (!view) throw new Error("正文编辑器视图未创建");
    await act(async () => {
      view.dispatch(view.state.tr.insertText("新正文", view.state.doc.content.size - 1));
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="back-to-projects"]')?.click();
    });
    await waitFor(() => saveStatus() === "error", "画布排空失败进入保存失败状态");
    expect(document.querySelector(".canvas-error")?.textContent).toContain("正文写入失败");
    const attemptsAfterFailure = backend.state.saveAttempts;
    expect(attemptsAfterFailure).toBeGreaterThan(0);
    expect(returned).toBe(false);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="retry-save"]')?.click();
    });
    await waitFor(() => backend.state.saveAttempts > attemptsAfterFailure, "重试重新排空画布");
    expect(saveStatus()).toBe("error");
    expect(returned).toBe(false);

    backend.state.failTextSave = false;
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="retry-save"]')?.click();
    });
    await waitFor(() => saveStatus() === "saved", "完整路径成功后恢复已保存");
    expect(document.querySelector(".canvas-error")).toBeNull();
    expect(backend.state.saveAttempts).toBeGreaterThan(attemptsAfterFailure);
    expect(returned).toBe(false);
  } finally {
    editor.restore();
    try {
      await act(async () => {
        root?.unmount();
      });
    } finally {
      Reflect.deleteProperty(globals, "mygo");
      Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});
