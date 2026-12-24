import { describe, expect, test } from "bun:test";
import { act } from "react";
import { canvasStore } from "@/features/canvas/canvasStore";
import type { CanvasGroup, CanvasNode, Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeNode, makeProject } from "./helpers/factories";
import { prepareCanvasFeedbackTestEnvironment } from "./helpers/canvasConnectionFeedback";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function makeGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: overrides.id ?? "group-1",
    project_id: overrides.project_id ?? "project",
    name: overrides.name ?? "编组 1",
    name_is_auto: overrides.name_is_auto ?? true,
    color: overrides.color ?? "neutral",
    z_index: overrides.z_index ?? 1,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

describe("canvas group interactions", () => {
  prepareCanvasFeedbackTestEnvironment();

  test("blank deselection, title drag & rename, drag abort on deletion, idempotent Ctrl+G, input context menu, and truncation tooltip", async () => {
    const project: Project = makeProject({ name: "编组交互修复回归" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "n1", name: "甲", type: "image" }),
        x: 60,
        y: 120,
        z_index: 1,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n2", name: "乙", type: "image" }),
        x: 340,
        y: 120,
        z_index: 2,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "solo", name: "单成员", type: "image" }),
        x: 680,
        y: 120,
        z_index: 3,
        group_id: "g-solo",
      }),
    ];
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g1", project_id: project.id, name: "开场编组", z_index: 1 }),
      makeGroup({ id: "g-solo", project_id: project.id, name: "单节点编组", z_index: 2 }),
    ];
    let getCanvasCalls = 0;
    const moveGroupCalls: Array<{ groupID: string; groupZIndex: number; positions: unknown[] }> =
      [];
    const renameCalls: string[] = [];
    const deleteCalls: string[][] = [];

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          getCanvasCalls += 1;
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        if (method === "Projects.MoveCanvasGroup") {
          const [, groupID, groupZIndex, positions] = args as [
            string,
            string,
            number,
            Array<{ id: string; x: number; y: number; z_index: number }>,
          ];
          moveGroupCalls.push({ groupID, groupZIndex, positions });
          groups = groups.map((group) =>
            group.id === groupID ? { ...group, z_index: groupZIndex } : group,
          );
          nodes = nodes.map((entry) => {
            const moved = positions.find((item) => item.id === entry.node.id);
            return moved ? { ...entry, x: moved.x, y: moved.y, z_index: moved.z_index } : entry;
          });
          return null;
        }
        if (method === "Projects.RenameCanvasGroup") {
          const [, groupID, nextName] = args as [string, string, string];
          renameCalls.push(nextName);
          groups = groups.map((group) =>
            group.id === groupID ? { ...group, name: nextName, name_is_auto: false } : group,
          );
          return structuredClone(groups.find((group) => group.id === groupID));
        }
        if (method === "Projects.CreateCanvasGroup") {
          const [, memberIDs] = args as [string, string[]];
          if (memberIDs.length === 1 && memberIDs[0] === "solo") {
            return {
              group: structuredClone(groups.find((group) => group.id === "g-solo")),
              changed: false,
              member_node_ids: ["solo"],
            };
          }
          return undefined;
        }
        if (method === "Projects.DeleteCanvasSelection") {
          const [, nodeIDs] = args as [string, string[]];
          deleteCalls.push([...nodeIDs]);
          return { nodes: [], references: [], groups: [] };
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-g1"]')),
      "g1 rendered",
    );
    const canvasRoot = document.querySelector<HTMLElement>(".ticket-canvas")!;
    const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;

    // [B1] Clicking blank canvas clears selectedGroupID so Delete deletes nothing.
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    expect(canvasStore.getState().selectedGroupID).toBe("g1");
    await act(async () => {
      pane.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 1,
          clientX: 20,
          clientY: 20,
        }),
      );
      pane.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 1,
          clientX: 20,
          clientY: 20,
        }),
      );
      pane.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 20,
          clientY: 20,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    await pressKey(canvasRoot, "Delete");
    await flushMicrotasks(2);
    expect(deleteCalls).toHaveLength(0);
    expect(document.querySelector('[data-testid="canvas-group-g1"]')).not.toBeNull();

    // [B1] Empty marquee drag on blank canvas clears selectedGroupID.
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    await act(async () => {
      pane.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 2,
          clientX: 10,
          clientY: 10,
        }),
      );
      pane.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 2,
          clientX: 30,
          clientY: 30,
        }),
      );
      pane.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 2,
          clientX: 30,
          clientY: 30,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().selectedGroupID).toBeNull();

    // [B1] Hand mode blank click preserves selectedGroupID.
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      canvasStore.getState().setToolMode("hand");
      await flushMicrotasks();
    });
    await act(async () => {
      pane.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 3,
          clientX: 20,
          clientY: 20,
        }),
      );
      pane.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 3,
          clientX: 20,
          clientY: 20,
        }),
      );
      pane.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 20,
          clientY: 20,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().selectedGroupID).toBe("g1");
    await act(async () => {
      canvasStore.getState().setToolMode("select");
      await flushMicrotasks();
    });

    // [Visual Minor #1] Untruncated title has no native title tooltip; truncated title shows it on hover/focus.
    const titleBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="canvas-group-title-g1"]',
    )!;
    expect(titleBtn.hasAttribute("title")).toBe(false);
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      titleBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(titleBtn.hasAttribute("title")).toBe(false);

    Object.defineProperty(titleBtn, "scrollWidth", { configurable: true, value: 180 });
    Object.defineProperty(titleBtn, "clientWidth", { configurable: true, value: 80 });
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(titleBtn.getAttribute("title")).toBe("开场编组");
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(titleBtn.hasAttribute("title")).toBe(false);
    await act(async () => {
      titleBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(titleBtn.getAttribute("title")).toBe("开场编组");
    await act(async () => {
      titleBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(titleBtn.hasAttribute("title")).toBe(false);

    // [M1] Dragging from the title button moves the entire group even when pointer leaves header onto window.
    await act(async () => {
      const down = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 10,
        clientX: 100,
        clientY: 100,
      });
      titleBtn.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(false);
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 10,
          clientX: 150,
          clientY: 130,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 10,
          clientX: 150,
          clientY: 130,
        }),
      );
      await flushMicrotasks(4);
    });
    await waitFor(() => moveGroupCalls.length === 1, "group moved by dragging title");
    await waitFor(
      () => canvasStore.getState().activeGroupZOverrides.g1 === undefined,
      "first drag reload settled",
    );
    expect(moveGroupCalls[0]!.groupID).toBe("g1");
    expect(moveGroupCalls[0]!.positions).toEqual([
      expect.objectContaining({ id: "n1", x: 110, y: 150 }),
      expect.objectContaining({ id: "n2", x: 390, y: 150 }),
    ]);

    // [M1] Double-clicking title and F2 still open inline rename editor.
    await act(async () => {
      titleBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-input-g1"]')),
      "dblclick opens rename editor",
    );

    // [m2] Right-clicking inside group title rename input preserves native menu and does not blur-save.
    const editor = document.querySelector<HTMLInputElement>(
      '[data-testid="canvas-group-title-input-g1"]',
    )!;
    await act(async () => {
      editor.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(editor, "未提交标题");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      const ctxEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 100,
      });
      editor.dispatchEvent(ctxEvent);
      expect(ctxEvent.defaultPrevented).toBe(false);
      await flushMicrotasks();
    });
    expect(document.querySelector('[data-testid="canvas-group-title-input-g1"]')).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(renameCalls).toHaveLength(0);
    expect(document.querySelector('[data-testid="group-context-menu"]')).toBeNull();
    await pressKey(editor, "Escape");
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-title-input-g1"]'),
      "rename editor escaped",
    );
    await pressKey(titleBtn, "F2");
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-input-g1"]')),
      "F2 opens rename editor",
    );
    await pressKey(
      document.querySelector<HTMLInputElement>('[data-testid="canvas-group-title-input-g1"]')!,
      "Escape",
    );
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-title-input-g1"]'),
      "F2 rename editor escaped",
    );

    // [M2] Active group drag aborts cleanly if group disappears before pointerup.
    await act(async () => {
      titleBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 11,
          clientX: 100,
          clientY: 100,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 11,
          clientX: 140,
          clientY: 140,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().activeGroupZOverrides.g1).toBeDefined();
    await act(async () => {
      canvasStore.getState().applySnapshot(
        {
          project: structuredClone(project),
          nodes: structuredClone(nodes.filter((entry) => entry.group_id !== "g1")),
          groups: structuredClone(groups.filter((group) => group.id !== "g1")),
        },
        99,
      );
      await flushMicrotasks(2);
    });
    expect(canvasStore.getState().activeGroupZOverrides.g1).toBeUndefined();
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 11,
          clientX: 140,
          clientY: 140,
        }),
      );
      await flushMicrotasks(2);
    });
    expect(moveGroupCalls).toHaveLength(1);

    // [m1] Pressing Ctrl+G on single-member group while its node panel is open is a complete no-op.
    const soloCard = document.querySelector<HTMLElement>('[data-canvas-main-card="solo"]')!;
    await click(soloCard);
    await waitFor(() => Boolean(document.querySelector(".node-configuration")), "solo config open");
    const readsBeforeNoopGroup = getCanvasCalls;
    await pressKey(canvasRoot, "g", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(getCanvasCalls).toBe(readsBeforeNoopGroup);
    expect(document.querySelector(".node-configuration")).not.toBeNull();
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((entry) => entry.selected)
        .map((entry) => entry.id),
    ).toEqual(["solo"]);
  });

  test("title drag ends and restores shortcuts when pointerup happens over minimap", async () => {
    const project: Project = makeProject({ name: "标题拖拽小地图松手回归" });
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "n1", name: "甲", type: "image" }),
        x: 60,
        y: 120,
        z_index: 1,
        group_id: "g1",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n2", name: "乙", type: "image" }),
        x: 340,
        y: 120,
        z_index: 2,
        group_id: "g1",
      }),
    ];
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g1", project_id: project.id, name: "开场编组", z_index: 1 }),
    ];
    const moveGroupCalls: Array<{ groupID: string; groupZIndex: number; positions: unknown[] }> =
      [];
    const ungroupCalls: string[] = [];

    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        if (method === "Projects.MoveCanvasGroup") {
          const [, groupID, groupZIndex, positions] = args as [
            string,
            string,
            number,
            Array<{ id: string; x: number; y: number; z_index: number }>,
          ];
          moveGroupCalls.push({ groupID, groupZIndex, positions });
          groups = groups.map((group) =>
            group.id === groupID ? { ...group, z_index: groupZIndex } : group,
          );
          nodes = nodes.map((entry) => {
            const moved = positions.find((item) => item.id === entry.node.id);
            return moved ? { ...entry, x: moved.x, y: moved.y, z_index: moved.z_index } : entry;
          });
          return null;
        }
        if (method === "Projects.UngroupCanvasGroup") {
          const [, groupID] = args as [string, string];
          ungroupCalls.push(groupID);
          groups = groups.filter((group) => group.id !== groupID);
          nodes = nodes.map((entry) =>
            entry.group_id === groupID ? { ...entry, group_id: undefined } : entry,
          );
          return { dissolved: true, member_node_ids: ["n1", "n2"] };
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () =>
        Boolean(document.querySelector('[data-testid="canvas-group-title-g1"]')) &&
        Boolean(document.querySelector('[data-testid="canvas-minimap"]')),
      "group title and minimap rendered",
    );

    const canvasRoot = document.querySelector<HTMLElement>(".ticket-canvas")!;
    const groupEl = document.querySelector<HTMLElement>('[data-testid="canvas-group-g1"]')!;
    const titleBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="canvas-group-title-g1"]',
    )!;
    const minimap = document.querySelector<HTMLElement>('[data-testid="canvas-minimap"]')!;

    let windowBubbleSawPointerUp = false;
    const onWindowBubbleUp = () => {
      windowBubbleSawPointerUp = true;
    };
    window.addEventListener("pointerup", onWindowBubbleUp);
    try {
      await act(async () => {
        titleBtn.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 21,
            clientX: 100,
            clientY: 100,
          }),
        );
        window.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 21,
            clientX: 160,
            clientY: 140,
          }),
        );
        await flushMicrotasks();
      });
      expect(groupEl.classList.contains("is-dragging")).toBe(true);
      expect(canvasStore.getState().activeGroupZOverrides.g1).toBeDefined();

      // 拖拽进行中快捷键被手势守卫拦截
      await pressKey(canvasRoot, "g", { ctrlKey: true, shiftKey: true });
      await flushMicrotasks(2);
      expect(ungroupCalls).toHaveLength(0);

      // 经真实 DOM 传播派发到小地图，触发其 stopPropagation()
      await act(async () => {
        minimap.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 21,
            clientX: 160,
            clientY: 140,
          }),
        );
        await flushMicrotasks(4);
      });
    } finally {
      window.removeEventListener("pointerup", onWindowBubbleUp);
    }

    expect(windowBubbleSawPointerUp).toBe(false);
    await waitFor(() => moveGroupCalls.length === 1, "group move committed on minimap pointerup");
    await waitFor(
      () => canvasStore.getState().activeGroupZOverrides.g1 === undefined,
      "drag z-override settled",
    );
    expect(groupEl.classList.contains("is-dragging")).toBe(false);
    expect(moveGroupCalls[0]!.groupID).toBe("g1");
    expect(moveGroupCalls[0]!.positions).toEqual([
      expect.objectContaining({ id: "n1", x: 120, y: 160 }),
      expect.objectContaining({ id: "n2", x: 400, y: 160 }),
    ]);

    // 后续继续派发 pointermove 不再驱动编组位移或重新启动拖拽
    await act(async () => {
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 21,
          clientX: 260,
          clientY: 240,
        }),
      );
      minimap.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 21,
          clientX: 260,
          clientY: 240,
        }),
      );
      await flushMicrotasks(2);
    });
    expect(Object.keys(canvasStore.getState().activeLayoutOverlays)).toHaveLength(0);
    expect(canvasStore.getState().activeGroupZOverrides.g1).toBeUndefined();
    expect(moveGroupCalls).toHaveLength(1);
    expect(
      canvasStore.getState().records.map((entry) => ({ id: entry.node.id, x: entry.x, y: entry.y })),
    ).toEqual([
      { id: "n1", x: 120, y: 160 },
      { id: "n2", x: 400, y: 160 },
    ]);

    // 拖拽会话已清理，快捷键恢复正常
    await pressKey(canvasRoot, "g", { ctrlKey: true, shiftKey: true });
    await waitFor(() => ungroupCalls.length === 1, "Ctrl+Shift+G works after minimap pointerup");
    expect(ungroupCalls).toEqual(["g1"]);
  });
});
