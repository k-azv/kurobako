import { act } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CanvasNode, NodeLayoutUpdate, Project } from "@/mygo";
import { canvasStore } from "@/features/canvas/canvasStore";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function makePointerEvent(type: string, init: PointerEventInit = {}): Event {
  if (typeof PointerEvent === "function") {
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 41,
      ...init,
    });
  }
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 41 });
  return event;
}

async function dispatchPointer(target: EventTarget, type: string, init: PointerEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(makePointerEvent(type, init));
  });
}

function stubRect(element: Element, rect: { left: number; top: number; width: number; height: number }) {
  element.getBoundingClientRect = () =>
    ({
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => ({}),
    }) as DOMRect;
}

function makeResizeEntry(target: Element): ResizeObserverEntry {
  const rect = target.getBoundingClientRect();
  return {
    target,
    contentRect: rect,
    borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
    contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
    devicePixelContentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
  } as ResizeObserverEntry;
}

async function flushResizeObservers(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    await act(async () => {
      for (const observer of Array.from(resizeObservers)) {
        const targets = Array.from(observer.targets);
        if (targets.length === 0) continue;
        observer.callback(
          targets.map(makeResizeEntry),
          { targets } as unknown as ResizeObserver,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  resizeObservers.length = 0;
  globalThis.ResizeObserver = class MockResizeObserver {
    readonly callback: ResizeObserverCallback;
    readonly targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      resizeObservers.push({ callback, targets: this.targets });
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
    }
  } as unknown as typeof ResizeObserver;
  // 故意固定返回旧的 224x126 测量值，证明几何消费方读的是 nodeGeometry 真值而非滞后 DOM 测量
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("react-flow__node")) return 224;
      if (this.classList.contains("react-flow__handle")) return 9;
      return typeof originalOffsetWidth?.get === "function"
        ? originalOffsetWidth.get.call(this)
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("react-flow__node")) return 126;
      if (this.classList.contains("react-flow__handle")) return 9;
      return typeof originalOffsetHeight?.get === "function"
        ? originalOffsetHeight.get.call(this)
        : 0;
    },
  });
});

afterEach(() => {
  globalThis.ResizeObserver = originalResizeObserver;
  if (originalOffsetWidth) {
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
  }
  if (originalOffsetHeight) {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
  }
  if (originalElementFromPoint) {
    Object.defineProperty(document, "elementFromPoint", originalElementFromPoint);
  }
  if (originalElementsFromPoint) {
    Object.defineProperty(document, "elementsFromPoint", originalElementsFromPoint);
  }
});

