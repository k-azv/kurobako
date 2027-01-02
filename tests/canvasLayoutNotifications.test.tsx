import { act } from "react";
import { expect, test } from "bun:test";
import { App } from "@/App";
import type { Change, LibrarySnapshot } from "@/mygo";
import { click, render } from "./helpers/dom";
import { makeProject } from "./helpers/factories";

test("open workspace and library only read positions for layout notifications", async () => {
  const project = makeProject({ name: "画布" });
  const calls: string[] = [];
  const library: LibrarySnapshot = { folders: [], asset_items: [], prompts: [], design_sheets: [] };
  const listeners = new Set<(change: Change) => void>();
  const handlers: Record<string, unknown> = {
    "Projects.ListProjects": [project],
    "Projects.GetProject": project,
    "Projects.GetCanvas": { project, nodes: [] },
    "Generation.GetProjectTasksSnapshot": { list_tasks: [], node_latest_tasks: [] },
    "Library.ListLibrary": library,
  };
  const globals = Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        calls.push(method);
        if (method === "Assets.RegisterMediaOrigin")
          throw new Error("media server unavailable in DOM test");
        return handlers[method] ?? [];
      },
      on: (name: string, listener: (change: Change) => void) => {
        if (name === "resourceChanged") listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });

  try {
    const view = await render(<App />);
    await click(view.byTestID("open-project-project"));
    await click(view.byTestID("toolbar-library"));
    expect(calls).toContain("Library.ListLibrary");

    const publish = (change: Change) =>
      act(async () => {
        for (const listener of listeners) listener(change);
        await new Promise((resolve) => setTimeout(resolve, 65));
      });
    calls.length = 0;
    await publish({
      resource: "canvas-layout",
      kind: "updated",
      id: project.id,
      layout: { node_ids: ["node"] },
    });
    expect(calls).toEqual(["Projects.GetCanvasLayouts"]);

    calls.length = 0;
    await publish({ resource: "project", kind: "canvas-updated", id: project.id });
    // 打开工作区期间 ProjectHome 不再在后台轮询 Projects.ListProjects
    expect(calls.sort()).toEqual([
      "Generation.GetProjectTasksSnapshot",
      "Library.ListLibrary",
      "Projects.GetCanvas",
      "Projects.GetProject",
    ]);
  } finally {
    Reflect.deleteProperty(globals, "mygo");
  }
});
