import { act, createElement, StrictMode } from "react";
import { afterEach, beforeEach } from "bun:test";
import type { CanvasNode, NodeConfig, Position, Project, UndoResult } from "@/mygo";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { canvasStore } from "@/features/canvas/canvasStore";
import { Workspace } from "@/features/workspace/Workspace";
import { createWorkspaceBackend } from "./coordinators";
import { flushMicrotasks, render, waitFor, type RenderedView } from "./dom";
import { makeCanvasNode, makeConfig, makeNode, makeProject } from "./factories";
import { registerCleanup } from "../setup";

export const feedbackProject = makeProject({ name: "画布连线反馈" });

const LAYOUT: Record<string, { left: number; top: number; width: number; height: number }> = {
  "node-a": { left: 60, top: 100, width: 224, height: 126 },
  "node-b": { left: 380, top: 100, width: 224, height: 126 },
  "node-c": { left: 60, top: 360, width: 224, height: 126 },
  "node-d": { left: 380, top: 360, width: 224, height: 126 },
};
const NODE_WIDTH = 224;
const NODE_HEIGHT = 126;
const HANDLE_SIZE = 9;

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface HitOverlay {
  element: Element;
  rect: Rect;
}

let overlays: HitOverlay[] = [];
let documentDescriptors: {
  elementFromPoint: PropertyDescriptor | undefined;
  elementsFromPoint: PropertyDescriptor | undefined;
} | null = null;

const originalResizeObserver = globalThis.ResizeObserver;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function rectContains(rect: Rect, pointX: number, pointY: number): boolean {
  return (
    pointX >= rect.left &&
    pointX <= rect.left + rect.width &&
    pointY >= rect.top &&
    pointY <= rect.top + rect.height
  );
}

function asDOMRect(rect: Rect): DOMRect {
  return {
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  } as DOMRect;
}

function stubRect(element: Element, rect: Rect): void {
  element.getBoundingClientRect = () => asDOMRect(rect);
}

function nodeRect(nodeID: string): Rect {
  const rect = LAYOUT[nodeID];
  if (!rect) throw new Error(`missing layout for ${nodeID}`);
  return rect;
}

export function handlePoint(nodeID: string, handleType: "source" | "target") {
  const rect = nodeRect(nodeID);
  return {
    x: handleType === "source" ? rect.left + rect.width : rect.left,
    y: rect.top + rect.height / 2,
  };
}

