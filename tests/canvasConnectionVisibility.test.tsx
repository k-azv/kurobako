import { act } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CanvasNode, Position, Project } from "@/mygo";
import { canvasStore } from "@/features/canvas/canvasStore";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  waitFor,
  type RenderedView,
} from "./helpers/dom";
import { makeCanvasNode, makeNode, makeProject } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetWidth",
);
const originalOffsetHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetHeight",
);
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function elementSize(element: Element, axis: "width" | "height"): number | null {
  if (!(element instanceof Element)) return null;
  if (element.classList.contains("react-flow__node")) return axis === "width" ? 224 : 126;
  if (element.classList.contains("react-flow__handle")) return 9;
  return null;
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
      const size = elementSize(this, "width");
      if (size !== null) return size;
      return typeof originalOffsetWidth?.get === "function"
        ? originalOffsetWidth.get.call(this)
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: Element) {
      const size = elementSize(this, "height");
      if (size !== null) return size;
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
          { targets: Array.from(observer.targets) } as unknown as ResizeObserver,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const DEFAULT_PROJECT = makeProject({ name: "画布连线显示" });

interface GraphFactoryOptions {
  project?: Project;
  nodes?: CanvasNode[];
}

function reference(sourceNodeID: string) {
  return { source_node_id: sourceNodeID, source_type: "image", current_asset_id: "" };
}

function makeGraphNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({ id: "node-a", name: "甲", type: "image" }),
      x: 80,
      y: 100,
      z_index: 1,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "node-b",
        name: "乙",
        type: "image",
        node_references: [reference("node-a")],
      }),
      x: 420,
      y: 100,
      z_index: 2,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "node-c",
        name: "丙",
        type: "image",
        node_references: [reference("node-b")],
      }),
      x: 80,
      y: 360,
      z_index: 3,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "node-d",
        name: "丁",
        type: "image",
        node_references: [reference("node-c")],
      }),
      x: 420,
      y: 360,
      z_index: 4,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "node-e",
        name: "戊",
        type: "image",
        node_references: [reference("node-d")],
      }),
      x: 760,
      y: 360,
      z_index: 5,
    }),
  ];
}

function edgeElement(edgeID: string): SVGGElement | null {
  return document.querySelector<SVGGElement>(
    `.react-flow__edge[data-id="${CSS.escape(edgeID)}"]`,
  );
}

function renderedEdgeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__edge"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

function selectedEdgeIDs(): string[] {
  return canvasStore
    .getState()
    .edges.filter((edge) => edge.selected)
    .map((edge) => edge.id)
    .sort();
}

function selectedNodeIDs(): string[] {
  return canvasStore
    .getState()
    .nodes.filter((node) => node.selected)
    .map((node) => node.id)
    .sort();
}

