import { describe, expect, test } from "bun:test";
import { act } from "react";
import { Position, getBezierPath } from "@xyflow/react";
import type { CanvasNode } from "@/mygo";
import { canvasStore } from "@/features/canvas/canvasStore";
import { resolveNodeDisplaySize } from "@/features/canvas/nodeGeometry";
import { setLocaleForTest } from "@/lib/i18n";
import {
  beginAggregateDrag,
  beginNodeDrag,
  cardElement,
  chooseVisibility,
  clickCard,
  dispatchMouse,
  dispatchPointer,
  dispatchWindowBlur,
  edgeClasses,
  edgeElement,
  feedbackProject,
  flushResizeObservers,
  handlePoint,
  mockReducedMotion,
  mountFeedbackWorkspace,
  moveAggregateDrag,
  prepareCanvasFeedbackTestEnvironment,
  releaseAggregateDrag,
  releaseNodeDrag,
  renderedEdgeIDs,
  selectMembers,
  selectedNodeIDs,
  switchTool,
} from "./helpers/canvasConnectionFeedback";
import { click, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeNode } from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();

const BLANK_DROP = { x: 760, y: 420 };
const CJK = /[一-鿿]/;

interface WireCreateBackendOptions {
  createError?: () => Error | null;
}

async function mountWireCreateWorkspace(options: WireCreateBackendOptions = {}) {
  let createdSeq = 0;
  let lastCreatedSnapshot: CanvasNode[] | null = null;
  let beforeUndoSnapshot: CanvasNode[] | null = null;
  let lastCreatedID = "";
  let reloadFailOnce: Error | null = null;
  const createdRequests: Array<{
    projectID: string;
    kind: string;
    x: number;
    y: number;
    sourceIDs: string[];
  }> = [];

  const mounted = await mountFeedbackWorkspace({
    handleOverride: async (method, args, state) => {
      switch (method) {
        case "Projects.GetCanvas": {
          if (reloadFailOnce) {
            const error = reloadFailOnce;
            reloadFailOnce = null;
            throw error;
          }
          return undefined;
        }
        case "Projects.CreateCanvasNodeWithReferences": {
          const [projectID, kind, posX, posY, sourceIDs] = args as [
            string,
            string,
            number,
            number,
            string[],
          ];
          createdRequests.push({ projectID, kind, x: posX, y: posY, sourceIDs: [...sourceIDs] });
          const error = options.createError?.();
          if (error) throw error;
          const current = state.getNodes();
          const liveSources = sourceIDs.filter((id) =>
            current.some((entry) => entry.node.id === id),
          );
          if (liveSources.length === 0) {
            throw new Error('kurobako_err:{"code":"source_node_not_found"}');
          }
          createdSeq += 1;
          const newID = `wired-${createdSeq}`;
          lastCreatedID = newID;
          beforeUndoSnapshot = structuredClone(current);
          let defaultHeight = 126;
          if (kind === "audio") defaultHeight = 64;
          else if (kind === "text") defaultHeight = 0;
          const created = makeCanvasNode({
            node: makeNode({
              id: newID,
              name: `${kind}-${createdSeq}`,
              type: kind as CanvasNode["node"]["type"],
              node_references: liveSources.map((sourceID) => ({
                source_node_id: sourceID,
                source_type: "image",
                current_asset_id: "",
              })),
            }),
            x: posX,
            y: posY,
            width: 224,
            height: defaultHeight,
            z_index: 10 + createdSeq,
          });
          const next = [...current, created];
          state.setNodes(next);
          lastCreatedSnapshot = structuredClone(next);
          return {
            value: {
              node: structuredClone(created),
              connected_source_ids: liveSources,
            },
          };
        }
        case "Undo.Undo": {
          if (!beforeUndoSnapshot) return undefined;
          state.setNodes(structuredClone(beforeUndoSnapshot));
          return {
            value: {
              applied: true,
              kind: "create_node",
              target_node_id: lastCreatedID,
              opens_config: false,
              state: {
                project_id: feedbackProject.id,
                can_undo: false,
                depth: 0,
                can_redo: true,
                redo_depth: 1,
              },
            },
          };
        }
        case "Undo.Redo": {
          if (!lastCreatedSnapshot) return undefined;
          state.setNodes(structuredClone(lastCreatedSnapshot));
          return {
            value: {
              applied: true,
              kind: "create_node",
              target_node_id: lastCreatedID,
              opens_config: false,
              state: {
                project_id: feedbackProject.id,
                can_undo: true,
                depth: 1,
                can_redo: false,
                redo_depth: 0,
              },
            },
          };
        }
        default:
          return undefined;
      }
    },
  });

  return {
    ...mounted,
    createdRequests,
    setReloadFailureOnce: (error: Error) => {
      reloadFailOnce = error;
    },
    deleteNodeExternally: async (nodeID: string) => {
      const next = mounted
        .currentNodes()
        .filter((entry) => entry.node.id !== nodeID)
        .map((entry) => ({
          ...entry,
          node: {
            ...entry.node,
            node_references: (entry.node.node_references ?? []).filter(
              (ref) => ref.source_node_id !== nodeID,
            ),
          },
        }));
      mounted.setNodes(next);
      await act(async () => {
        mounted.backend.emit("resourceChanged", {
          resource: "project",
          id: feedbackProject.id,
          kind: "canvas-updated",
          revision: 99,
        });
      });
      await waitFor(
        () => !canvasStore.getState().records.some((record) => record.node.id === nodeID),
        `removed ${nodeID}`,
      );
    },
  };
}

