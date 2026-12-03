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
      [
        "Generation.ListProjectTasks",
        "Projects.CreateCanvasNode",
        "Projects.GetCanvas",
      ].sort(),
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
