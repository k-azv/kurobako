import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as xyflow from "@xyflow/react";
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
import type { CanvasNode, Project, Viewport } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

const CSS_PATH = new URL("../src/styles/canvas.css", import.meta.url);

function mockRect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

function extractCssBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match) return "";
  const openIndex = css.indexOf("{", match.index);
  if (openIndex === -1) return "";
  let depth = 0;
  for (let index = openIndex; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(openIndex + 1, index);
    }
  }
  return "";
}

useZhLocale();

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function makeResizeEntry(target: Element): ResizeObserverEntry {
  const raw = target.getBoundingClientRect();
  const rect =
    raw.width === 0 && raw.height === 0 && target instanceof HTMLElement && (target.offsetWidth > 0 || target.offsetHeight > 0)
      ? mockRect(raw.left, raw.top, target.offsetWidth, target.offsetHeight)
      : raw;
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
      if (
        this.classList.contains("react-flow") ||
        this.classList.contains("react-flow__renderer") ||
        this.classList.contains("react-flow__pane")
      ) {
        return 1000;
      }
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
      if (
        this.classList.contains("react-flow") ||
        this.classList.contains("react-flow__renderer") ||
        this.classList.contains("react-flow__pane")
      ) {
        return 600;
      }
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
    await act(async () => toggle.focus());
    const enterEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => toggle.dispatchEvent(enterEvent));
    expect(enterEvent.defaultPrevented).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(view.queryTestID("canvas-minimap")).not.toBeNull();

    const spaceEvent = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    await act(async () => toggle.dispatchEvent(spaceEvent));
    expect(spaceEvent.defaultPrevented).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(view.queryTestID("canvas-minimap")).toBeNull();

    // 切换项目自动回到默认开启态
    await view.rerender(
      createElement(SettingsModalProvider, null, createElement(Workspace, { project: projectB, onBack: () => {} })),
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

    // 外部遮罩 evenodd 路径与视口框元素存在且非空
    const mask = view.byTestID("canvas-minimap-mask");
    expect(mask.getAttribute("fill-rule")).toBe("evenodd");
    expect((mask.getAttribute("d") ?? "").trim().length).toBeGreaterThan(0);
    expect(view.queryTestID("canvas-minimap-viewport")).not.toBeNull();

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
    const rect = mockRect(0, 0, 1000, 800);
    flowRoot.getBoundingClientRect = () => rect;
    pane.getBoundingClientRect = () => rect;
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [svg, minimap, pane, flowRoot] });
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => svg });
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

  test("supports outside linear click-jump (normal & reduced motion), outside press-drag continuation, and inside grab-offset 1:1 frozen drag", async () => {
    const project: Project = makeProject({
      id: "minimap-nav",
      name: "小地图导航",
      viewport: { x: 0, y: 0, zoom: 0.8 },
    });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "nav-a", name: "起点镜头", type: "image" }),
        x: 0,
        y: 0,
      }),
      makeCanvasNode({
        node: makeNode({ id: "nav-b", name: "远端镜头", type: "image" }),
        x: 2400,
        y: 1200,
      }),
    ];
    const savedViewports: Viewport[] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.UpdateViewport") {
          savedViewports.push(structuredClone(args[1] as Viewport));
          return undefined;
        }
        return undefined;
      },
    });

    const originalSetViewport = xyflow.useReactFlow;
    const setViewportCalls: Array<{ viewport: Viewport; options?: xyflow.ViewportHelperFunctionOptions }> = [];
    const reactFlowSpy = spyOn(xyflow, "useReactFlow").mockImplementation((...args) => {
      const api = originalSetViewport(...(args as Parameters<typeof originalSetViewport>));
      return {
        ...api,
        setViewport: async (viewport, options) => {
          setViewportCalls.push({ viewport: { ...viewport }, options });
          return api.setViewport(viewport, options);
        },
      };
    });

    const originalMatchMedia = window.matchMedia;
    let reducedMotion = false;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap ready");
      const flowRoot = view.container.querySelector<HTMLElement>(".react-flow")!;
      const svg = view.byTestID("canvas-minimap-svg") as unknown as SVGSVGElement;
      const minimap = view.byTestID("canvas-minimap");
      const workspace = view.byTestID("workspace");

      flowRoot.getBoundingClientRect = () => mockRect(0, 0, 1000, 600);
      svg.getBoundingClientRect = () => mockRect(800, 500, 200, 128);
      await flushResizeObservers();

      const readViewportAttr = () => ({
        x: Number(workspace.dataset.viewportX),
        y: Number(workspace.dataset.viewportY),
        zoom: Number(workspace.dataset.viewportZoom),
      });
      const readVPRect = () => {
        const el = view.byTestID("canvas-minimap-viewport");
        return {
          x: Number(el.getAttribute("x")),
          y: Number(el.getAttribute("y")),
          width: Number(el.getAttribute("width")),
          height: Number(el.getAttribute("height")),
        };
      };
      const readNodeRect = (id: string) => {
        const el = svg.querySelector<SVGRectElement>(`[data-minimap-node-id="${id}"]`)!;
        return {
          x: Number(el.getAttribute("x")),
          y: Number(el.getAttribute("y")),
          width: Number(el.getAttribute("width")),
          height: Number(el.getAttribute("height")),
        };
      };

      // 捕获指针 API 校验
      const capturedIDs = new Set<number>();
      let captureCount = 0;
      let releaseCount = 0;
      minimap.setPointerCapture = (id: number) => {
        captureCount += 1;
        capturedIDs.add(id);
      };
      minimap.hasPointerCapture = (id: number) => capturedIDs.has(id);
      minimap.releasePointerCapture = (id: number) => {
        releaseCount += 1;
        capturedIDs.delete(id);
      };

      // 1. 副按键（右键）不触发定位或拖拽
      setViewportCalls.length = 0;
      const beforeSecondary = readViewportAttr();
      await dispatchPointer(minimap, "pointerdown", { button: 2, pointerId: 10, clientX: 980, clientY: 580 });
      await dispatchPointer(minimap, "pointerup", { button: 2, pointerId: 10, clientX: 980, clientY: 580 });
      expect(setViewportCalls.length).toBe(0);
      expect(readViewportAttr()).toEqual(beforeSecondary);

      // 2. 视口框外轻点（位移 <= 3px）：线性插值 + 默认平滑缓动 180ms + 缩放恒定 0.8
      const farRect = readNodeRect("nav-b");
      const farClickX = 800 + farRect.x + farRect.width / 2;
      const farClickY = 500 + farRect.y + farRect.height / 2;
      await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 11, clientX: farClickX, clientY: farClickY });
      await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 11, clientX: farClickX + 2, clientY: farClickY + 1 });
      await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 11, clientX: farClickX + 2, clientY: farClickY + 1 });

      expect(setViewportCalls.length).toBe(1);
      expect(setViewportCalls[0]!.options?.interpolate).toBe("linear");
      expect(setViewportCalls[0]!.options?.duration).toBe(180);
      expect(setViewportCalls[0]!.viewport.zoom).toBeCloseTo(0.8, 4);
      expect((-setViewportCalls[0]!.viewport.x + 500) / 0.8).toBeCloseTo(2400 + 112, 0);
      expect((-setViewportCalls[0]!.viewport.y + 300) / 0.8).toBeCloseTo(1200 + 63, 0);
      expect(captureCount).toBe(1);
      expect(releaseCount).toBe(1);

      await waitFor(() => Math.abs(readViewportAttr().x - setViewportCalls[0]!.viewport.x) < 1, "linear jump settled");
      expect(readViewportAttr().zoom).toBeCloseTo(0.8, 4);

      // 3. 视口框内轻点（<= 3px）：零视口写入
      setViewportCalls.length = 0;
      const vpBeforeTap = readVPRect();
      const vpTapX = 800 + vpBeforeTap.x + vpBeforeTap.width / 3;
      const vpTapY = 500 + vpBeforeTap.y + vpBeforeTap.height / 3;
      await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 12, clientX: vpTapX, clientY: vpTapY });
      await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 12, clientX: vpTapX + 1.5, clientY: vpTapY + 1 });
      await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 12, clientX: vpTapX + 1.5, clientY: vpTapY + 1 });
      expect(setViewportCalls.length).toBe(0);

      // 4. 视口框内保偏移拖拽 + 拖出节点群边界期间冻结世界比例尺 + 松手恢复动态边界
      const nodeABeforeDrag = readNodeRect("nav-a");
      const vpStart = readVPRect();
      const grabX = 800 + vpStart.x + vpStart.width * 0.25;
      const grabY = 500 + vpStart.y + vpStart.height * 0.25;
      await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 13, clientX: grabX, clientY: grabY });
      // 按下瞬间零跳移
      expect(setViewportCalls.length).toBe(0);
      // 拖向右下方越过节点边界 120px, 40px
      await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 13, clientX: grabX + 120, clientY: grabY + 40 });
      await flushMicrotasks(2);
      expect(minimap.classList.contains("is-dragging")).toBe(true);
      expect(minimap.getAttribute("data-dragging")).toBe("true");
      expect(setViewportCalls.at(-1)?.options?.duration).toBe(0);
      const frozenNodeA = readNodeRect("nav-a");
      // 冻结期间节点位置与尺寸纹丝不动（不重缩放跳变）
      expect(frozenNodeA.x).toBeCloseTo(nodeABeforeDrag.x, 4);
      expect(frozenNodeA.width).toBeCloseTo(nodeABeforeDrag.width, 4);
      // 视口框以保偏移方式精确跟移 120px, 40px
      const draggedVP = readVPRect();
      expect(draggedVP.x - vpStart.x).toBeCloseTo(120, 1);
      expect(draggedVP.y - vpStart.y).toBeCloseTo(40, 1);
      const originalRAF = globalThis.requestAnimationFrame;
      const originalCAF = globalThis.cancelAnimationFrame;
      const rafCallbacks = new Map<number, FrameRequestCallback>();
      let nextRafID = 1;
      globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
        const id = nextRafID++;
        rafCallbacks.set(id, callback);
        return id;
      }) as typeof requestAnimationFrame;
      globalThis.cancelAnimationFrame = ((id: number) => {
        rafCallbacks.delete(id);
      }) as typeof cancelAnimationFrame;
      const runNextRaf = async (timestamp: number) => {
        const entry = rafCallbacks.entries().next();
        if (entry.done) return false;
        rafCallbacks.delete(entry.value[0]);
        await act(async () => entry.value[1](timestamp));
        return true;
      };
      try {
        await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 13, clientX: grabX + 120, clientY: grabY + 40 });
        await flushMicrotasks(2);
        expect(minimap.classList.contains("is-dragging")).toBe(false);
        expect(minimap.hasAttribute("data-dragging")).toBe(false);
        // 松手后先保持起始冻结边界并调度平滑恢复 rAF
        expect(rafCallbacks.size).toBe(1);
        expect(readNodeRect("nav-a").width).toBeCloseTo(frozenNodeA.width, 4);

        // 中间帧严格介于冻结尺寸与最终动态尺寸之间
        const midTime = performance.now() + 90;
        expect(await runNextRaf(midTime)).toBe(true);
        const midNodeA = readNodeRect("nav-a");
        expect(midNodeA.width).toBeLessThan(frozenNodeA.width);
        expect(rafCallbacks.size).toBe(1);

        // 完成过渡后收敛到动态全局边界且无残留 rAF
        expect(await runNextRaf(midTime + 150)).toBe(true);
        expect(rafCallbacks.size).toBe(0);
        const unfrozenNodeA = readNodeRect("nav-a");
        expect(unfrozenNodeA.width).toBeLessThan(midNodeA.width);

        // 过渡途中再次按下 pointerdown：立即取消 rAF 并无缝以当前已渲染中间帧作为新冻结起点（零跳变）
        const reopenVP = readVPRect();
        const rStartX = 800 + reopenVP.x + reopenVP.width * 0.5;
        const rStartY = 500 + reopenVP.y + reopenVP.height * 0.5;
        await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 131, clientX: rStartX, clientY: rStartY });
        await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 131, clientX: rStartX + 140, clientY: rStartY + 50 });
        await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 131, clientX: rStartX + 140, clientY: rStartY + 50 });
        expect(rafCallbacks.size).toBe(1);
        expect(await runNextRaf(performance.now() + 90)).toBe(true);
        const interruptedNodeA = readNodeRect("nav-a");
        expect(rafCallbacks.size).toBe(1);
        await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 132, clientX: rStartX + 40, clientY: rStartY + 20 });
        expect(rafCallbacks.size).toBe(0);
        expect(readNodeRect("nav-a").width).toBeCloseTo(interruptedNodeA.width, 4);
        await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 132, clientX: rStartX + 40, clientY: rStartY + 20 });
        while (rafCallbacks.size > 0) await runNextRaf(performance.now() + 300);
      } finally {
        globalThis.requestAnimationFrame = originalRAF;
        globalThis.cancelAnimationFrame = originalCAF;
      }

      // 5. 视口框外按下并越过 3px 续拖：无缝进入拖拽（grabOffset=0），duration: 0，松手不额外轻点跳转
      setViewportCalls.length = 0;
      const startOutside = readNodeRect("nav-a");
      const outX = 800 + startOutside.x + startOutside.width / 2;
      const outY = 500 + startOutside.y + startOutside.height / 2;
      await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 14, clientX: outX, clientY: outY });
      await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 14, clientX: outX + 20, clientY: outY + 12 });
      await flushMicrotasks(2);
      expect(minimap.classList.contains("is-dragging")).toBe(true);
      expect(setViewportCalls.length).toBe(1);
      expect(setViewportCalls[0]!.options?.duration).toBe(0);
      await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 14, clientX: outX + 20, clientY: outY + 12 });
      expect(setViewportCalls.length).toBe(1);

      // 6. prefers-reduced-motion: reduce 下框外轻点以 duration: 0 + interpolate: "linear" 即时跳转
      await view.unmount();
      reducedMotion = true;
      setViewportCalls.length = 0;
      const reducedView = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(reducedView.queryTestID("canvas-minimap-svg")), "reduced minimap ready");
      const rFlow = reducedView.container.querySelector<HTMLElement>(".react-flow")!;
      const rCanvasRoot = reducedView.container.querySelector<HTMLElement>(".ticket-canvas")!;
      const rSvg = reducedView.byTestID("canvas-minimap-svg") as unknown as SVGSVGElement;
      const rMinimap = reducedView.byTestID("canvas-minimap");
      rCanvasRoot.getBoundingClientRect = () => mockRect(0, 0, 1000, 600);
      rFlow.getBoundingClientRect = () => mockRect(0, 0, 1000, 600);
      rSvg.getBoundingClientRect = () => mockRect(800, 500, 200, 128);
      await flushResizeObservers();
      const rFar = rSvg.querySelector<SVGRectElement>('[data-minimap-node-id="nav-b"]')!;
      const rx = 800 + Number(rFar.getAttribute("x")) + Number(rFar.getAttribute("width")) / 2;
      const ry = 500 + Number(rFar.getAttribute("y")) + Number(rFar.getAttribute("height")) / 2;
      await dispatchPointer(rMinimap, "pointerdown", { button: 0, pointerId: 15, clientX: rx, clientY: ry });
      await dispatchPointer(rMinimap, "pointerup", { button: 0, pointerId: 15, clientX: rx, clientY: ry });
      expect(setViewportCalls.length).toBe(1);
      expect(setViewportCalls[0]!.options?.duration).toBe(0);
      expect(setViewportCalls[0]!.options?.interpolate).toBe("linear");
      expect(setViewportCalls[0]!.viewport.zoom).toBeCloseTo(0.8, 4);

      // 确认视口变更走标准持久化链路，且已打开生成面板锚点同步更新；同时验证 reducedMotion 下拖拽松手 0ms 立即恢复动态边界（零 rAF）
      await waitFor(() => savedViewports.length > 0, "viewport persisted via onMove");
      // nav-b 刚被即时居中到视口中央，打开其生成面板后拖拽小地图验证锚点同步平移
      await click(reducedView.container.querySelector<HTMLElement>('[data-canvas-main-card="nav-b"]')!);
      await waitFor(() => Boolean(reducedView.queryTestID("node-configuration-dock")), "dock open for anchor sync");
      const dockBefore = reducedView.byTestID("node-configuration-dock").style.transform;
      const dockBeforeLeft = reducedView.byTestID("node-configuration-dock").style.left;
      const dockBeforeTop = reducedView.byTestID("node-configuration-dock").style.top;
      const rVp = reducedView.byTestID("canvas-minimap-viewport");
      const rNodeABefore = Number(
        rSvg.querySelector<SVGRectElement>('[data-minimap-node-id="nav-a"]')!.getAttribute("width"),
      );
      const rvx = 800 + Number(rVp.getAttribute("x")) + Number(rVp.getAttribute("width")) / 2;
      const rvy = 500 + Number(rVp.getAttribute("y")) + Number(rVp.getAttribute("height")) / 2;
      const savedRAF = globalThis.requestAnimationFrame;
      let settleRafCount = 0;
      globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
        settleRafCount += 1;
        return savedRAF(callback);
      }) as typeof requestAnimationFrame;
      try {
        await dispatchPointer(rMinimap, "pointerdown", { button: 0, pointerId: 16, clientX: rvx, clientY: rvy });
        await dispatchPointer(rMinimap, "pointermove", { button: 0, pointerId: 16, clientX: rvx + 120, clientY: rvy + 40 });
        settleRafCount = 0;
        await dispatchPointer(rMinimap, "pointerup", { button: 0, pointerId: 16, clientX: rvx + 120, clientY: rvy + 40 });
        expect(settleRafCount).toBe(0);
      } finally {
        globalThis.requestAnimationFrame = savedRAF;
      }
      const rNodeAAfter = Number(
        rSvg.querySelector<SVGRectElement>('[data-minimap-node-id="nav-a"]')!.getAttribute("width"),
      );
      expect(rNodeAAfter).toBeLessThan(rNodeABefore);
      await waitFor(() => {
        const dock = reducedView.byTestID("node-configuration-dock");
        return (
          dock.style.transform !== dockBefore ||
          dock.style.left !== dockBeforeLeft ||
          dock.style.top !== dockBeforeTop
        );
      }, "dock anchor tracks minimap pan");
    } finally {
      window.matchMedia = originalMatchMedia;
      reactFlowSpy.mockRestore();
    }
  });

  test("aborts cleanly via Escape (without closing dock/search/selection), pointercancel, lostpointercapture, blur, toggle, and unmount", async () => {
    const project: Project = makeProject({ id: "minimap-cancel", name: "取消路径" });
    const nodes: CanvasNode[] = [
      makeCanvasNode({ node: makeNode({ id: "c-a", name: "目标甲", type: "image" }), x: 0, y: 0 }),
      makeCanvasNode({ node: makeNode({ id: "c-b", name: "目标乙", type: "image" }), x: 1800, y: 900 }),
    ];
    const backend = createWorkspaceBackend({ project, nodes });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap ready");
    const flowRoot = view.container.querySelector<HTMLElement>(".react-flow")!;
    const svg = view.byTestID("canvas-minimap-svg") as unknown as SVGSVGElement;
    const minimap = view.byTestID("canvas-minimap");
    const workspace = view.byTestID("workspace");
    const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    flowRoot.getBoundingClientRect = () => mockRect(0, 0, 1000, 600);
    svg.getBoundingClientRect = () => mockRect(800, 500, 200, 128);
    await flushResizeObservers();

    const readVP = () => ({
      x: Number(workspace.dataset.viewportX),
      y: Number(workspace.dataset.viewportY),
    });
    const vpCenter = () => {
      const el = view.byTestID("canvas-minimap-viewport");
      return {
        x: 800 + Number(el.getAttribute("x")) + Number(el.getAttribute("width")) / 2,
        y: 500 + Number(el.getAttribute("y")) + Number(el.getAttribute("height")) / 2,
      };
    };

    // 打开生成面板与搜索栏并选中 c-a
    await click(view.container.querySelector<HTMLElement>('[data-canvas-main-card="c-a"]')!);
    await waitFor(() => Boolean(view.queryTestID("node-configuration-dock")), "dock open");
    canvasRoot.focus();
    await pressKey(canvasRoot, "f", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-bar")), "search open");

    // 1. Escape 优先消费活跃拖拽，不关闭生成面板、搜索栏或选区，且停驻现位不回弹
    const start1 = vpCenter();
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 21, clientX: start1.x, clientY: start1.y });
    await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 21, clientX: start1.x + 30, clientY: start1.y + 15 });
    await flushMicrotasks(2);
    const reachedBeforeEsc = readVP();
    expect(minimap.classList.contains("is-dragging")).toBe(true);
    expect(Math.abs(reachedBeforeEsc.x)).toBeGreaterThan(50);

    await pressKey(canvasRoot, "Escape");
    await flushMicrotasks(2);
    expect(minimap.classList.contains("is-dragging")).toBe(false);
    expect(readVP().x).toBeCloseTo(reachedBeforeEsc.x, 1);
    expect(view.queryTestID("node-configuration-dock")).not.toBeNull();
    expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
    expect(canvasStore.getState().nodes.find((node) => node.id === "c-a")?.selected).toBe(true);

    // 2. 框外按下未越阈值时按 Escape：后续 pointerup 不触发轻点跳转
    const farB = svg.querySelector<SVGRectElement>('[data-minimap-node-id="c-b"]')!;
    const farX = 800 + Number(farB.getAttribute("x")) + Number(farB.getAttribute("width")) / 2;
    const farY = 500 + Number(farB.getAttribute("y")) + Number(farB.getAttribute("height")) / 2;
    const vpBeforeOutsideEsc = readVP();
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 22, clientX: farX, clientY: farY });
    await pressKey(canvasRoot, "Escape");
    await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 22, clientX: farX, clientY: farY });
    await flushMicrotasks(2);
    expect(readVP().x).toBeCloseTo(vpBeforeOutsideEsc.x, 1);

    // 3. pointercancel / lostpointercapture / window blur 均中止拖拽且停驻现位
    for (const [pointerId, abort] of [
      [23, () => dispatchPointer(minimap, "pointercancel", { pointerId: 23 })],
      [24, () => dispatchPointer(minimap, "lostpointercapture", { pointerId: 24 })],
      [25, () => act(async () => { window.dispatchEvent(new Event("blur")); })],
    ] as const) {
      const start = vpCenter();
      await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId, clientX: start.x, clientY: start.y });
      await dispatchPointer(minimap, "pointermove", { button: 0, pointerId, clientX: start.x - 15, clientY: start.y });
      await flushMicrotasks(2);
      expect(minimap.classList.contains("is-dragging")).toBe(true);
      const parked = readVP();
      await abort();
      await flushMicrotasks(2);
      expect(minimap.classList.contains("is-dragging")).toBe(false);
      expect(readVP().x).toBeCloseTo(parked.x, 1);
    }

    // 4. 拖拽中收起小地图立即清理 dragging，且卸载无异常
    const sToggle = vpCenter();
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 26, clientX: sToggle.x, clientY: sToggle.y });
    await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 26, clientX: sToggle.x + 12, clientY: sToggle.y });
    await flushMicrotasks(2);
    expect(minimap.classList.contains("is-dragging")).toBe(true);
    await click(view.byTestID("canvas-minimap-toggle"));
    expect(view.queryTestID("canvas-minimap")).toBeNull();
    expect(canvasStore.getState().nodes.find((node) => node.id === "c-a")?.selected).toBe(true);

    // 5. 无活跃小地图拖拽时按 Escape 恢复标准分层：先关闭生成面板，再关闭搜索栏
    await pressKey(canvasRoot, "Escape");
    await waitFor(() => view.queryTestID("node-configuration-dock") === null, "first idle Escape closes dock");
    expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
    await pressKey(canvasRoot, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "second idle Escape closes search");

    // 6. 重新展开并拖拽中直接卸载，验证无异常且不残余选区副作用
    await click(view.byTestID("canvas-minimap-toggle"));
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap reopened");
    const reopenSvg = view.byTestID("canvas-minimap-svg") as unknown as SVGSVGElement;
    const reopenMinimap = view.byTestID("canvas-minimap");
    reopenSvg.getBoundingClientRect = () => mockRect(800, 500, 200, 128);
    await flushResizeObservers();
    const sUnmount = vpCenter();
    await dispatchPointer(reopenMinimap, "pointerdown", { button: 0, pointerId: 27, clientX: sUnmount.x, clientY: sUnmount.y });
    await dispatchPointer(reopenMinimap, "pointermove", { button: 0, pointerId: 27, clientX: sUnmount.x + 10, clientY: sUnmount.y });
    await flushMicrotasks(2);
    expect(reopenMinimap.classList.contains("is-dragging")).toBe(true);
    await view.unmount();
  });

  test("works in hand and Space quasimode, suppresses focused-mode hover edges without grab cursor pollution, and preserves narrow <=760px contract", async () => {
    const project: Project = makeProject({ id: "minimap-coop", name: "协同与窄窗" });
    const nodes: CanvasNode[] = [
      makeCanvasNode({ node: makeNode({ id: "k-a", name: "甲", type: "image" }), x: 0, y: 0 }),
      makeCanvasNode({
        node: makeNode({
          id: "k-b",
          name: "乙",
          type: "image",
          node_references: [{ source_node_id: "k-a", source_type: "image", current_asset_id: "" }],
        }),
        x: 1200,
        y: 0,
      }),
    ];
    const backend = createWorkspaceBackend({ project, nodes });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap ready");
    const flowRoot = view.container.querySelector<HTMLElement>(".react-flow")!;
    const svg = view.byTestID("canvas-minimap-svg") as unknown as SVGSVGElement;
    const minimap = view.byTestID("canvas-minimap");
    const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    const workspace = view.byTestID("workspace");
    flowRoot.getBoundingClientRect = () => mockRect(0, 0, 1000, 600);
    svg.getBoundingClientRect = () => mockRect(800, 500, 200, 128);
    await flushResizeObservers();

    // 切换「仅当前节点」连线模式
    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await waitFor(() => Boolean(view.queryTestID("canvas-connection-visibility-focused")), "visibility menu");
    await click(view.byTestID("canvas-connection-visibility-focused"));
    await waitFor(() => view.container.querySelectorAll(".react-flow__edge").length === 0, "focused mode hides edges");

    // 悬停节点 k-a 时连线显现；拖拽小地图期间悬停被抑制且不污染 data-canvas-panning
    const nodeAEl = view.container.querySelector<HTMLElement>('.react-flow__node[data-id="k-a"]')!;
    await act(async () => {
      nodeAEl.dispatchEvent(
        new MouseEvent("mouseover", {
          bubbles: true,
          cancelable: true,
          relatedTarget: document.body,
        }),
      );
      nodeAEl.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
    });
    await waitFor(() => view.container.querySelectorAll(".react-flow__edge").length === 1, "hover reveals edge");

    const vpEl = view.byTestID("canvas-minimap-viewport");
    const vx = 800 + Number(vpEl.getAttribute("x")) + Number(vpEl.getAttribute("width")) / 2;
    const vy = 500 + Number(vpEl.getAttribute("y")) + Number(vpEl.getAttribute("height")) / 2;
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 31, clientX: vx, clientY: vy });
    await dispatchPointer(minimap, "pointermove", { button: 0, pointerId: 31, clientX: vx + 18, clientY: vy });
    await waitFor(() => view.container.querySelectorAll(".react-flow__edge").length === 0, "minimap drag suppresses hover edge");
    expect(canvasRoot.hasAttribute("data-canvas-panning")).toBe(false);

    await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 31, clientX: vx + 18, clientY: vy });
    await waitFor(() => view.container.querySelectorAll(".react-flow__edge").length === 1, "hover edge restored after drag");

    // hand 模式与 Space 准模式下小地图导航仍完全可用
    await click(view.byTestID("canvas-tool-hand"));
    expect(canvasRoot.dataset.canvasTool).toBe("hand");
    const beforeHandX = Number(workspace.dataset.viewportX);
    const kB = svg.querySelector<SVGRectElement>('[data-minimap-node-id="k-b"]')!;
    const bx = 800 + Number(kB.getAttribute("x")) + Number(kB.getAttribute("width")) / 2;
    const by = 500 + Number(kB.getAttribute("y")) + Number(kB.getAttribute("height")) / 2;
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 32, clientX: bx, clientY: by });
    await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 32, clientX: bx, clientY: by });
    await waitFor(() => Math.abs(Number(workspace.dataset.viewportX) - beforeHandX) > 100, "hand mode minimap jump");

    await click(view.byTestID("canvas-tool-select"));
    await act(async () => {
      canvasStore.getState().setSpacePanActive(true);
    });
    expect(canvasRoot.dataset.canvasTool).toBe("hand");
    const beforeSpaceX = Number(workspace.dataset.viewportX);
    const kA = svg.querySelector<SVGRectElement>('[data-minimap-node-id="k-a"]')!;
    const ax = 800 + Number(kA.getAttribute("x")) + Number(kA.getAttribute("width")) / 2;
    const ay = 500 + Number(kA.getAttribute("y")) + Number(kA.getAttribute("height")) / 2;
    await dispatchPointer(minimap, "pointerdown", { button: 0, pointerId: 33, clientX: ax, clientY: ay });
    await dispatchPointer(minimap, "pointerup", { button: 0, pointerId: 33, clientX: ax, clientY: ay });
    await waitFor(() => Math.abs(Number(workspace.dataset.viewportX) - beforeSpaceX) > 100, "Space quasimode minimap jump");

    // 校验窄容器 <= 760px 响应式规则块内针对 .canvas-minimap 的样式声明及光标契约（避免 [data-dragging] 选择器）
    const cssText = readFileSync(CSS_PATH, "utf8");
    const narrowMediaBlock = extractCssBlock(cssText, /@media\s*\(\s*max-width:\s*760px\s*\)/);
    expect(narrowMediaBlock).not.toBe("");
    const narrowMinimapBlock = extractCssBlock(narrowMediaBlock, /\.canvas-minimap\s*\{/);
    expect(narrowMinimapBlock).toContain("width: 156px;");
    expect(narrowMinimapBlock).toContain("height: 100px;");
    expect(narrowMinimapBlock).toContain("right: 12px;");
    expect(narrowMinimapBlock).toContain("bottom: 68px;");
    expect(cssText).toContain("cursor: pointer;");
    expect(cssText).toContain("cursor: grab;");
    expect(cssText).toContain("cursor: grabbing;");
    expect(cssText).toContain(".canvas-minimap.is-dragging");
    expect(cssText).not.toContain("[data-dragging");

    // 窄容器尺寸（156×100）下的 SVG 重测与点击坐标映射同样精确
    flowRoot.getBoundingClientRect = () => mockRect(0, 0, 720, 560);
    svg.getBoundingClientRect = () => mockRect(552, 392, 156, 100);
    await flushResizeObservers();
    expect(svg.getAttribute("width")).toBe("156");
    expect(svg.getAttribute("height")).toBe("100");
    // 确认遮挡命中边界（小地图位于 bottom: 68px，严格高于 38px 底栏）
    expect(isValidVersionDropPoint(canvasRoot, 600, 440)).toBe(false);
  });
});