async function openWireCreateMenu(at = BLANK_DROP) {
  await beginNodeDrag("node-a", "source", at);
  await releaseNodeDrag(at);
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="wire-create-menu"]')),
    "wire create menu open",
  );
}

async function waitForCreatedNodeEdge(nodeID: string, edgeID: string): Promise<void> {
  await waitFor(
    () => Boolean(document.querySelector(`.react-flow__node[data-id="${nodeID}"]`)),
    `mounted node ${nodeID}`,
  );
  await flushResizeObservers();
  await waitFor(() => Boolean(edgeElement(edgeID)), `revealed edge ${edgeID}`);
}

async function openAggregateWireCreateMenu(view: Awaited<ReturnType<typeof mountWireCreateWorkspace>>["view"], at = BLANK_DROP) {
  const port = view.byTestID("canvas-aggregate-port");
  const rect = port.getBoundingClientRect();
  const start = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const pointerID = await beginAggregateDrag(view, start);
  await moveAggregateDrag(pointerID, at);
  await releaseAggregateDrag(pointerID, at);
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="wire-create-menu"]')),
    "aggregate wire create menu open",
  );
}

describe("single-node wire create menu and feedback", () => {
  test("ignores <= 5px taps and reverse drags, opens menu on > 5px blank drop, aligns left port, keeps camera static, and echoes in hidden mode", async () => {
    const clock = installFakeClock(150);
    const { view, createdRequests, backend } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");

    const sourceOrigin = handlePoint("node-a", "source");
    await beginNodeDrag("node-a", "source", { x: sourceOrigin.x + 3, y: sourceOrigin.y + 4 });
    await releaseNodeDrag({ x: sourceOrigin.x + 3, y: sourceOrigin.y + 4 });
    expect(view.queryTestID("wire-create-menu")).toBeNull();

    await beginNodeDrag("node-a", "target", { x: 20, y: 120 });
    await releaseNodeDrag({ x: 20, y: 120 });
    expect(view.queryTestID("wire-create-menu")).toBeNull();

    await clickCard("node-a");
    await waitFor(
      () => Boolean(view.queryTestID("node-configuration-dock")),
      "config open on source",
    );

    await openWireCreateMenu(BLANK_DROP);
    const menu = view.byTestID("wire-create-menu");
    expect(menu.textContent).toContain("创建并连接");
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((el) => el.dataset.testid)).toEqual([
      "wire-create-text",
      "wire-create-image",
      "wire-create-video",
      "wire-create-audio",
    ]);
    for (const item of items) {
      expect(item.hasAttribute("data-disabled")).toBe(false);
    }
    expect(view.byTestID("wire-create-preview").dataset.mode).toBe("single");
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");

    await click(view.byTestID("wire-create-audio"));
    await waitFor(() => createdRequests.length === 1, "create request sent");
    expect(createdRequests[0]).toEqual({
      projectID: feedbackProject.id,
      kind: "audio",
      // mountFeedbackWorkspace 将 .react-flow 左上角放在 (-100, -100)、zoom = 1
      x: BLANK_DROP.x + 100,
      y: BLANK_DROP.y + 100 - resolveNodeDisplaySize({ kind: "audio" }).height / 2,
      sourceIDs: ["node-a"],
    });
    expect(view.queryTestID("wire-create-menu")).toBeNull();
    expect(view.queryTestID("wire-create-preview")).toBeNull();

    await waitForCreatedNodeEdge("wired-1", "node-a->wired-1");
    expect(selectedNodeIDs()).toEqual(["wired-1"]);
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    await waitFor(
      () => document.activeElement === cardElement("wired-1"),
      "focus handed to created node card",
    );
    expect(edgeElement("node-a->node-b")).toBeNull();
    expect(edgeClasses("node-a->wired-1")).toContain("is-connection-feedback");
    expect(edgeClasses("node-a->wired-1")).toContain("is-recently-created");

    await clock.advance(1200);
    expect(edgeClasses("node-a->wired-1")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);

    expect(backend.calls.some((call) => call.method === "Projects.UpdateViewport")).toBe(false);
    await view.unmount();
  });

  test("reduced motion keeps echo for full 1200ms then removes immediately without fading; focused mode shows interactive edge directly", async () => {
    const reduced = mockReducedMotion(true);
    const clock = installFakeClock(150);
    const { view } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await openWireCreateMenu(BLANK_DROP);
    await click(view.byTestID("wire-create-image"));
    await waitForCreatedNodeEdge("wired-1", "node-a->wired-1");
    await clock.advance(1199);
    expect(edgeClasses("node-a->wired-1")).toContain("is-recently-created");
    expect(edgeClasses("node-a->wired-1")).not.toContain("is-recently-created-fading");
    await clock.advance(1);
    expect(renderedEdgeIDs()).toEqual([]);

    await reduced.setMatches(false);
    await chooseVisibility(view, "focused");
    await openWireCreateMenu({ x: 820, y: 460 });
    await click(view.byTestID("wire-create-text"));
    await waitForCreatedNodeEdge("wired-2", "node-a->wired-2");
    expect(edgeClasses("node-a->wired-2")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-a->wired-2")).not.toContain("is-recently-created");
    await view.unmount();
  });

  test("supports keyboard navigation, Space activation inside menu, pre-release Space cancel, and Escape focus return", async () => {
    const { view, createdRequests } = await mountWireCreateWorkspace();
    await clickCard("node-a");

    await beginNodeDrag("node-a", "source", BLANK_DROP);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
      );
    });
    await releaseNodeDrag(BLANK_DROP);
    expect(view.queryTestID("wire-create-menu")).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }),
      );
    });
    await switchTool(view, "select");

    await openWireCreateMenu(BLANK_DROP);
    await waitFor(
      () => document.activeElement === view.byTestID("wire-create-text"),
      "initial focus on first menu item",
    );
    await pressKey(view.byTestID("wire-create-text"), "Escape");
    await waitFor(() => !view.queryTestID("wire-create-menu"), "menu dismissed by Escape");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-a"]);
    expect(createdRequests.length).toBe(0);
    await waitFor(
      () => document.activeElement === cardElement("node-a"),
      "focus returned to source card",
    );

    await openWireCreateMenu(BLANK_DROP);
    await waitFor(
      () => document.activeElement === view.byTestID("wire-create-text"),
      "refocus first menu item",
    );
    await pressKey(view.byTestID("wire-create-text"), "ArrowDown");
    await waitFor(
      () => document.activeElement === view.byTestID("wire-create-image"),
      "arrow down moved focus",
    );
    await pressKey(view.byTestID("wire-create-image"), " ");
    await waitFor(() => createdRequests.length === 1, "Space activated menu item");
    expect(createdRequests[0]?.kind).toBe("image");
    expect(document.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasTool).toBe(
      "select",
    );
    await view.unmount();
  });

  test("outside click preserves selection and cancel triggers clear preview and activeDrag with zero writes", async () => {
    const { view, createdRequests, deleteNodeExternally } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await clickCard("node-a");

    await openWireCreateMenu(BLANK_DROP);
    const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
    await dispatchPointer(pane, "pointerdown", { button: 0, clientX: 50, clientY: 50 });
    await dispatchMouse(pane, "mousedown", { x: 50, y: 50 });
    await dispatchMouse(pane, "click", { x: 50, y: 50 });
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on outside press");
    expect(selectedNodeIDs()).toEqual(["node-a"]);
    expect(view.queryTestID("wire-create-preview")).toBeNull();

    await openWireCreateMenu(BLANK_DROP);
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    await dispatchWindowBlur();
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on blur");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(edgeElement("node-a->node-b")).toBeNull();

    // 视口实际移动（缩放按钮）关闭菜单并结束拖线反馈
    await openWireCreateMenu(BLANK_DROP);
    await click(view.byTestID("zoom-in"));
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on viewport move");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(edgeElement("node-a->node-b")).toBeNull();

    // 打开阻断弹层（资源库）关闭菜单并结束拖线反馈
    await openWireCreateMenu(BLANK_DROP);
    await click(view.byTestID("toolbar-library"));
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on blocking overlay");
    await waitFor(() => Boolean(view.queryTestID("library-modal")), "library open");
    await pressKey(view.byTestID("library-modal"), "Escape");
    await waitFor(() => !view.queryTestID("library-modal"), "library closed");

    await openWireCreateMenu(BLANK_DROP);
    await switchTool(view, "hand");
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on hand mode");
    await switchTool(view, "select");

    await openWireCreateMenu(BLANK_DROP);
    await deleteNodeExternally("node-a");
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed when all sources deleted");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(createdRequests.length).toBe(0);
    await view.unmount();
  });

  test("write failure, reload failure, undo/redo, and bilingual title work end-to-end", async () => {
    let failCreate = true;
    const { view, setReloadFailureOnce } = await mountWireCreateWorkspace({
      createError: () =>
        failCreate ? new Error('kurobako_err:{"code":"source_node_not_found"}') : null,
    });
    await clickCard("node-a");
    await openWireCreateMenu(BLANK_DROP);
    await click(view.byTestID("wire-create-video"));
    await waitFor(() => Boolean(view.queryTestID("canvas-error")), "write failure error bar");
    expect(view.byTestID("canvas-error").textContent).toContain("来源节点不存在");
    expect(selectedNodeIDs()).toEqual(["node-a"]);

    failCreate = false;
    setReloadFailureOnce(new Error("reload boom"));
    await openWireCreateMenu(BLANK_DROP);
    await click(view.byTestID("wire-create-video"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "reload failed notice");
    expect(view.byTestID("canvas-notice").textContent).toContain("节点已创建，但画布刷新失败");

    await openWireCreateMenu({ x: 800, y: 460 });
    await click(view.byTestID("wire-create-image"));
    await waitFor(
      () => canvasStore.getState().records.some((record) => record.node.id === "wired-2"),
      "created wired-2",
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => !canvasStore.getState().records.some((record) => record.node.id === "wired-2"),
      "undo removed wired-2",
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await waitFor(
      () => canvasStore.getState().records.some((record) => record.node.id === "wired-2"),
      "redo restored wired-2",
    );

    await act(async () => {
      setLocaleForTest("en");
    });
    await openWireCreateMenu(BLANK_DROP);
    const enMenu = view.byTestID("wire-create-menu");
    expect(enMenu.textContent).toContain("Create & Connect");
    expect(enMenu.textContent).not.toMatch(CJK);
    await view.unmount();
  });
});

