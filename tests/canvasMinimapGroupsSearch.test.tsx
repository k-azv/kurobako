import { readFileSync } from "node:fs";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
} from "@/features/canvas/canvasGroupGeometry";
import { canvasStore } from "@/features/canvas/canvasStore";
import type { CanvasGroup, CanvasNode, Project } from "@/mygo";
import {
  canvasElement,
  expectCenteredOn,
  mountSearchWorkspace,
  nodeAttribute,
  pressCtrlF,
  project as searchProject,
  selectedNodeIDs,
  viewportOf,
  viewportTransform,
} from "./helpers/canvasSearch";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, pressKey, setInput, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

const CSS_PATH = new URL("../src/styles/canvas.css", import.meta.url);

useZhLocale();

function mockRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function makeResizeEntry(target: Element): ResizeObserverEntry {
  const raw = target.getBoundingClientRect();
  const rect =
    raw.width === 0 &&
    raw.height === 0 &&
    target instanceof HTMLElement &&
    (target.offsetWidth > 0 || target.offsetHeight > 0)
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

describe("canvas minimap groups integration", () => {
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
  });

  test("renders group rects below nodes by effective z_index with semantic colors, selection, live sync, and search states", async () => {
    const project: Project = makeProject({ id: "minimap-groups", name: "编组小地图" });
    const makeGroup = (overrides: Partial<CanvasGroup>): CanvasGroup => ({
      id: "g1",
      project_id: project.id,
      name: "雨夜开场",
      name_is_auto: false,
      color: "sage",
      z_index: 1,
      created_at: 1,
      updated_at: 1,
      ...overrides,
    });
    let groups: CanvasGroup[] = [
      makeGroup({ id: "g-low", name: "雨夜开场", color: "sage", z_index: 1 }),
      makeGroup({ id: "g-high", name: "白日转场", color: "amber", z_index: 2 }),
    ];
    let nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "m1", name: "角色近景", type: "image" }),
        x: 60,
        y: 80,
        width: 224,
        height: 126,
        z_index: 1,
        group_id: "g-low",
      }),
      makeCanvasNode({
        node: makeNode({ id: "m2", name: "雨夜空镜", type: "image" }),
        x: 520,
        y: 120,
        width: 224,
        height: 126,
        z_index: 2,
        group_id: "g-high",
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(nodes),
            groups: structuredClone(groups),
          };
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.queryTestID("canvas-minimap-svg")), "minimap svg ready");
    await flushResizeObservers();

    const svg = () => view.byTestID("canvas-minimap-svg");
    const groupRects = () =>
      Array.from(svg().querySelectorAll<SVGRectElement>("[data-minimap-group-id]"));
    const groupRect = (id: string) =>
      svg().querySelector<SVGRectElement>(`[data-minimap-group-id="${id}"]`)!;

    await waitFor(() => groupRects().length === 2, "two minimap groups rendered");
    const children = Array.from(svg().children);
    const lastGroupIndex = children.findLastIndex((el) => el.hasAttribute("data-minimap-group-id"));
    const firstNodeIndex = children.findIndex((el) => el.hasAttribute("data-minimap-node-id"));
    expect(lastGroupIndex).toBeGreaterThanOrEqual(0);
    expect(firstNodeIndex).toBeGreaterThan(lastGroupIndex);
    expect(groupRects().map((el) => el.dataset.minimapGroupId)).toEqual(["g-low", "g-high"]);
    expect(groupRect("g-low").getAttribute("data-group-color")).toBe("sage");
    expect(groupRect("g-high").getAttribute("data-group-color")).toBe("amber");

    await act(async () => {
      canvasStore.getState().selectOnlyGroup("g-low");
      canvasStore.getState().setActiveGroupZOverride("g-low", 9);
    });
    await waitFor(
      () => groupRects().at(-1)?.dataset.minimapGroupId === "g-low",
      "elevated group moved to top of group layer",
    );
    expect(groupRect("g-low").getAttribute("data-selected")).toBe("true");
    expect(groupRect("g-low").classList.contains("is-selected")).toBe(true);

    const beforeWidth = Number(groupRect("g-low").getAttribute("width"));
    await act(async () => {
      canvasStore.getState().setActiveLayoutOverlays({ m1: { x: 260, y: 80, width: 420 } });
    });
    await waitFor(
      () => Number(groupRect("g-low").getAttribute("width")) > beforeWidth,
      "group minimap rect expands with resized member",
    );
    await act(async () => {
      canvasStore.getState().clearActiveLayoutOverlays();
      canvasStore.getState().clearActiveGroupZOverrides();
    });

    groups = [
      makeGroup({ id: "g-low", name: "雨夜开场", color: "rose", z_index: 1 }),
      makeGroup({ id: "g-high", name: "白日转场", color: "amber", z_index: 2 }),
    ];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: project.id,
        kind: "updated",
        revision: 3,
      });
    });
    await waitFor(
      () => groupRect("g-low").getAttribute("data-group-color") === "rose",
      "recolored group synced in minimap",
    );

    const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    canvasRoot.focus();
    await pressKey(canvasRoot, "f", { ctrlKey: true });
    await setInput(view.byTestID<HTMLInputElement>("canvas-search-input"), "雨夜");
    await waitFor(
      () => view.byTestID("canvas-minimap").getAttribute("data-search-active") === "true",
      "minimap search active for group+node query",
    );
    expect(groupRect("g-low").getAttribute("data-search-match")).toBe("current");
    expect(groupRect("g-high").hasAttribute("data-search-match")).toBe(false);
    expect(
      svg().querySelector('[data-minimap-node-id="m2"]')?.getAttribute("data-search-match"),
    ).toBe("match");
    expect(
      svg().querySelector('[data-minimap-node-id="m1"]')?.hasAttribute("data-search-match"),
    ).toBe(false);

    groups = [];
    nodes = nodes.map((entry) => ({ ...entry, group_id: "" }));
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: project.id,
        kind: "updated",
        revision: 4,
      });
    });
    await waitFor(() => groupRects().length === 0, "deleted groups removed from minimap");

    const cssText = readFileSync(CSS_PATH, "utf8");
    expect(cssText).toContain(".canvas-minimap-group");
    expect(cssText).toContain("--group-sage-minimap-fill");
    expect(cssText).toContain("--group-sage-minimap-stroke");
    expect(cssText).toContain("--group-sage-border-selected");
  });
});