export function cardPoint(nodeID: string) {
  const rect = nodeRect(nodeID);
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

export function magneticPoint(nodeID: string) {
  const rect = nodeRect(nodeID);
  return { x: rect.left - 10, y: rect.top + rect.height / 2 };
}

function handleRect(nodeID: string, handleType: "source" | "target"): Rect {
  const point = handlePoint(nodeID, handleType);
  return {
    left: point.x - HANDLE_SIZE / 2,
    top: point.y - HANDLE_SIZE / 2,
    width: HANDLE_SIZE,
    height: HANDLE_SIZE,
  };
}

function elementSize(element: Element, axis: "width" | "height"): number | null {
  if (!(element instanceof Element)) return null;
  if (element.classList.contains("react-flow__node"))
    return axis === "width" ? NODE_WIDTH : NODE_HEIGHT;
  if (element.classList.contains("react-flow__handle")) return HANDLE_SIZE;
  return null;
}

export function prepareCanvasFeedbackTestEnvironment(): void {
  beforeEach(() => {
    resizeObservers.length = 0;
    overlays = [];
    documentDescriptors = {
      elementFromPoint: Object.getOwnPropertyDescriptor(document, "elementFromPoint"),
      elementsFromPoint: Object.getOwnPropertyDescriptor(document, "elementsFromPoint"),
    };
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
    if (documentDescriptors) {
      for (const name of ["elementFromPoint", "elementsFromPoint"] as const) {
        const descriptor = documentDescriptors[name];
        if (descriptor) Object.defineProperty(document, name, descriptor);
        else Reflect.deleteProperty(document, name);
      }
      documentDescriptors = null;
    }
  });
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

export async function flushResizeObservers(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    await act(async () => {
      for (const observer of Array.from(resizeObservers)) {
        const targets = Array.from(observer.targets);
        if (targets.length === 0) continue;
        observer.callback(targets.map(makeResizeEntry), {
          targets: Array.from(observer.targets),
        } as unknown as ResizeObserver);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export function cardElement(nodeID: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-canvas-main-card="${nodeID}"]`);
  if (!element) throw new Error(`missing card ${nodeID}`);
  return element;
}

export function handleElement(nodeID: string, handleType: "source" | "target"): HTMLElement {
  const node = document.querySelector<HTMLElement>(
    `.react-flow__node[data-id="${CSS.escape(nodeID)}"]`,
  );
  if (!node) throw new Error(`missing node element ${nodeID}`);
  const element = node.querySelector<HTMLElement>(`.react-flow__handle.${handleType}`);
  if (!element) throw new Error(`missing ${handleType} handle for ${nodeID}`);
  return element;
}

function installGeometry(): void {
  const root = document.querySelector<HTMLElement>(".react-flow")!;
  const renderer = document.querySelector<HTMLElement>(".react-flow__renderer");
  const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
  // 画布视口向四周留出超过自动平移边距的空间，避免靠近左侧的 magneticPoint 在静态几何桩下持续触发自动平移
  const flowRect: Rect = { left: -100, top: -100, width: 1400, height: 1000 };
  stubRect(root, flowRect);
  if (renderer) stubRect(renderer, flowRect);
  stubRect(pane, flowRect);
  for (const nodeID of Object.keys(LAYOUT)) {
    const node = document.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${CSS.escape(nodeID)}"]`,
    );
    if (!node) continue;
    const rect = nodeRect(nodeID);
    stubRect(node, rect);
    const card = node.querySelector<HTMLElement>("[data-canvas-main-card]");
    if (card) stubRect(card, rect);
    const source = node.querySelector<HTMLElement>(".react-flow__handle.source");
    if (source) stubRect(source, handleRect(nodeID, "source"));
    const target = node.querySelector<HTMLElement>(".react-flow__handle.target");
    if (target) stubRect(target, handleRect(nodeID, "target"));
  }
  const elementsAt = (pointX: number, pointY: number): Element[] => {
    const stack: Element[] = [];
    for (const overlay of overlays) {
      if (rectContains(overlay.rect, pointX, pointY)) stack.push(overlay.element);
    }
    for (const nodeID of Object.keys(LAYOUT)) {
      const source = document.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${CSS.escape(nodeID)}"] .react-flow__handle.source`,
      );
      const target = document.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${CSS.escape(nodeID)}"] .react-flow__handle.target`,
      );
      const card = document.querySelector<HTMLElement>(
        `[data-canvas-main-card="${CSS.escape(nodeID)}"]`,
      );
      if (source && rectContains(handleRect(nodeID, "source"), pointX, pointY)) stack.push(source);
      if (target && rectContains(handleRect(nodeID, "target"), pointX, pointY)) stack.push(target);
      if (card && rectContains(nodeRect(nodeID), pointX, pointY)) stack.push(card);
    }
    if (rectContains(flowRect, pointX, pointY)) stack.push(pane, root);
    return stack;
  };
  document.elementsFromPoint = (pointX: number, pointY: number) => elementsAt(pointX, pointY);
  document.elementFromPoint = (pointX: number, pointY: number) =>
    elementsAt(pointX, pointY)[0] ?? null;
}

function addOverlayHit(element: Element, point: { x: number; y: number }): void {
  overlays.push({
    element,
    rect: { left: point.x - 4, top: point.y - 4, width: 8, height: 8 },
  });
}

export function overlayFeedbackEdge(edgeID: string, point: { x: number; y: number }): void {
  const edge = edgeElement(edgeID);
  if (!edge) throw new Error(`missing feedback edge ${edgeID}`);
  const path = edge.querySelector(".react-flow__edge-path") ?? edge;
  addOverlayHit(path, point);
}

function reference(sourceNodeID: string) {
  return { source_node_id: sourceNodeID, source_type: "image", current_asset_id: "" };
}

export function feedbackGraphNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({ id: "node-a", name: "甲", type: "image" }),
      x: 60,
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
      x: 380,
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
      x: 60,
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
      x: 380,
      y: 360,
      z_index: 4,
    }),
  ];
}