describe("aggregate output port wire create menu and feedback", () => {
  test("ignores <= 5px taps, preserves spatial row-clustering order, aligns left port, keeps camera static, and echoes all edges in hidden mode", async () => {
    const clock = installFakeClock(150);
    const { view, createdRequests, backend } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");

    // 刻意按非空间序选择：期望提交仍按行聚类从上到下、从左到右排列为 node-a, node-b, node-c
    await selectMembers("node-c", "node-b", "node-a");
    const portRect = view.byTestID("canvas-aggregate-port").getBoundingClientRect();
    const start = { x: portRect.left + portRect.width / 2, y: portRect.top + portRect.height / 2 };
    const tapID = await beginAggregateDrag(view, start);
    await moveAggregateDrag(tapID, { x: start.x + 3, y: start.y + 4 });
    await releaseAggregateDrag(tapID, { x: start.x + 3, y: start.y + 4 });
    expect(view.queryTestID("wire-create-menu")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b", "node-c"]);
    expect(createdRequests.length).toBe(0);

    await openAggregateWireCreateMenu(view, BLANK_DROP);
    const preview = view.byTestID("wire-create-preview");
    expect(preview.dataset.mode).toBe("aggregate");
    const pill = view.byTestID("wire-create-preview-pill");
    expect(pill.textContent?.trim()).toBe("3");
    expect(pill.dataset.frozen).toBe("true");
    const port = view.byTestID("canvas-aggregate-port");
    const rootRect = document.querySelector<HTMLElement>(".react-flow")!.getBoundingClientRect();
    const expectedDrop = { x: BLANK_DROP.x - rootRect.left, y: BLANK_DROP.y - rootRect.top };
    const [, expectedLabelX, expectedLabelY] = getBezierPath({
      sourceX: Number.parseFloat(port.style.left),
      sourceY: Number.parseFloat(port.style.top),
      sourcePosition: Position.Right,
      targetX: expectedDrop.x,
      targetY: expectedDrop.y,
      targetPosition: Position.Left,
    });
    expect(Number.parseFloat(pill.style.left)).toBeCloseTo(expectedLabelX, 3);
    expect(Number.parseFloat(pill.style.top)).toBeCloseTo(expectedLabelY, 3);
    expect(Number.parseFloat(pill.style.left)).not.toBeCloseTo(expectedDrop.x, 0);
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(edgeClasses("node-c->node-d")).toContain("is-connection-feedback");

    await click(view.byTestID("wire-create-audio"));
    await waitFor(() => createdRequests.length === 1, "aggregate create request sent");
    expect(createdRequests[0]).toEqual({
      projectID: feedbackProject.id,
      kind: "audio",
      x: BLANK_DROP.x + 100,
      y: BLANK_DROP.y + 100 - resolveNodeDisplaySize({ kind: "audio" }).height / 2,
      sourceIDs: ["node-a", "node-b", "node-c"],
    });
    expect(view.queryTestID("wire-create-menu")).toBeNull();
    expect(view.queryTestID("wire-create-preview")).toBeNull();

    await waitForCreatedNodeEdge("wired-1", "node-a->wired-1");
    await waitForCreatedNodeEdge("wired-1", "node-b->wired-1");
    await waitForCreatedNodeEdge("wired-1", "node-c->wired-1");
    expect(selectedNodeIDs()).toEqual(["wired-1"]);
    expect(view.queryTestID("canvas-aggregate-port")).toBeNull();
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    await waitFor(
      () => document.activeElement === cardElement("wired-1"),
      "focus handed to created node card",
    );
    for (const edgeID of ["node-a->wired-1", "node-b->wired-1", "node-c->wired-1"]) {
      expect(edgeClasses(edgeID)).toContain("is-connection-feedback");
      expect(edgeClasses(edgeID)).toContain("is-recently-created");
    }
    expect(edgeElement("node-c->node-d")).toBeNull();

    await clock.advance(1200);
    for (const edgeID of ["node-a->wired-1", "node-b->wired-1", "node-c->wired-1"]) {
      expect(edgeClasses(edgeID)).toContain("is-recently-created-fading");
    }
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
    expect(backend.calls.some((call) => call.method === "Projects.UpdateViewport")).toBe(false);
    await view.unmount();
  });

  test("Escape returns focus to canvas container and outside click preserves multi-selection with zero writes", async () => {
    const { view, createdRequests } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await selectMembers("node-a", "node-c");

    await openAggregateWireCreateMenu(view, BLANK_DROP);
    await waitFor(
      () => document.activeElement === view.byTestID("wire-create-text"),
      "initial focus on first menu item",
    );
    await pressKey(view.byTestID("wire-create-text"), "Escape");
    await waitFor(() => !view.queryTestID("wire-create-menu"), "menu closed on Escape");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(renderedEdgeIDs()).toEqual([]);
    expect(selectedNodeIDs()).toEqual(["node-a", "node-c"]);
    await waitFor(
      () => document.activeElement === document.querySelector(".ticket-canvas"),
      "focus returned to canvas container",
    );

    await openAggregateWireCreateMenu(view, BLANK_DROP);
    const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
    await dispatchPointer(pane, "pointerdown", { button: 0, clientX: 50, clientY: 50 });
    await dispatchMouse(pane, "mousedown", { x: 50, y: 50 });
    await dispatchMouse(pane, "click", { x: 50, y: 50 });
    await waitFor(() => !view.queryTestID("wire-create-menu"), "closed on outside press");
    expect(view.queryTestID("wire-create-preview")).toBeNull();
    expect(renderedEdgeIDs()).toEqual([]);
    expect(selectedNodeIDs()).toEqual(["node-a", "node-c"]);
    expect(createdRequests.length).toBe(0);
    await view.unmount();
  });

  test("shrinking a dual-source aggregate to one live source unmounts the frame while keeping menu, preview pill, activeDrag, and submits the survivor", async () => {
    const { view, createdRequests, deleteNodeExternally } = await mountWireCreateWorkspace();
    await chooseVisibility(view, "hidden");
    await selectMembers("node-a", "node-c");

    await openAggregateWireCreateMenu(view, BLANK_DROP);
    expect(view.byTestID("wire-create-preview-pill").textContent?.trim()).toBe("2");
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(edgeClasses("node-c->node-d")).toContain("is-connection-feedback");

    await deleteNodeExternally("node-c");
    await waitFor(
      () => view.queryTestID("canvas-aggregate-port") === null,
      "aggregate port unmounted after shrinking to single selection",
    );
    expect(view.queryTestID("canvas-multi-selection")).toBeNull();
    expect(view.queryTestID("wire-create-menu")).not.toBeNull();
    expect(view.byTestID("wire-create-preview-pill").textContent?.trim()).toBe("1");
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");

    await click(view.byTestID("wire-create-image"));
    await waitFor(() => createdRequests.length === 1, "survivor create request sent");
    expect(createdRequests[0]?.sourceIDs).toEqual(["node-a"]);
    await waitForCreatedNodeEdge("wired-1", "node-a->wired-1");
    expect(edgeClasses("node-a->wired-1")).toContain("is-recently-created");
    expect(selectedNodeIDs()).toEqual(["wired-1"]);
    await view.unmount();
  });

  test("write failure keeps multi-selection with error bar, and undo/redo steps created node and all incoming edges atomically", async () => {
    let failCreate = true;
    const { view, createdRequests } = await mountWireCreateWorkspace({
      createError: () =>
        failCreate ? new Error('kurobako_err:{"code":"source_node_not_found"}') : null,
    });
    await selectMembers("node-a", "node-b", "node-c");

    await openAggregateWireCreateMenu(view, BLANK_DROP);
    await click(view.byTestID("wire-create-video"));
    await waitFor(() => Boolean(view.queryTestID("canvas-error")), "aggregate write failure");
    expect(view.byTestID("canvas-error").textContent).toContain("来源节点不存在");
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b", "node-c"]);
    expect(view.queryTestID("canvas-aggregate-port")).not.toBeNull();

    failCreate = false;
    await openAggregateWireCreateMenu(view, BLANK_DROP);
    await click(view.byTestID("wire-create-video"));
    await waitFor(() => createdRequests.length === 2, "second aggregate request sent");
    await waitForCreatedNodeEdge("wired-1", "node-a->wired-1");
    await waitFor(
      () =>
        ["node-a->wired-1", "node-b->wired-1", "node-c->wired-1"].every((id) =>
          canvasStore.getState().edges.some((edge) => edge.id === id),
        ),
      "all three aggregate edges stored",
    );

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () =>
        !canvasStore.getState().records.some((record) => record.node.id === "wired-1") &&
        !canvasStore.getState().edges.some((edge) => edge.target === "wired-1"),
      "undo removed created node and all incoming edges",
    );

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await waitFor(
      () =>
        canvasStore.getState().records.some((record) => record.node.id === "wired-1") &&
        ["node-a->wired-1", "node-b->wired-1", "node-c->wired-1"].every((id) =>
          canvasStore.getState().edges.some((edge) => edge.id === id),
        ),
      "redo restored created node and all incoming edges",
    );
    await view.unmount();
  });
});
