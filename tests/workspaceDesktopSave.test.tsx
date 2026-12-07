import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { expect, test } from "bun:test";
import type { CanvasNode } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeProject } from "./helpers/factories";

function captureEditorViews() {
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  const views = new Set<EditorView>();
  proto.updatePluginViews = function (this: EditorView, ...args) {
    views.add(this);
    return original.apply(this, args);
  };
  return { views, restore: () => void (proto.updatePluginViews = original) };
}

test("desktop flush and project return both wait for a pending toolbar write", async () => {
  const project = makeProject({ name: "画布" });
  const createNode = Promise.withResolvers<CanvasNode>();
  const createdNode = makeCanvasNode({
    node: { id: "node", project_id: project.id, type: "text", name: "文本 1" },
  });
  const backend = createWorkspaceBackend({
    project,
    handle: async (method) => {
      if (method === "Projects.CreateCanvasNode") return createNode.promise;
      if (method === "Assets.RegisterMediaOrigin") throw new Error("media server unavailable");
      return undefined;
    },
  });

  let returned = false;
  const view = await mountWorkspace({
    mygo: backend.mygo,
    project,
    onBack: () => void (returned = true),
  });
  try {
    await click(view.byTestID("toolbar-add"));
    await click(view.byTestID("add-text"));
    expect(backend.calls.map((entry) => entry.method)).toContain("Projects.CreateCanvasNode");

    expect(window.kurobakoFlushPending).toBeFunction();
    let flushed = false;
    const flush = window.kurobakoFlushPending!().then(() => void (flushed = true));
    await click(view.byTestID("back-to-projects"));
    expect(flushed).toBe(false);
    expect(returned).toBe(false);
    expect(view.byTestID<HTMLButtonElement>("back-to-projects").disabled).toBe(true);

    await act(async () => (createNode.resolve(createdNode), await flush));
    const methods = [...new Set(backend.calls.map((entry) => entry.method))]
      .filter((method) => method !== "Assets.RegisterMediaOrigin")
      .sort();
    expect(methods).toEqual([
      "Generation.ListProjectTasks",
      "Projects.CreateCanvasNode",
      "Projects.GetCanvas",
    ]);
    expect(returned).toBe(true);
    await view.unmount();
    expect(window.kurobakoFlushPending).toBeUndefined();
  } finally {
    createNode.resolve(createdNode);
  }
});

test("HUD retry re-runs the canvas flush and stays failed until the text write succeeds", async () => {
  const project = makeProject({ name: "画布", node_count: 1 });
  let canvasNodes = [
    makeCanvasNode({
      node: {
        id: "node-1",
        project_id: project.id,
        type: "text",
        name: "文本 1",
        text_body: "开头",
      },
    }),
  ];
  const state = { failTextSave: true, saveAttempts: 0 };
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") return { project, nodes: structuredClone(canvasNodes) };
      if (method === "Assets.RegisterMediaOrigin") throw new Error("media server unavailable");
      if (method !== "Nodes.UpdateTextNodeBody") return undefined;
      state.saveAttempts += 1;
      if (state.failTextSave) throw new Error("正文写入失败");
      canvasNodes = canvasNodes.map((rec) =>
        rec.node.id === String(args[0])
          ? { ...rec, node: { ...rec.node, text_body: String(args[1]) } }
          : rec,
      );
      return structuredClone(canvasNodes[0]!.node);
    },
  });

  const editor = captureEditorViews();
  let returned = false;
  const view = await mountWorkspace({
    mygo: backend.mygo,
    project,
    onBack: () => void (returned = true),
  });
  try {
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "画布节点");
    await act(async () => {
      document
        .querySelector('[data-id="node-1"]')
        ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => Boolean(view.queryRole("textbox")), "正文编辑器");
    const editorView = [...editor.views][0];
    if (!editorView) throw new Error("正文编辑器视图未创建");
    await act(
      async () =>
        void editorView.dispatch(
          editorView.state.tr.insertText("新正文", editorView.state.doc.content.size - 1),
        ),
    );

    await click(view.byTestID("back-to-projects"));
    const saveStatus = () => view.queryTestID("save-status")?.getAttribute("data-state") ?? null;
    await waitFor(() => saveStatus() === "error", "保存失败状态");
    expect(document.querySelector(".canvas-error")?.textContent).toContain("正文写入失败");
    const attemptsAfterFailure = state.saveAttempts;
    expect(attemptsAfterFailure).toBeGreaterThan(0);
    expect(returned).toBe(false);

    await click(view.byTestID("retry-save"));
    await waitFor(() => state.saveAttempts > attemptsAfterFailure, "重试重新排空画布");
    expect(saveStatus()).toBe("error");
    expect(returned).toBe(false);

    state.failTextSave = false;
    await click(view.byTestID("retry-save"));
    await waitFor(() => saveStatus() === "saved", "完整路径成功后恢复已保存");
    expect(document.querySelector(".canvas-error")).toBeNull();
    expect(state.saveAttempts).toBeGreaterThan(attemptsAfterFailure);
    expect(returned).toBe(false);
  } finally {
    editor.restore();
  }
});
