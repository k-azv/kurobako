import { act, createRef } from "react";
import { describe, expect, test } from "bun:test";
import { useStoreApi } from "@xyflow/react";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, Project, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeNode, makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const project: Project = makeProject({ name: "可点击撤销轻提示" });

function baseNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({ id: "node-1", name: "主图节点", type: "image" }),
      x: 80,
      y: 120,
      z_index: 1,
    }),
  ];
}

function state(projectID = project.id) {
  return { project_id: projectID, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 };
}

async function mountUndoCanvas(options: {
  nodes?: CanvasNode[];
  undoResults: UndoResult[];
}) {
  let canvasNodes = options.nodes ?? baseNodes();
  const undoResults = [...options.undoResults];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
      }
      if (method === "Undo.Undo") {
        calls.push({ method, args });
        return structuredClone(
          undoResults.shift() ?? { applied: false, state: state() },
        );
      }
      if (method === "Nodes.ListNodeVersions") return [];
      if (method === "Generation.ListModels") return [];
      return undefined;
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
  return {
    backend,
    view,
    calls,
    setNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
  };
}

function FlowStoreCapture({
  storeRef,
}: {
  storeRef: { current: ReturnType<typeof useStoreApi> | null };
}): null {
  const store = useStoreApi();
  storeRef.current = store;
  return null;
}

async function mountUndoCanvasDirect(options: {
  undoResults: UndoResult[];
  nodes?: CanvasNode[];
}) {
  const canvasNodes = options.nodes ?? baseNodes();
  const undoResults = [...options.undoResults];
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
      }
      if (method === "Undo.Undo") {
        return structuredClone(undoResults.shift() ?? { applied: false, state: state() });
      }
      if (method === "Nodes.ListNodeVersions") return [];
      if (method === "Nodes.GetNodeConfig") return makeConfig();
      if (method === "Nodes.GetNode") {
        const record = canvasNodes.find((entry) => entry.node.id === String(args[0]));
        if (!record) throw new Error('kurobako_err:{"code":"node_not_found"}');
        return structuredClone(record.node);
      }
      return undefined;
    },
  });
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
  const canvasRef = createRef<CanvasHandle>();
  const storeRef: { current: ReturnType<typeof useStoreApi> | null } = { current: null };
  const view = await render(
    <Canvas
      ref={canvasRef}
      projectID={project.id}
      viewport={project.viewport}
      taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
      pendingTaskActions={{}}
      taskActionErrors={{}}
      taskActionNotices={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={() => {}}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
    >
      <FlowStoreCapture storeRef={storeRef} />
    </Canvas>,
  );
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
  return { backend, view, canvasRef, storeRef };
}

const selectedNodeIDs = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected")).map(
    (element) => element.dataset.id ?? "",
  );

