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

  test("complete-group Ctrl+D/Ctrl+V uses (+36, +72), elevates unique header only while selected or editing, and Esc restores canvas focus for partial copy/paste", async () => {
    const project: Project = makeProject({ name: "编组复刻层级与焦点回归" });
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
        z_index: 5,
        group_id: "g1",
      }),
    ];
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g1", project_id: project.id, name: "开场编组", color: "sage", z_index: 1 }),
    ];
    const duplicateCalls: Array<{ nodeIDs: string[]; offsetX: number; offsetY: number }> = [];
    const copyCalls: string[][] = [];
    const pasteCalls: Array<{ token: string; placement: { mode: string; offset_x: number; offset_y: number } }> = [];
    let pasteSeq = 0;
    let undoneDupSnapshot: { nodes: CanvasNode[]; groups: CanvasGroup[] } | null = null;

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
        if (method === "Projects.DuplicateCanvasSelection") {
          const [, nodeIDs, offsetX, offsetY] = args as [string, string[], number, number];
          duplicateCalls.push({ nodeIDs: [...nodeIDs], offsetX, offsetY });
          const dupGroupID = "g1-dup";
          const dupGroup = makeGroup({
            id: dupGroupID,
            project_id: project.id,
            name: "开场编组 副本",
            color: "sage",
            z_index: 2,
          });
          const dupNodes = nodeIDs.map((srcID, idx) => {
            const src = nodes.find((entry) => entry.node.id === srcID)!;
            return makeCanvasNode({
              node: makeNode({ id: `dup-${srcID}`, name: `${src.node.name} 副本`, type: "image" }),
              x: src.x + offsetX,
              y: src.y + offsetY,
              z_index: 10 + idx,
              group_id: dupGroupID,
            });
          });
          groups = [...groups, dupGroup];
          nodes = [...nodes, ...dupNodes];
          return {
            nodes: structuredClone(dupNodes),
            groups: [structuredClone(dupGroup)],
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
        }
        if (method === "Projects.CopyCanvasSelection") {
          const [, nodeIDs] = args as [string, string[]];
          copyCalls.push([...nodeIDs]);
          return {
            token: `tok-${copyCalls.length}`,
            node_count: nodeIDs.length,
            primary_node_name: nodeIDs[0] ?? "",
            bounds: { x: 60, y: 120, width: 504, height: 126 },
          };
        }
        if (method === "Projects.PasteCanvasClipboard") {
          const [, token, placement] = args as [
            string,
            string,
            { mode: string; offset_x: number; offset_y: number },
          ];
          pasteCalls.push({ token, placement });
          pasteSeq += 1;
          const isGroupCopy = token === "tok-1";
          const createdNodes = isGroupCopy
            ? ["n1", "n2"].map((srcID, idx) => {
                const src = nodes.find((entry) => entry.node.id === srcID)!;
                return makeCanvasNode({
                  node: makeNode({ id: `pg-${pasteSeq}-${srcID}`, name: `${src.node.name} 贴`, type: "image" }),
                  x: src.x + placement.offset_x,
                  y: src.y + placement.offset_y,
                  z_index: 20 + idx,
                  group_id: `pg-g-${pasteSeq}`,
                });
              })
            : [
                makeCanvasNode({
                  node: makeNode({ id: `free-${pasteSeq}`, name: "甲 副本", type: "image" }),
                  x: 60 + placement.offset_x,
                  y: 120 + placement.offset_y,
                  z_index: 30,
                  group_id: "",
                }),
              ];
          const createdGroups = isGroupCopy
            ? [
                makeGroup({
                  id: `pg-g-${pasteSeq}`,
                  project_id: project.id,
                  name: "开场编组 副本 2",
                  color: "sage",
                  z_index: 3,
                }),
              ]
            : [];
          nodes = [...nodes, ...createdNodes];
          groups = [...groups, ...createdGroups];
          return {
            nodes: structuredClone(createdNodes),
            ...(createdGroups.length > 0 ? { groups: structuredClone(createdGroups) } : {}),
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
        }
        if (method === "MediaFiles.ReadCanvasClipboardToken") {
          return copyCalls.length > 0 ? `tok-${copyCalls.length}` : "";
        }
        if (method === "Undo.Undo") {
          const dupGroup = groups.find((group) => group.id === "g1-dup");
          if (!dupGroup) return undefined;
          undoneDupSnapshot = {
            nodes: structuredClone(nodes.filter((entry) => entry.group_id === "g1-dup")),
            groups: [structuredClone(dupGroup)],
          };
          groups = groups.filter((group) => group.id !== "g1-dup");
          nodes = nodes.filter((entry) => entry.group_id !== "g1-dup");
          return {
            applied: true,
            kind: "paste_nodes",
            state: {
              project_id: project.id,
              can_undo: false,
              depth: 0,
              can_redo: true,
              redo_depth: 1,
            },
          };
        }
        if (method === "Undo.Redo") {
          if (!undoneDupSnapshot) return undefined;
          groups = [...groups, ...structuredClone(undoneDupSnapshot.groups)];
          nodes = [...nodes, ...structuredClone(undoneDupSnapshot.nodes)];
          undoneDupSnapshot = null;
          return {
            applied: true,
            kind: "paste_nodes",
            state: {
              project_id: project.id,
              can_undo: true,
              depth: 1,
              can_redo: false,
              redo_depth: 0,
            },
          };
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

    // 1. No node selected: unselected group header sits above unselected nodes (max 5 -> 6) without elevated class;
    //    strictly one header/title/color-trigger exists.
    const g1Title = document.querySelector<HTMLElement>('[data-testid="canvas-group-title-g1"]')!;
    const g1Host = g1Title.closest<HTMLElement>(".canvas-group-header-host")!;
    expect(document.querySelectorAll('[data-testid="canvas-group-title-g1"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="canvas-group-color-trigger-g1"]')).toHaveLength(1);
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(g1Host.style.zIndex).toBe("6");

    // 2. Selecting g1 elevates its header above nodes, and Space hand mode disables pointer events.
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(true);
    expect(Number(g1Host.style.zIndex)).toBeGreaterThan(5);
    const g1Header = g1Host.querySelector<HTMLElement>(".canvas-group-header")!;
    await act(async () => {
      canvasStore.getState().setSpacePanActive(true);
      await flushMicrotasks();
    });
    expect(g1Header.style.pointerEvents).toBe("none");
    await act(async () => {
      canvasStore.getState().setSpacePanActive(false);
      await flushMicrotasks();
    });
    expect(g1Header.style.pointerEvents).toBe("all");

    // 3. Complete-group Ctrl+D duplicates with (36, 72), elevates copy header, and demotes original.
    await pressKey(canvasRoot, "d", { ctrlKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-g1-dup"]')),
      "g1-dup rendered",
    );
    expect(duplicateCalls).toEqual([{ nodeIDs: ["n1", "n2"], offsetX: 36, offsetY: 72 }]);
    expect(document.querySelectorAll('[data-testid="canvas-group-title-g1-dup"]')).toHaveLength(1);
    const dupHost = document
      .querySelector<HTMLElement>('[data-testid="canvas-group-color-trigger-g1-dup"]')!
      .closest<HTMLElement>(".canvas-group-header-host")!;
    expect(dupHost.classList.contains("canvas-group-header-elevated")).toBe(true);
    expect(dupHost.style.zIndex).toBe("21");
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(g1Host.style.zIndex).toBe("12");

    // Clicking the duplicated group's color trigger preserves group selection and opens its swatch popover.
    const dupColorTrigger = document.querySelector<HTMLElement>(
      '[data-testid="canvas-group-color-trigger-g1-dup"]',
    )!;
    await act(async () => {
      dupColorTrigger.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 31,
        }),
      );
      await flushMicrotasks();
    });
    expect(canvasStore.getState().selectedGroupID).toBe("g1-dup");
    await click(dupColorTrigger);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-color-popover-g1-dup"]')),
      "dup color popover opened",
    );
    await pressKey(
      document.querySelector<HTMLElement>('[data-testid="canvas-group-color-popover-g1-dup"]')!,
      "Escape",
    );
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-color-popover-g1-dup"]'),
      "dup color popover closed",
    );
    expect(canvasStore.getState().selectedGroupID).toBe("g1-dup");

    // Undo and redo the duplicated group: restored unselected copy header stays above unselected nodes (11 -> 13) and clickable.
    await pressKey(canvasRoot, "z", { ctrlKey: true });
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-g1-dup"]'),
      "g1-dup undone",
    );
    await pressKey(canvasRoot, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-g1-dup"]')),
      "g1-dup redone",
    );
    const redoneDupTitle = document.querySelector<HTMLElement>(
      '[data-testid="canvas-group-title-g1-dup"]',
    )!;
    const redoneDupHost = redoneDupTitle.closest<HTMLElement>(".canvas-group-header-host")!;
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(redoneDupHost.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(redoneDupHost.style.zIndex).toBe("13");
    expect(g1Host.style.zIndex).toBe("12");
    await click(redoneDupTitle);
    await waitFor(
      () => canvasStore.getState().selectedGroupID === "g1-dup",
      "redone g1-dup header clickable after deselection",
    );
    expect(redoneDupHost.classList.contains("canvas-group-header-elevated")).toBe(true);
    expect(redoneDupHost.style.zIndex).toBe("21");

    // Deselecting g1-dup keeps its header above unselected nodes and still clickable.
    await click(g1Title);
    await waitFor(
      () => canvasStore.getState().selectedGroupID === "g1",
      "g1 selected and g1-dup deselected",
    );
    expect(redoneDupHost.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(redoneDupHost.style.zIndex).toBe("13");
    await click(redoneDupTitle);
    await waitFor(
      () => canvasStore.getState().selectedGroupID === "g1-dup",
      "deselected g1-dup title still clickable",
    );

    // 4. Complete-group Ctrl+C / window paste uses (+36, +72).
    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g1");
      await flushMicrotasks();
    });
    await pressKey(document.body, "c", { ctrlKey: true });
    await waitFor(() => copyCalls.length === 1, "group copied");
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [], items: [], types: [], getData: () => "" },
      });
      document.body.dispatchEvent(pasteEvent);
      await flushMicrotasks(4);
    });
    await waitFor(() => pasteCalls.length === 1, "group pasted from body");
    expect(pasteCalls[0]!.placement).toMatchObject({
      mode: "offset",
      offset_x: 36,
      offset_y: 72,
    });

    // 5. Clicking a member node opens config panel; unselected group headers stay above unselected nodes (max 21)
    //    and strictly below the selected node (1 + 1000 = 1001).
    await click(document.querySelector<HTMLElement>('[data-canvas-main-card="n1"]')!);
    await waitFor(() => Boolean(document.querySelector(".node-configuration")), "dock opened");
    const pgHost = document
      .querySelector<HTMLElement>('[data-testid="canvas-group-title-pg-g-1"]')!
      .closest<HTMLElement>(".canvas-group-header-host")!;
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(redoneDupHost.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(pgHost.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(g1Host.style.zIndex).toBe("22");
    expect(redoneDupHost.style.zIndex).toBe("23");
    expect(pgHost.style.zIndex).toBe("24");
    expect(Number(pgHost.style.zIndex)).toBeLessThan(1001);

    // Double-clicking unselected g1 title while n1 is selected elevates g1 header above n1 (+1000).
    await act(async () => {
      g1Title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="canvas-group-title-input-g1"]')),
      "g1 title editor opened",
    );
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(true);
    expect(g1Host.style.zIndex).toBe("1011");
    await pressKey(
      document.querySelector<HTMLInputElement>('[data-testid="canvas-group-title-input-g1"]')!,
      "Escape",
    );
    await waitFor(
      () => !document.querySelector('[data-testid="canvas-group-title-input-g1"]'),
      "g1 title editor closed",
    );
    expect(g1Host.classList.contains("canvas-group-header-elevated")).toBe(false);
    expect(g1Host.style.zIndex).toBe("22");

    // Focus inside configuration dock -> Esc closes dock and hands focus back to .ticket-canvas.
    const dock = document.querySelector<HTMLElement>(".node-configuration")!;
    await act(async () => {
      dock.focus();
      await flushMicrotasks();
    });
    await pressKey(dock, "Escape");
    await waitFor(() => !document.querySelector(".node-configuration"), "dock closed via Esc");
    expect(document.activeElement).toBe(canvasRoot);

    // Reopen dock, drop focus to document.body, press Esc -> focus returns to .ticket-canvas, then Ctrl+C + paste produces ungrouped node at (+36, +36).
    await click(document.querySelector<HTMLElement>('[data-canvas-main-card="n1"]')!);
    await waitFor(() => Boolean(document.querySelector(".node-configuration")), "dock reopened");
    await act(async () => {
      (document.activeElement as HTMLElement | null)?.blur?.();
      await flushMicrotasks();
    });
    await pressKey(document.body, "Escape");
    await waitFor(() => !document.querySelector(".node-configuration"), "dock closed from body");
    expect(document.activeElement).toBe(canvasRoot);

    await pressKey(document.body, "c", { ctrlKey: true });
    await waitFor(() => copyCalls.length === 2, "single member copied");
    expect(copyCalls[1]).toEqual(["n1"]);
    await act(async () => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [], items: [], types: [], getData: () => "" },
      });
      document.body.dispatchEvent(pasteEvent);
      await flushMicrotasks(4);
    });
    await waitFor(() => pasteCalls.length === 2, "single member pasted from body");
    expect(pasteCalls[1]!.placement).toMatchObject({
      mode: "offset",
      offset_x: 36,
      offset_y: 36,
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="free-2"]')),
      "ungrouped free node rendered",
    );
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(
      canvasStore.getState().records.find((entry) => entry.node.id === "free-2")?.group_id ?? "",
    ).toBe("");
    expect(
      canvasStore
        .getState()
        .nodes.filter((entry) => entry.selected)
        .map((entry) => entry.id),
    ).toEqual(["free-2"]);

    // When an unselected node's zIndex pushes candidateZ >= minSelectedNodeZ (30 + 1000 = 1030),
    // unselected group headers fall back to -1 so they never occlude the selected node.
    const highZNode = makeCanvasNode({
      node: makeNode({ id: "high-z", name: "高叠放节点", type: "image" }),
      x: 720,
      y: 120,
      z_index: 1035,
      group_id: "",
    });
    nodes = [...nodes, highZNode];
    await act(async () => {
      canvasStore.getState().applySnapshot(
        {
          project: structuredClone(project),
          nodes: structuredClone(nodes),
          groups: structuredClone(groups),
        },
        101,
      );
      canvasStore.getState().selectOnlyNodes(["free-2"]);
      await flushMicrotasks();
    });
    expect(g1Host.style.zIndex).toBe("-1");
    expect(redoneDupHost.style.zIndex).toBe("-1");
    expect(pgHost.style.zIndex).toBe("-1");
  });
});
