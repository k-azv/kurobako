import { act } from "react";
import { beforeEach, describe, expect, test } from "bun:test";
import type { CanvasNode } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { dispatchPointer, flushMicrotasks, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const project = makeProject({ name: "聚合输出口" });

type Rect = { left: number; top: number; width: number; height: number };
let hits: Array<{ element: HTMLElement; rect: Rect }> = [];

function canvasNodes(): CanvasNode[] {
  return [
    makeCanvasNode({ node: { id: "node-a", name: "甲", type: "image" }, x: 80, y: 120, z_index: 1 }),
    makeCanvasNode({ node: { id: "node-b", name: "乙", type: "text" }, x: 420, y: 120, z_index: 2 }),
    makeCanvasNode({ node: { id: "node-c", name: "丙", type: "image" }, x: 80, y: 420, z_index: 3 }),
    makeCanvasNode({
      node: {
        id: "target",
        name: "目标",
        type: "image",
        node_references: [
          { source_node_id: "node-b", source_type: "text", current_asset_id: "" },
        ],
      },
      x: 900,
      y: 600,
      z_index: 4,
    }),
  ];
}

function baseHandle(method: string, _args: unknown[]): unknown | undefined {
  if (method === "Nodes.ListNodeVersions") return [];
  if (method === "Nodes.GetNodeConfig") return makeConfig();
  if (method === "Nodes.UpdateNodeConfig") return makeConfig();
  if (method === "Nodes.CommitPromptEdit") return makeConfig();
  return undefined;
}

async function mountCanvas(
  handle: (method: string, args: unknown[]) => unknown | Promise<unknown> = baseHandle,
) {
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes(),
    handle,
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-c"]')), "canvas nodes");
  return { backend, view };
}

function cardElement(nodeID: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-canvas-main-card="${nodeID}"]`);
  if (!element) throw new Error(`missing card ${nodeID}`);
  return element;
}

async function clickCard(nodeID: string): Promise<void> {
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
}

async function shiftClickCard(nodeID: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, shiftKey: true }),
    );
  });
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
}

async function selectMembers(...ids: string[]): Promise<void> {
  await clickCard(ids[0]!);
  for (const id of ids.slice(1)) await shiftClickCard(id);
  await waitFor(
    () => document.querySelectorAll(".react-flow__node.selected").length === ids.length,
    "multi selection",
  );
}

function selectedNodeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

function aggregatePort(view: Awaited<ReturnType<typeof mountCanvas>>["view"]): HTMLElement | null {
  return view.queryTestID("canvas-aggregate-port");
}

function stubRect(element: HTMLElement, box: Rect): void {
  element.getBoundingClientRect = () =>
    ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
      x: box.left,
      y: box.top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function installDropGeometry(targetID: string): void {
  const contains = (rect: Rect, px: number, py: number) =>
    px >= rect.left && px <= rect.left + rect.width && py >= rect.top && py <= rect.top + rect.height;
  const root = document.querySelector<HTMLElement>(".react-flow")!;
  const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
  const card = cardElement(targetID);
  const handle = document.querySelector<HTMLElement>(
    `[data-id="${targetID}"] .react-flow__handle.target`,
  )!;
  stubRect(root, { left: 0, top: 0, width: 1200, height: 800 });
  stubRect(pane, { left: 0, top: 0, width: 1200, height: 800 });
  stubRect(card, { left: 700, top: 300, width: 224, height: 126 });
  stubRect(handle, { left: 696, top: 358.5, width: 9, height: 9 });
  hits = [handle, card, pane, root].map((element) => ({
    element,
    rect: element.getBoundingClientRect(),
  }));
  document.elementsFromPoint = (px, py) =>
    hits.filter(({ rect }) => contains(rect, px, py)).map(({ element }) => element);
  document.elementFromPoint = (px, py) =>
    hits.find(({ rect }) => contains(rect, px, py))?.element ?? null;
}

let pointerSequence = 30;

async function dragAggregateWire(
  view: Awaited<ReturnType<typeof mountCanvas>>["view"],
  from: { clientX: number; clientY: number },
  to: { clientX: number; clientY: number },
): Promise<void> {
  const port = aggregatePort(view);
  if (!port) throw new Error("missing aggregate port");
  const pointerId = pointerSequence++;
  await dispatchPointer(port, "pointerdown", { button: 0, buttons: 1, pointerId, ...from });
  await dispatchPointer(window, "pointermove", { buttons: 1, pointerId, ...to });
  await dispatchPointer(window, "pointerup", { button: 0, pointerId, ...to });
}

beforeEach(() => {
  hits = [];
  const descriptors = {
    elementFromPoint: Object.getOwnPropertyDescriptor(document, "elementFromPoint"),
    elementsFromPoint: Object.getOwnPropertyDescriptor(document, "elementsFromPoint"),
  };
  registerCleanup(() => {
    for (const name of ["elementFromPoint", "elementsFromPoint"] as const) {
      const descriptor = descriptors[name];
      if (descriptor) Object.defineProperty(document, name, descriptor);
      else Reflect.deleteProperty(document, name);
    }
  });
});

describe("canvas aggregate output port", () => {
  test("renders only for multi selections in select mode and hides in hand mode", async () => {
    const { view } = await mountCanvas();
    expect(aggregatePort(view)).toBeNull();

    await selectMembers("node-a", "node-b");
    const port = aggregatePort(view);
    expect(port).not.toBeNull();
    expect(port!.textContent).toBe("2");
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "h" }));
    });
    await waitFor(
      () => document.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasTool === "hand",
      "hand mode",
    );
    expect(aggregatePort(view)).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "v" }));
    });
    await waitFor(() => aggregatePort(view) !== null, "port returns in select mode");
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b"]);

    await shiftClickCard("node-b");
    await waitFor(() => selectedNodeIDs().length === 1, "back to single selection");
    expect(aggregatePort(view)).toBeNull();
  });

  test("pressing and dragging from the port never clears or moves the selection", async () => {
    const { backend, view } = await mountCanvas();
    await selectMembers("node-a", "node-b");
    const before = selectedNodeIDs();

    const port = aggregatePort(view)!;
    const pointerId = 77;
    await dispatchPointer(port, "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId,
      clientX: 300,
      clientY: 200,
    });
    await waitFor(() => view.queryTestID("canvas-aggregate-wire") !== null, "wire preview");
    await dispatchPointer(window, "pointermove", {
      buttons: 1,
      pointerId,
      clientX: 320,
      clientY: 210,
    });
    await dispatchPointer(window, "pointerup", {
      button: 0,
      pointerId,
      clientX: 320,
      clientY: 210,
    });

    expect(view.queryTestID("canvas-aggregate-wire")).toBeNull();
    expect(selectedNodeIDs()).toEqual(before);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
    expect(backend.calls.some((call) => call.method === "Nodes.AddNodeReferences")).toBe(false);
    expect(backend.calls.some((call) => call.method === "Projects.UpdateNodePositions")).toBe(false);
  });

  test("Escape cancels the wire, keeps the selection, and never writes", async () => {
    const { backend, view } = await mountCanvas();
    await selectMembers("node-a", "node-b");
    const before = selectedNodeIDs();

    const port = aggregatePort(view)!;
    const pointerId = 78;
    await dispatchPointer(port, "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId,
      clientX: 300,
      clientY: 200,
    });
    await waitFor(() => view.queryTestID("canvas-aggregate-wire") !== null, "wire preview");
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      );
    });
    await waitFor(() => view.queryTestID("canvas-aggregate-wire") === null, "wire cancelled");

    expect(selectedNodeIDs()).toEqual(before);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
    expect(backend.calls.some((call) => call.method === "Nodes.AddNodeReferences")).toBe(false);
  });

  test("drops onto an external target with spatially ordered net sources and keeps the selection", async () => {
    const { backend, view } = await mountCanvas();
    await selectMembers("node-a", "node-b", "node-c");
    installDropGeometry("target");

    await dragAggregateWire(
      view,
      { clientX: 320, clientY: 210 },
      { clientX: 800, clientY: 350 },
    );

    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReferences"),
      "batch reference call",
    );
    const call = backend.calls.find((entry) => entry.method === "Nodes.AddNodeReferences")!;
    expect(call.args[0]).toEqual(["node-a", "node-c"]);
    expect(call.args[1]).toBe("target");
    await waitFor(() => aggregatePort(view) !== null, "port survives reload");
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b", "node-c"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
  });

  test("flushes the target config before writing the batch so the wiring stays the latest commit", async () => {
    const order: string[] = [];
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const { backend, view } = await mountCanvas(async (method, args) => {
      if (method === "Nodes.CommitPromptEdit") {
        order.push(method);
        await gate;
        return makeConfig();
      }
      if (method === "Nodes.AddNodeReferences") {
        order.push(method);
        return null;
      }
      return baseHandle(method, args);
    });

    await clickCard("target");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "target",
      "target generation panel",
    );
    const promptInput = view.byTestID<
      HTMLElement & {
        editor?: {
          commands: { setContent: (doc: unknown, options: { emitUpdate: boolean }) => void };
        };
      }
    >("configuration-prompt-input");
    await act(async () => {
      promptInput.editor!.commands.setContent(
        {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "快速编辑的目标提示词" }] }],
        },
        { emitUpdate: true },
      );
    });

    await clickCard("node-a");
    await shiftClickCard("node-b");
    await shiftClickCard("node-c");
    await waitFor(
      () => document.querySelectorAll(".react-flow__node.selected").length === 3,
      "three selected sources",
    );
    installDropGeometry("target");
    await dragAggregateWire(
      view,
      { clientX: 320, clientY: 210 },
      { clientX: 800, clientY: 350 },
    );

    await flushMicrotasks(3);
    expect(order).toEqual(["Nodes.CommitPromptEdit"]);
    expect(backend.calls.some((call) => call.method === "Nodes.AddNodeReferences")).toBe(false);

    releaseWrite();
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReferences"),
      "batch write after config flush",
    );
    expect(order).toEqual(["Nodes.CommitPromptEdit", "Nodes.AddNodeReferences"]);
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b", "node-c"]);
  });

  test("aborts the batch when the target config flush fails and keeps the pending input", async () => {
    const { backend, view } = await mountCanvas(async (method, args) => {
      if (method === "Nodes.CommitPromptEdit") throw new Error("提示词写入失败");
      return baseHandle(method, args);
    });

    await clickCard("target");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "target",
      "target generation panel",
    );
    const promptInput = view.byTestID<
      HTMLElement & {
        editor?: {
          commands: { setContent: (doc: unknown, options: { emitUpdate: boolean }) => void };
        };
      }
    >("configuration-prompt-input");
    await act(async () => {
      promptInput.editor!.commands.setContent(
        {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "无法保存的提示词" }] }],
        },
        { emitUpdate: true },
      );
    });

    await clickCard("node-a");
    await shiftClickCard("node-b");
    await shiftClickCard("node-c");
    await waitFor(
      () => document.querySelectorAll(".react-flow__node.selected").length === 3,
      "three selected sources",
    );
    installDropGeometry("target");
    await dragAggregateWire(
      view,
      { clientX: 320, clientY: 210 },
      { clientX: 800, clientY: 350 },
    );

    await waitFor(
      () =>
        (view.queryTestID("canvas-error")?.textContent ?? "").includes("提示词尚未保存"),
      "detached prompt failure",
    );
    expect(backend.calls.some((call) => call.method === "Nodes.AddNodeReferences")).toBe(false);
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b", "node-c"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
  });
});
