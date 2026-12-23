import { act } from "react";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CanvasNode, Position } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeProject } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const project = makeProject({ name: "多选边界" });

function canvasNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: {
        id: "node-left",
        name: "左卡",
        type: "image",
        version_count: 2,
        media: makeMediaPreview({ name: "左卡.png", media_url: "/left.png", width: 1600, height: 900 }),
      },
      x: 80,
      y: 120,
      z_index: 1,
    }),
    makeCanvasNode({
      node: { id: "node-mid", name: "中卡", type: "image" },
      x: 420,
      y: 120,
      z_index: 2,
    }),
    makeCanvasNode({
      node: { id: "node-right", name: "右卡", type: "image" },
      x: 760,
      y: 120,
      z_index: 3,
    }),
  ];
}

async function mountCanvas() {
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes(),
    handle: async (method) => {
      if (method === "Nodes.ListNodeVersions") return [];
      if (method === "Projects.UpdateNodePositions") return [];
      return undefined;
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-right"]')), "canvas nodes");
  return { backend, view };
}

function cardElement(nodeID: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-canvas-main-card="${nodeID}"]`);
  if (!element) throw new Error(`missing card ${nodeID}`);
  return element;
}

async function clickCard(nodeID: string, init: MouseEventInit = {}): Promise<void> {
  await act(async () => {
    cardElement(nodeID).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...init }),
    );
  });
}

async function shiftClickCard(nodeID: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await clickCard(nodeID, { shiftKey: true });
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Shift" }),
    );
  });
  await flushMicrotasks();
}

function selectedNodeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected")).map(
    (element) => element.dataset.id ?? "",
  );
}

function configurationNodeID(view: Awaited<ReturnType<typeof mountWorkspace>>): string | null {
  return view.queryTestID("node-configuration-dock")?.dataset.nodeId ?? null;
}

describe("canvas multi selection boundaries", () => {
  test("modifier clicks and marquee selection share one selected-count driven frame", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "modifier multi selection");
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
    expect(view.queryTestID("canvas-multi-selection-hit")).not.toBeNull();

    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 1, "modifier deselect");
    expect(selectedNodeIDs()).toEqual(["node-left"]);
    expect(view.queryTestID("canvas-multi-selection")).toBeNull();
    expect(view.queryTestID("canvas-multi-selection-hit")).toBeNull();
  });

  test("modifier add closes the open generation panel and deselecting to one keeps it closed", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await waitFor(() => configurationNodeID(view) === "node-left", "panel for left node");

    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "added right node");
    expect(configurationNodeID(view)).toBeNull();

    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 1, "removed right node");
    expect(selectedNodeIDs()).toEqual(["node-left"]);
    expect(configurationNodeID(view)).toBeNull();
  });

  test("modifier toggles nodes inside the bounding box without switching panels", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    await shiftClickCard("node-mid");
    await waitFor(() => selectedNodeIDs().length === 3, "middle node added");
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-mid", "node-right"]);
    expect(configurationNodeID(view)).toBeNull();
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();

    await shiftClickCard("node-mid");
    await waitFor(() => selectedNodeIDs().length === 2, "middle node removed");
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
  });

  test("plain click on a selected member collapses to that node and opens its panel", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    await clickCard("node-left");
    await waitFor(() => selectedNodeIDs().length === 1, "collapsed to single selection");
    expect(selectedNodeIDs()).toEqual(["node-left"]);
    expect(view.queryTestID("canvas-multi-selection")).toBeNull();
    expect(configurationNodeID(view)).toBe("node-left");
  });

  test("right click on a selected member opens the multi selection menu and keeps the members", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    const card = cardElement("node-left");
    await act(async () => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 120,
          clientY: 160,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("selection-context-menu")),
      "selection context menu",
    );
    expect(view.queryTestID("node-context-menu")).toBeNull();
    expect(view.byTestID("selection-context-delete").textContent).toContain("删除 2 个节点");
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();
  });

  test("right click on the multi selection frame opens the same multi selection menu", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    const frame = view.byTestID("canvas-multi-selection");
    await act(async () => {
      frame.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 400,
          clientY: 180,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("selection-context-menu")),
      "frame selection menu",
    );
    expect(view.byTestID("selection-context-delete").textContent).toContain("删除 2 个节点");
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
  });

  test("Escape without an upper layer clears the multi selection", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      );
    });
    await waitFor(() => selectedNodeIDs().length === 0, "escape clears selection");
    expect(view.queryTestID("canvas-multi-selection")).toBeNull();
  });

  test("dragging the multi selection frame moves every member and keeps the selection", async () => {
    const { backend, view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    const hit = view.byTestID("canvas-multi-selection-hit");
    await dispatchPointer(hit, "pointerdown", {
      button: 0,
      pointerId: 7,
      clientX: 300,
      clientY: 150,
    });
    await dispatchPointer(hit, "pointermove", {
      pointerId: 7,
      buttons: 1,
      clientX: 360,
      clientY: 180,
    });
    await dispatchPointer(hit, "pointerup", {
      button: 0,
      pointerId: 7,
      clientX: 360,
      clientY: 180,
    });
    await flushMicrotasks();

    await waitFor(
      () => nodePosition("node-left").x > 120 && nodePosition("node-right").x > 800,
      "frame drag moved both nodes",
    );
    expect(nodePosition("node-left")).toEqual({ x: 140, y: 150 });
    expect(nodePosition("node-right")).toEqual({ x: 820, y: 150 });
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
    expect(view.queryTestID("canvas-multi-selection")).not.toBeNull();

    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Projects.UpdateNodePositions" &&
            (call.args[1] as Position[]).length === 2,
        ),
      "batch position commit",
    );
    const committed = backend.calls.filter(
      (call) => call.method === "Projects.UpdateNodePositions",
    ).at(-1)!.args[1] as Position[];
    expect(committed.map((position) => position.id).sort()).toEqual(["node-left", "node-right"]);
  });

  test("plain click inside the frame gap clears the whole multi selection", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    const hit = view.byTestID("canvas-multi-selection-hit");
    await dispatchPointer(hit, "pointerdown", {
      button: 0,
      pointerId: 9,
      clientX: 430,
      clientY: 150,
    });
    await dispatchPointer(hit, "pointerup", {
      button: 0,
      pointerId: 9,
      clientX: 430,
      clientY: 150,
    });
    await flushMicrotasks();
    await waitFor(() => selectedNodeIDs().length === 0, "gap click clears selection");
    expect(view.queryTestID("canvas-multi-selection")).toBeNull();
  });

  test("modifier double click does not open the media viewer", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    await act(async () => {
      cardElement("node-left").dispatchEvent(
        new MouseEvent("dblclick", {
          bubbles: true,
          cancelable: true,
          detail: 2,
          shiftKey: true,
        }),
      );
    });
    expect(view.queryTestID("media-viewer")).toBeNull();
    expect(selectedNodeIDs().sort()).toEqual(["node-left", "node-right"]);
  });

  test("members are marked as a group and modifier add closes an open version selector", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await click(view.byTestID("version-trigger-node-left"));
    await waitFor(
      () => Boolean(view.queryTestID("version-strip-node-left")),
      "version selector open",
    );

    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");
    expect(view.queryTestID("version-strip-node-left")).toBeNull();
    expect(view.queryTestID("node-configuration-dock")).toBeNull();

    const member = (nodeID: string) =>
      document.querySelector<HTMLElement>(`[data-id="${nodeID}"] .canvas-node`);
    expect(member("node-left")?.dataset.multiSelected).toBe("true");
    expect(member("node-right")?.dataset.multiSelected).toBe("true");
    expect(member("node-mid")?.dataset.multiSelected).toBeUndefined();
    expect(member("node-left")?.querySelector(".node-name-control")).not.toBeNull();
    expect(member("node-right")?.querySelector(".node-name-control")).not.toBeNull();

    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 1, "back to single selection");
    expect(document.querySelector('[data-id="node-left"] .canvas-node')?.getAttribute(
      "data-multi-selected",
    )).toBeNull();
  });

  test("multi selection frame includes balanced breathing padding around nodes", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    const frame = view.byTestID("canvas-multi-selection");
    const hit = view.byTestID("canvas-multi-selection-hit");
    expect(frame.style.left).toBe("60px");
    expect(frame.style.top).toBe("88px");
    expect(frame.style.width).toBe("944px");
    expect(frame.style.height).toBe("178px");
    expect(hit.style.left).toBe("60px");
    expect(hit.style.top).toBe("88px");
    expect(hit.style.width).toBe("944px");
    expect(hit.style.height).toBe("178px");
  });

  test("Escape while dragging the multi selection frame clears drag state cleanly", async () => {
    const { backend, view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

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
    await waitFor(() => nodePosition("node-left").x > 120, "temporary drag position");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      );
    });
    await waitFor(() => selectedNodeIDs().length === 0, "selection cleared on Escape");
    await waitFor(() => nodePosition("node-left").x === 80, "aborted drag resets position");
    expect(
      backend.calls.some((call) => call.method === "Projects.UpdateNodePositions"),
    ).toBe(false);

    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "re-selected");
    const nextHit = view.byTestID("canvas-multi-selection-hit");
    await dispatchPointer(nextHit, "pointerdown", {
      button: 0,
      pointerId: 18,
      clientX: 300,
      clientY: 150,
    });
    await dispatchPointer(nextHit, "pointermove", {
      pointerId: 18,
      buttons: 1,
      clientX: 340,
      clientY: 160,
    });
    await dispatchPointer(nextHit, "pointerup", {
      button: 0,
      pointerId: 18,
      clientX: 340,
      clientY: 160,
    });
    await flushMicrotasks();
    await waitFor(() => nodePosition("node-left").x === 120, "second drag succeeds");
    expect(nodePosition("node-right")).toEqual({ x: 800, y: 130 });
  });

  test("right click inside the frame gap in hand mode opens the multi selection menu", async () => {
    const { view } = await mountCanvas();
    await clickCard("node-left");
    await shiftClickCard("node-right");
    await waitFor(() => selectedNodeIDs().length === 2, "two selected");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "h" }));
    });
    await waitFor(
      () => document.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasTool === "hand",
      "hand mode",
    );

    const frame = view.byTestID("canvas-multi-selection");
    frame.getBoundingClientRect = () =>
      ({
        left: 60,
        top: 88,
        right: 1004,
        bottom: 266,
        width: 944,
        height: 178,
        x: 60,
        y: 88,
        toJSON: () => ({}),
      }) as DOMRect;
    const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 400,
          clientY: 180,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("selection-context-menu")),
      "hand gap opens selection menu",
    );
    expect(view.queryTestID("canvas-context-menu")).toBeNull();

    await pressKey(view.byTestID("selection-context-menu"), "Escape");
    await waitFor(() => view.queryTestID("selection-context-menu") === null, "menu closed");

    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("canvas-context-menu")),
      "outside frame opens pane menu",
    );
  });
});

test("multi selected members suppress internal controls and handles through the member marker", () => {
  const css = readFileSync(join(import.meta.dir, "../src/styles/canvas.css"), "utf8");
  expect(css).toContain('.canvas-node[data-multi-selected="true"]');
  expect(css).toContain('.canvas-node[data-multi-selected="true"] .react-flow__handle');
  expect(css).toContain("pointer-events: none !important;");
  const memberRule =
    /\.canvas-node\[data-multi-selected="true"\]\s*:is\(([\s\S]*?)\)\s*\{([\s\S]*?)\}/.exec(css);
  expect(memberRule).not.toBeNull();
  expect(memberRule![1]).not.toContain("button:not(.node-name-trigger)");
  expect(memberRule![1]).toContain("button");
  expect(memberRule![1]).toContain(".node-name-control");
  expect(memberRule![2]).toContain("pointer-events: none;");
});

function nodePosition(nodeID: string): { x: number; y: number } {
  const element = document.querySelector<HTMLElement>(`[data-id="${nodeID}"]`);
  if (!element) throw new Error(`missing node ${nodeID}`);
  const match = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(element.style.transform);
  if (!match) throw new Error(`missing node transform ${nodeID}: ${element.style.transform}`);
  return { x: Number(match[1]), y: Number(match[2]) };
}
