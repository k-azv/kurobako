import { describe, expect, test } from "bun:test";
import { act, createElement, useMemo, useRef } from "react";
import { createStore } from "zustand/vanilla";
import { canvasStore } from "@/features/canvas/canvasStore";
import {
  createIdleCanvasMinimapState,
  type CanvasMinimapStoreState,
  type ExpandedVersionStoreState,
} from "@/features/canvas/contexts";
import {
  useCanvasConnectionVisibility,
  type CanvasConnectionVisibilityController,
  type CanvasConnectionVisibilityFocusContext,
} from "@/features/canvas/useCanvasConnectionVisibility";
import {
  beginAggregateDrag,
  beginNodeDrag,
  cardElement,
  cardPoint,
  chooseVisibility,
  clickCard,
  dispatchEscape,
  dispatchMouse,
  dispatchPointer,
  dispatchWindowBlur,
  edgeClasses,
  feedbackProject,
  edgeElement,
  feedbackGraphNodes,
  handleElement,
  handlePoint,
  magneticPoint,
  mockReducedMotion,
  mountFeedbackWorkspace,
  moveAggregateDrag,
  overlayFeedbackEdge,
  prepareCanvasFeedbackTestEnvironment,
  releaseAggregateDrag,
  releaseNodeDrag,
  renderedEdgeIDs,
  selectMembers,
  selectedNodeIDs,
  shiftClickCard,
  switchTool,
} from "./helpers/canvasConnectionFeedback";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeConfig } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
prepareCanvasFeedbackTestEnvironment();