describe("canvas unified node and group search integration", () => {
  test("unifies node and group search with border/mark highlight, linear centering, focus handoff, and passive recomputation", async () => {
    const makeGroup = (overrides: Partial<CanvasGroup>): CanvasGroup => ({
      id: "g-rain",
      project_id: searchProject.id,
      name: "雨夜-开场",
      name_is_auto: false,
      color: "sage",
      z_index: 1,
      created_at: 1,
      updated_at: 1,
      ...overrides,
    });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "m-top", name: "雨夜-镜头1", type: "image" }),
        x: 80,
        y: 100,
        width: 224,
        height: 126,
        z_index: 1,
        group_id: "g-rain",
      }),
      makeCanvasNode({
        node: makeNode({ id: "n-side", name: "雨夜-镜头2", type: "image" }),
        x: 560,
        y: 100,
        width: 224,
        height: 126,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({ id: "n-other", name: "晴天参考", type: "image" }),
        x: 560,
        y: 420,
        width: 224,
        height: 126,
        z_index: 3,
        group_id: "g-other",
      }),
    ];
    const groups: CanvasGroup[] = [
      makeGroup({ id: "g-rain", name: "雨夜-开场", color: "sage", z_index: 1 }),
      makeGroup({ id: "g-other", name: "白日场次", color: "amber", z_index: 2 }),
    ];
    const harness = await mountSearchWorkspace({ nodes, groups });
    const { view, backend } = harness;
    const canvas = canvasElement(view);

    const otherCard = view.container.querySelector<HTMLElement>(
      '[data-canvas-main-card="n-other"]',
    )!;
    await click(otherCard);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "n-other",
      "other config panel opened",
    );

    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");

    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "unified node+group match count",
    );
    expectCenteredOn(
      view,
      80 - GROUP_PADDING_X,
      100 - GROUP_PADDING_TOP,
      224 + GROUP_PADDING_X * 2,
      126 + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM,
    );
    expect(canvasStore.getState().selectedGroupID).toBe("g-rain");
    expect(selectedNodeIDs()).toEqual([]);
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(document.activeElement).toBe(input);

    const rainGroup = view.byTestID("canvas-group-g-rain");
    const otherGroup = view.byTestID("canvas-group-g-other");
    expect(rainGroup.getAttribute("data-group-search-match")).toBe("current");
    expect(otherGroup.hasAttribute("data-group-search-match")).toBe(false);
    expect(nodeAttribute(view, "m-top", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "n-side", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "n-other", "data-search-match")).toBeNull();

    const groupMark = view
      .byTestID("canvas-group-title-g-rain")
      .querySelector<HTMLElement>("mark.node-name-search-mark");
    expect(groupMark?.textContent).toBe("雨夜");
    expect(groupMark?.dataset.searchCurrent).toBe("true");
    expect(
      view
        .byTestID("canvas-minimap-svg")
        .querySelector('[data-minimap-group-id="g-rain"]')
        ?.getAttribute("data-search-match"),
    ).toBe("current");

    await pressKey(input, "Enter");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "2 / 3",
      "step to member node",
    );
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(selectedNodeIDs()).toEqual(["m-top"]);
    expect(rainGroup.getAttribute("data-group-search-match")).toBe("match");
    expect(groupMark?.hasAttribute("data-search-current")).toBe(false);
    expect(nodeAttribute(view, "m-top", "data-search-match")).toBe("current");

    await pressKey(input, "Enter", { shiftKey: true });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "step back to group",
    );
    expect(canvasStore.getState().selectedGroupID).toBe("g-rain");
    expect(rainGroup.getAttribute("data-group-search-match")).toBe("current");

    await pressKey(input, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "search bar closed");
    await waitFor(
      () => document.activeElement?.getAttribute("data-testid") === "canvas-group-g-rain",
      "focus handed off to located group",
    );

    await pressCtrlF(document.activeElement!);
    const reopenedInput = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(reopenedInput, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "reopened unified match count",
    );
    const lockedTransform = viewportTransform(view);
    const lockedViewport = viewportOf(view);

    harness.replaceGroups([
      groups[0]!,
      makeGroup({ id: "g-other", name: "雨夜-尾声", color: "amber", z_index: 2 }),
    ]);
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: searchProject.id,
        kind: "updated",
        revision: 10,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 4",
      "passive group rename adds match",
    );
    expect(canvasStore.getState().selectedGroupID).toBe("g-rain");
    expect(document.activeElement).toBe(reopenedInput);
    expect(viewportTransform(view)).toBe(lockedTransform);
    expect(viewportOf(view)).toEqual(lockedViewport);

    harness.replaceNodes(
      nodes.map((entry) => (entry.node.id === "m-top" ? { ...entry, y: 760 } : entry)),
    );
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: searchProject.id,
        kind: "updated",
        revision: 11,
      });
    });
    // 移动 m-top 到下方后顺序为 n-side -> g-other -> g-rain -> m-top（g-rain 仍在自身成员 m-top 之前）
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "3 / 4",
      "passive group drag reorders match index",
    );
    expect(rainGroup.getAttribute("data-group-search-match")).toBe("current");
    expect(viewportTransform(view)).toBe(lockedTransform);
    expect(document.activeElement).toBe(reopenedInput);

    harness.replaceGroups([
      makeGroup({ id: "g-other", name: "雨夜-尾声", color: "amber", z_index: 2 }),
    ]);
    harness.replaceNodes(
      harness.currentNodes().map((entry) =>
        entry.node.id === "m-top" ? { ...entry, group_id: "" } : entry,
      ),
    );
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: searchProject.id,
        kind: "updated",
        revision: 12,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "3 / 3",
      "passive ungroup clamps active index",
    );
    expect(canvasStore.getState().selectedGroupID).toBeNull();
    expect(viewportTransform(view)).toBe(lockedTransform);
    expect(document.activeElement).toBe(reopenedInput);

    await pressKey(reopenedInput, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "closed after ungroup");
  });
});