export interface FeedbackBackendOptions {
  project?: Project;
  nodes?: CanvasNode[];
  config?: NodeConfig;
  beforeAddReferences?: (sources: string[], target: string) => Promise<void> | void;
  beforeGetCanvas?: () => Promise<void> | void;
  handleOverride?: (
    method: string,
    args: unknown[],
    state: { getNodes: () => CanvasNode[]; setNodes: (next: CanvasNode[]) => void },
  ) => Promise<{ value: unknown } | undefined> | { value: unknown } | undefined;
  undoResult?: () => UndoResult | undefined;
  redoResult?: () => UndoResult | undefined;
  strict?: boolean;
}

export async function mountFeedbackWorkspace(options: FeedbackBackendOptions = {}) {
  const project = options.project ?? feedbackProject;
  let canvasNodes = structuredClone(options.nodes ?? feedbackGraphNodes());
  const addReferences = (sources: string[], target: string) => {
    canvasNodes = canvasNodes.map((entry) => {
      if (entry.node.id !== target) return entry;
      const refs = [...(entry.node.node_references ?? [])];
      for (const source of sources) {
        if (!refs.some((slot) => slot.source_node_id === source)) refs.push(reference(source));
      }
      return { ...entry, node: { ...entry.node, node_references: refs } };
    });
  };
  const removeReference = (source: string, target: string) => {
    canvasNodes = canvasNodes.map((entry) => {
      if (entry.node.id !== target) return entry;
      const refs = (entry.node.node_references ?? []).filter(
        (slot) => slot.source_node_id !== source,
      );
      return { ...entry, node: { ...entry.node, node_references: refs } };
    });
  };
  let notifyResourceChange: (nodeID: string) => void = () => {};
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (options.handleOverride) {
        const overridden = await options.handleOverride(method, args, {
          getNodes: () => canvasNodes,
          setNodes: (next) => {
            canvasNodes = next;
          },
        });
        if (overridden) return overridden.value;
      }
      switch (method) {
        case "Projects.GetCanvas":
          await options.beforeGetCanvas?.();
          return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
        case "Nodes.GetNode": {
          const found = canvasNodes.find((entry) => entry.node.id === String(args[0]))?.node;
          if (!found) throw new Error(`node not found: ${String(args[0])}`);
          return structuredClone(found);
        }
        case "Nodes.AddNodeReference": {
          const source = String(args[0]);
          const target = String(args[1]);
          await options.beforeAddReferences?.([source], target);
          addReferences([source], target);
          return null;
        }
        case "Nodes.AddNodeReferences": {
          const sources = args[0] as string[];
          const target = String(args[1]);
          await options.beforeAddReferences?.(sources, target);
          addReferences(sources, target);
          return null;
        }
        case "Nodes.AddPickerNodeReference": {
          const source = String(args[0]);
          const target = String(args[1]);
          addReferences([source], target);
          const base = structuredClone(options.config ?? makeConfig());
          const existing = base.references.find(
            (slot) => slot.kind === "node_reference" && slot.source_node_id === source,
          );
          const slotID = existing?.id ?? `slot-${source}`;
          const updatedConfig = {
            ...base,
            revision: base.revision + 1,
            expected_revision: base.revision + 1,
            references: existing
              ? base.references
              : [
                  ...base.references,
                  {
                    id: slotID,
                    kind: "node_reference" as const,
                    source_node_id: source,
                    asset_id: "",
                    role: "reference",
                  },
                ],
          };
          queueMicrotask(() => notifyResourceChange(target));
          return { config: updatedConfig, slot_id: slotID };
        }
        case "Nodes.RemoveNodeReference":
          removeReference(String(args[0]), String(args[1]));
          return null;
        case "Nodes.ListNodeVersions":
          return [];
        case "Nodes.GetNodeConfig":
          return structuredClone(options.config ?? makeConfig());
        case "Nodes.UpdateNodeConfig":
        case "Nodes.CommitPromptEdit":
          return makeConfig();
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
        case "Projects.UpdateNodePositions": {
          const positions = args[1] as Position[];
          canvasNodes = canvasNodes.map((entry) => {
            const position = positions.find((candidate) => candidate.id === entry.node.id);
            if (!position) return entry;
            return { ...entry, x: position.x, y: position.y, z_index: position.z_index };
          });
          return [];
        }
        case "Undo.Undo": {
          const result = options.undoResult?.();
          if (result) return structuredClone(result);
          return {
            applied: false,
            state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
          };
        }
        case "Undo.Redo": {
          const result = options.redoResult?.();
          if (result) return structuredClone(result);
          return {
            applied: false,
            state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
          };
        }
        default:
          return undefined;
      }
    },
  });
  notifyResourceChange = (nodeID) => {
    backend.emit("resourceChanged", {
      resource: "node",
      id: nodeID,
      kind: "updated",
      revision: 7,
    });
  };
  const restoreMygo = () => {
    if ((globalThis as { mygo?: unknown }).mygo === backend.mygo) {
      Reflect.deleteProperty(globalThis, "mygo");
    }
  };
  Object.assign(globalThis, { mygo: backend.mygo });
  const unregisterMygo = registerCleanup(restoreMygo);
  const element = createElement(
    SettingsModalProvider,
    null,
    createElement(Workspace, { project, onBack: () => {} }),
  );
  const view = await render(options.strict ? createElement(StrictMode, null, element) : element);
  const originalUnmount = view.unmount;
  const mountedView: RenderedView = {
    ...view,
    unmount: async () => {
      try {
        await originalUnmount();
      } finally {
        unregisterMygo();
        restoreMygo();
      }
    },
  };
  await waitFor(
    () => document.querySelectorAll(".react-flow__node").length === canvasNodes.length,
    "canvas nodes",
  );
  installGeometry();
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await flushResizeObservers();
    if (document.querySelectorAll(".react-flow__handle.source").length >= canvasNodes.length) break;
  }
  const expectedEdges = canvasNodes.reduce(
    (total, entry) => total + (entry.node.node_references?.length ?? 0),
    0,
  );
  await waitFor(() => canvasStore.getState().edges.length === expectedEdges, "canvas edges");
  return {
    view: mountedView,
    backend,
    currentNodes: () => canvasNodes,
    setNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
    graphNodes: () => canvasNodes,
  };
}

