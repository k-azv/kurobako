import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { Change, LibrarySnapshot, Project } from "@/mygo";

test("the open workspace and library only read positions for a layout notification", async () => {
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
  const calls: string[] = [];
  const library: LibrarySnapshot = { folders: [], asset_items: [], prompts: [] };
  const listeners = new Set<(change: Change) => void>();
  const globals = Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    mygo: {
      call: async (method: string) => {
        calls.push(method);
        switch (method) {
          case "Projects.ListProjects":
            return [project];
          case "Projects.GetProject":
            return project;
          case "Projects.GetCanvas":
            return { project, nodes: [] };
          case "Library.ListLibrary":
            return library;
          case "Assets.RegisterMediaOrigin":
            throw new Error("media server unavailable in DOM test");
          default:
            return [];
        }
      },
      on: (name: string, listener: (change: Change) => void) => {
        if (name === "resourceChanged") listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  let root: Root | undefined;

  try {
    const { createRoot } = await import("react-dom/client");
    const { App } = await import("@/App");
    const app = createRoot(document.body.appendChild(document.createElement("div")));
    root = app;
    await act(async () => app.render(<App />));
    const click = async (testID: string) => {
      const button = document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
      expect(button).not.toBeNull();
      await act(async () => button?.click());
    };
    await click("open-project-project");
    await click("toolbar-library");
    expect(calls).toContain("Library.ListLibrary");
    const publish = (change: Change) =>
      act(async () => {
        for (const listener of listeners) listener(change);
      });

    calls.length = 0;
    await publish({
      resource: "canvas-layout",
      kind: "updated",
      id: project.id,
      layout: { node_ids: ["node"] },
    });
    expect(calls).toEqual(["Projects.GetCanvasPositions"]);

    calls.length = 0;
    await publish({ resource: "project", kind: "canvas-updated", id: project.id });
    // 打开工作区期间 ProjectHome 不再在后台轮询 Projects.ListProjects
    expect(calls.sort()).toEqual([
      "Generation.ListProjectTasks",
      "Library.ListLibrary",
      "Projects.GetCanvas",
      "Projects.GetProject",
    ]);
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Reflect.deleteProperty(globals, "mygo");
      Reflect.deleteProperty(globals, "IS_REACT_ACT_ENVIRONMENT");
      await GlobalRegistrator.unregister();
    }
  }
});
