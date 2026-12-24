import { act } from "react";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CanvasNode, NodeConfig, NodeVersion, Position, Project } from "@/mygo";
import { canvasStore } from "@/features/canvas/canvasStore";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  setInput,
  waitFor,
  type RenderedView,
} from "./helpers/dom";
import {
  makeCanvasNode,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  makeProject,
  makeVersion,
  nodeReferenceSlot,
} from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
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

const DEFAULT_PROJECT = makeProject({ name: "聚焦连线上下文" });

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
        current_asset_id: "asset-b",
        selected_version_id: "ver-b1",
        version_count: 2,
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
  ];
}

function makeNodeCConfig(): NodeConfig {
  return makeConfig({
    revision: 3,
    expected_revision: 3,
    input_mode: "generate",
    prompt: [
      { type: "text", text: "参考 " },
      { type: "ref", slot_id: "slot-b", fallback_label: "乙" },
    ],
    references: [
      {
        ...nodeReferenceSlot(
          "node-b",
          "asset-b",
          "reference",
          makeMediaPreview({
            name: "乙.png",
            mime_type: "image/png",
            media_url: "/b.png",
          }),
        ),
        id: "slot-b",
      },
    ],
    evaluated: makeEvaluatedConfig({
      provider_name: "供应商",
      model_display_name: "模型",
      active_mode: "generate",
      modes: [
        makeInputMode({
          id: "generate",
          roles: { reference: ["image"] },
          role_meta: { reference: { fixed: false } },
          role_rules: {},
          limits: { image: 9 },
          max_total_media: 9,
        }),
      ],
    }),
  });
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

function nodeElement(nodeID: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(
    `.react-flow__node[data-id="${CSS.escape(nodeID)}"]`,
  );
  if (!element) throw new Error(`missing node ${nodeID}`);
  return element;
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

async function hoverNode(nodeID: string): Promise<void> {
  await act(async () => {
    const element = nodeElement(nodeID);
    element.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        cancelable: true,
        relatedTarget: document.body,
      }),
    );
    element.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
  });
}

async function unhoverNode(nodeID: string, relatedTarget: EventTarget | null = null): Promise<void> {
  await act(async () => {
    const element = nodeElement(nodeID);
    element.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        cancelable: true,
        relatedTarget,
      }),
    );
    element.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false, cancelable: true }));
  });
}