export async function chooseVisibility(
  view: RenderedView,
  mode: "all" | "focused" | "hidden",
): Promise<void> {
  if (!view.queryTestID("canvas-connection-visibility-menu")) {
    await act(async () => {
      view.byTestID("canvas-connection-visibility-trigger").click();
    });
    await waitFor(
      () => Boolean(view.queryTestID("canvas-connection-visibility-menu")),
      "visibility menu open",
    );
  }
  await act(async () => {
    view.byTestID(`canvas-connection-visibility-${mode}`).click();
  });
  await waitFor(
    () => !view.queryTestID("canvas-connection-visibility-menu"),
    `visibility menu closed after ${mode}`,
  );
}

export function renderedEdgeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__edge"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

export function edgeElement(edgeID: string): SVGGElement | null {
  return document.querySelector<SVGGElement>(`.react-flow__edge[data-id="${CSS.escape(edgeID)}"]`);
}

export function edgeClasses(edgeID: string): string[] {
  const edge = edgeElement(edgeID);
  if (!edge) throw new Error(`missing rendered edge ${edgeID}`);
  return Array.from(edge.classList);
}

export function selectedNodeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

export async function clickCard(nodeID: string): Promise<void> {
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
  await waitFor(() => selectedNodeIDs().includes(nodeID), `select node ${nodeID}`);
}

