import { describe, expect, test } from "bun:test";
import type { Edge, EdgeChange } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import {
  collectFocusedNodeIDs,
  createIdleConnectionVisibilityState,
  filterInteractiveEdgeChanges,
  filterInteractiveSelectedEdges,
  isEdgeNormallyVisible,
  isHoverEnabled,
  projectCanvasEdges,
  resolveFocusedNodeIDs,
  type ConnectionVisibilityStoreState,
  type RecentlyCreatedEdgeEntry,
  type RecentlyCreatedEdgeStage,
} from "@/features/canvas/canvasConnectionVisibility";
import {
  createCanvasConnectionFeedbackController,
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import { installFakeClock } from "./helpers/fakeTimers";

function recentEdge(stage: RecentlyCreatedEdgeStage): RecentlyCreatedEdgeEntry {
  return { stage };
}

function makeEdge(overrides: Partial<Edge> = {}): Edge {
  return {
    id: "a->b",
    source: "a",
    target: "b",
    ...overrides,
  };
}

function classesOf(edge: Edge): string[] {
  return (edge.className ?? "").split(/\s+/).filter(Boolean);
}

describe("canvas connection visibility pure projection", () => {
  test("idle state defaults to all mode with empty transient fields", () => {
    const first = createIdleConnectionVisibilityState();
    const second = createIdleConnectionVisibilityState();
    expect(first).toEqual({
      mode: "all",
      hoveredNodeID: null,
      focusedNodeID: null,
      activeDrag: null,
      recentlyCreatedEdges: new Map(),
    });
    expect(first.recentlyCreatedEdges).not.toBe(second.recentlyCreatedEdges);
  });

  test("collectFocusedNodeIDs unions selected, configuration, expanded, keyboard focus, and gated hover", () => {
    expect(
      collectFocusedNodeIDs({
        selectedNodeIDs: ["selected-a", "selected-b"],
        configurationNodeID: "config",
        expandedVersionNodeID: "expanded",
        focusedNodeID: "focused",
        hoveredNodeID: "hovered",
        hoverEnabled: true,
      }),
    ).toEqual(new Set(["selected-a", "selected-b", "config", "expanded", "focused", "hovered"]));
    expect(
      collectFocusedNodeIDs({
        selectedNodeIDs: ["selected-a"],
        hoveredNodeID: "hovered",
        hoverEnabled: false,
      }),
    ).toEqual(new Set(["selected-a"]));
    expect(
      collectFocusedNodeIDs({
        selectedNodeIDs: [],
        configurationNodeID: null,
        expandedVersionNodeID: null,
        focusedNodeID: null,
        hoveredNodeID: null,
        hoverEnabled: true,
      }),
    ).toEqual(new Set());
  });

  test("isHoverEnabled is suppressed by dragging, panning, wheel panning, minimap panning, or active drag", () => {
    const idle = {
      dragging: false,
      panning: false,
      wheelPanning: false,
      minimapPanning: false,
      activeDrag: null,
    };
    expect(isHoverEnabled(idle)).toBe(true);
    expect(isHoverEnabled({ ...idle, dragging: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, panning: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, wheelPanning: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, minimapPanning: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, activeDrag: new Set(["a"]) })).toBe(false);
  });

  test("resolveFocusedNodeIDs unions all five sources and suppresses hover under every interaction source", () => {
    const idle = {
      selectedNodeIDs: ["selected-a", "selected-b"],
      configurationNodeID: "config",
      expandedVersionNodeID: "expanded",
      focusedNodeID: "focused",
      hoveredNodeID: "hovered",
      dragging: false,
      panning: false,
      wheelPanning: false,
      minimapPanning: false,
      activeDrag: null,
    };
    const withoutHover = new Set(["selected-a", "selected-b", "config", "expanded", "focused"]);
    expect(resolveFocusedNodeIDs(idle)).toEqual(new Set([...withoutHover, "hovered"]));
    expect(resolveFocusedNodeIDs({ ...idle, dragging: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, panning: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, wheelPanning: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, minimapPanning: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, activeDrag: new Set(["drag-source"]) })).toEqual(
      withoutHover,
    );
    expect(resolveFocusedNodeIDs({ ...idle, activeDrag: new Set() })).toEqual(
      new Set([...withoutHover, "hovered"]),
    );
  });

  test("isEdgeNormallyVisible follows mode and keeps selected edges visible in focused mode", () => {
    const plain = makeEdge();
    const selected = makeEdge({ selected: true });
    const focused = new Set(["a"]);
    expect(isEdgeNormallyVisible(makeEdge({ source: "x", target: "y" }), "all", new Set())).toBe(
      true,
    );
    expect(isEdgeNormallyVisible(plain, "focused", focused)).toBe(true);
    expect(isEdgeNormallyVisible(plain, "focused", new Set(["b"]))).toBe(true);
    expect(isEdgeNormallyVisible(plain, "focused", new Set(["x"]))).toBe(false);
    expect(isEdgeNormallyVisible(selected, "focused", new Set())).toBe(true);
    expect(isEdgeNormallyVisible(plain, "hidden", focused)).toBe(false);
    expect(isEdgeNormallyVisible(selected, "hidden", focused)).toBe(false);
  });

  test("projectCanvasEdges fast path returns the original array when fully idle", () => {
    const edges = [
      makeEdge({ id: "a->b", source: "a", target: "b" }),
      makeEdge({ id: "b->c", source: "b", target: "c", className: "custom" }),
    ];
    const projected = projectCanvasEdges(edges, {
      mode: "all",
      focusedNodeIDs: new Set(["a"]),
    });
    expect(projected).toBe(edges);
  });

  test("highlight only decorates normal edges and preserves other edge objects", () => {
    const matching = makeEdge({ id: "a->b", source: "a", target: "b", className: "custom" });
    const other = makeEdge({ id: "b->c", source: "b", target: "c" });
    const edges = [matching, other];
    const projected = projectCanvasEdges(edges, {
      mode: "all",
      focusedNodeIDs: new Set(),
      highlightedReferenceEdge: { sourceNodeID: "a", targetNodeID: "b" },
    });
    expect(projected[0]?.className).toBe("custom is-ref-highlighted");
    expect(projected[1]).toBe(other);
    expect(matching.className).toBe("custom");
  });

  test("focused mode shows direct inputs and outputs of focused nodes, hides unrelated edges, and keeps selected edges", () => {
    const outgoing = makeEdge({
      id: "a->b",
      source: "a",
      target: "b",
      selectable: false,
      hidden: false,
      className: "outgoing",
    });
    const incoming = makeEdge({
      id: "c->a",
      source: "c",
      target: "a",
      selectable: true,
      focusable: true,
    });
    const unrelated = makeEdge({
      id: "c->d",
      source: "c",
      target: "d",
      className: "unrelated",
      selectable: true,
    });
    const preselected = makeEdge({
      id: "d->e",
      source: "d",
      target: "e",
      selected: true,
      className: "kept",
    });
    const projected = projectCanvasEdges([outgoing, incoming, unrelated, preselected], {
      mode: "focused",
      focusedNodeIDs: new Set(["a"]),
    });
    expect(projected[0]).toBe(outgoing);
    expect(projected[1]).toBe(incoming);
    expect(projected[2]).toMatchObject({
      id: "c->d",
      hidden: true,
      selectable: false,
      focusable: false,
      className: "unrelated",
    });
    expect(projected[3]).toBe(preselected);
  });

  test("focused mode hides every edge when no node is focused and no edge is selected", () => {
    const edges = [makeEdge({ id: "a->b" }), makeEdge({ id: "c->d" })];
    const projected = projectCanvasEdges(edges, {
      mode: "focused",
      focusedNodeIDs: new Set(),
    });
    expect(projected.every((edge) => edge.hidden === true)).toBe(true);
    expect(projected.every((edge) => edge.selectable === false && edge.focusable === false)).toBe(
      true,
    );
  });

  test("hidden mode hides all edges while preserving original class names", () => {
    const edges = [
      makeEdge({ id: "a->b", className: "first", selected: false }),
      makeEdge({ id: "c->d", className: "second" }),
    ];
    const projected = projectCanvasEdges(edges, {
      mode: "hidden",
      focusedNodeIDs: new Set(["a"]),
    });
    expect(projected).toMatchObject([
      { id: "a->b", hidden: true, selectable: false, focusable: false, className: "first" },
      { id: "c->d", hidden: true, selectable: false, focusable: false, className: "second" },
    ]);
  });

  test("active drag feedback overrides hidden and recently created states and stays read-only without highlight", () => {
    const dragged = makeEdge({ id: "a->b", source: "a", target: "b", className: "base" });
    const unrelated = makeEdge({ id: "c->d", source: "c", target: "d" });
    const projected = projectCanvasEdges([dragged, unrelated], {
      mode: "hidden",
      focusedNodeIDs: new Set(),
      activeDrag: new Set(["a"]),
      recentlyCreatedEdges: new Map([["a->b", recentEdge("fading")]]),
      highlightedReferenceEdge: { sourceNodeID: "a", targetNodeID: "b" },
    });
    expect(projected[0]).toMatchObject({
      id: "a->b",
      hidden: false,
      selectable: false,
      focusable: false,
    });
    expect(classesOf(projected[0]!)).toEqual(["base", "is-connection-feedback"]);
    expect(projected[1]).toMatchObject({
      id: "c->d",
      hidden: true,
      selectable: false,
      focusable: false,
    });
  });

  test("normal visibility takes priority over active drag and recently created feedback", () => {
    const normal = makeEdge({
      id: "a->b",
      source: "a",
      target: "b",
      selectable: true,
      focusable: true,
      hidden: false,
      className: "normal",
    });
    const feedback = makeEdge({ id: "x->y", source: "x", target: "y" });
    const edges = [normal, feedback];
    const projected = projectCanvasEdges(edges, {
      mode: "focused",
      focusedNodeIDs: new Set(["a"]),
      activeDrag: new Set(["a", "x"]),
      recentlyCreatedEdges: new Map([["a->b", recentEdge("holding")]]),
      highlightedReferenceEdge: { sourceNodeID: "a", targetNodeID: "b" },
    });
    expect(projected[0]?.selectable).toBe(true);
    expect(projected[0]?.focusable).toBe(true);
    expect(classesOf(projected[0]!)).toEqual(["normal", "is-ref-highlighted"]);
    expect(projected[1]).toMatchObject({
      id: "x->y",
      hidden: false,
      selectable: false,
      focusable: false,
    });
    expect(classesOf(projected[1]!)).toEqual(["is-connection-feedback"]);
  });

  test("recently created edges render holding and fading feedback classes independently", () => {
    const holding = makeEdge({ id: "a->b", source: "a", target: "b" });
    const fading = makeEdge({ id: "c->d", source: "c", target: "d", className: "fade" });
    const projected = projectCanvasEdges([holding, fading], {
      mode: "focused",
      focusedNodeIDs: new Set(),
      recentlyCreatedEdges: new Map([
        ["a->b", recentEdge("holding")],
        ["c->d", recentEdge("fading")],
      ]),
    });
    expect(projected[0]).toMatchObject({
      hidden: false,
      selectable: false,
      focusable: false,
    });
    expect(classesOf(projected[0]!)).toEqual(["is-connection-feedback", "is-recently-created"]);
    expect(projected[1]).toMatchObject({
      hidden: false,
      selectable: false,
      focusable: false,
    });
    expect(classesOf(projected[1]!)).toEqual([
      "fade",
      "is-connection-feedback",
      "is-recently-created-fading",
    ]);
  });

  test("previous projected edges keep unchanged edge objects and array references stable", () => {
    const first = makeEdge({ id: "a->b", source: "a", target: "b" });
    const second = makeEdge({ id: "c->d", source: "c", target: "d" });
    const edges = [first, second];
    const initial = projectCanvasEdges(edges, {
      mode: "focused",
      focusedNodeIDs: new Set(["a", "c"]),
      highlightedReferenceEdge: { sourceNodeID: "a", targetNodeID: "b" },
    });
    expect(initial[0]).not.toBe(first);
    expect(initial[1]).toBe(second);

    const repeated = projectCanvasEdges(edges, {
      mode: "focused",
      focusedNodeIDs: new Set(["a", "c"]),
      highlightedReferenceEdge: { sourceNodeID: "a", targetNodeID: "b" },
      previousProjectedEdges: initial,
    });
    expect(repeated).toBe(initial);

    const changedHighlight = projectCanvasEdges(edges, {
      mode: "focused",
      focusedNodeIDs: new Set(["a", "c"]),
      highlightedReferenceEdge: { sourceNodeID: "c", targetNodeID: "d" },
      previousProjectedEdges: initial,
    });
    expect(changedHighlight).not.toBe(initial);
    expect(changedHighlight[0]).toBe(first);
    expect(changedHighlight[1]).not.toBe(initial[1]);
    expect(changedHighlight[1]).not.toBe(second);
    expect(classesOf(changedHighlight[1]!)).toEqual(["is-ref-highlighted"]);
  });

  test("all mode with transient feedback keeps unaffected normal edge references and array identity", () => {
    const feedback = makeEdge({ id: "x->y", source: "x", target: "y" });
    const normal = makeEdge({ id: "a->b", source: "a", target: "b" });
    const edges = [feedback, normal];
    const projected = projectCanvasEdges(edges, {
      mode: "all",
      focusedNodeIDs: new Set(),
      activeDrag: new Set(["x"]),
    });
    expect(projected).toBe(edges);
    expect(projected[0]).toBe(feedback);
    expect(projected[1]).toBe(normal);
  });

  test("dimmedEdgeIDs decorates normal and active-drag feedback edges without unhiding hidden edges or breaking fast-path stability", () => {
    const outgoing = makeEdge({ id: "a->b", source: "a", target: "b" });
    const kept = makeEdge({ id: "a->c", source: "a", target: "c" });
    const hidden = makeEdge({ id: "x->y", source: "x", target: "y" });
    const edges = [outgoing, kept, hidden];

    expect(
      projectCanvasEdges(edges, {
        mode: "all",
        focusedNodeIDs: new Set(),
        dimmedEdgeIDs: new Set(),
      }),
    ).toBe(edges);

    const dimmedAll = projectCanvasEdges(edges, {
      mode: "all",
      focusedNodeIDs: new Set(),
      dimmedEdgeIDs: new Set(["a->b"]),
    });
    expect(classesOf(dimmedAll[0]!)).toEqual(["is-rewire-source-dimmed"]);
    expect(dimmedAll[1]).toBe(kept);
    expect(dimmedAll[2]).toBe(hidden);

    const repeated = projectCanvasEdges(edges, {
      mode: "all",
      focusedNodeIDs: new Set(),
      dimmedEdgeIDs: new Set(["a->b"]),
      previousProjectedEdges: dimmedAll,
    });
    expect(repeated).toBe(dimmedAll);

    const dimmedHidden = projectCanvasEdges(edges, {
      mode: "hidden",
      focusedNodeIDs: new Set(),
      activeDrag: new Set(["a"]),
      dimmedEdgeIDs: new Set(["a->b", "x->y"]),
    });
    expect(dimmedHidden[0]).toMatchObject({ hidden: false, selectable: false, focusable: false });
    expect(classesOf(dimmedHidden[0]!)).toEqual([
      "is-connection-feedback",
      "is-rewire-source-dimmed",
    ]);
    expect(dimmedHidden[1]).toMatchObject({ hidden: false, selectable: false, focusable: false });
    expect(classesOf(dimmedHidden[1]!)).toEqual(["is-connection-feedback"]);
    expect(dimmedHidden[2]).toMatchObject({ hidden: true, selectable: false, focusable: false });
    expect(classesOf(dimmedHidden[2]!)).toEqual([]);
  });

  test("filterInteractiveEdgeChanges blocks selection on non-normal edges and allows deselection or other changes", () => {
    const visible = makeEdge({ id: "a->b", source: "a", target: "b" });
    const hidden = makeEdge({ id: "c->d", source: "c", target: "d" });
    const edges = [visible, hidden];
    const changes: EdgeChange[] = [
      { id: "a->b", type: "select", selected: true },
      { id: "c->d", type: "select", selected: true },
      { id: "c->d", type: "select", selected: false },
      { id: "c->d", type: "remove" },
    ];
    const filtered = filterInteractiveEdgeChanges(
      changes,
      edges,
      "focused",
      new Set(["a"]),
    );
    expect(filtered).toEqual([
      { id: "a->b", type: "select", selected: true },
      { id: "c->d", type: "select", selected: false },
      { id: "c->d", type: "remove" },
    ]);
    const allowed = [{ id: "a->b", type: "select", selected: true } as EdgeChange];
    expect(filterInteractiveEdgeChanges(allowed, edges, "focused", new Set(["a"]))).toBe(allowed);
    expect(
      filterInteractiveEdgeChanges(
        [{ id: "a->b", type: "select", selected: true }],
        edges,
        "hidden",
        new Set(["a"]),
      ),
    ).toEqual([]);
    expect(
      filterInteractiveEdgeChanges(
        [{ id: "c->d", type: "select", selected: true }],
        edges,
        "all",
        new Set(),
      ),
    ).toHaveLength(1);
  });

  test("filterInteractiveSelectedEdges only returns selected edges that are currently interactive", () => {
    const edges = [
      makeEdge({ id: "a->b", source: "a", target: "b", selected: true }),
      makeEdge({ id: "c->d", source: "c", target: "d", selected: true }),
      makeEdge({ id: "e->f", source: "e", target: "f", selected: false }),
    ];
    expect(
      filterInteractiveSelectedEdges(edges, "focused", new Set(["a"])).map((edge) => edge.id),
    ).toEqual(["a->b", "c->d"]);
    expect(filterInteractiveSelectedEdges(edges, "hidden", new Set(["a"]))).toEqual([]);
    expect(
      filterInteractiveSelectedEdges(edges, "all", new Set()).map((edge) => edge.id),
    ).toEqual(["a->b", "c->d"]);
  });
});

function createFeedbackHarness(
  edges: Edge[],
  options: { mode?: "all" | "focused" | "hidden"; reducedMotion?: boolean } = {},
) {
  const store = createStore<ConnectionVisibilityStoreState>(() => ({
    ...createIdleConnectionVisibilityState(),
    mode: options.mode ?? "hidden",
  }));
  const interactiveIDs = new Set<string>();
  let reducedMotion = options.reducedMotion ?? false;
  const controller = createCanvasConnectionFeedbackController({
    store,
    getEdges: () => edges,
    isEdgeInteractive: (edge) => interactiveIDs.has(edge.id),
    getReducedMotion: () => reducedMotion,
  });
  return {
    store,
    controller,
    interactiveIDs,
    setReducedMotion: (next: boolean) => {
      reducedMotion = next;
    },
    setMode: (mode: "all" | "focused" | "hidden") => store.setState({ mode }),
  };
}

function recentStages(
  store: ReturnType<typeof createFeedbackHarness>["store"],
): Record<string, RecentlyCreatedEdgeStage> {
  return Object.fromEntries(
    Array.from(store.getState().recentlyCreatedEdges.entries()).map(([id, entry]) => [
      id,
      entry.stage,
    ]),
  );
}

describe("canvas connection feedback reveal lifecycle", () => {
  test("reveal holds 1200ms, fades 150ms, refreshes repeated edges, and skips missing or interactive edges", async () => {
    const clock = installFakeClock(150);
    const edges = [
      makeEdge({ id: "a->b", source: "a", target: "b" }),
      makeEdge({ id: "c->d", source: "c", target: "d" }),
    ];
    const { store, controller, interactiveIDs } = createFeedbackHarness(edges);
    interactiveIDs.add("a->b");
    controller.revealCreatedEdges(["a", "c", "missing", "a"], "b");
    expect(recentStages(store)).toEqual({});
    controller.revealCreatedEdges(["a"], "b");
    expect(recentStages(store)).toEqual({});
    interactiveIDs.clear();
    controller.revealCreatedEdges(["a", "missing", "a"], "b");
    expect(recentStages(store)).toEqual({ "a->b": "holding" });
    await clock.advance(600);
    controller.revealCreatedEdges(["a"], "b");
    await clock.advance(600);
    expect(recentStages(store)).toEqual({ "a->b": "holding" });
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS - 601);
    expect(recentStages(store)).toEqual({ "a->b": "holding" });
    await clock.advance(1);
    expect(recentStages(store)).toEqual({ "a->b": "fading" });
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS - 1);
    expect(recentStages(store)).toEqual({ "a->b": "fading" });
    await clock.advance(1);
    expect(recentStages(store)).toEqual({});
  });

  test("multi-edge timers stay independent and repeated reveal restarts only the target edge", async () => {
    const clock = installFakeClock(150);
    const edges = [
      makeEdge({ id: "a->x", source: "a", target: "x" }),
      makeEdge({ id: "c->x", source: "c", target: "x" }),
    ];
    const { store, controller } = createFeedbackHarness(edges);
    controller.revealCreatedEdges(["a", "c"], "x");
    expect(recentStages(store)).toEqual({ "a->x": "holding", "c->x": "holding" });
    await clock.advance(600);
    controller.revealCreatedEdges(["c"], "x");
    await clock.advance(600);
    expect(recentStages(store)).toEqual({ "a->x": "fading", "c->x": "holding" });
    await clock.advance(150);
    expect(recentStages(store)).toEqual({ "c->x": "holding" });
    await clock.advance(450);
    expect(recentStages(store)).toEqual({ "c->x": "fading" });
    await clock.advance(150);
    expect(recentStages(store)).toEqual({});
  });

  test("reduced motion keeps the full 1200ms hold and removes the edge without a fading stage", async () => {
    const clock = installFakeClock(150);
    const edges = [makeEdge({ id: "a->b", source: "a", target: "b" })];
    const { store, controller, setReducedMotion } = createFeedbackHarness(edges);
    controller.revealCreatedEdges(["a"], "b");
    await clock.advance(600);
    setReducedMotion(true);
    await clock.advance(599);
    expect(recentStages(store)).toEqual({ "a->b": "holding" });
    await clock.advance(1);
    expect(recentStages(store)).toEqual({});
    const stages: RecentlyCreatedEdgeStage[] = [];
    const unsubscribe = store.subscribe((state) => {
      const entry = state.recentlyCreatedEdges.get("a->b");
      if (entry) stages.push(entry.stage);
    });
    controller.revealCreatedEdges(["a"], "b");
    await clock.advance(1200);
    unsubscribe();
    expect(stages).toEqual(["holding"]);
    expect(recentStages(store)).toEqual({});
  });

  test("active drag keeps an edge visible as read-only feedback after its fading timer expires", async () => {
    const clock = installFakeClock(150);
    const edge = makeEdge({ id: "a->b", source: "a", target: "b" });
    const { store, controller, setMode } = createFeedbackHarness([edge]);
    controller.revealCreatedEdges(["a"], "b");
    await clock.advance(1200);
    expect(recentStages(store)).toEqual({ "a->b": "fading" });
    store.setState({ activeDrag: new Set(["a"]) });
    const duringDrag = projectCanvasEdges([edge], {
      mode: "hidden",
      focusedNodeIDs: new Set(),
      activeDrag: store.getState().activeDrag,
      recentlyCreatedEdges: store.getState().recentlyCreatedEdges,
    });
    expect(duringDrag[0]).toMatchObject({
      hidden: false,
      selectable: false,
      focusable: false,
    });
    expect(classesOf(duringDrag[0]!)).toEqual(["is-connection-feedback"]);
    await clock.advance(150);
    expect(recentStages(store)).toEqual({});
    const afterFade = projectCanvasEdges([edge], {
      mode: "hidden",
      focusedNodeIDs: new Set(),
      activeDrag: store.getState().activeDrag,
      recentlyCreatedEdges: store.getState().recentlyCreatedEdges,
    });
    expect(afterFade[0]).toMatchObject({ hidden: false, selectable: false, focusable: false });
    expect(classesOf(afterFade[0]!)).toEqual(["is-connection-feedback"]);
    store.setState({ activeDrag: null });
    const afterCancel = projectCanvasEdges([edge], {
      mode: "hidden",
      focusedNodeIDs: new Set(),
      activeDrag: store.getState().activeDrag,
      recentlyCreatedEdges: store.getState().recentlyCreatedEdges,
    });
    expect(afterCancel[0]).toMatchObject({
      hidden: true,
      selectable: false,
      focusable: false,
    });
    setMode("focused");
    const normal = projectCanvasEdges([edge], {
      mode: "focused",
      focusedNodeIDs: new Set(["a"]),
    });
    expect(normal[0]).toBe(edge);
  });

  test("prune removes deleted or normally visible edges, cancels timers, and clear removes everything", async () => {
    const clock = installFakeClock(150);
    const edges = [
      makeEdge({ id: "a->b", source: "a", target: "b" }),
      makeEdge({ id: "c->d", source: "c", target: "d" }),
    ];
    const { store, controller, interactiveIDs } = createFeedbackHarness(edges);
    controller.revealCreatedEdges(["a"], "b");
    controller.revealCreatedEdges(["c"], "d");
    expect(recentStages(store)).toEqual({ "a->b": "holding", "c->d": "holding" });
    interactiveIDs.add("a->b");
    controller.pruneRecentlyCreatedEdges(edges);
    expect(recentStages(store)).toEqual({ "c->d": "holding" });
    await clock.advance(600);
    controller.pruneRecentlyCreatedEdges(edges.filter((edge) => edge.id !== "c->d"));
    expect(recentStages(store)).toEqual({});
    await clock.advance(2000);
    expect(recentStages(store)).toEqual({});
    controller.revealCreatedEdges(["a"], "b");
    controller.clearRecentlyCreatedEdges();
    expect(recentStages(store)).toEqual({});
    await clock.advance(2000);
    expect(recentStages(store)).toEqual({});
  });

  test("revealEdges reveals arbitrary single-source multi-target edge sets with independent timers and reduced motion", async () => {
    const clock = installFakeClock(150);
    const edges = [
      makeEdge({ id: "b->t1", source: "b", target: "t1" }),
      makeEdge({ id: "b->t2", source: "b", target: "t2" }),
      makeEdge({ id: "c->t3", source: "c", target: "t3" }),
    ];
    const { store, controller, interactiveIDs, setReducedMotion } = createFeedbackHarness(edges);
    interactiveIDs.add("c->t3");
    controller.revealEdges([
      { sourceID: "b", targetID: "t1" },
      { sourceID: "b", targetID: "t2" },
      { sourceID: "b", targetID: "t1" },
      { sourceID: "b", targetID: "missing" },
      { sourceID: "c", targetID: "t3" },
    ]);
    expect(recentStages(store)).toEqual({ "b->t1": "holding", "b->t2": "holding" });

    await clock.advance(600);
    controller.revealEdges([{ sourceID: "b", targetID: "t2" }]);
    await clock.advance(600);
    expect(recentStages(store)).toEqual({ "b->t1": "fading", "b->t2": "holding" });
    await clock.advance(150);
    expect(recentStages(store)).toEqual({ "b->t2": "holding" });

    setReducedMotion(true);
    await clock.advance(449);
    expect(recentStages(store)).toEqual({ "b->t2": "holding" });
    await clock.advance(1);
    expect(recentStages(store)).toEqual({});

    interactiveIDs.clear();
    controller.revealEdges([{ sourceID: "c", targetID: "t3" }]);
    expect(recentStages(store)).toEqual({ "c->t3": "holding" });
    interactiveIDs.add("c->t3");
    controller.pruneRecentlyCreatedEdges(edges);
    expect(recentStages(store)).toEqual({});
  });
});