async function selectNodeName(nodeID: string): Promise<void> {
  const label = document.querySelector<HTMLElement>(`[data-testid="node-name-label-floating-${nodeID}"]`);
  if (!label) throw new Error(`missing node name ${nodeID}`);
  await act(async () => {
    label.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
  await waitFor(() => selectedNodeIDs().includes(nodeID), `select node ${nodeID}`);
}

async function openConfiguration(nodeID: string): Promise<void> {
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
  await waitFor(
    () => document.querySelector<HTMLElement>("[data-testid=node-configuration-dock]")?.dataset.nodeId === nodeID,
    `configuration dock ${nodeID}`,
  );
}

async function clickEdge(edgeID: string): Promise<void> {
  const edge = edgeElement(edgeID);
  if (!edge) throw new Error(`missing rendered edge ${edgeID}`);
  await act(async () => {
    edge.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await waitFor(() => selectedEdgeIDs().includes(edgeID), `select edge ${edgeID}`);
}

function flowRectStub(view: RenderedView): HTMLElement {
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
  return flow;
}

async function mountFocusedWorkspace(options: { project?: Project } = {}) {
  const project = options.project ?? DEFAULT_PROJECT;
  let canvasNodes = makeGraphNodes();
  const versions: NodeVersion[] = [
    makeVersion({
      id: "ver-b1",
      node_id: "node-b",
      version_number: 1,
      selected: true,
    }),
    makeVersion({
      id: "ver-b2",
      node_id: "node-b",
      version_number: 2,
    }),
  ];
  const configs: Record<string, NodeConfig> = { "node-c": makeNodeCConfig() };
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    configs,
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
        case "Nodes.ListNodeVersions":
          return structuredClone(String(args[0]) === "node-b" ? versions : []);
        case "Generation.ListModels":
          return [
            makeModelSummary({
              provider_id: "provider",
              provider_name: "供应商",
              model_id: "model",
              display_name: "模型",
              node_kind: "image",
            }),
          ];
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
  await waitFor(() => canvasStore.getState().edges.length === 3, "reconciled canvas edges");
  return { view, backend };
}

async function dispatchPaneWheel(
  view: RenderedView,
  options: { deltaY: number; clientX?: number; clientY?: number },
): Promise<void> {
  const pane = view.container.querySelector<HTMLElement>(".react-flow__pane");
  if (!pane) throw new Error("missing pane");
  await act(async () => {
    pane.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: options.deltaY,
        clientX: options.clientX ?? 240,
        clientY: options.clientY ?? 220,
      }),
    );
  });
}

describe("focused connection context and hover stability", () => {
  test("hover shows direct inputs and outputs in select and hand modes, ignores stale leave events, and hides again on leave", async () => {
    const { view } = await mountFocusedWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused idle hidden");

    await hoverNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "hover node-b shows incident edges",
    );

    const edge = edgeElement("node-a->node-b")!;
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
    await waitFor(() => Boolean(view.queryTestID("edge-context-menu")), "edge menu open");

    await hoverNode("node-c");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-b->node-c,node-c->node-d",
      "hover node-c switches incident edges",
    );
    await waitFor(() => view.queryTestID("edge-context-menu") === null, "stale edge menu closes");

    await unhoverNode("node-b", nodeElement("node-c"));
    await flushMicrotasks(2);
    expect(renderedEdgeIDs().join(",")).toBe("node-b->node-c,node-c->node-d");

    await unhoverNode("node-c");
    await waitFor(() => renderedEdgeIDs().length === 0, "leave hides incident edges");

    await click(view.byTestID("canvas-tool-hand"));
    await waitFor(() => view.byTestID("canvas-tool-hand").getAttribute("aria-pressed") === "true", "hand mode");
    await hoverNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "hand mode hover shows incident edges",
    );
    await unhoverNode("node-b");
    await waitFor(() => renderedEdgeIDs().length === 0, "hand mode leave hides edges");
  });

  test("keyboard focus follows node controls without flicker, switches across nodes, and clears on leave or window blur", async () => {
    const { view } = await mountFocusedWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused idle hidden");

    await act(async () => {
      cardElement("node-b").focus();
    });
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "card focus shows node-b edges",
    );

    const renameTrigger = view.byTestID<HTMLButtonElement>("node-name-label-floating-node-b");
    await act(async () => {
      renameTrigger.focus();
    });
    await flushMicrotasks(2);
    expect(document.activeElement).toBe(renameTrigger);
    expect(renderedEdgeIDs().join(",")).toBe("node-a->node-b,node-b->node-c");

    const versionTrigger = view.byTestID<HTMLButtonElement>("version-trigger-node-b");
    await act(async () => {
      versionTrigger.focus();
    });
    await flushMicrotasks(2);
    expect(document.activeElement).toBe(versionTrigger);
    expect(renderedEdgeIDs().join(",")).toBe("node-a->node-b,node-b->node-c");

    await act(async () => {
      view.byTestID<HTMLButtonElement>("node-name-label-floating-node-c").focus();
    });
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-b->node-c,node-c->node-d",
      "focus switch to node-c",
    );

    await act(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await waitFor(() => renderedEdgeIDs().length === 0, "focus leave hides edges");

    await hoverNode("node-d");
    await waitFor(() => renderedEdgeIDs().join(",") === "node-c->node-d", "hover before blur");
    await act(async () => {
      cardElement("node-b").focus();
    });
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c,node-c->node-d",
      "hover and focus union",
    );
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => renderedEdgeIDs().length === 0, "window blur clears focus and hover");

    await hoverNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "hover recovers after blur",
    );
  });

  test("generation panel keeps its node edges visible and prompt reference hover/focus highlights the incoming edge", async () => {
    const { view } = await mountFocusedWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused idle hidden");

    await openConfiguration("node-c");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-b->node-c,node-c->node-d",
      "configuration node edges stay visible",
    );
    await clickEdge("node-c->node-d");
    await waitFor(() => selectedNodeIDs().length === 0, "edge click deselects node");
    expect(
      document.querySelector<HTMLElement>("[data-testid=node-configuration-dock]")?.dataset.nodeId,
    ).toBe("node-c");
    expect(renderedEdgeIDs().join(",")).toBe("node-b->node-c,node-c->node-d");

    await waitFor(
      () =>
        Boolean(
          document.querySelector<HTMLElement>(
            '[data-testid="prompt-ref-pill"][data-slot-id="slot-b"]',
          ),
        ),
      "prompt ref pill",
    );
    const pill = document.querySelector<HTMLElement>(
      '[data-testid="prompt-ref-pill"][data-slot-id="slot-b"]',
    )!;
    expect(pill.dataset.valid).toBe("true");

    await act(async () => {
      pill.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      pill.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    });
    await waitFor(
      () => Boolean(edgeElement("node-b->node-c")?.classList.contains("is-ref-highlighted")),
      "hover prompt ref highlights incoming edge",
    );
    await act(async () => {
      pill.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      pill.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    });
    await waitFor(
      () => !edgeElement("node-b->node-c")?.classList.contains("is-ref-highlighted"),
      "leaving prompt ref clears highlight",
    );

    await act(async () => {
      pill.focus();
    });
    await waitFor(
      () => Boolean(edgeElement("node-b->node-c")?.classList.contains("is-ref-highlighted")),
      "focus prompt ref highlights incoming edge",
    );
    await act(async () => {
      pill.blur();
    });
    await waitFor(
      () => !edgeElement("node-b->node-c")?.classList.contains("is-ref-highlighted"),
      "blurring prompt ref clears highlight",
    );
    expect(renderedEdgeIDs().join(",")).toBe("node-b->node-c,node-c->node-d");

    const dock = view.byTestID<HTMLElement>("node-configuration-dock");
    await act(async () => {
      dock.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(() => view.queryTestID("node-configuration-dock") === null, "configuration closes");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-c->node-d",
      "closing panel hides configuration-only edges and keeps the selected edge",
    );
  });

  test("expanded version selector keeps its node edges visible until collapsed", async () => {
    const { view } = await mountFocusedWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused idle hidden");

    await click(view.byTestID("version-trigger-node-b"));
    await waitFor(() => Boolean(view.queryTestID("version-strip-node-b")), "version strip expanded");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "expanded version selector shows node edges",
    );

    await click(view.byTestID("version-collapse-node-b"));
    await waitFor(() => view.queryTestID("version-strip-node-b") === null, "version strip collapsed");
    await flushMicrotasks(2);
    await waitFor(() => renderedEdgeIDs().length === 0, "collapsed version selector hides edges");
  });

  test("canvas search locating a node shows its incident edges in focused mode", async () => {
    const { view } = await mountFocusedWorkspace();
    const canvas = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused idle hidden");

    await act(async () => {
      canvas.focus();
    });
    await pressKey(window, "f", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("canvas-search-bar")), "search bar opens");
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    expect(document.activeElement).toBe(input);
    await setInput(input, "乙");
    await waitFor(() => selectedNodeIDs().join(",") === "node-b", "search selects node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "search-selected node shows incident edges",
    );
    expect(view.queryTestID("node-configuration-dock")).toBeNull();

    await pressKey(input, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "search closes");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-b",
      "focus hands off to located card",
    );
    expect(renderedEdgeIDs().join(",")).toBe("node-a->node-b,node-b->node-c");
  });

  test("single and continuous wheel panning suppress hover edges until the pan timer ends", async () => {
    const { view } = await mountFocusedWorkspace();
    await chooseVisibility(view, "focused");
    await hoverNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "hover before wheel",
    );
    const clock = installFakeClock(100);

    await dispatchPaneWheel(view, { deltaY: 80 });
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(140);
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(20);
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "single wheel end restores hover",
    );

    await dispatchPaneWheel(view, { deltaY: 60 });
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(100);
    expect(renderedEdgeIDs()).toEqual([]);
    await dispatchPaneWheel(view, { deltaY: 60 });
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(100);
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(60);
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "continuous wheel end restores hover",
    );
  });

  test("pointer panning suppresses hover and overlapping wheel timer end does not release active drag panning", async () => {
    const { view } = await mountFocusedWorkspace();
    const flow = flowRectStub(view);
    const pane = flow.querySelector<HTMLElement>(".react-flow__pane");
    if (!pane) throw new Error("missing pane");
    await chooseVisibility(view, "focused");
    await click(view.byTestID("canvas-tool-hand"));
    await hoverNode("node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "hover before pointer pan",
    );
    const clock = installFakeClock(100);

    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: 1,
          clientX: 300,
          clientY: 300,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: 1,
          clientX: 330,
          clientY: 318,
        }),
      );
    });
    await waitFor(
      () => view.container.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasPanning === "true",
      "pointer panning active",
    );
    expect(renderedEdgeIDs()).toEqual([]);

    await dispatchPaneWheel(view, { deltaY: 70 });
    expect(renderedEdgeIDs()).toEqual([]);
    await clock.advance(160);
    expect(renderedEdgeIDs()).toEqual([]);

    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: 0,
          clientX: 330,
          clientY: 318,
        }),
      );
    });
    await waitFor(
      () => view.container.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasPanning !== "true",
      "pointer panning cleared",
    );
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "pointer pan release restores hover",
    );
  });

  test("node drag and multi selection drag suppress hovering over other nodes until the drag ends", async () => {
    const { view } = await mountFocusedWorkspace();
    flowRectStub(view);
    await chooseVisibility(view, "focused");
    await selectNodeName("node-a");
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "selected node edges");

    const card = cardElement("node-a");
    const fireMouse = async (
      target: EventTarget,
      type: "mousedown" | "mousemove" | "mouseup",
      clientX: number,
      clientY: number,
    ) => {
      await act(async () => {
        target.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            view: window,
            button: 0,
            buttons: type === "mouseup" ? 0 : 1,
            clientX,
            clientY,
          }),
        );
      });
    };
    await fireMouse(card, "mousedown", 100, 100);
    await fireMouse(window, "mousemove", 108, 108);
    await waitFor(() => nodeElement("node-a").classList.contains("dragging"), "node drag active");
    await hoverNode("node-c");
    await flushMicrotasks(2);
    expect(renderedEdgeIDs().join(",")).toBe("node-a->node-b");
    await unhoverNode("node-c");
    await fireMouse(window, "mouseup", 140, 130);
    await waitFor(() => !nodeElement("node-a").classList.contains("dragging"), "node drag ended");
    await waitFor(() => renderedEdgeIDs().join(",") === "node-a->node-b", "post drag edges stable");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
      );
    });
    await act(async () => {
      cardElement("node-b").dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, shiftKey: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
      );
    });
    await waitFor(() => selectedNodeIDs().join(",") === "node-a,node-b", "multi selection");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "multi selection union edges",
    );

    const hit = view.byTestID("canvas-multi-selection-hit");
    await dispatchPointer(hit, "pointerdown", {
      button: 0,
      pointerId: 17,
      clientX: 300,
      clientY: 150,
    });
    await dispatchPointer(hit, "pointermove", {
      pointerId: 17,
      buttons: 1,
      clientX: 360,
      clientY: 180,
    });
    await waitFor(
      () => (canvasStore.getState().nodes.find((node) => node.id === "node-a")?.position.x ?? 0) > 120,
      "frame drag active",
    );
    await hoverNode("node-c");
    await flushMicrotasks(2);
    expect(renderedEdgeIDs().join(",")).toBe("node-a->node-b,node-b->node-c");
    await unhoverNode("node-c");
    await dispatchPointer(hit, "pointerup", {
      button: 0,
      pointerId: 17,
      clientX: 360,
      clientY: 180,
    });
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "post frame drag edges stable",
    );
  });
});