export async function shiftClickCard(nodeID: string): Promise<void> {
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

export async function selectMembers(...nodeIDs: string[]): Promise<void> {
  await clickCard(nodeIDs[0]!);
  for (const nodeID of nodeIDs.slice(1)) await shiftClickCard(nodeID);
  await waitFor(
    () => selectedNodeIDs().length === nodeIDs.length,
    `multi selection ${nodeIDs.join(",")}`,
  );
}

export async function dispatchMouse(
  target: EventTarget,
  type: string,
  point: { x: number; y: number },
  extra: MouseEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 0,
        clientX: point.x,
        clientY: point.y,
        ...extra,
      }),
    );
  });
}

export async function beginNodeDrag(
  nodeID: string,
  handleType: "source" | "target",
  to: { x: number; y: number },
): Promise<void> {
  const from = handlePoint(nodeID, handleType);
  await dispatchMouse(handleElement(nodeID, handleType), "mousedown", from, { buttons: 1 });
  await dispatchMouse(document, "mousemove", to, { buttons: 1 });
  await flushMicrotasks(2);
}

export async function releaseNodeDrag(at: { x: number; y: number }): Promise<void> {
  await dispatchMouse(document, "mouseup", at, { buttons: 0 });
  await flushMicrotasks(3);
}

export async function dispatchPointer(
  target: EventTarget,
  type: string,
  init: PointerEventInit & MouseEventInit = {},
): Promise<void> {
  await act(async () => {
    const event =
      typeof PointerEvent === "function"
        ? new PointerEvent(type, { bubbles: true, cancelable: true, ...init })
        : new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
  });
}

let aggregatePointerSequence = 300;

export async function beginAggregateDrag(
  view: RenderedView,
  point: { x: number; y: number },
): Promise<number> {
  const port = view.byTestID("canvas-aggregate-port");
  const pointerId = aggregatePointerSequence++;
  await dispatchPointer(port, "pointerdown", {
    button: 0,
    buttons: 1,
    pointerId,
    clientX: point.x,
    clientY: point.y,
  });
  await flushMicrotasks(1);
  return pointerId;
}

export async function moveAggregateDrag(
  pointerId: number,
  point: { x: number; y: number },
): Promise<void> {
  await dispatchPointer(window, "pointermove", {
    button: 0,
    buttons: 1,
    pointerId,
    clientX: point.x,
    clientY: point.y,
  });
  await flushMicrotasks(2);
}

export async function releaseAggregateDrag(
  pointerId: number,
  point: { x: number; y: number },
): Promise<void> {
  await dispatchPointer(window, "pointerup", {
    button: 0,
    buttons: 0,
    pointerId,
    clientX: point.x,
    clientY: point.y,
  });
  await flushMicrotasks(3);
}

export async function switchTool(view: RenderedView, tool: "select" | "hand"): Promise<void> {
  await act(async () => {
    view.byTestID(`canvas-tool-${tool}`).click();
  });
  await waitFor(
    () => document.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasTool === tool,
    `tool mode ${tool}`,
  );
}

export async function dispatchEscape(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
    );
  });
  await flushMicrotasks(2);
}

export async function dispatchWindowBlur(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });
  await flushMicrotasks(2);
}

export function mockReducedMotion(initial: boolean) {
  let matches = initial;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const original = window.matchMedia;
  const list = {
    media: "(prefers-reduced-motion: reduce)",
    get matches() {
      return matches;
    },
    onchange: null,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
      listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
      listeners.delete(listener),
    addListener: (listener: (event: MediaQueryListEvent) => void) => listeners.add(listener),
    removeListener: (listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener),
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;
  window.matchMedia = ((query: string) =>
    query === "(prefers-reduced-motion: reduce)"
      ? list
      : original.call(window, query)) as typeof window.matchMedia;
  registerCleanup(() => {
    window.matchMedia = original;
  });
  return {
    setMatches: async (next: boolean) => {
      matches = next;
      const event = new MediaQueryListEvent("change", { matches: next, media: list.media });
      await act(async () => {
        for (const listener of Array.from(listeners)) listener(event);
      });
    },
  };
}
