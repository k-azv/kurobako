import { act } from "react";
import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { discardFailedEntityWrite, flushAllEntityWriters } from "@/api/useEntityWriter";
import { setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, Project, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeNode, makeProject, makeTaskSummary } from "./helpers/factories";
import { registerCleanup } from "./setup";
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

function state(projectID = project.id) {
  return { project_id: projectID, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 };
}

function emptyUndoResult(): UndoResult {
  return { applied: false, state: state() };
}

function captureEditorViews(): Set<EditorView> {
  const views = new Set<EditorView>();
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), original.apply(this, args));
  };
  registerCleanup(() => {
    proto.updatePluginViews = original;
  });
  return views;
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

  test("canvas and generation panel route Ctrl+Shift+Z and Ctrl+Y to project redo while excluding Alt and Ctrl+Shift+Y", async () => {
    const redoCalls: unknown[][] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Undo.Redo") {
          redoCalls.push(args);
          return emptyUndoResult();
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");

    await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => redoCalls.length === 1, "canvas Ctrl+Shift+Z redo");
    expect(redoCalls[0]).toEqual([project.id]);
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("没有可重做的操作") ?? false,
      "canvas empty redo notice",
    );

    await pressKey(window, "y", { ctrlKey: true, altKey: true });
    await pressKey(window, "y", { ctrlKey: true, shiftKey: true });
    await pressKey(window, "z", { ctrlKey: true, altKey: true, shiftKey: true });
    expect(redoCalls).toHaveLength(1);

    const card = document.querySelector<HTMLElement>('[data-canvas-main-card="node-1"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-1",
      "generation panel docks",
    );
    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => document.activeElement === dock, "panel shell focus");

    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(() => redoCalls.length === 2, "panel Ctrl+Y redo");
    expect(redoCalls[1]).toEqual([project.id]);
    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => redoCalls.length === 3, "panel Ctrl+Shift+Z redo");
    await pressKey(dock, "y", { ctrlKey: true, shiftKey: true });
    await pressKey(dock, "z", { ctrlKey: true, altKey: true });
    expect(redoCalls).toHaveLength(3);
  });

  test("clickable redo notice selects and opens config per opens_config, and redo-only skip/asset notices localize both directions", async () => {
    const redoResults: Array<UndoResult | Error> = [
      {
        applied: true,
        kind: "edit_config",
        target_node_id: "node-1",
        opens_config: true,
        command_id: "cmd-redo-1",
        state: { ...state(), can_undo: true, depth: 1 },
      },
      {
        applied: true,
        kind: "move_nodes",
        target_node_id: "node-1",
        opens_config: false,
        command_id: "cmd-redo-2",
        state: { ...state(), can_undo: true, depth: 2 },
      },
      {
        applied: false,
        kind: "delete_selection",
        notice_code: "delete_skipped_new_outputs",
        state: { ...state(), can_undo: true, depth: 2 },
      },
      new Error('kurobako_err:{"code":"restore_media_deleted"}'),
      {
        applied: true,
        kind: "rename_node",
        target_node_id: "node-1",
        opens_config: false,
        command_id: "cmd-redo-3",
        state: { ...state(), can_undo: true, depth: 3 },
      },
      emptyUndoResult(),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.GetNodeConfig") return makeConfig();
        if (method === "Nodes.GetNode") return makeNode({ id: "node-1", name: "主图节点", type: "image" });
        if (method === "Undo.Redo") {
          const next = redoResults.shift() ?? emptyUndoResult();
          if (next instanceof Error) throw next;
          return structuredClone(next);
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");

    await pressKey(window, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "已重做：主图节点 · 编辑节点配置",
        ) ?? false,
      "redo summary notice",
    );
    const notice = view.byTestID<HTMLButtonElement>("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    await act(async () => {
      notice.click();
    });
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-1",
      "redo notice opens config panel",
    );
    await waitFor(
      () => document.querySelector(".react-flow__node.selected")?.getAttribute("data-id") === "node-1",
      "redo target selected",
    );
    expect(view.queryTestID("canvas-notice")).toBeNull();

    const dock = view.byTestID("node-configuration-dock");
    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "已重做：主图节点 · 移动节点",
        ) ?? false,
      "panel redo summary notice",
    );

    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes(
          "节点在恢复后有了新的生成成果，已跳过本次重做",
        ) ?? false,
      "redo delete skipped notice",
    );
    const statusNotice = view.queryTestID("canvas-notice");
    expect(statusNotice?.tagName).not.toBe("BUTTON");
    expect(statusNotice?.getAttribute("role")).toBe("status");

    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("素材已删除，无法重做") ?? false,
      "redo missing asset notice",
    );
    expect(view.queryTestID("canvas-notice")?.tagName).not.toBe("BUTTON");

    await act(async () => {
      setLocaleForTest("en");
    });
    await pressKey(window, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("Redid: 主图节点 · Rename node") ??
        false,
      "english redo summary",
    );
    await pressKey(window, "y", { ctrlKey: true });
    await waitFor(
      () =>
        view.queryTestID("canvas-notice")?.textContent?.includes("Nothing to redo") ?? false,
      "english empty redo notice",
    );
  });

  test("redo flushes uncommitted prompt session before calling backend and reports branch invalidation", async () => {
    const views = captureEditorViews();
    const order: string[] = [];
    let config = makeConfig({ revision: 1, prompt: "初始" });
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      configs: { "node-1": config },
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.GetNode") return makeNode({ id: "node-1", type: "image" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Nodes.UpdateNodeConfig") return structuredClone(config);
        if (method === "Nodes.CommitPromptEdit") {
          order.push("commit");
          const finalPrompt = args[3] as typeof config.prompt;
          config = { ...config, revision: 2, expected_revision: 2, prompt: finalPrompt };
          return structuredClone(config);
        }
        if (method === "Undo.Redo") {
          order.push("redo");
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
    await waitFor(() => Boolean(view.queryTestID("node-configuration-dock")), "panel docked");
    await waitFor(() => views.size >= 1, "prompt editor ready");
    const editor = [...views][0]!;
    await waitFor(() => editor.state.doc.textContent === "初始", "editor loaded");
    await act(async () => {
      const end = editor.state.doc.content.size - 1;
      editor.dispatch(editor.state.tr.insertText("修改", end));
      await Promise.resolve();
    });
    expect(editor.state.doc.textContent).toBe("初始修改");

    const dock = view.byTestID("node-configuration-dock");
    await pressKey(dock, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => order.length >= 2, "commit before redo");
    expect(order).toEqual(["commit", "redo"]);
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("没有可重做的操作") ?? false,
      "redo branch invalidated notice",
    );
  });

  test("applied text_body redo dismisses the node length truncation hint", async () => {
    const task = makeTaskSummary({
      id: "task-length-redo",
      project_id: project.id,
      node_id: "node-1",
      node_kind: "text",
      status: "succeeded",
      finish_reason: "length",
      output_asset_id: "asset-generated",
    });
    const textNodes = [
      makeCanvasNode({
        node: {
          id: "node-1",
          name: "剧本节点",
          type: "text",
          current_asset_id: "asset-generated",
          text_body: "生成正文",
        },
        x: 80,
        y: 120,
        z_index: 1,
      }),
    ];
    let redoCalls = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes: textNodes,
      tasks: [task],
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Undo.Redo") {
          redoCalls += 1;
          return {
            applied: true,
            kind: "text_body",
            target_node_id: "node-1",
            opens_config: false,
            state: { ...state(), can_undo: true, depth: 1 },
          } satisfies UndoResult;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "text node");
    await waitFor(() => Boolean(view.queryTestID("text-length-hint")), "length hint visible");

    await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => redoCalls === 1, "text body redo invoked");
    await waitFor(
      () => view.queryTestID("text-length-hint") === null,
      "redo dismissed length hint",
    );
  });

  test("redo aborts without calling backend and surfaces the error when pre-redo flushing fails", async () => {
    const views = captureEditorViews();
    let redoCalls = 0;
    const config = makeConfig({ revision: 1, prompt: "初始" });
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      configs: { "node-1": config },
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.GetNode") return makeNode({ id: "node-1", type: "image" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Nodes.UpdateNodeConfig") return structuredClone(config);
        if (method === "Nodes.CommitPromptEdit") {
          throw new Error('kurobako_err:{"code":"node_locked"}');
        }
        if (method === "Undo.Redo") {
          redoCalls += 1;
          return emptyUndoResult();
        }
        return undefined;
      },
    });
    registerCleanup(async () => {
      await act(async () => {
        await flushAllEntityWriters().catch(() => {});
        discardFailedEntityWrite("node-1");
      });
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
    const card = document.querySelector<HTMLElement>('[data-canvas-main-card="node-1"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await waitFor(() => Boolean(view.queryTestID("node-configuration-dock")), "panel docked");
    await waitFor(() => views.size >= 1, "prompt editor ready");
    const editor = [...views][0]!;
    await waitFor(() => editor.state.doc.textContent === "初始", "editor loaded");
    await act(async () => {
      const end = editor.state.doc.content.size - 1;
      editor.dispatch(editor.state.tr.insertText("失败修改", end));
      await Promise.resolve();
    });

    const dock = view.byTestID("node-configuration-dock");
    await pressKey(dock, "y", { ctrlKey: true });
    await waitFor(
      () => document.body.textContent?.includes("节点存在未结束的生成任务") ?? false,
      "flush failure error shown",
    );
    expect(redoCalls).toBe(0);
  });

  test("task-locked read-only prompt keeps focus and isolates undo/redo shortcuts from project history", async () => {
    const undoCalls: unknown[][] = [];
    const redoCalls: unknown[][] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      tasks: [
        makeTaskSummary({
          id: "task-lock-prompt",
          project_id: project.id,
          node_id: "node-1",
          node_kind: "image",
          status: "running",
        }),
      ],
      configs: { "node-1": makeConfig({ prompt: "锁定提示词" }) },
      handle: async (method, args) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Undo.Undo") {
          undoCalls.push(args);
          return emptyUndoResult();
        }
        if (method === "Undo.Redo") {
          redoCalls.push(args);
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
      () => view.queryTestID("node-configuration-dock")?.dataset.readOnly === "true",
      "task-locked panel docks",
    );
    const prompt = view.byTestID("configuration-prompt-input");
    await waitFor(() => prompt.textContent === "锁定提示词", "locked prompt loaded");
    expect(prompt.getAttribute("contenteditable")).toBe("false");
    expect(prompt.getAttribute("tabindex")).toBe("0");
    await act(async () => prompt.focus());
    expect(document.activeElement).toBe(prompt);

    for (const options of [
      { key: "z", ctrlKey: true },
      { key: "z", ctrlKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
    ]) {
      await pressKey(document.activeElement ?? document.body, options.key, options);
      expect(document.activeElement).toBe(prompt);
    }
    expect(undoCalls).toEqual([]);
    expect(redoCalls).toEqual([]);
  });

  test("expanded generation panel redo node_locked shows only the canvas bottom error", async () => {
    let redoCalls = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes: canvasNodes(),
      configs: { "node-1": makeConfig({ revision: 1, prompt: "初始" }) },
      handle: async (method) => {
        if (method === "Nodes.ListNodeVersions") return [];
        if (method === "Generation.ListModels") return [];
        if (method === "Undo.Redo") {
          redoCalls += 1;
          throw new Error('kurobako_err:{"code":"node_locked"}');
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
    const prompt = view.byTestID("configuration-prompt-input");
    await waitFor(() => prompt.textContent === "初始", "prompt loaded");
    await waitFor(() => document.activeElement === dock, "panel shell focus");

    await pressKey(dock, "Z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => redoCalls === 1, "redo invoked");
    await waitFor(() => Boolean(view.queryTestID("canvas-error")), "canvas error shown");
    expect(view.byTestID("canvas-error").textContent).toContain("节点存在未结束的生成任务");
    expect(document.querySelectorAll('[data-testid="canvas-error"]')).toHaveLength(1);
    expect(view.queryTestID("configuration-feedback")).toBeNull();
  });
});
