import { describe, expect, test } from "bun:test";
import type { Edge, EdgeChange } from "@xyflow/react";
import {
  collectFocusedNodeIDs,
  createIdleConnectionVisibilityState,
  filterInteractiveEdgeChanges,
  filterInteractiveSelectedEdges,
  isEdgeNormallyVisible,
  isHoverEnabled,
  projectCanvasEdges,
  resolveFocusedNodeIDs,
  type RecentlyCreatedEdgeEntry,
  type RecentlyCreatedEdgeStage,
} from "@/features/canvas/canvasConnectionVisibility";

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

  test("isHoverEnabled is suppressed by dragging, panning, wheel panning, or active drag", () => {
    const idle = { dragging: false, panning: false, wheelPanning: false, activeDrag: null };
    expect(isHoverEnabled(idle)).toBe(true);
    expect(isHoverEnabled({ ...idle, dragging: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, panning: true })).toBe(false);
    expect(isHoverEnabled({ ...idle, wheelPanning: true })).toBe(false);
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
      activeDrag: null,
    };
    const withoutHover = new Set(["selected-a", "selected-b", "config", "expanded", "focused"]);
    expect(resolveFocusedNodeIDs(idle)).toEqual(new Set([...withoutHover, "hovered"]));
    expect(resolveFocusedNodeIDs({ ...idle, dragging: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, panning: true })).toEqual(withoutHover);
    expect(resolveFocusedNodeIDs({ ...idle, wheelPanning: true })).toEqual(withoutHover);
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