describe("canvas connection feedback integration", () => {
  test("single-node forward drag in hidden mode shows read-only existing edges, preview snap, and reveals the created edge", async () => {
    const clock = installFakeClock(150);
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");
    const magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await waitFor(
      () => Boolean(document.querySelector('.canvas-connection-preview[data-snap="true"]')),
      "connection preview snap",
    );
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(cardElement("node-d").getAttribute("data-connection-target")).toBe("true");
    expect(handleElement("node-d", "target").getAttribute("data-connection-snap")).toBe("true");
    expect(renderedEdgeIDs()).toEqual(["node-a->node-b"]);
    await releaseNodeDrag(magnetic);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-d",
        ),
      "single node reference write",
    );
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "revealed created edge");
    expect(edgeClasses("node-a->node-d")).toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    expect(edgeElement("node-a->node-b")).toBeNull();
    expect(canvasStore.getState().edges.map((edge) => edge.id)).toEqual([
      "node-a->node-b",
      "node-b->node-c",
      "node-c->node-d",
      "node-a->node-d",
    ]);
    await clock.advance(1200);
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("single-node reverse drag and click-port connection reveal created edges in hidden mode", async () => {
    const clock = installFakeClock(150);
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");
    const bCard = cardPoint("node-b");
    await beginNodeDrag("node-a", "target", bCard);
    await waitFor(
      () => Boolean(document.querySelector('.canvas-connection-preview[data-snap="true"]')),
      "reverse preview snap",
    );
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(cardElement("node-b").getAttribute("data-connection-target")).toBe("true");
    expect(handleElement("node-b", "source").getAttribute("data-connection-snap")).toBe("true");
    await releaseNodeDrag(bCard);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddNodeReference" &&
            call.args[0] === "node-b" &&
            call.args[1] === "node-a",
        ),
      "reverse reference write",
    );
    await waitFor(() => Boolean(edgeElement("node-b->node-a")), "reverse revealed edge");
    expect(edgeClasses("node-b->node-a")).toContain("is-recently-created");
    expect(edgeElement("node-a->node-b")).toBeNull();
    await clock.advance(1200);
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);

    const sourcePoint = handlePoint("node-a", "source");
    const targetPoint = handlePoint("node-c", "target");
    await dispatchMouse(handleElement("node-a", "source"), "click", sourcePoint);
    await flushMicrotasks(1);
    await dispatchMouse(handleElement("node-c", "target"), "click", targetPoint);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-c",
        ),
      "click-port reference write",
    );
    await waitFor(() => Boolean(edgeElement("node-a->node-c")), "click-port revealed edge");
    expect(edgeClasses("node-a->node-c")).toContain("is-recently-created");
    expect(edgeClasses("node-a->node-c")).toContain("is-connection-feedback");
  });

  test("port pointerdown before the drag threshold then switching to hand cancels without feedback or writes", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");
    const handle = handleElement("node-a", "source");
    const from = handlePoint("node-a", "source");
    const magnetic = magneticPoint("node-d");
    await dispatchPointer(handle, "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      clientX: from.x,
      clientY: from.y,
    });
    await dispatchMouse(handle, "mousedown", from, { buttons: 1 });
    expect(document.querySelector(".canvas-connection-preview")).toBeNull();
    await pressKey(window, "h");
    await waitFor(
      () => document.querySelector<HTMLElement>(".ticket-canvas")?.dataset.canvasTool === "hand",
      "hand tool mode",
    );
    await dispatchMouse(document, "mousemove", magnetic, { buttons: 1 });
    await flushMicrotasks(2);
    expect(document.querySelector(".canvas-connection-preview")).toBeNull();
    expect(document.querySelector("[data-connection-target]")).toBeNull();
    expect(renderedEdgeIDs()).toEqual([]);
    await releaseNodeDrag(magnetic);
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
    expect(canvasStore.getState().edges).toHaveLength(3);
    await switchTool(view, "select");
  });

  test("pointercancel during a single-node drag clears preview and feedback edges and blocks later writes", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");
    const magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await waitFor(
      () => Boolean(document.querySelector('.canvas-connection-preview[data-snap="true"]')),
      "preview snap before pointercancel",
    );
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(cardElement("node-d").getAttribute("data-connection-target")).toBe("true");
    await dispatchPointer(handleElement("node-a", "source"), "pointercancel", {
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
    });
    await waitFor(
      () =>
        !document.querySelector(".canvas-connection-preview") &&
        !document.querySelector("[data-connection-target]") &&
        !document.querySelector("[data-connection-snap]") &&
        renderedEdgeIDs().length === 0,
      "pointercancel clears preview and feedback edges",
    );
    await releaseNodeDrag(magnetic);
    await flushMicrotasks(3);
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
    expect(canvasStore.getState().edges).toHaveLength(3);
  });

  test("Escape cancel after a click-port start ignores the trailing handle click and keeps later click connections working", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden edges");
    const source = handleElement("node-a", "source");
    const target = handleElement("node-c", "target");
    const targetPoint = handlePoint("node-c", "target");
    await dispatchMouse(source, "click", handlePoint("node-a", "source"));
    await flushMicrotasks(1);
    await dispatchPointer(target, "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      clientX: targetPoint.x,
      clientY: targetPoint.y,
    });
    await dispatchMouse(target, "mousedown", targetPoint, { buttons: 1 });
    await dispatchMouse(document, "mousemove", { x: targetPoint.x - 2, y: targetPoint.y }, { buttons: 1 });
    await flushMicrotasks(2);
    await waitFor(
      () => Boolean(document.querySelector(".canvas-connection-preview")),
      "connection preview before escape",
    );
    await dispatchEscape();
    await waitFor(
      () => !document.querySelector(".canvas-connection-preview"),
      "escape cancels preview",
    );
    await dispatchMouse(target, "mouseup", targetPoint, { buttons: 0 });
    await dispatchMouse(target, "click", targetPoint);
    await flushMicrotasks(3);
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
    expect(canvasStore.getState().edges).toHaveLength(3);

    await dispatchMouse(source, "click", handlePoint("node-a", "source"));
    await flushMicrotasks(1);
    await dispatchMouse(target, "click", targetPoint);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-c",
        ),
      "click-port connection after cancel",
    );
    expect(canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-c")).toBe(true);
  });

  test("Escape, window blur, and switching to hand cancel single-node drags immediately without writes", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    const magnetic = magneticPoint("node-d");
    const waitPreview = () =>
      waitFor(
        () => Boolean(document.querySelector(".canvas-connection-preview")),
        "connection preview",
      );
    const expectCleaned = (label: string) =>
      waitFor(
        () =>
          !document.querySelector(".canvas-connection-preview") &&
          !document.querySelector("[data-connection-target]") &&
          !document.querySelector("[data-connection-snap]") &&
          renderedEdgeIDs().length === 0,
        label,
      );
    await beginNodeDrag("node-a", "source", magnetic);
    await waitPreview();
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    await dispatchEscape();
    await expectCleaned("escape cleanup");
    await releaseNodeDrag(magnetic);
    await flushMicrotasks(2);

    await beginNodeDrag("node-a", "source", magnetic);
    await waitPreview();
    await dispatchWindowBlur();
    await expectCleaned("blur cleanup");
    await releaseNodeDrag(magnetic);
    await flushMicrotasks(2);

    await beginNodeDrag("node-a", "source", magnetic);
    await waitPreview();
    await switchTool(view, "hand");
    await expectCleaned("hand cleanup");
    await releaseNodeDrag(magnetic);
    await flushMicrotasks(2);
    await switchTool(view, "select");

    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
    expect(canvasStore.getState().edges).toHaveLength(3);
  });

  test("StrictMode double mount keeps drag preview alive through release and cancels when switching to hand", async () => {
    const clock = installFakeClock(150);
    const { view, backend } = await mountFeedbackWorkspace({ strict: true });
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "strict hidden edges");
    const magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await waitFor(
      () => Boolean(document.querySelector('.canvas-connection-preview[data-snap="true"]')),
      "strict connection preview",
    );
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    await releaseNodeDrag(magnetic);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-d",
        ),
      "strict drag write",
    );
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "strict created edge");
    await clock.advance(1200);
    await clock.advance(150);
    await waitFor(() => renderedEdgeIDs().length === 0, "strict reveal expired");

    await beginNodeDrag("node-b", "source", magnetic);
    await waitFor(
      () => Boolean(document.querySelector(".canvas-connection-preview")),
      "strict second preview",
    );
    expect(edgeClasses("node-b->node-c")).toContain("is-connection-feedback");
    await switchTool(view, "hand");
    await waitFor(
      () =>
        !document.querySelector(".canvas-connection-preview") &&
        !document.querySelector("[data-connection-target]") &&
        renderedEdgeIDs().length === 0,
      "strict hand cancel cleanup",
    );
    await releaseNodeDrag(magnetic);
    await flushMicrotasks(2);
    expect(backend.calls.filter((call) => call.method === "Nodes.AddNodeReference")).toHaveLength(
      1,
    );
    await switchTool(view, "select");
  });

  test("aggregate drag in hidden mode reveals member edges without blocking blank magnetic snapping", async () => {
    const clock = installFakeClock(150);
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    await selectMembers("node-a", "node-b");
    const magnetic = magneticPoint("node-d");
    const pointerId = await beginAggregateDrag(view, { x: 300, y: 180 });
    await moveAggregateDrag(pointerId, { x: 340, y: 220 });
    await waitFor(() => Boolean(view.queryTestID("canvas-aggregate-wire")), "aggregate preview");
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    expect(edgeClasses("node-b->node-c")).toContain("is-connection-feedback");
    overlayFeedbackEdge("node-a->node-b", magnetic);
    await moveAggregateDrag(pointerId, magnetic);
    await waitFor(
      () => view.queryTestID("canvas-aggregate-pill")?.getAttribute("data-snap") === "true",
      "aggregate magnetic snap",
    );
    expect(view.byTestID("canvas-aggregate-pill").textContent?.trim()).toBe("+2");
    expect(cardElement("node-d").getAttribute("data-connection-target")).toBe("true");
    expect(handleElement("node-d", "target").getAttribute("data-connection-snap")).toBe("true");
    expect(document.querySelector('.canvas-aggregate-wire-path[data-snap="true"]')).not.toBeNull();
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    await releaseAggregateDrag(pointerId, magnetic);
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReferences"),
      "aggregate batch write",
    );
    const write = backend.calls.find((call) => call.method === "Nodes.AddNodeReferences")!;
    expect(write.args).toEqual([["node-a", "node-b"], "node-d"]);
    await waitFor(
      () => Boolean(edgeElement("node-a->node-d")) && Boolean(edgeElement("node-b->node-d")),
      "aggregate reveal",
    );
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    expect(edgeClasses("node-b->node-d")).toContain("is-recently-created");
    expect(edgeElement("node-a->node-b")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b"]);
    await clock.advance(1200);
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("focused mode aggregate drag keeps selected member edges interactive and cancels by Escape", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "focused");
    await selectMembers("node-a", "node-b");
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b,node-b->node-c",
      "focused member edges",
    );
    const pointerId = await beginAggregateDrag(view, { x: 300, y: 180 });
    await moveAggregateDrag(pointerId, magneticPoint("node-c"));
    await waitFor(() => Boolean(view.queryTestID("canvas-aggregate-wire")), "focused preview");
    await waitFor(
      () => view.queryTestID("canvas-aggregate-pill")?.getAttribute("data-snap") === "true",
      "focused aggregate snap",
    );
    expect(view.byTestID("canvas-aggregate-pill").textContent?.trim()).toBe("+1");
    expect(edgeClasses("node-a->node-b")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-b->node-c")).not.toContain("is-connection-feedback");
    expect(edgeElement("node-c->node-d")).toBeNull();
    await dispatchEscape();
    await waitFor(
      () =>
        !view.queryTestID("canvas-aggregate-wire") &&
        !document.querySelector("[data-connection-target]"),
      "focused aggregate cancel",
    );
    expect(renderedEdgeIDs()).toEqual(["node-a->node-b", "node-b->node-c"]);
    expect(selectedNodeIDs()).toEqual(["node-a", "node-b"]);
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReferences" || call.method === "Nodes.AddNodeReference",
      ),
    ).toBe(false);
  });

  test("focused mode drag reveals only source edges, suppresses hover, and restores hover after cancel", async () => {
    const { view, backend } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused initial hidden");
    const card = cardElement("node-c");
    const node = card.closest<HTMLElement>(".react-flow__node")!;
    const center = cardPoint("node-c");
    await beginNodeDrag("node-a", "source", center);
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-a->node-b",
      "focused source edge reveal",
    );
    expect(edgeClasses("node-a->node-b")).toContain("is-connection-feedback");
    for (const target of [card, node]) {
      await dispatchMouse(target, "mouseover", center);
      await dispatchMouse(target, "mouseenter", center);
      await dispatchPointer(target, "pointerover", {
        pointerId: 901,
        clientX: center.x,
        clientY: center.y,
      });
      await dispatchPointer(target, "pointerenter", {
        pointerId: 901,
        clientX: center.x,
        clientY: center.y,
      });
    }
    await flushMicrotasks(2);
    expect(renderedEdgeIDs()).toEqual(["node-a->node-b"]);
    expect(edgeElement("node-b->node-c")).toBeNull();
    expect(edgeElement("node-c->node-d")).toBeNull();
    await dispatchEscape();
    await releaseNodeDrag(center);
    await waitFor(
      () => renderedEdgeIDs().join(",") === "node-b->node-c,node-c->node-d",
      "hover restored under pointer after cancel",
    );
    for (const target of [card, node]) {
      await dispatchMouse(target, "mouseout", center, { relatedTarget: document.body });
      await dispatchMouse(target, "mouseleave", center);
    }
    await waitFor(() => renderedEdgeIDs().length === 0, "hover cleared after leaving");
    expect(
      backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
  });

  test("overlapping aggregate commits during a delayed refresh recompute net sources and stagger reveal timers", async () => {
    const clock = installFakeClock(150);
    const nodes = feedbackGraphNodes();
    const target = nodes.find((entry) => entry.node.id === "node-d")!;
    target.node.node_references = [];
    let armed = false;
    let gatedCount = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const { view, backend } = await mountFeedbackWorkspace({
      nodes,
      beforeGetCanvas: async () => {
        if (!armed) return;
        gatedCount += 1;
        if (gatedCount === 1) await firstGate;
        else if (gatedCount === 2) await secondGate;
      },
    });
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden initial edges");
    armed = true;

    await selectMembers("node-a", "node-b");
    let pointerId = await beginAggregateDrag(view, { x: 300, y: 180 });
    await moveAggregateDrag(pointerId, magneticPoint("node-d"));
    await waitFor(
      () => view.queryTestID("canvas-aggregate-pill")?.getAttribute("data-snap") === "true",
      "first aggregate snap",
    );
    await releaseAggregateDrag(pointerId, magneticPoint("node-d"));
    await waitFor(
      () => backend.calls.some((call) => call.method === "Nodes.AddNodeReferences"),
      "first aggregate write",
    );
    expect(backend.calls.filter((call) => call.method === "Nodes.AddNodeReferences")).toHaveLength(
      1,
    );

    await clickCard("node-b");
    await shiftClickCard("node-c");
    await waitFor(
      () => selectedNodeIDs().join(",") === "node-b,node-c",
      "second aggregate selection",
    );
    pointerId = await beginAggregateDrag(view, { x: 300, y: 180 });
    await moveAggregateDrag(pointerId, magneticPoint("node-d"));
    await releaseAggregateDrag(pointerId, magneticPoint("node-d"));
    await flushMicrotasks(3);
    expect(backend.calls.filter((call) => call.method === "Nodes.AddNodeReferences")).toHaveLength(
      1,
    );

    releaseFirst();
    await waitFor(
      () =>
        Boolean(edgeElement("node-a->node-d")) &&
        Boolean(edgeElement("node-b->node-d")) &&
        backend.calls.filter((call) => call.method === "Nodes.AddNodeReferences").length === 2,
      "first reveal and second write",
    );
    const writes = backend.calls.filter((call) => call.method === "Nodes.AddNodeReferences");
    expect(writes[0]!.args).toEqual([["node-a", "node-b"], "node-d"]);
    expect(writes[1]!.args).toEqual([["node-c"], "node-d"]);
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    expect(edgeClasses("node-b->node-d")).toContain("is-recently-created");
    expect(edgeElement("node-c->node-d")).toBeNull();

    await clock.advance(600);
    releaseSecond();
    await waitFor(() => Boolean(edgeElement("node-c->node-d")), "second reveal");
    expect(edgeClasses("node-c->node-d")).toContain("is-recently-created");

    await clock.advance(600);
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created-fading");
    expect(edgeClasses("node-b->node-d")).toContain("is-recently-created-fading");
    expect(edgeClasses("node-c->node-d")).not.toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(edgeElement("node-a->node-d")).toBeNull();
    expect(edgeElement("node-b->node-d")).toBeNull();
    expect(edgeClasses("node-c->node-d")).toContain("is-recently-created");
    expect(edgeClasses("node-c->node-d")).not.toContain("is-recently-created-fading");
    await clock.advance(450);
    expect(edgeClasses("node-c->node-d")).toContain("is-recently-created-fading");
    await clock.advance(150);
    expect(renderedEdgeIDs()).toEqual([]);
    expect(canvasStore.getState().edges).toHaveLength(5);
  });

  test("failed writes and duplicate targets never reveal feedback edges", async () => {
    const failed = await mountFeedbackWorkspace({
      beforeAddReferences: () => {
        throw new Error("连线写入失败");
      },
    });
    await chooseVisibility(failed.view, "hidden");
    const magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await releaseNodeDrag(magnetic);
    await waitFor(() => Boolean(failed.view.queryTestID("canvas-error")), "write error notice");
    expect(renderedEdgeIDs()).toEqual([]);
    expect(canvasStore.getState().edges).toHaveLength(3);
    await failed.view.unmount();

    const nodes = feedbackGraphNodes();
    const target = nodes.find((entry) => entry.node.id === "node-d")!;
    target.node.node_references = [
      ...(target.node.node_references ?? []),
      { source_node_id: "node-b", source_type: "image", current_asset_id: "" },
    ];
    const duplicate = await mountFeedbackWorkspace({ nodes });
    await chooseVisibility(duplicate.view, "hidden");
    await beginNodeDrag("node-a", "source", cardPoint("node-b"));
    await releaseNodeDrag(cardPoint("node-b"));
    await flushMicrotasks(3);
    expect(renderedEdgeIDs()).toEqual([]);
    await selectMembers("node-b", "node-c");
    const pointerId = await beginAggregateDrag(duplicate.view, { x: 300, y: 180 });
    await moveAggregateDrag(pointerId, cardPoint("node-d"));
    expect(
      duplicate.view.queryTestID("canvas-aggregate-pill")?.getAttribute("data-snap"),
    ).toBeNull();
    await releaseAggregateDrag(pointerId, cardPoint("node-d"));
    await flushMicrotasks(3);
    expect(renderedEdgeIDs()).toEqual([]);
    expect(
      duplicate.backend.calls.some(
        (call) =>
          call.method === "Nodes.AddNodeReference" || call.method === "Nodes.AddNodeReferences",
      ),
    ).toBe(false);
  });

  test("background refresh and undo restore references without incident reveal feedback", async () => {
    const background = await mountFeedbackWorkspace();
    await chooseVisibility(background.view, "hidden");
    const backgroundNodes = feedbackGraphNodes();
    const backgroundTarget = backgroundNodes.find((entry) => entry.node.id === "node-d")!;
    backgroundTarget.node.node_references = [
      ...(backgroundTarget.node.node_references ?? []),
      { source_node_id: "node-a", source_type: "image", current_asset_id: "" },
    ];
    background.setNodes(backgroundNodes);
    background.backend.emit("resourceChanged", {
      resource: "node",
      id: "node-d",
      kind: "updated",
      revision: 5,
    });
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-d"),
      "background edge sync",
    );
    await flushMicrotasks(2);
    expect(renderedEdgeIDs()).toEqual([]);
    await chooseVisibility(background.view, "all");
    expect(edgeClasses("node-a->node-d")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created");
    await background.view.unmount();

    let undoHarness!: Awaited<ReturnType<typeof mountFeedbackWorkspace>>;
    undoHarness = await mountFeedbackWorkspace({
      nodes: feedbackGraphNodes(),
      undoResult: () => {
        const restored = structuredClone(undoHarness.currentNodes());
        const target = restored.find((entry) => entry.node.id === "node-d")!;
        target.node.node_references = [
          ...(target.node.node_references ?? []),
          { source_node_id: "node-a", source_type: "image", current_asset_id: "" },
        ];
        undoHarness.setNodes(restored);
        return {
          applied: true,
          kind: "move_nodes",
          target_node_id: "node-d",
          opens_config: false,
          command_id: "cmd-undo-edge",
          state: { project_id: feedbackProject.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
        };
      },
    });
    await chooseVisibility(undoHarness.view, "hidden");
    await pressKey(window, "z", { ctrlKey: true });
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-d"),
      "undo restored edge",
    );
    await waitFor(() => Boolean(undoHarness.view.queryTestID("canvas-notice")), "undo notice");
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("generation panel reference picker add stays hidden without reveal feedback", async () => {
    const nodes = feedbackGraphNodes();
    const sourceNode = nodes.find((entry) => entry.node.id === "node-a")!;
    sourceNode.node.current_asset_id = "asset-a";
    const kindAdmission = {
      accepted: true,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: true,
      default_role: "reference",
    };
    const config = makeConfig({
      reference_admission: {
        ready: true,
        has_media_limit: false,
        media_used: 0,
        media_limit: 0,
        kinds: {
          image: kindAdmission,
          video: kindAdmission,
          audio: kindAdmission,
          text: kindAdmission,
        },
      },
    });
    const { view, backend } = await mountFeedbackWorkspace({ nodes, config });
    await chooseVisibility(view, "hidden");
    await waitFor(() => renderedEdgeIDs().length === 0, "hidden initial edges");
    await clickCard("node-d");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-d",
      "target configuration dock",
    );
    await click(view.byTestID("reference-slot-add"));
    await waitFor(
      () => Boolean(view.queryTestID("reference-picker-dialog")),
      "reference picker open",
    );
    const choice = document.querySelector<HTMLButtonElement>(
      '[data-testid="reference-picker-dialog"] [data-node-id="node-a"]',
    );
    expect(choice).not.toBeNull();
    expect(choice!.getAttribute("aria-disabled")).toBeNull();
    await click(choice!);
    await waitFor(
      () =>
        backend.calls.some(
          (call) =>
            call.method === "Nodes.AddPickerNodeReference" &&
            call.args[0] === "node-a" &&
            call.args[1] === "node-d",
        ),
      "picker reference write",
    );
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === "node-a->node-d"),
      "picker background edge sync",
    );
    await waitFor(() => !view.queryTestID("reference-picker-dialog"), "reference picker close");
    await flushMicrotasks(2);
    expect(renderedEdgeIDs()).toEqual([]);
    expect(edgeElement("node-a->node-d")).toBeNull();
  });

  test("reduced motion keeps the full reveal hold and removes edges without fading", async () => {
    mockReducedMotion(true);
    const clock = installFakeClock(150);
    const { view } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    const magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await releaseNodeDrag(magnetic);
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "reduced motion reveal");
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    await clock.advance(1199);
    expect(edgeElement("node-a->node-d")).not.toBeNull();
    expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created-fading");
    await clock.advance(1);
    expect(renderedEdgeIDs()).toEqual([]);
  });

  test("revealed edges hand off immediately when the mode shows them normally or a node gains focus", async () => {
    const clock = installFakeClock(150);
    const { view } = await mountFeedbackWorkspace();
    await chooseVisibility(view, "hidden");
    let magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-a", "source", magnetic);
    await releaseNodeDrag(magnetic);
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "hidden reveal");
    expect(edgeClasses("node-a->node-d")).toContain("is-recently-created");
    await chooseVisibility(view, "all");
    await waitFor(() => Boolean(edgeElement("node-a->node-d")), "all mode edge");
    expect(edgeClasses("node-a->node-d")).not.toContain("is-connection-feedback");
    expect(edgeClasses("node-a->node-d")).not.toContain("is-recently-created");
    await clock.advance(1500);
    expect(edgeElement("node-a->node-d")).not.toBeNull();

    await chooseVisibility(view, "focused");
    await waitFor(() => renderedEdgeIDs().length === 0, "focused hidden again");
    magnetic = magneticPoint("node-d");
    await beginNodeDrag("node-b", "source", magnetic);
    await releaseNodeDrag(magnetic);
    await waitFor(() => Boolean(edgeElement("node-b->node-d")), "focused reveal");
    expect(edgeClasses("node-b->node-d")).toContain("is-recently-created");
    await clickCard("node-b");
    await waitFor(
      () => !edgeClasses("node-b->node-d").includes("is-recently-created"),
      "focused normal handoff",
    );
    expect(edgeClasses("node-b->node-d")).not.toContain("is-connection-feedback");
    expect(edgeElement("node-c->node-d")).toBeNull();
    await clock.advance(1500);
    expect(edgeElement("node-b->node-d")).not.toBeNull();
  });

  test("project switch and unmount clear pending reveal timers and ignore stale reveals", async () => {
    const clock = installFakeClock(150);
    const originalEdges = canvasStore.getState().edges;
    canvasStore.setState({
      edges: [{ id: "source->target", source: "source", target: "target" }],
    });
    try {
      let latest: CanvasConnectionVisibilityController | null = null;
      const onController = (controller: CanvasConnectionVisibilityController) => {
        latest = controller;
      };
      const view = await render(
        createElement(VisibilityHookHarness, { projectID: "project-a", onController }),
      );
      const first = latest!;
      await act(async () => {
        first.context.setMode("hidden");
        first.revealEdges([{ sourceID: "source", targetID: "target" }]);
      });
      expect(first.context.store.getState().recentlyCreatedEdges.has("source->target")).toBe(true);
      expect(clock.pendingCount()).toBe(1);

      await view.rerender(
        createElement(VisibilityHookHarness, { projectID: "project-b", onController }),
      );
      expect(clock.pendingCount()).toBe(0);
      expect(latest!.context.store.getState().recentlyCreatedEdges.size).toBe(0);
      expect(latest!.context.store.getState().mode).toBe("all");
      await act(async () => {
        first.revealEdges([{ sourceID: "source", targetID: "target" }]);
      });
      expect(clock.pendingCount()).toBe(0);
      expect(latest!.context.store.getState().recentlyCreatedEdges.size).toBe(0);

      await act(async () => {
        latest!.context.setMode("hidden");
        latest!.revealCreatedEdges(["source"], "target");
      });
      expect(clock.pendingCount()).toBe(1);
      await view.unmount();
      expect(clock.pendingCount()).toBe(0);
    } finally {
      canvasStore.setState({ edges: originalEdges });
    }
  });

  test("beginDrag tokens prevent stale endDrag calls from clearing a newer drag", async () => {
    let latest: CanvasConnectionVisibilityController | null = null;
    const view = await render(
      createElement(VisibilityHookHarness, {
        projectID: "project-a",
        onController: (controller) => {
          latest = controller;
        },
      }),
    );
    let firstToken = 0;
    let secondToken = 0;
    await act(async () => {
      firstToken = latest!.context.beginDrag(["node-a"]);
      secondToken = latest!.context.beginDrag(["node-b"]);
    });
    expect(secondToken).toBeGreaterThan(firstToken);
    await act(async () => {
      latest!.endDrag(firstToken);
    });
    expect(Array.from(latest!.context.store.getState().activeDrag ?? [])).toEqual(["node-b"]);
    await act(async () => {
      latest!.endDrag(secondToken);
    });
    expect(latest!.context.store.getState().activeDrag).toBeNull();
    await act(async () => {
      latest!.context.beginDrag(["node-c"]);
      latest!.endDrag();
    });
    expect(latest!.context.store.getState().activeDrag).toBeNull();
    await view.unmount();
  });
});

function VisibilityHookHarness({
  projectID,
  onController,
}: {
  projectID: string;
  onController: (controller: CanvasConnectionVisibilityController) => void;
}): null {
  const canvas = useRef<HTMLDivElement | null>(null);
  const focusContextRef = useRef<CanvasConnectionVisibilityFocusContext>({
    configurationNodeID: null,
    dragging: false,
    panning: false,
    wheelPanning: false,
  });
  const expandedStore = useMemo(
    () => createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
    [],
  );
  const minimapStore = useMemo(
    () => createStore<CanvasMinimapStoreState>(() => createIdleCanvasMinimapState()),
    [],
  );
  const controller = useCanvasConnectionVisibility({
    projectID,
    canvas,
    onClearSelectedEdges: () => {},
    focusContextRef,
    expandedStore,
    minimapStore,
    getReducedMotion: () => false,
  });
  onController(controller);
  return null;
}
