import { act } from "react";
import { describe, expect, test } from "bun:test";
import { canvasStore } from "@/features/canvas/canvasStore";
import type { CanvasNode, NodeLayout, NodeLayoutUpdate, Project, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { dispatchPointer, pressKey, setInput, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
  makeConfig,
  makeMediaPreview,
  makeProject,
  makeTaskSummary,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

async function selectNode(nodeID: string, multi = false) {
  await act(async () => {
    canvasStore.getState().applyFlowNodeChanges(
      canvasStore.getState().nodes.map((node) => ({
        id: node.id,
        type: "select" as const,
        selected: multi ? node.selected || node.id === nodeID : node.id === nodeID,
      })),
    );
  });
}

describe("image node corner resize end-to-end", () => {
  test("shows handles only for single-selected image node in select mode (including taskLocked) and hides in multi-select/hand/space", async () => {
    const project: Project = makeProject({ id: "resize-vis", name: "手柄显隐" });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "img-1",
          type: "image",
          name: "主图",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: 100,
        y: 100,
        width: 224,
        height: 112,
        z_index: 3,
      }),
      makeCanvasNode({
        node: { id: "img-2", type: "image", name: "副图" },
        x: 420,
        y: 100,
        width: 224,
        height: 126,
        z_index: 4,
      }),
    ];
    const runningTask = makeTaskSummary({ id: "task-lock", node_id: "img-1", status: "running" });
    const backend = createWorkspaceBackend({ project, nodes, tasks: [runningTask] });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-1"]')), "nodes mounted");

    // 未选中不挂载手柄
    expect(view.queryTestID("resize-handle-img-1-se")).toBeNull();

    // 单选（任务锁定态）仍显示四个角点手柄，tabIndex=-1
    await selectNode("img-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "handles visible");
    for (const corner of ["nw", "ne", "se", "sw"]) {
      const handle = view.byTestID(`resize-handle-img-1-${corner}`);
      expect(handle.tabIndex).toBe(-1);
    }

    // 多选隐藏
    await selectNode("img-2", true);
    await waitFor(() => view.queryTestID("resize-handle-img-1-se") === null, "hidden on multi-select");

    // 切回单选后进入抓手模式隐藏，恢复选择重新显示
    await selectNode("img-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "handles return");
    await act(async () => {
      canvasStore.getState().setToolMode("hand");
    });
    await waitFor(() => view.queryTestID("resize-handle-img-1-se") === null, "hidden in hand mode");

    await act(async () => {
      canvasStore.getState().setToolMode("select");
      canvasStore.getState().setSpacePanActive(true);
    });
    await waitFor(() => view.queryTestID("resize-handle-img-1-se") === null, "hidden during space pan");
  });

  test("corner drag locks aspect ratio, anchors opposite corner, suspends panel, commits once, resets on dblclick, and undo/redo uses incremental GetCanvasLayouts", async () => {
    const project: Project = makeProject({ id: "resize-e2e", name: "缩放闭环" });
    const serverLayout: NodeLayout = {
      id: "img-1",
      x: 100,
      y: 120,
      width: 224,
      height: 112,
      z_index: 5,
    };
    const updates: NodeLayoutUpdate[] = [];
    let getCanvasCalls = 0;
    let getLayoutsCalls = 0;
    let prevLayout: NodeLayout = { ...serverLayout };

    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "img-1",
          type: "image",
          name: "核心镜头",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: serverLayout.x,
        y: serverLayout.y,
        width: serverLayout.width,
        height: serverLayout.height,
        z_index: serverLayout.z_index,
      }),
    ];

    const backend = createWorkspaceBackend({
      project,
      nodes,
      configs: { "img-1": makeConfig() },
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.GetCanvas") {
          getCanvasCalls += 1;
          return undefined;
        }
        if (method === "Projects.UpdateNodeLayout") {
          const next = args[1] as NodeLayoutUpdate;
          updates.push(next);
          prevLayout = { ...serverLayout };
          serverLayout.x = next.x;
          serverLayout.y = next.y;
          serverLayout.width = next.width;
          serverLayout.height = next.height;
          return null;
        }
        if (method === "Projects.GetCanvasLayouts") {
          getLayoutsCalls += 1;
          return [{ ...serverLayout }];
        }
        if (method === "Undo.Undo" || method === "Undo.Redo") {
          const swap = { ...prevLayout };
          prevLayout = { ...serverLayout };
          serverLayout.x = swap.x;
          serverLayout.y = swap.y;
          serverLayout.width = swap.width;
          serverLayout.height = swap.height;
          const result: UndoResult = {
            applied: true,
            kind: "resize_node",
            target_node_id: "img-1",
            opens_config: false,
            state: {
              project_id: project.id,
              can_undo: method === "Undo.Redo",
              depth: method === "Undo.Redo" ? 1 : 0,
              next_kind: method === "Undo.Redo" ? "resize_node" : "",
              can_redo: method === "Undo.Undo",
              redo_depth: method === "Undo.Undo" ? 1 : 0,
              next_redo_kind: method === "Undo.Undo" ? "resize_node" : "",
            },
          };
          return result;
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-1"]')), "node mounted");

    // 单击打开生成面板
    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="img-1"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await selectNode("img-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "se handle");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "img-1",
      "panel opened",
    );

    // 拖拽右下角放大 100px：拖拽期零 IPC、挂起面板、松手单次提交且 z_index 保持 5
    const se = view.byTestID("resize-handle-img-1-se");
    await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 232, pointerId: 11 });
    await dispatchPointer(se, "pointermove", { clientX: 424, clientY: 232, pointerId: 11 });
    expect(updates).toHaveLength(0);
    expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(324);
    expect(canvasStore.getState().nodes[0]?.data.layoutHeight).toBeCloseTo(162, 5);
    expect(canvasStore.getState().nodes[0]?.zIndex).toBe(5);
    expect(view.queryTestID("node-configuration-dock")?.dataset.suspended).toBe("true");

    await dispatchPointer(se, "pointerup", { clientX: 424, clientY: 232, pointerId: 11 });
    await waitFor(() => updates.length === 1, "committed once on pointerup");
    expect(updates[0]).toEqual({ id: "img-1", x: 100, y: 120, width: 324, height: 162 });
    expect(canvasStore.getState().records[0]?.z_index).toBe(5);

    // 拖拽左上角放大 76px，右下角 (424, 282) 锚定不动
    const nw = view.byTestID("resize-handle-img-1-nw");
    await dispatchPointer(nw, "pointerdown", { clientX: 100, clientY: 120, pointerId: 12 });
    await dispatchPointer(nw, "pointermove", { clientX: 24, clientY: 120, pointerId: 12 });
    await dispatchPointer(nw, "pointerup", { clientX: 24, clientY: 120, pointerId: 12 });
    await waitFor(() => updates.length === 2, "nw committed");
    expect(updates[1]!.width).toBe(400);
    expect(updates[1]!.height).toBeCloseTo(200, 5);
    expect(updates[1]!.x + updates[1]!.width).toBeCloseTo(424, 5);
    expect(updates[1]!.y + updates[1]!.height).toBeCloseTo(282, 5);

    // Ctrl+Z 与 Ctrl+Shift+Z 均走 GetCanvasLayouts 增量同步，不重读 GetCanvas，且显示可点击轻提示
    getCanvasCalls = 0;
    getLayoutsCalls = 0;
    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(() => getLayoutsCalls === 1, "undo fetches layouts incrementally");
    expect(getCanvasCalls).toBe(0);
    expect(canvasStore.getState().records[0]?.width).toBe(324);
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("调整大小") ?? false,
      "undo notice shows resize label",
    );
    expect(view.byTestID("canvas-notice").tagName).toBe("BUTTON");

    await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
    await waitFor(() => getLayoutsCalls === 2, "redo fetches layouts incrementally");
    expect(getCanvasCalls).toBe(0);
    expect(canvasStore.getState().records[0]?.width).toBe(400);

    // 双击手柄恢复默认宽度 224（保持左上角 (24, 82) 不变），再次双击幂等无写入
    await act(async () => {
      nw.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => updates.length === 3, "dblclick reset committed");
    expect(updates[2]).toEqual({ id: "img-1", x: 24, y: 82, width: 224, height: 112 });

    await act(async () => {
      nw.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updates).toHaveLength(3);
  });

  test("cancels active resize cleanly on Escape, blur, pointercancel, lostpointercapture, hand/Space, and Ctrl+Z without committing on subsequent pointerup", async () => {
    const project: Project = makeProject({ id: "resize-cancel", name: "取消回弹" });
    const updates: NodeLayoutUpdate[] = [];
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "img-1",
          type: "image",
          name: "测试图",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: 50,
        y: 60,
        width: 224,
        height: 112,
        z_index: 1,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-1"]')), "node mounted");
    await selectNode("img-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "se handle");

    const cases: Array<{ name: string; trigger: (handle: HTMLElement, id: number) => Promise<void> }> = [
      { name: "Escape", trigger: async () => { await pressKey(window, "Escape"); } },
      {
        name: "window.blur",
        trigger: async () => {
          await act(async () => {
            window.dispatchEvent(new Event("blur"));
          });
        },
      },
      {
        name: "pointercancel",
        trigger: async (handle, id) => {
          await dispatchPointer(handle, "pointercancel", { pointerId: id });
        },
      },
      {
        name: "lostpointercapture",
        trigger: async (handle, id) => {
          await dispatchPointer(handle, "lostpointercapture", { pointerId: id });
        },
      },
      {
        name: "hand mode",
        trigger: async () => {
          await act(async () => {
            canvasStore.getState().setToolMode("hand");
          });
        },
      },
      {
        name: "Ctrl+Z",
        trigger: async () => {
          await pressKey(window, "z", { ctrlKey: true });
        },
      },
      {
        name: "Ctrl+Shift+Z",
        trigger: async () => {
          await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
        },
      },
      {
        name: "Ctrl+Y",
        trigger: async () => {
          await pressKey(window, "y", { ctrlKey: true });
        },
      },
      {
        name: "Space while focused on node button",
        trigger: async () => {
          const nameButton = view.byTestID<HTMLButtonElement>("node-name-label-floating-img-1");
          await act(async () => {
            nameButton.focus();
          });
          await pressKey(nameButton, " ");
          expect(view.queryTestID("resize-handle-img-1-se")).toBeNull();
          await act(async () => {
            window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
          });
        },
      },
    ];

    for (let index = 0; index < cases.length; index += 1) {
      const tc = cases[index]!;
      await act(async () => {
        canvasStore.getState().setToolMode("select");
      });
      await selectNode("img-1");
      await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), `${tc.name} handle`);
      const handle = view.byTestID("resize-handle-img-1-se");
      const pointerID = 20 + index;

      await dispatchPointer(handle, "pointerdown", { clientX: 274, clientY: 172, pointerId: pointerID });
      await dispatchPointer(handle, "pointermove", { clientX: 400, clientY: 172, pointerId: pointerID });
      expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(350);

      await tc.trigger(handle, pointerID);
      expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(224);

      // 取消后的迟到 pointerup 绝不补发提交
      await dispatchPointer(handle, "pointerup", { clientX: 400, clientY: 172, pointerId: pointerID });
      expect(updates).toHaveLength(0);
    }
  });

  test("deleteNodes flushes pending layouts first and aborts if flush fails", async () => {
    const project: Project = makeProject({ id: "resize-delete-barrier", name: "删除冲刷屏障" });
    let failLayout = true;
    const callOrder: string[] = [];
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: { id: "img-empty", type: "image", name: "空图节点" },
        x: 100,
        y: 100,
        width: 224,
        height: 126,
        z_index: 1,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          callOrder.push("layout");
          if (failLayout) throw new Error("disk full");
          return null;
        }
        if (method === "Projects.DeleteCanvasSelection") {
          callOrder.push("delete");
          return { nodes: [], references: [] };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-empty"]')), "node mounted");
    await selectNode("img-empty");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-empty-se")), "se handle");

    const se = view.byTestID("resize-handle-img-empty-se");
    await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 226, pointerId: 30 });
    await dispatchPointer(se, "pointermove", { clientX: 400, clientY: 226, pointerId: 30 });
    await dispatchPointer(se, "pointerup", { clientX: 400, clientY: 226, pointerId: 30 });
    await waitFor(() => callOrder.length === 1, "initial layout attempt failed");

    await pressKey(window, "Delete");
    await waitFor(() => callOrder.length === 2, "delete retried layout flush");
    expect(callOrder).toEqual(["layout", "layout"]);
    expect(view.queryTestID("retry-position-save")).not.toBeNull();

    failLayout = false;
    await pressKey(window, "Delete");
    await waitFor(() => callOrder.includes("delete"), "delete executed after layout flush");
    expect(callOrder).toEqual(["layout", "layout", "layout", "delete"]);
  });

  test("changeNodeType flushes pending layouts first and aborts if flush fails", async () => {
    const project: Project = makeProject({ id: "resize-type-barrier", name: "切类型冲刷屏障" });
    let failLayout = true;
    const callOrder: string[] = [];
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: { id: "img-empty", type: "image", name: "空图节点" },
        x: 100,
        y: 100,
        width: 224,
        height: 126,
        z_index: 1,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      configs: { "img-empty": makeConfig({ provider_id: "p", model_id: "m" }) },
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          callOrder.push("layout");
          if (failLayout) throw new Error("disk full");
          return null;
        }
        if (method === "Nodes.ChangeNodeType") {
          callOrder.push(`type:${String(args[1])}`);
          return { ...nodes[0]!.node, type: String(args[1]) };
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-empty"]')), "node mounted");
    await selectNode("img-empty");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-empty-se")), "se handle");

    const se = view.byTestID("resize-handle-img-empty-se");
    await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 226, pointerId: 31 });
    await dispatchPointer(se, "pointermove", { clientX: 400, clientY: 226, pointerId: 31 });
    await dispatchPointer(se, "pointerup", { clientX: 400, clientY: 226, pointerId: 31 });
    await waitFor(() => callOrder.length === 1, "initial layout attempt failed");

    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="img-empty"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "img-empty",
      "panel opened for type change",
    );
    const selectTextType = async () => {
      const typeTrigger = view.container.querySelector<HTMLButtonElement>(
        '[data-testid="configuration-footer"] button[aria-label="节点类型"]',
      )!;
      await act(async () => {
        typeTrigger.click();
      });
      await waitFor(
        () =>
          Array.from(document.querySelectorAll('[role="option"]')).some((el) =>
            el.textContent?.includes("文本"),
          ),
        "node type menu opened",
      );
      const textOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (el) => el.textContent?.includes("文本"),
      )!;
      await act(async () => {
        textOption.click();
      });
    };

    await selectTextType();
    await waitFor(() => callOrder.length === 2, "changeNodeType retried layout flush");
    expect(callOrder).toEqual(["layout", "layout"]);

    failLayout = false;
    await selectTextType();
    await waitFor(() => callOrder.includes("type:text"), "changeNodeType executed after flush");
    expect(callOrder).toEqual(["layout", "layout", "layout", "type:text"]);
  });

  test("cancels active resize and triggers project undo/redo when Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y fire with search input focused", async () => {
    const project: Project = makeProject({ id: "resize-search-undo", name: "搜索持焦撤销" });
    const updates: NodeLayoutUpdate[] = [];
    const historyCalls: string[] = [];
    const serverLayout: NodeLayout = {
      id: "img-1",
      x: 100,
      y: 120,
      width: 224,
      height: 112,
      z_index: 2,
    };
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "img-1",
          type: "image",
          name: "核心镜头",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: serverLayout.x,
        y: serverLayout.y,
        width: serverLayout.width,
        height: serverLayout.height,
        z_index: serverLayout.z_index,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        if (method === "Projects.GetCanvasLayouts") {
          return [{ ...serverLayout }];
        }
        if (method === "Undo.Undo" || method === "Undo.Redo") {
          historyCalls.push(method);
          const result: UndoResult = {
            applied: true,
            kind: "resize_node",
            target_node_id: "img-1",
            opens_config: false,
            state: {
              project_id: project.id,
              can_undo: true,
              depth: 1,
              next_kind: "resize_node",
              can_redo: true,
              redo_depth: 1,
              next_redo_kind: "resize_node",
            },
          };
          return result;
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-1"]')), "node mounted");

    // 打开搜索并定位节点，确保焦点留在搜索输入框
    await pressKey(window, "f", { ctrlKey: true });
    const searchInput = await (async () => {
      await waitFor(() => Boolean(view.queryTestID("canvas-search-input")), "search open");
      return view.byTestID<HTMLInputElement>("canvas-search-input");
    })();
    await setInput(searchInput, "核心镜头");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "se handle mounted");
    expect(document.activeElement).toBe(searchInput);

    const se = view.byTestID("resize-handle-img-1-se");
    // 排除项（Alt / Ctrl+Shift+Y / IME 组合态）不取消缩放也不触发历史命令
    await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 232, pointerId: 70 });
    await dispatchPointer(se, "pointermove", { clientX: 424, clientY: 232, pointerId: 70 });
    await pressKey(searchInput, "z", { ctrlKey: true, altKey: true });
    await pressKey(searchInput, "Y", { ctrlKey: true, shiftKey: true });
    await pressKey(searchInput, "z", { ctrlKey: true, isComposing: true });
    expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(324);
    expect(historyCalls).toHaveLength(0);
    await pressKey(searchInput, "Escape");
    await dispatchPointer(se, "pointerup", { clientX: 424, clientY: 232, pointerId: 70 });
    await pressKey(window, "f", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-input")), "search reopened");
    const activeSearchInput = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(activeSearchInput, "核心镜头");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-1-se")), "se handle ready");

    const shortcuts: Array<{
      key: string;
      init: KeyboardEventInit;
      expectedMethod: string;
    }> = [
      { key: "z", init: { ctrlKey: true }, expectedMethod: "Undo.Undo" },
      { key: "Z", init: { ctrlKey: true, shiftKey: true }, expectedMethod: "Undo.Redo" },
      { key: "y", init: { ctrlKey: true }, expectedMethod: "Undo.Redo" },
    ];

    for (let index = 0; index < shortcuts.length; index += 1) {
      const tc = shortcuts[index]!;
      const pointerID = 71 + index;
      const beforeCount = historyCalls.length;
      expect(document.activeElement).toBe(activeSearchInput);

      await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 232, pointerId: pointerID });
      await dispatchPointer(se, "pointermove", { clientX: 424, clientY: 232, pointerId: pointerID });
      expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(324);

      await pressKey(activeSearchInput, tc.key, tc.init);
      expect(canvasStore.getState().nodes[0]?.data.layoutWidth).toBe(224);
      await waitFor(() => historyCalls.length === beforeCount + 1, `${tc.expectedMethod} invoked`);
      expect(historyCalls[beforeCount]).toBe(tc.expectedMethod);

      await dispatchPointer(se, "pointerup", { clientX: 424, clientY: 232, pointerId: pointerID });
      expect(updates).toHaveLength(0);
    }
  });

  test("cancels active resize cleanly when search locate switches selection and unmounts the handle", async () => {
    const project: Project = makeProject({ id: "resize-unmount-search", name: "搜索切选卸载" });
    const updates: NodeLayoutUpdate[] = [];
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "img-a",
          type: "image",
          name: "目标甲",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: 60,
        y: 80,
        width: 224,
        height: 112,
        z_index: 1,
      }),
      makeCanvasNode({
        node: {
          id: "img-b",
          type: "image",
          name: "目标乙",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: 420,
        y: 80,
        width: 224,
        height: 112,
        z_index: 2,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      configs: { "img-a": makeConfig(), "img-b": makeConfig() },
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="img-b"]')), "nodes mounted");

    const cardA = view.container.querySelector<HTMLElement>('[data-canvas-main-card="img-a"]')!;
    await act(async () => {
      cardA.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await selectNode("img-a");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-img-a-se")), "handle A mounted");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "img-a",
      "dock A opened",
    );

    const handleA = view.byTestID("resize-handle-img-a-se");
    await dispatchPointer(handleA, "pointerdown", { clientX: 284, clientY: 192, pointerId: 80 });
    await dispatchPointer(handleA, "pointermove", { clientX: 404, clientY: 192, pointerId: 80 });
    expect(canvasStore.getState().nodes.find((node) => node.id === "img-a")?.data.layoutWidth).toBe(
      344,
    );
    expect(view.byTestID("node-configuration-dock").dataset.suspended).toBe("true");

    // 拖拽中通过 Ctrl+F 定位切选节点 B，卸载节点 A 的手柄
    await pressKey(window, "f", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-input")), "search open");
    await setInput(view.byTestID<HTMLInputElement>("canvas-search-input"), "目标乙");
    await waitFor(() => view.queryTestID("resize-handle-img-a-se") === null, "handle A unmounted");

    // A 的临时缩放立即回弹，resizing 状态复原，后续松手零提交
    expect(canvasStore.getState().nodes.find((node) => node.id === "img-a")?.data.layoutWidth).toBe(
      224,
    );
    await dispatchPointer(handleA, "pointerup", { clientX: 404, clientY: 192, pointerId: 80 });
    expect(updates).toHaveLength(0);

    const cardB = view.container.querySelector<HTMLElement>('[data-canvas-main-card="img-b"]')!;
    await act(async () => {
      cardB.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "img-b",
      "dock B opened",
    );
    expect(view.byTestID("node-configuration-dock").dataset.suspended).not.toBe("true");
  });
});