describe("canvas geometry consumers and resize interaction synergy", () => {
  test("MultiSelectionFrame, AggregateWire, and search reading order consume authoritative display sizes over stale 224x126 measurements", async () => {
    const project: Project = makeProject({ id: "geom-consumers", name: "几何消费方" });
    const addRefsCalls: Array<{ sourceIDs: string[]; targetID: string }> = [];
    // node-tall 位于 y=80 但放大至 600x300（中心 y=230），node-short 位于 y=120 且 224x126（中心 y=183）
    // 若误用滞后 224x126 测量，node-tall 中心(143)会排在 node-short(183)之前；使用真实尺寸后应相反
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "node-tall",
          name: "镜头大图",
          type: "image",
          media: makeMediaPreview({ width: 800, height: 400 }),
        }),
        x: 100,
        y: 80,
        width: 600,
        height: 126,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-short",
          name: "镜头小图",
          type: "image",
          media: makeMediaPreview({ width: 1600, height: 900 }),
        }),
        x: 800,
        y: 120,
        width: 224,
        height: 126,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({ id: "target", name: "汇总节点", type: "image" }),
        x: 1200,
        y: 200,
        width: 224,
        height: 126,
        z_index: 3,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Nodes.AddNodeReferences") {
          addRefsCalls.push({
            sourceIDs: args[0] as string[],
            targetID: String(args[1]),
          });
          return undefined;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="target"]')), "nodes mounted");

    // 1) MultiSelectionFrame 使用真实尺寸：left=100-20=80, top=80-32=48, right=1024+20=1044, bottom=380+20=400
    await act(async () => {
      canvasStore.getState().applyFlowNodeChanges(
        canvasStore.getState().nodes.map((node) => ({
          id: node.id,
          type: "select" as const,
          selected: node.id === "node-tall" || node.id === "node-short",
        })),
      );
    });
    await waitFor(() => Boolean(view.queryTestID("canvas-multi-selection-hit")), "frame visible");
    const hit = view.byTestID("canvas-multi-selection-hit");
    expect(Number.parseFloat(hit.style.left)).toBeCloseTo(80, 3);
    expect(Number.parseFloat(hit.style.top)).toBeCloseTo(48, 3);
    expect(Number.parseFloat(hit.style.width)).toBeCloseTo(964, 3);
    expect(Number.parseFloat(hit.style.height)).toBeCloseTo(352, 3);

    // 2) AggregateWire 按真实中心 y 排序（node-short 183 < node-tall 230）
    const flowRoot = view.container.querySelector<HTMLElement>(".react-flow")!;
    const targetCard = view.container.querySelector<HTMLElement>('[data-canvas-main-card="target"]')!;
    const targetHandle = view.container.querySelector<HTMLElement>(
      '[data-id="target"] .react-flow__handle.target',
    )!;
    stubRect(flowRoot, { left: 0, top: 0, width: 1600, height: 1000 });
    stubRect(targetCard, { left: 1200, top: 200, width: 224, height: 126 });
    stubRect(targetHandle, { left: 1196, top: 258, width: 9, height: 9 });
    const stack = [targetCard, flowRoot];
    document.elementFromPoint = () => targetCard;
    document.elementsFromPoint = () => stack;

    const port = view.byTestID("canvas-aggregate-port");
    await dispatchPointer(port, "pointerdown", { pointerId: 51, clientX: 1060, clientY: 224 });
    await dispatchPointer(window, "pointermove", { pointerId: 51, clientX: 1260, clientY: 240 });
    await dispatchPointer(window, "pointerup", { pointerId: 51, clientX: 1260, clientY: 240 });
    await waitFor(() => addRefsCalls.length === 1, "aggregate commit");
    expect(addRefsCalls[0]).toEqual({
      sourceIDs: ["node-short", "node-tall"],
      targetID: "target",
    });

    // 3) 画布节点搜索按真实二维阅读顺序将 node-short 排在第一命中项
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvas.focus();
    });
    await pressKey(window, "f", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-input")), "search open");
    await setInput(view.byTestID<HTMLInputElement>("canvas-search-input"), "镜头");
    await waitFor(
      () =>
        document
          .querySelector('.react-flow__node[data-id="node-short"] [data-search-match="current"]') !==
        null,
      "node-short ranked first by real centerY",
    );
  });

  test("resize drag suppresses pointer-hover edges in focused mode and restores real hover on cancel or commit", async () => {
    const project: Project = makeProject({ id: "resize-hover-suppress", name: "缩放抑制悬停" });
    const updates: NodeLayoutUpdate[] = [];
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "node-a",
          name: "甲",
          type: "image",
          media: makeMediaPreview({ width: 800, height: 400 }),
        }),
        x: 60,
        y: 80,
        width: 224,
        height: 112,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-b",
          name: "乙",
          type: "image",
          node_references: [{ source_node_id: "node-a", source_type: "image", current_asset_id: "" }],
        }),
        x: 360,
        y: 80,
        width: 224,
        height: 126,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({ id: "node-c", name: "丙", type: "image" }),
        x: 60,
        y: 340,
        width: 224,
        height: 126,
        z_index: 3,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "node-d",
          name: "丁",
          type: "image",
          node_references: [{ source_node_id: "node-c", source_type: "image", current_asset_id: "" }],
        }),
        x: 360,
        y: 340,
        width: 224,
        height: 126,
        z_index: 4,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="node-d"]')), "nodes mounted");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await flushResizeObservers();
      if (document.querySelectorAll(".react-flow__edge").length > 0) break;
    }
    await waitFor(() => canvasStore.getState().edges.length === 2, "edges reconciled");

    const renderedEdgeIDs = () =>
      Array.from(document.querySelectorAll<HTMLElement>(".react-flow__edge"))
        .map((element) => element.dataset.id ?? "")
        .sort();

    // 切换至「仅当前节点」连线模式
    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await waitFor(() => Boolean(view.queryTestID("canvas-connection-visibility-focused")), "menu open");
    await click(view.byTestID("canvas-connection-visibility-focused"));
    await waitFor(() => renderedEdgeIDs().length === 0, "focused mode hides all edges");

    // 单选 node-a，并悬停 node-c：同时可见 node-a->node-b（选中）与 node-c->node-d（悬停）
    await act(async () => {
      canvasStore.getState().selectOnlyNode("node-a");
    });
    const nodeC = document.querySelector<HTMLElement>('.react-flow__node[data-id="node-c"]')!;
    await act(async () => {
      nodeC.dispatchEvent(
        new MouseEvent("mouseover", {
          bubbles: true,
          cancelable: true,
          relatedTarget: document.body,
        }),
      );
      nodeC.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
    });
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-c->node-d",
      "selected and hovered edges visible",
    );

    // 拖拽 node-a 缩放手柄：悬停来源 node-c->node-d 被抑制，取消后立即恢复
    await waitFor(() => Boolean(view.queryTestID("resize-handle-node-a-se")), "se handle");
    const se = view.byTestID("resize-handle-node-a-se");
    await dispatchPointer(se, "pointerdown", { clientX: 284, clientY: 192, pointerId: 61 });
    await dispatchPointer(se, "pointermove", { clientX: 384, clientY: 192, pointerId: 61 });
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "hover suppressed during resize");

    await pressKey(window, "Escape");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-c->node-d",
      "hover restored after resize cancel",
    );
    expect(updates).toHaveLength(0);

    // 再次拖拽并提交：拖拽期抑制，松手后恢复
    await dispatchPointer(se, "pointerdown", { clientX: 284, clientY: 192, pointerId: 62 });
    await dispatchPointer(se, "pointermove", { clientX: 364, clientY: 192, pointerId: 62 });
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "hover suppressed again");
    await dispatchPointer(se, "pointerup", { clientX: 364, clientY: 192, pointerId: 62 });
    await waitFor(() => updates.length === 1, "resize committed");
    await flushMicrotasks();
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-c->node-d",
      "hover restored after resize commit",
    );
  });

  test("creating a node in a narrow 600x600 viewport places it outside an enlarged 900x900 node", async () => {
    const prevWidth = window.innerWidth;
    const prevHeight = window.innerHeight;
    Object.assign(window, { innerWidth: 600, innerHeight: 600 });
    try {
      const project: Project = makeProject({ id: "narrow-create", name: "窄窗放大避让" });
      const createdPositions: Array<{ x: number; y: number }> = [];
      const hugeNode = makeCanvasNode({
        node: makeNode({
          id: "huge-img",
          name: "放大图",
          type: "image",
          media: makeMediaPreview({ width: 900, height: 900 }),
        }),
        x: -150,
        y: -150,
        width: 900,
        height: 900,
        z_index: 1,
      });
      const backend = createWorkspaceBackend({
        project,
        nodes: [hugeNode],
        handle: async (method, args) => {
          if (method === "Projects.CreateCanvasNode") {
            const posX = args[2] as number;
            const posY = args[3] as number;
            createdPositions.push({ x: posX, y: posY });
            return makeCanvasNode({
              node: makeNode({ id: "created-1", name: "新图", type: "image" }),
              x: posX,
              y: posY,
              width: 224,
              height: 126,
              z_index: 2,
            });
          }
          return undefined;
        },
      });
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(document.querySelector('[data-id="huge-img"]')), "huge node mounted");
      const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
      stubRect(canvas, { left: 0, top: 0, width: 600, height: 600 });
      const flow = view.container.querySelector<HTMLElement>(".react-flow")!;
      stubRect(flow, { left: 0, top: 0, width: 600, height: 600 });

      await click(view.byTestID("toolbar-add"));
      await waitFor(() => Boolean(view.queryTestID("add-image")), "add menu open");
      await click(view.byTestID("add-image"));
      await waitFor(() => createdPositions.length === 1, "node created");

      const pos = createdPositions[0]!;
      const overlapsHuge =
        pos.x < hugeNode.x + hugeNode.width &&
        pos.x + 224 > hugeNode.x &&
        pos.y < hugeNode.y + hugeNode.height &&
        pos.y + 126 > hugeNode.y;
      expect(overlapsHuge).toBe(false);
    } finally {
      Object.assign(window, { innerWidth: prevWidth, innerHeight: prevHeight });
    }
  });
});
