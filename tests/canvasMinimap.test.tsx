import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveAggregateDrop, resolveConnectionDrop } from "@/features/canvas/CanvasConnection";
import { canvasStore } from "@/features/canvas/canvasStore";
import { isValidVersionDropPoint } from "@/features/canvas/useVersionDragBranch";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { Workspace } from "@/features/workspace/Workspace";
import {
  blocksCanvasSpaceShortcut,
  blocksCanvasToolShortcut,
  isPlaybackSuspendedFocusTarget,
} from "@/lib/uiTargets";
import type { CanvasNode, Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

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
  await act(async () => {
    for (const observer of Array.from(resizeObservers)) {
      const targets = Array.from(observer.targets);
      if (targets.length === 0) continue;
      observer.callback(targets.map(makeResizeEntry), { targets } as unknown as ResizeObserver);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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
      if (this.classList.contains("react-flow__node-audio")) return 64;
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
  if (originalElementsFromPoint) {
    Object.defineProperty(document, "elementsFromPoint", originalElementsFromPoint);
  } else {
    delete (document as unknown as Record<string, unknown>).elementsFromPoint;
  }
  if (originalElementFromPoint) {
    Object.defineProperty(document, "elementFromPoint", originalElementFromPoint);
  } else {
    delete (document as unknown as Record<string, unknown>).elementFromPoint;
  }
});

describe("canvas minimap integration", () => {
  test("opens by default, toggles via pointer and keyboard, and resets to open when switching projects", async () => {
    const projectA: Project = makeProject({ id: "minimap-a", name: "项目甲" });
    const projectB: Project = makeProject({ id: "minimap-b", name: "项目乙" });
    const nodesA: CanvasNode[] = [
      makeCanvasNode({ node: makeNode({ id: "a1", name: "镜头一", type: "image" }), x: 40, y: 60 }),
    ];
    const nodesB: CanvasNode[] = [
      makeCanvasNode({ node: makeNode({ id: "b1", name: "镜头二", type: "text" }), x: 100, y: 80 }),
    ];
    const backend = createWorkspaceBackend({
      project: projectA,
      nodes: nodesA,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return String(args[0]) === projectB.id
            ? { project: structuredClone(projectB), nodes: structuredClone(nodesB) }
            : { project: structuredClone(projectA), nodes: structuredClone(nodesA) };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project: projectA });
    await waitFor(() => Boolean(document.querySelector(".react-flow__node")), "canvas ready");
    await flushResizeObservers();

    const toggle = view.byTestID<HTMLButtonElement>("canvas-minimap-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("显示或隐藏小地图");
    const minimap = view.byTestID("canvas-minimap");
    expect(minimap.getAttribute("role")).toBe("region");
    expect(minimap.getAttribute("aria-label")).toBe("画布小地图");

    // 鼠标点击收起
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(view.queryTestID("canvas-minimap")).toBeNull();

    // 键盘 Enter 与 Space 切换（验证快捷键处理器未拦截按钮默认激活）
    await act(async () => {
      toggle.focus();
    });
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      toggle.dispatchEvent(enterEvent);
    });
    expect(enterEvent.defaultPrevented).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(view.queryTestID("canvas-minimap")).not.toBeNull();

    const spaceEvent = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      toggle.dispatchEvent(spaceEvent);
    });
    expect(spaceEvent.defaultPrevented).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(view.queryTestID("canvas-minimap")).toBeNull();

    // 切换项目自动回到默认开启态
    await view.rerender(
      createElement(
        SettingsModalProvider,
        null,
        createElement(Workspace, { project: projectB, onBack: () => {} }),
      ),
    );
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap")), "reset open on project switch");
    await flushMicrotasks(2);
    expect(view.byTestID("canvas-minimap-toggle").getAttribute("aria-pressed")).toBe("true");
  });

  test("mirrors live drag/resize geometry, stacking order on select/deselect/promote, search highlight states, and empty canvas stability", async () => {
    const project: Project = makeProject({ id: "minimap-live", name: "实时同步" });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({
          id: "n-img",
          name: "雨夜-主角",
          type: "image",
          media: makeMediaPreview({ width: 1600, height: 800 }),
        }),
        x: 60,
        y: 80,
        width: 400,
        height: 126,
        z_index: 5,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "n-vid",
          name: "雨夜-远景",
          type: "video",
          media: makeMediaPreview({ width: 900, height: 1600 }),
        }),
        x: 80,
        y: 100,
        width: 180,
        height: 126,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({ id: "n-aud", name: "对白音频", type: "audio" }),
        x: 560,
        y: 80,
        width: 240,
        height: 64,
        z_index: 3,
      }),
      makeCanvasNode({
        node: makeNode({ id: "n-txt", name: "场记文本", type: "text" }),
        x: 560,
        y: 220,
        width: 280,
        height: 300,
        z_index: 4,
      }),
    ];
    const backend = createWorkspaceBackend({ project, nodes });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap svg");
    await flushResizeObservers();

    const minimapRects = () =>
      Array.from(
        view.byTestID("canvas-minimap-svg").querySelectorAll<SVGRectElement>("[data-minimap-node-id]"),
      );
    const rectByID = (id: string) =>
      view
        .byTestID("canvas-minimap-svg")
        .querySelector<SVGRectElement>(`[data-minimap-node-id="${id}"]`)!;

    // 真实宽高比校验（尽管 offsetWidth/offsetHeight 恒返回 224×126）
    const imgRect = rectByID("n-img");
    expect(Number(imgRect.getAttribute("width")) / Number(imgRect.getAttribute("height"))).toBeCloseTo(2, 2);
    const vidRect = rectByID("n-vid");
    expect(Number(vidRect.getAttribute("width")) / Number(vidRect.getAttribute("height"))).toBeCloseTo(9 / 16, 2);
    const audRect = rectByID("n-aud");
    expect(Number(audRect.getAttribute("width")) / Number(audRect.getAttribute("height"))).toBeCloseTo(240 / 64, 2);
    const txtRect = rectByID("n-txt");
    expect(Number(txtRect.getAttribute("width")) / Number(txtRect.getAttribute("height"))).toBeCloseTo(280 / 300, 2);

    // 初始堆叠序：n-vid(2) -> n-aud(3) -> n-txt(4) -> n-img(5)
    expect(minimapRects().map((el) => el.dataset.minimapNodeId)).toEqual([
      "n-vid",
      "n-aud",
      "n-txt",
      "n-img",
    ]);

    // 选中 n-vid 后置顶到最后绘制并标记 data-selected="true"
    await act(async () => {
      canvasStore.getState().selectOnlyNode("n-vid");
    });
    await waitFor(
      () => minimapRects().at(-1)?.dataset.minimapNodeId === "n-vid",
      "selected node elevated in minimap",
    );
    expect(rectByID("n-vid").getAttribute("data-selected")).toBe("true");

    // 取消选中后回落到原 z_index 顺序
    await act(async () => {
      canvasStore.getState().clearSelection();
    });
    await waitFor(
      () => minimapRects()[0]?.dataset.minimapNodeId === "n-vid",
      "deselected node restored in minimap",
    );
    expect(rectByID("n-vid").hasAttribute("data-selected")).toBe(false);

    // 实时拖动/缩放覆盖层（含置顶 zIndex）立即反映在小地图位置、尺寸与绘制序
    await act(async () => {
      canvasStore.getState().setActiveLayoutOverlays({
        "n-aud": { x: 920, y: 120, width: 480, zIndex: 99 },
      });
    });
    await waitFor(
      () => minimapRects().at(-1)?.dataset.minimapNodeId === "n-aud",
      "drag-promoted node elevated",
    );
    const updatedImg = rectByID("n-img");
    const updatedAud = rectByID("n-aud");
    expect(
      (Number(updatedAud.getAttribute("x")) - Number(updatedImg.getAttribute("x"))) /
        Number(updatedImg.getAttribute("width")),
    ).toBeCloseTo((920 - 60) / 400, 2);
    expect(
      Number(updatedAud.getAttribute("width")) / Number(updatedAud.getAttribute("height")),
    ).toBeCloseTo(480 / 64, 2);

    // 搜索激活：匹配/当前命中/未命中降暗联动
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    canvas.focus();
    await pressKey(canvas, "f", { ctrlKey: true });
    const searchInput = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(searchInput, "雨夜");
    await waitFor(
      () => view.byTestID("canvas-minimap").getAttribute("data-search-active") === "true",
      "minimap search active",
    );
    expect(rectByID("n-img").getAttribute("data-search-match")).toBe("current");
    expect(rectByID("n-vid").getAttribute("data-search-match")).toBe("match");
    expect(rectByID("n-aud").hasAttribute("data-search-match")).toBe(false);
    expect(rectByID("n-txt").hasAttribute("data-search-match")).toBe(false);

    // 外部遮罩 evenodd 路径与视口框矩形存在且一致
    const mask = view.byTestID("canvas-minimap-mask");
    const viewportRect = view.byTestID("canvas-minimap-viewport");
    expect(mask.getAttribute("fill-rule")).toBe("evenodd");
    const vx = Number(viewportRect.getAttribute("x"));
    const vy = Number(viewportRect.getAttribute("y"));
    const vw = Number(viewportRect.getAttribute("width"));
    const vh = Number(viewportRect.getAttribute("height"));
    expect(mask.getAttribute("d")).toBe(`M0 0H200V128H0Z M${vx} ${vy}H${vx + vw}V${vy + vh}H${vx}Z`);

    await view.unmount();

    // 空画布稳态：0 节点时容器与视口框稳定显示且无节点块、无空白找回提示条
    const emptyProject = makeProject({ id: "minimap-empty", name: "空画布" });
    const emptyBackend = createWorkspaceBackend({ project: emptyProject, nodes: [] });
    const emptyView = await mountWorkspace({ mygo: emptyBackend.mygo, project: emptyProject });
    await waitFor(() => Boolean(emptyView.queryTestID("empty-canvas-guide")), "empty canvas ready");
    await flushResizeObservers();
    expect(emptyView.queryTestID("canvas-minimap")).not.toBeNull();
    expect(emptyView.queryTestID("canvas-minimap-viewport")).not.toBeNull();
    expect(
      emptyView.byTestID("canvas-minimap-svg").querySelectorAll("[data-minimap-node-id]").length,
    ).toBe(0);
    // 确保不出现 06b 空白找回提示
    expect(emptyView.byTestID("canvas-minimap").textContent).toBe("");
  });

  test("isolates clicks, context menus, wheel, DOM/desktop media drops, version drops, connection drops, and shortcuts from the canvas", async () => {
    const project: Project = makeProject({ id: "minimap-iso", name: "交互隔离" });
    const nodeA = makeCanvasNode({
      node: makeNode({ id: "iso-a", name: "节点甲", type: "image" }),
      x: 40,
      y: 60,
    });
    const nodeB = makeCanvasNode({
      node: makeNode({ id: "iso-b", name: "节点乙", type: "image" }),
      x: 420,
      y: 60,
    });
    const createdPaths: string[] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes: [nodeA, nodeB],
      handle: async (method, args) => {
        if (method === "Projects.CreateCanvasNodeFromMediaFile") {
          createdPaths.push(String(args[1]));
          return makeCanvasNode({
            node: makeNode({ id: `imported-${createdPaths.length}`, type: "image" }),
            x: Number(args[2]),
            y: Number(args[3]),
          });
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap")), "minimap ready");
    await flushResizeObservers();

    // 先打开生成面板并保持选中态
    const cardA = view.container.querySelector<HTMLElement>('[data-canvas-main-card="iso-a"]')!;
    await click(cardA);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "iso-a",
      "config panel open",
    );

    const minimap = view.byTestID("canvas-minimap");
    const svg = view.byTestID("canvas-minimap-svg");
    const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    const flowRoot = view.container.querySelector<HTMLElement>(".react-flow")!;
    const pane = view.container.querySelector<HTMLElement>(".react-flow__pane")!;
    const viewport = view.container.querySelector<HTMLElement>(".react-flow__viewport")!;

    // 1. 点击小地图不关闭生成面板、不清空选区
    await dispatchPointer(minimap, "pointerdown", { button: 0, clientX: 600, clientY: 500 });
    await click(minimap);
    expect(view.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("iso-a");
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["iso-a"]);

    // 2. 右键小地图阻止原生菜单且不弹出空白画布菜单
    const contextMenuEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 600,
      clientY: 500,
    });
    await act(async () => {
      minimap.dispatchEvent(contextMenuEvent);
    });
    expect(contextMenuEvent.defaultPrevented).toBe(true);
    expect(view.queryTestID("canvas-context-menu")).toBeNull();

    // 3. 滚轮在小地图上不穿透缩放/平移主画布
    const transformBefore = viewport.style.transform;
    let wheelBubbled = false;
    const onCanvasWheel = () => {
      wheelBubbled = true;
    };
    canvasRoot.addEventListener("wheel", onCanvasWheel);
    await act(async () => {
      minimap.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 240 }),
      );
    });
    canvasRoot.removeEventListener("wheel", onCanvasWheel);
    expect(wheelBubbled).toBe(false);
    expect(viewport.style.transform).toBe(transformBefore);

    // 4. DOM 外部媒体拖放落入小地图被阻断（dropEffect=none，零建节点），落入正常画布仍可导入
    const makeMediaDataTransfer = (filePath: string) =>
      ({
        types: ["text/uri-list"],
        files: [],
        items: [],
        dropEffect: "copy",
        effectAllowed: "all",
        getData: (type: string) => (type === "text/uri-list" ? `file://${filePath}` : ""),
      }) as unknown as DataTransfer;
    const dragOverData = makeMediaDataTransfer("/tmp/blocked.png");
    const dragOverMinimap = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(dragOverMinimap, "dataTransfer", { value: dragOverData });
    await act(async () => {
      minimap.dispatchEvent(dragOverMinimap);
    });
    expect(dragOverMinimap.defaultPrevented).toBe(true);
    expect(dragOverData.dropEffect).toBe("none");

    const dropMinimap = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropMinimap, "dataTransfer", {
      value: makeMediaDataTransfer("/tmp/blocked.png"),
    });
    Object.defineProperty(dropMinimap, "clientX", { value: 600 });
    Object.defineProperty(dropMinimap, "clientY", { value: 500 });
    await act(async () => {
      minimap.dispatchEvent(dropMinimap);
    });
    await flushMicrotasks(2);
    expect(dropMinimap.defaultPrevented).toBe(true);
    expect(createdPaths).toEqual([]);

    // 正常画布 pane 拖入仍正常创建节点
    const dropPane = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropPane, "dataTransfer", {
      value: makeMediaDataTransfer("/tmp/allowed.png"),
    });
    Object.defineProperty(dropPane, "clientX", { value: 260 });
    Object.defineProperty(dropPane, "clientY", { value: 260 });
    await act(async () => {
      pane.dispatchEvent(dropPane);
    });
    await waitFor(() => createdPaths.length === 1, "normal pane drop still imports");
    expect(createdPaths).toEqual(["/tmp/allowed.png"]);

    // 5. 桌面原生文件拖放落入小地图被阻断
    const rect = {
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    flowRoot.getBoundingClientRect = () => rect;
    pane.getBoundingClientRect = () => rect;
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: () => [svg, minimap, pane, flowRoot],
    });
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => svg,
    });
    backend.emit("fileDrop", { paths: ["/tmp/native.png"], x: 600, y: 500 });
    await flushMicrotasks(2);
    expect(createdPaths.length).toBe(1);

    // 6. 版本拖出、单节点拖线与聚合拖线在小地图上方均被阻断且不穿透
    expect(isValidVersionDropPoint(canvasRoot, 600, 500)).toBe(false);
    expect(
      resolveConnectionDrop({
        root: flowRoot,
        clientX: 600,
        clientY: 500,
        start: { nodeID: "iso-a", handleType: "source" },
        edges: [],
      }),
    ).toEqual({ kind: "none", reason: "blocked" });
    expect(
      resolveAggregateDrop({
        root: flowRoot,
        clientX: 600,
        clientY: 500,
        edges: [],
        memberIDs: ["iso-a"],
      }),
    ).toEqual({ kind: "none", reason: "blocked" });

    // 7. 工具快捷键、Space 准模式与播放暂停焦点隔离清单覆盖 .canvas-minimap
    expect(blocksCanvasToolShortcut(svg)).toBe(true);
    expect(blocksCanvasSpaceShortcut(svg)).toBe(true);
    expect(isPlaybackSuspendedFocusTarget(svg)).toBe(true);
  });
});
