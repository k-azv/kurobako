import { act } from "react";
import { describe, expect, test } from "bun:test";
import type { NodeKind } from "@/components/nodeKinds";
import { CanvasToolbar, EmptyCanvasGuide } from "@/features/canvas/CanvasToolbar";
import type { CanvasNode, Project, RestoreCanvasSnapshot } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeProject } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const project = makeProject({ name: "空画布" });

function createEmptyCanvasBackend(
  initialCanvas: Promise<{ project: Project; nodes: CanvasNode[] }> | Error,
) {
  let canvasNodes: CanvasNode[] = [];
  let deletedSnapshot: RestoreCanvasSnapshot | null = null;
  let initialRead = true;
  return createWorkspaceBackend({
    project,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        if (!initialRead) return { project, nodes: structuredClone(canvasNodes) };
        initialRead = false;
        if (initialCanvas instanceof Error) throw initialCanvas;
        return initialCanvas;
      }
      if (method === "Projects.CreateCanvasNodeAuto") {
        const created = makeCanvasNode({
          node: { id: "node-1", project_id: project.id, type: String(args[1]), name: "文本 1" },
        });
        canvasNodes = [created];
        return structuredClone(created);
      }
      if (method === "Projects.DeleteCanvasSelection") {
        const ids = new Set(args[1] as string[]);
        const removed = canvasNodes.filter((entry) => ids.has(entry.node.id));
        canvasNodes = canvasNodes.filter((entry) => !ids.has(entry.node.id));
        deletedSnapshot = structuredClone({
          nodes: removed.map((entry) => ({ ...entry, versions: [] })),
          references: [],
        } satisfies RestoreCanvasSnapshot);
        return structuredClone(deletedSnapshot);
      }
      if (method === "Undo.Undo") {
        if (!deletedSnapshot) {
          return { applied: false, state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 } };
        }
        canvasNodes = deletedSnapshot.nodes.map(({ versions: _versions, ...entry }) => entry);
        deletedSnapshot = null;
        return {
          applied: true,
          kind: "delete_selection",
          state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
        };
      }
      return undefined;
    },
  });
}

async function createFromGuide(view: Awaited<ReturnType<typeof mountWorkspace>>): Promise<void> {
  await click(view.byTestID("empty-canvas-add"));
  await waitFor(() => Boolean(view.queryTestID("add-text")), "node creation menu");
  await click(view.byTestID("add-text"));
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "created node");
  await waitFor(() => !view.queryTestID("empty-canvas-guide"), "guide removal");
}

describe("empty canvas", () => {
  test("guide offers node creation and local import as its only persistent actions", async () => {
    const added: NodeKind[] = [];
    let imports = 0;
    const view = await render(
      <EmptyCanvasGuide
        onAdd={async (kind) => void added.push(kind)}
        onImport={async () => void (imports += 1)}
      />,
    );
    const guide = view.byTestID("empty-canvas-guide");
    expect(guide.querySelectorAll("button")).toHaveLength(2);
    expect(guide.textContent).toContain("添加节点");
    expect(guide.textContent).toContain("导入本地媒体");

    await click(view.byTestID("empty-canvas-add"));
    await flushMicrotasks(2);
    await click(view.byTestID("add-text"));
    await flushMicrotasks();
    expect(added).toEqual(["text"]);
    await click(view.byTestID("empty-canvas-import"));
    await flushMicrotasks();
    expect(imports).toBe(1);
  });

  test("waits for first snapshot, hands focus to content, and toggles on delete/undo", async () => {
    const initialCanvas = Promise.withResolvers<{ project: Project; nodes: CanvasNode[] }>();
    const view = await mountWorkspace({
      mygo: createEmptyCanvasBackend(initialCanvas.promise).mygo,
      project,
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("empty-canvas-guide")).toBeNull();
    await act(
      async () => (initialCanvas.resolve({ project, nodes: [] }), await initialCanvas.promise),
    );
    await waitFor(() => Boolean(view.queryTestID("empty-canvas-guide")), "empty canvas guide");
    await createFromGuide(view);
    await waitFor(
      () =>
        document.activeElement?.matches('[data-canvas-main-card="node-1"], .ticket-canvas') ??
        false,
      "focus handoff",
    );

    const ev = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 120,
    });
    await act(
      async () =>
        void document.querySelector('[data-id="node-1"] .node-main-card')!.dispatchEvent(ev),
    );
    await waitFor(() => Boolean(view.queryTestID("node-context-delete")), "node delete");
    await click(view.byTestID("node-context-delete"));
    await waitFor(() => Boolean(view.queryTestID("empty-canvas-guide")), "guide after delete");

    document.querySelector<HTMLElement>(".ticket-canvas")?.focus();
    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "restored node");
    await waitFor(() => !view.queryTestID("empty-canvas-guide"), "guide removal after undo");
  });

  test("does not offer onboarding when the initial canvas read fails", async () => {
    const view = await mountWorkspace({
      mygo: createEmptyCanvasBackend(new Error("canvas unavailable")).mygo,
      project,
    });
    await waitFor(
      () => Boolean(view.queryTestID("canvas-error")),
      "canvas error",
    );
    expect(view.queryTestID("empty-canvas-guide")).toBeNull();
  });

  test("restores trigger focus for toolbar creation and failed empty-canvas creation", async () => {
    const toolbarView = await render(
      <CanvasToolbar
        onAdd={() => {}}
        onImport={() => {}}
        onOpenLibrary={() => {}}
        onOpenBatchExport={() => {}}
      />,
    );
    const toolbarTrigger = toolbarView.byTestID("toolbar-add");
    toolbarTrigger.focus();
    await click(toolbarTrigger);
    await waitFor(() => Boolean(toolbarView.queryTestID("add-image")), "toolbar create menu");
    await click(toolbarView.byTestID("add-image"));
    await waitFor(
      () => document.activeElement === toolbarTrigger,
      "toolbar trigger focus restored",
    );
    await toolbarView.unmount();

    const guideView = await render(
      <EmptyCanvasGuide onAdd={async () => false} onImport={() => {}} />,
    );
    const guideTrigger = guideView.byTestID("empty-canvas-add");
    guideTrigger.focus();
    await click(guideTrigger);
    await waitFor(() => Boolean(guideView.queryTestID("add-text")), "guide create menu");
    await click(guideView.byTestID("add-text"));
    await waitFor(
      () => document.activeElement === guideTrigger,
      "guide trigger focus restored on failed create",
    );
  });
});