function cardElement(nodeID: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-canvas-main-card="${nodeID}"]`);
  if (!element) throw new Error(`missing card ${nodeID}`);
  return element;
}

async function clickNode(nodeID: string): Promise<void> {
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
  await waitFor(() => selectedNodeIDs().includes(nodeID), `select node ${nodeID}`);
}

async function shiftClickNode(nodeID: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        shiftKey: true,
      }),
    );
  });
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await flushMicrotasks();
}

async function activateNativeButton(
  button: HTMLElement,
  key: "Enter" | " ",
): Promise<void> {
  await pressKey(button, key);
  await click(button);
}

async function pressWithShiftKey(dispatch: () => Promise<void>): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await dispatch();
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await flushMicrotasks();
}

async function clickEdge(edgeID: string): Promise<void> {
  const edge = edgeElement(edgeID);
  if (!edge) throw new Error(`missing rendered edge ${edgeID}`);
  await act(async () => {
    edge.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await waitFor(() => selectedEdgeIDs().includes(edgeID), `select edge ${edgeID}`);
}

async function contextMenuEdge(view: RenderedView, edgeID: string): Promise<void> {
  const edge = edgeElement(edgeID);
  if (!edge) throw new Error(`missing rendered edge ${edgeID}`);
  await act(async () => {
    edge.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 200,
        clientY: 160,
      }),
    );
  });
  await waitFor(() => Boolean(view.queryTestID("edge-context-menu")), `edge menu ${edgeID}`);
}

function triggerLabel(view: RenderedView): string {
  return view.byTestID("canvas-connection-visibility-trigger").getAttribute("aria-label") ?? "";
}

async function openVisibilityMenu(view: RenderedView): Promise<HTMLElement> {
  await click(view.byTestID("canvas-connection-visibility-trigger"));
  await waitFor(
    () => Boolean(view.queryTestID("canvas-connection-visibility-menu")),
    "visibility menu open",
  );
  return view.byTestID("canvas-connection-visibility-menu");
}

async function chooseVisibility(
  view: RenderedView,
  mode: "all" | "focused" | "hidden",
): Promise<void> {
  if (!view.queryTestID("canvas-connection-visibility-menu")) {
    await openVisibilityMenu(view);
  }
  await click(view.byTestID(`canvas-connection-visibility-${mode}`));
  await waitFor(
    () => !view.queryTestID("canvas-connection-visibility-menu"),
    `visibility menu closed after ${mode}`,
  );
}

async function mountVisibilityWorkspace(options: GraphFactoryOptions = {}) {
  const project = options.project ?? DEFAULT_PROJECT;
  let canvasNodes = structuredClone(options.nodes ?? makeGraphNodes());
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      switch (method) {
        case "Projects.GetCanvas":
          return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
        case "Nodes.GetNode": {
          const found = canvasNodes.find((entry) => entry.node.id === String(args[0]))?.node;
          if (!found) throw new Error(`node not found: ${String(args[0])}`);
          return structuredClone(found);
        }
        case "Projects.UpdateNodePositions": {
          const positions = args[1] as Position[];
          canvasNodes = canvasNodes.map((entry) => {
            const position = positions.find((candidate) => candidate.id === entry.node.id);
            if (!position) return entry;
            return { ...entry, x: position.x, y: position.y, z_index: position.z_index };
          });
          return [];
        }
        case "Projects.DeleteCanvasSelection": {
          const ids = args[1] as string[];
          const selectedEdges = args[2] as Array<{
            source_node_id: string;
            target_node_id: string;
          }>;
          const deleted = new Set(ids);
          canvasNodes = canvasNodes
            .filter((entry) => !deleted.has(entry.node.id))
            .map((entry) => {
              const refs = entry.node.node_references ?? [];
              const kept = refs.filter(
                (slot) =>
                  !deleted.has(slot.source_node_id) &&
                  !selectedEdges.some(
                    (edge) =>
                      edge.source_node_id === slot.source_node_id &&
                      edge.target_node_id === entry.node.id,
                  ),
              );
              if (kept.length === refs.length) return entry;
              return { ...entry, node: { ...entry.node, node_references: kept } };
            });
          return {};
        }
        case "Nodes.RemoveNodeReference": {
          const source = String(args[0]);
          const target = String(args[1]);
          canvasNodes = canvasNodes.map((entry) => {
            if (entry.node.id !== target) return entry;
            const refs = entry.node.node_references ?? [];
            return {
              ...entry,
              node: {
                ...entry.node,
                node_references: refs.filter((slot) => slot.source_node_id !== source),
              },
            };
          });
          return {};
        }
        case "Nodes.ListNodeVersions":
          return [];
        case "Library.ListLibrary":
          return { folders: [], asset_items: [], prompts: [], design_sheets: [] };
        case "Assets.ListProjectAssets":
          return [];
        case "App.GetLocaleSettings":
          return {
            chosen_locale: "zh-Hans",
            effective_locale: "zh-Hans",
            supported_locales: [{ tag: "zh-Hans", autonym: "简体中文" }],
          };
        default:
          return undefined;
      }
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(
    () => document.querySelectorAll(".react-flow__node").length === canvasNodes.length,
    "canvas nodes",
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await flushResizeObservers();
    if (document.querySelectorAll(".react-flow__edge").length > 0) break;
  }
  await waitFor(
    () => canvasStore.getState().edges.length === 4,
    "reconciled canvas edges",
  );
  return {
    view,
    backend,
    currentNodes: () => canvasNodes,
  };
}

describe("canvas connection visibility controls", () => {
  test("bottom bar trigger opens a radio menu and switches between three modes with stable trigger state", async () => {
    const { view } = await mountVisibilityWorkspace();
    const trigger = view.byTestID<HTMLButtonElement>("canvas-connection-visibility-trigger");
    expect(trigger.tabIndex).toBeGreaterThanOrEqual(0);
    expect(trigger.getAttribute("tabindex")).not.toBe("-1");
    expect(triggerLabel(view)).toBe("连线显示：全部显示");
    expect(trigger.className).toContain("bg-transparent");
    expect(trigger.className).not.toContain("bg-interactive-strong");
    expect(trigger.className).toContain("size-[30px]");
    const triggerIconClass = () => trigger.querySelector("svg")?.getAttribute("class") ?? "";
    expect(triggerIconClass()).toContain("kubai-icon-link");
    expect(renderedEdgeIDs()).toEqual([
      "node-a->node-b",
      "node-b->node-c",
      "node-c->node-d",
      "node-d->node-e",
    ]);

    const menu = await openVisibilityMenu(view);
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    expect(items.map((item) => item.dataset.testid)).toEqual([
      "canvas-connection-visibility-all",
      "canvas-connection-visibility-focused",
      "canvas-connection-visibility-hidden",
    ]);
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "全部显示",
      "仅当前节点",
      "全部隐藏",
    ]);
    await waitFor(
      () => document.activeElement === view.byTestID("canvas-connection-visibility-all"),
      "checked radio item focused on open",
    );

    await click(view.byTestID("canvas-connection-visibility-focused"));
    await waitFor(
      () => !view.queryTestID("canvas-connection-visibility-menu"),
      "menu closes after choice",
    );
    await waitFor(() => triggerLabel(view) === "连线显示：仅当前节点", "focused label");
    expect(trigger.className).toContain("bg-interactive-strong");
    expect(trigger.className).not.toContain("bg-transparent");
    expect(triggerIconClass()).toContain("kubai-icon-eye");
    expect(triggerIconClass()).not.toContain("kubai-icon-eye-off");
    expect(renderedEdgeIDs()).toEqual([]);

    const reopened = await openVisibilityMenu(view);
    const focusedItem = reopened.querySelector<HTMLElement>(
      '[data-testid="canvas-connection-visibility-focused"]',
    )!;
    expect(focusedItem.getAttribute("aria-checked")).toBe("true");
    await waitFor(
      () => document.activeElement === focusedItem,
      "focused checked radio item focused on reopen",
    );

    await click(view.byTestID("canvas-connection-visibility-hidden"));
    await waitFor(() => triggerLabel(view) === "连线显示：全部隐藏", "hidden label");
    expect(trigger.className).toContain("bg-interactive-strong");
    expect(triggerIconClass()).toContain("kubai-icon-eye-off");
    expect(renderedEdgeIDs()).toEqual([]);

    await chooseVisibility(view, "all");
    await waitFor(() => triggerLabel(view) === "连线显示：全部显示", "all label restored");
    expect(trigger.className).toContain("bg-transparent");
    expect(triggerIconClass()).toContain("kubai-icon-link");
    expect(renderedEdgeIDs()).toEqual([
      "node-a->node-b",
      "node-b->node-c",
      "node-c->node-d",
      "node-d->node-e",
    ]);
  });

  test("tooltip shows the current mode and is suppressed while the menu is open", async () => {
    const { view } = await mountVisibilityWorkspace();
    const trigger = view.byTestID("canvas-connection-visibility-trigger");
    await act(async () => {
      trigger.focus();
    });
    await waitFor(
      () =>
        document.querySelector(".ui-tooltip-popup")?.textContent?.trim() ===
        "连线显示：全部显示",
      "focus tooltip",
    );

    await openVisibilityMenu(view);
    await waitFor(
      () => document.querySelectorAll(".ui-tooltip-popup").length === 0,
      "tooltip closed when menu opens",
    );
    await act(async () => {
      trigger.focus();
    });
    await flushMicrotasks(2);
    expect(document.querySelectorAll(".ui-tooltip-popup").length).toBe(0);
    expect(triggerLabel(view)).toBe("连线显示：全部显示");
  });

  test("keyboard navigation opens, selects with Space without triggering the canvas hand tool, and Escape returns focus", async () => {
    const { view } = await mountVisibilityWorkspace();
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    const trigger = view.byTestID<HTMLButtonElement>("canvas-connection-visibility-trigger");
    await act(async () => {
      trigger.focus();
    });

    await activateNativeButton(trigger, "Enter");
    await waitFor(
      () => document.activeElement === view.queryTestID("canvas-connection-visibility-all"),
      "Enter opens menu on checked item",
    );

    await pressKey(document.activeElement!, "ArrowDown");
    await waitFor(
      () => document.activeElement === view.queryTestID("canvas-connection-visibility-focused"),
      "ArrowDown moves to focused option",
    );

    await pressKey(document.activeElement!, " ");
    await waitFor(() => !view.queryTestID("canvas-connection-visibility-menu"), "Space selects");
    await waitFor(() => triggerLabel(view) === "连线显示：仅当前节点", "focused mode via Space");
    expect(canvas.dataset.canvasTool).toBe("select");
    expect(view.byTestID("canvas-tool-hand").getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      trigger.focus();
    });
    await activateNativeButton(trigger, " ");
    await waitFor(
      () => document.activeElement === view.queryTestID("canvas-connection-visibility-focused"),
      "Space opens menu on checked focused item",
    );
    await pressKey(document.activeElement!, "ArrowUp");
    await waitFor(
      () => document.activeElement === view.queryTestID("canvas-connection-visibility-all"),
      "ArrowUp moves to all option",
    );
    await pressKey(document.activeElement!, "Enter");
    await waitFor(() => !view.queryTestID("canvas-connection-visibility-menu"), "Enter selects");
    await waitFor(() => triggerLabel(view) === "连线显示：全部显示", "back to all");

    await act(async () => {
      trigger.focus();
    });
    await activateNativeButton(trigger, "Enter");
    await waitFor(
      () => Boolean(view.queryTestID("canvas-connection-visibility-menu")),
      "menu open before Escape",
    );
    await pressKey(document.activeElement!, "Escape");
    await waitFor(
      () => !view.queryTestID("canvas-connection-visibility-menu"),
      "Escape closes menu",
    );
    await waitFor(() => document.activeElement === trigger, "Escape returns focus to trigger");
    expect(triggerLabel(view)).toBe("连线显示：全部显示");
  });

  test("reopening a project resets connection visibility to all", async () => {
    const first = await mountVisibilityWorkspace();
    await chooseVisibility(first.view, "hidden");
    await waitFor(() => triggerLabel(first.view) === "连线显示：全部隐藏", "hidden before unmount");
    await first.view.unmount();

    const second = await mountVisibilityWorkspace({
      project: makeProject({ id: "project-second", name: "第二个项目" }),
    });
    expect(triggerLabel(second.view)).toBe("连线显示：全部显示");
    expect(renderedEdgeIDs()).toEqual([
      "node-a->node-b",
      "node-b->node-c",
      "node-c->node-d",
      "node-d->node-e",
    ]);
  });
});

describe("canvas connection visibility projection and hidden safety", () => {
  test("hidden mode hides edges, clears selected edges, preserves selected nodes, and restores all edges and references", async () => {
    const { view, backend, currentNodes } = await mountVisibilityWorkspace();
    await clickNode("node-a");
    await pressWithShiftKey(async () => {
      const edge = edgeElement("node-d->node-e")!;
      await act(async () => {
        edge.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
        );
      });
      await waitFor(() => selectedEdgeIDs().includes("node-d->node-e"), "shift select edge");
    });
    expect(selectedNodeIDs()).toEqual(["node-a"]);
    expect(selectedEdgeIDs()).toEqual(["node-d->node-e"]);

    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "all edges hidden");
    expect(canvasStore.getState().edges).toHaveLength(4);
    expect(selectedEdgeIDs()).toEqual([]);
    expect(selectedNodeIDs()).toEqual(["node-a"]);
    expect(
      backend.calls.some(
        (call) => call.method === "Projects.DeleteCanvasSelection" || call.method === "Nodes.RemoveNodeReference",
      ),
    ).toBe(false);

    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 4, "all edges restored");
    expect(renderedEdgeIDs()).toEqual([
      "node-a->node-b",
      "node-b->node-c",
      "node-c->node-d",
      "node-d->node-e",
    ]);
    const nodes = currentNodes();
    expect(nodes.find((entry) => entry.node.id === "node-b")?.node.node_references).toHaveLength(1);
    expect(nodes.find((entry) => entry.node.id === "node-e")?.node.node_references).toHaveLength(1);
  });

  test("selected edge hidden by mode is protected from Delete and Backspace until restored", async () => {
    const { view, backend } = await mountVisibilityWorkspace();
    await clickEdge("node-d->node-e");
    expect(selectedEdgeIDs()).toEqual(["node-d->node-e"]);

    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "edges hidden");
    expect(selectedEdgeIDs()).toEqual([]);
    const callsBefore = backend.calls.length;
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvas.focus();
    });
    for (const key of ["Delete", "Backspace"]) {
      await pressKey(canvas, key);
      await flushMicrotasks(3);
      expect(
        backend.calls
          .slice(callsBefore)
          .some((call) => call.method === "Projects.DeleteCanvasSelection"),
      ).toBe(false);
      expect(canvasStore.getState().edges.map((edge) => edge.id).sort()).toEqual([
        "node-a->node-b",
        "node-b->node-c",
        "node-c->node-d",
        "node-d->node-e",
      ]);
    }

    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 4, "all edges visible again");
    expect(edgeExists("node-d->node-e")).toBe(true);
  });

  test("deleting a selected node while hidden only removes node references and keeps independent hidden edges", async () => {
    const { view, backend, currentNodes } = await mountVisibilityWorkspace();
    await clickNode("node-a");
    await pressWithShiftKey(async () => {
      const edge = edgeElement("node-d->node-e")!;
      await act(async () => {
        edge.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
        );
      });
      await waitFor(() => selectedEdgeIDs().includes("node-d->node-e"), "independent edge selected");
    });
    expect(selectedNodeIDs()).toEqual(["node-a"]);
    expect(selectedEdgeIDs()).toEqual(["node-d->node-e"]);

    await chooseVisibility(view, "hidden");
    await waitFor(() => selectedEdgeIDs().length === 0, "edge selection cleared");
    const callsBefore = backend.calls.length;
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvas.focus();
    });
    await pressKey(canvas, "Delete");
    await waitFor(
      () => !currentNodes().some((entry) => entry.node.id === "node-a"),
      "node deleted in backend",
    );
    await waitFor(
      () => !canvasStore.getState().nodes.some((node) => node.id === "node-a"),
      "node removed from canvas",
    );
    const deleteCall = backend.calls
      .slice(callsBefore)
      .find((call) => call.method === "Projects.DeleteCanvasSelection");
    expect(deleteCall).toBeDefined();
    expect(deleteCall!.args[1]).toEqual(["node-a"]);
    expect(deleteCall!.args[2]).toEqual([]);
    expect(canvasStore.getState().edges.map((edge) => edge.id).sort()).toEqual([
      "node-b->node-c",
      "node-c->node-d",
      "node-d->node-e",
    ]);
    expect(currentNodes().map((entry) => entry.node.id).sort()).toEqual([
      "node-b",
      "node-c",
      "node-d",
      "node-e",
    ]);

    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 3, "remaining edges visible after delete");
    expect(edgeExists("node-d->node-e")).toBe(true);
  });

  test("hidden mode marquee selection ignores hidden edges while node-only selection restores cleanly", async () => {
    const { view } = await mountVisibilityWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "edges hidden");

    const flow = view.container.querySelector<HTMLElement>(".react-flow");
    if (!flow) throw new Error("missing flow");
    flow.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 1000,
        bottom: 800,
        width: 1000,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const pane = flow.querySelector<HTMLElement>(".react-flow__pane");
    if (!pane) throw new Error("missing pane");
    await dispatchPointer(pane, "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 51,
      pointerType: "mouse",
      isPrimary: true,
      clientX: 20,
      clientY: 20,
    });
    await dispatchPointer(pane, "pointermove", {
      button: 0,
      buttons: 1,
      pointerId: 51,
      pointerType: "mouse",
      isPrimary: true,
      clientX: 960,
      clientY: 760,
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: 960,
          clientY: 760,
        }),
      );
    });
    await dispatchPointer(pane, "pointerup", {
      button: 0,
      buttons: 0,
      pointerId: 51,
      pointerType: "mouse",
      isPrimary: true,
      clientX: 960,
      clientY: 760,
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: 960,
          clientY: 760,
        }),
      );
    });
    await flushMicrotasks(3);
    expect(selectedEdgeIDs()).toEqual([]);
    expect(selectedNodeIDs().length).toBeGreaterThan(0);

    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvas.focus();
    });
    await pressKey(window, "Escape");
    await flushMicrotasks(2);
    expect(selectedNodeIDs()).toEqual([]);
    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 4, "edges restored");
    expect(selectedEdgeIDs()).toEqual([]);
  });

  test("focused mode shows selected node inputs and outputs, keeps selected edges visible after node deselect, and allows deletion", async () => {
    const { view, backend, currentNodes } = await mountVisibilityWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused with no selection hides all");

    await clickNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "focused node shows direct inputs and outputs",
    );

    await clickEdge("node-a->node-b");
    await waitFor(() => selectedNodeIDs().length === 0, "edge click deselects node");
    await waitFor(
      () => selectedEdgeIDs().includes("node-a->node-b"),
      "edge selected in focused mode",
    );
    expect(edgeExists("node-a->node-b")).toBe(true);
    expect(renderedEdgeIDs()).toEqual(["node-a->node-b", "node-b->node-c"]);
    expect(triggerLabel(view)).toBe("连线显示：仅当前节点");

    const callsBefore = backend.calls.length;
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvas.focus();
    });
    await pressKey(canvas, "Delete");
    await waitFor(
      () => !canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-b"),
      "focused edge deleted",
    );
    expect(
      currentNodes().find((entry) => entry.node.id === "node-b")?.node.node_references,
    ).toEqual([]);
    const deleteCall = backend.calls
      .slice(callsBefore)
      .find((call) => call.method === "Projects.DeleteCanvasSelection");
    expect(deleteCall).toBeDefined();
    expect(deleteCall!.args[1]).toEqual([]);
    expect(deleteCall!.args[2]).toEqual([
      { source_node_id: "node-a", target_node_id: "node-b", role: "", slot_index: -1 },
    ]);
    expect(renderedEdgeIDs()).toEqual(["node-b->node-c"]);

    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 3, "remaining edges visible in all mode");
  });

  test("focused mode multi-selection shows union of incident edges and restores unrelated edges in all mode", async () => {
    const { view } = await mountVisibilityWorkspace();
    await chooseVisibility(view, "focused");
    await clickNode("node-a");
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "single node edges");
    await shiftClickNode("node-b");
    await waitFor(() => selectedNodeIDs().length === 2, "multi selection");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "multi selection includes internal and boundary edges",
    );
    expect(edgeExists("node-c->node-d")).toBe(false);

    await chooseVisibility(view, "all");
    await waitFor(() => renderedEdgeIDs().length === 4, "all edges restored");
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b"]);
  });

  test("focused mode edge menu disconnects a visible selected edge and closes when its edge becomes non-interactive", async () => {
    const { view, backend, currentNodes } = await mountVisibilityWorkspace();
    await chooseVisibility(view, "focused");
    await clickNode("node-a");
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "focused single edge");
    await clickEdge("node-a->node-b");
    await waitFor(() => selectedNodeIDs().length === 0, "node deselected");

    await contextMenuEdge(view, "node-a->node-b");
    await click(view.byTestID("edge-context-disconnect"));
    await waitFor(
      () => !canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-b"),
      "edge disconnected",
    );
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.RemoveNodeReference" &&
          call.args[0] === "node-a" &&
          call.args[1] === "node-b",
      ),
    ).toBe(true);
    expect(
      currentNodes().find((entry) => entry.node.id === "node-b")?.node.node_references,
    ).toEqual([]);
    expect(renderedEdgeIDs()).toEqual([]);

    await clickNode("node-c");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-b->node-c,node-c->node-d",
      "node c incident edges",
    );
    await contextMenuEdge(view, "node-b->node-c");
    expect(view.queryTestID("edge-context-menu")).not.toBeNull();
    await clickNode("node-d");
    await waitFor(() => view.queryTestID("edge-context-menu") === null, "stale edge menu closed");
    expect(renderedEdgeIDs()).toEqual(["node-c->node-d", "node-d->node-e"]);
  });
});

function edgeExists(edgeID: string): boolean {
  return edgeElement(edgeID) !== null;
}
