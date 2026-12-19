import { expect, test } from "bun:test";
import { act } from "react";
import { App } from "@/App";
import type { Change, Project } from "@/mygo";
import { flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

test("project home refreshes project list on library and canvas-layout events only", async () => {
  const project = makeProject({ id: "alpha", name: "Alpha" });
  const listeners = new Set<(change: Change) => void>();
  let listCalls = 0;
  registerCleanup(() => {
    Reflect.deleteProperty(globalThis, "mygo");
  });
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string) => {
        if (method === "Assets.RegisterMediaOrigin") return "";
        if (method === "Projects.ListProjects") {
          listCalls += 1;
          return [structuredClone(project) satisfies Project];
        }
        throw new Error(method);
      },
      on: (name: string, listener: (change: Change) => void) => {
        if (name === "resourceChanged") listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });

  const view = await render(<App />);
  await waitFor(() => Boolean(view.queryTestID("project-card-alpha")), "project card");
  expect(listCalls).toBe(1);

  const publish = async (change: Change) => {
    await act(async () => {
      for (const listener of listeners) listener(change);
    });
    await flushMicrotasks(4);
  };

  await publish({ resource: "library", id: "item-1", kind: "updated", revision: 1 });
  await waitFor(() => listCalls === 2, "library event refreshes project list");

  await publish({
    resource: "canvas-layout",
    id: project.id,
    kind: "updated",
    layout: { node_ids: ["node-1"] },
    revision: 2,
  });
  await waitFor(() => listCalls === 3, "canvas-layout event refreshes project list");

  await publish({ resource: "task", id: "task-1", kind: "updated", revision: 3 });
  expect(listCalls).toBe(3);

  await publish({ resource: "project", id: project.id, kind: "viewport-updated", revision: 4 });
  expect(listCalls).toBe(3);
});