describe("clickable undo notice pill", () => {
  test("shows localized summary without opening panel, then clicking centers, selects, focuses and opens config when opens_config is true", async () => {
    const harness = await mountUndoCanvas({
      undoResults: [
        {
          applied: true,
          kind: "edit_config",
          target_node_id: "node-1",
          opens_config: true,
          command_id: "cmd-1",
          state: state(),
        },
      ],
    });
    const { view } = harness;

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "已撤销：主图节点 · 编辑节点配置",
        ) ?? false,
      "undo summary notice",
    );
    const notice = view.byTestID<HTMLButtonElement>("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(notice.getAttribute("type")).toBe("button");
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(selectedNodeIDs()).toEqual([]);
    expect(harness.calls).toEqual([{ method: "Undo.Undo", args: [project.id] }]);

    await click(notice);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-1",
      "generation panel opens from notice",
    );
    await waitFor(() => selectedNodeIDs().includes("node-1"), "target node selected");
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("selects and focuses the target without opening the generation panel when opens_config is false", async () => {
    const harness = await mountUndoCanvas({
      undoResults: [
        {
          applied: true,
          kind: "move_nodes",
          target_node_id: "node-1",
          opens_config: false,
          command_id: "cmd-move",
          state: state(),
        },
      ],
    });
    const { view } = harness;

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已撤销：主图节点 · 移动节点") ??
        false,
      "move undo notice",
    );
    await click(view.byTestID("canvas-notice"));
    await waitFor(() => selectedNodeIDs().includes("node-1"), "target node selected");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
      "target card focused",
    );
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("renders status pill for no-target and dead-target notices, and keeps structured skip notices clickable for live targets", async () => {
    const harness = await mountUndoCanvas({
      undoResults: [
        {
          applied: true,
          kind: "create_node",
          target_node_id: "",
          opens_config: false,
          state: state(),
        },
        {
          applied: true,
          kind: "delete_selection",
          target_node_id: "node-missing",
          opens_config: true,
          state: state(),
        },
        {
          applied: true,
          kind: "move_nodes",
          target_node_id: "node-1",
          opens_config: false,
          notice_code: "restored_with_skipped",
          notice_params: { skipped_edges: 1 },
          state: state(),
        },
      ],
    });
    const { view } = harness;

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("已撤销：创建节点") ?? false,
      "create undo notice",
    );
    let notice = view.byTestID("canvas-notice");
    expect(notice.tagName).not.toBe("BUTTON");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.className).toContain("pointer-events-none");
    await click(notice);
    expect(selectedNodeIDs()).toEqual([]);
    expect(view.queryTestID("node-configuration-dock")).toBeNull();

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已撤销：删除画布元素") ?? false,
      "dead target undo notice",
    );
    notice = view.byTestID("canvas-notice");
    expect(notice.tagName).not.toBe("BUTTON");
    expect(notice.getAttribute("role")).toBe("status");

    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("已恢复，跳过 1 条失效连线") ??
        false,
      "structured skip notice",
    );
    notice = view.byTestID("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    await click(notice);
    await waitFor(() => selectedNodeIDs().includes("node-1"), "skip notice target selected");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
      "skip notice target focused",
    );
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
  });

  test("degrades a clickable notice to a status pill when its target node disappears from the canvas", async () => {
    const harness = await mountUndoCanvas({
      undoResults: [
        {
          applied: true,
          kind: "rename_node",
          target_node_id: "node-1",
          opens_config: false,
          state: state(),
        },
      ],
    });
    const { view } = harness;
    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.tagName === "BUTTON",
      "clickable notice shown",
    );
    harness.setNodes([]);
    await act(async () => {
      harness.backend.emit("resourceChanged", {
        resource: "node",
        kind: "deleted",
        id: "node-1",
      });
    });
    await waitFor(
      () => !document.querySelector('[data-id="node-1"]'),
      "target node removed from canvas",
    );
    await waitFor(
      () => view.queryTestID("canvas-notice")?.tagName !== "BUTTON",
      "notice degraded to non-interactive",
    );
    expect(view.byTestID("canvas-notice").getAttribute("role")).toBe("status");
  });

  test("CanvasHandle.focusNode requires a live flow node while undo notice click falls back to live records", async () => {
    const harness = await mountUndoCanvasDirect({
      undoResults: [
        {
          applied: true,
          kind: "edit_config",
          target_node_id: "node-1",
          opens_config: false,
          command_id: "cmd-1",
          state: state(),
        },
      ],
    });
    const { view, canvasRef, storeRef } = harness;
    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.tagName === "BUTTON",
      "clickable notice shown",
    );

    await act(async () => {
      storeRef.current!.setState({ nodeLookup: new Map() });
    });
    expect(canvasRef.current?.focusNode("node-1")).toBe(false);
    expect(selectedNodeIDs()).toEqual([]);

    await click(view.byTestID("canvas-notice"));
    await waitFor(() => selectedNodeIDs().includes("node-1"), "notice locates record fallback");
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("retries DOM focus handoff across animation frames after clicking the notice", async () => {
    const harness = await mountUndoCanvas({
      undoResults: [
        {
          applied: true,
          kind: "text_body",
          target_node_id: "node-1",
          opens_config: false,
          state: state(),
        },
      ],
    });
    const { view } = harness;
    const originalFocus = HTMLElement.prototype.focus;
    let ignored = 0;
    HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
      if (this.dataset.canvasMainCard === "node-1" && ignored < 2) {
        ignored += 1;
        return;
      }
      return originalFocus.call(this, options);
    };
    try {
      await pressKey(window, "z", { ctrlKey: true });
      await waitFor(
        () => view.queryTestID("canvas-notice")?.tagName === "BUTTON",
        "clickable notice shown",
      );
      await click(view.byTestID("canvas-notice"));
      await waitFor(
        () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-1",
        "card focused after retries",
      );
      expect(ignored).toBeGreaterThan(0);
      await flushMicrotasks(2);
    } finally {
      HTMLElement.prototype.focus = originalFocus;
    }
  });
});
