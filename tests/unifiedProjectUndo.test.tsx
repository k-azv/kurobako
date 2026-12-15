import { act } from "react";
import { describe, expect, test } from "bun:test";
import type { CanvasNode, Project, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const project: Project = makeProject({ name: "统一项目撤销" });

function canvasNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: { id: "node-1", name: "主图节点", type: "image" },
      x: 80,
      y: 120,
      z_index: 1,
    }),
  ];
}

function emptyUndoResult(): UndoResult {
  return { applied: false, state: { project_id: project.id, can_undo: false, depth: 0 } };
}

describe("unified project undo cutover", () => {
  test("generation panel shell and canvas both trigger the single project undo and show the empty-stack notice", async () => {
    const undoCalls: unknown[][] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Undo.Undo") {
          undoCalls.push(args);
          return emptyUndoResult();
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");

    const card = document.querySelector<HTMLElement>('[data-canvas-main-card="node-1"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-1",
      "generation panel docks",
    );
    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => document.activeElement === dock, "panel shell initial focus");

    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => undoCalls.length === 1, "panel undo");
    expect(undoCalls[0]).toEqual([project.id]);
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("没有可撤销的操作") ?? false,
      "panel empty-stack notice",
    );

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(() => undoCalls.length === 2, "canvas undo");
    expect(undoCalls[1]).toEqual([project.id]);
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("没有可撤销的操作") ?? false,
      "canvas empty-stack notice",
    );
  });
});
