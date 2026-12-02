import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Edge } from "@xyflow/react";
import {
  CONNECTION_SNAP_RADIUS_CSS_PX,
  connectionAllowed,
  resolveConnectionDrop,
  type ConnectionDropStart,
} from "@/features/canvas/canvasConnection";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

type Rect = { left: number; top: number; width: number; height: number };
type HitRegion = { element: HTMLElement; rect: Rect; priority: number };

let hits: HitRegion[] = [];

beforeEach(() => {
  document.body.replaceChildren();
  hits = [];
  document.elementFromPoint = (clientX: number, clientY: number) => {
    const hit = hits.find((value) => contains(value.rect, clientX, clientY));
    return hit?.element ?? null;
  };
});

function contains(rect: Rect, clientX: number, clientY: number): boolean {
  return (
    clientX >= rect.left &&
    clientX <= rect.left + rect.width &&
    clientY >= rect.top &&
    clientY <= rect.top + rect.height
  );
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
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

function place(element: HTMLElement, box: Rect, hitPriority: number | null = 0): void {
  element.getBoundingClientRect = () => rect(box.left, box.top, box.width, box.height);
  if (hitPriority === null) return;
  hits.push({ element, rect: box, priority: hitPriority });
  hits.sort((left, right) => right.priority - left.priority);
}

function createRoot(): HTMLElement {
  const root = document.createElement("div");
  root.className = "react-flow";
  place(root, { left: 0, top: 0, width: 1000, height: 700 }, -2);
  const pane = document.createElement("div");
  pane.className = "react-flow__pane";
  place(pane, { left: 0, top: 0, width: 1000, height: 700 }, -1);
  root.append(pane);
  document.body.append(root);
  return root;
}

interface TestNode {
  root: HTMLElement;
  card: HTMLElement;
  source: HTMLElement;
  target: HTMLElement;
}

function createNode(
  id: string,
  box: Rect,
  options: {
    cardHitPriority?: number | null;
    sourceHitPriority?: number;
    targetHitPriority?: number;
  } = {},
): TestNode {
  const root = document.createElement("div");
  root.className = "react-flow__node";
  root.dataset.id = id;
  place(root, box, 1);
  const card = document.createElement("div");
  card.className = "node-main-card";
  card.dataset.canvasMainCard = id;
  place(card, box, options.cardHitPriority ?? 2);
  const target = document.createElement("div");
  target.className = "react-flow__handle target";
  target.dataset.nodeid = id;
  target.dataset.handlepos = "left";
  place(
    target,
    { left: box.left - 4.5, top: box.top + box.height / 2 - 4.5, width: 9, height: 9 },
    options.targetHitPriority ?? 3,
  );
  const source = document.createElement("div");
  source.className = "react-flow__handle source";
  source.dataset.nodeid = id;
  source.dataset.handlepos = "right";
  place(
    source,
    {
      left: box.left + box.width - 4.5,
      top: box.top + box.height / 2 - 4.5,
      width: 9,
      height: 9,
    },
    options.sourceHitPriority ?? 3,
  );
  card.append(target, source);
  root.append(card);
  return { root, card, source, target };
}

function edge(source: string, target: string): Edge {
  return { id: `${source}->${target}`, source, target };
}

const sourceStart: ConnectionDropStart = { nodeID: "a", handleType: "source" };
const targetStart: ConnectionDropStart = { nodeID: "b", handleType: "target" };

describe("canvas connection resolution", () => {
  test("keeps an explicit target handle ahead of the surrounding card", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);

    const drop = resolveConnectionDrop({
      root,
      clientX: target.target.getBoundingClientRect().left + 4.5,
      clientY: target.target.getBoundingClientRect().top + 4.5,
      start: sourceStart,
      edges: [],
    });

    expect(drop.kind).toBe("target");
    if (drop.kind !== "target") return;
    expect(drop.connection).toEqual({
      source: "a",
      target: "b",
      sourceHandle: null,
      targetHandle: null,
    });
    expect(drop.handle).toBe(target.target);
    expect(drop.card).toBe(target.card);
  });

  test("reverses a drag from an input handle to another output handle", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);

    const drop = resolveConnectionDrop({
      root,
      clientX: source.source.getBoundingClientRect().left + 4.5,
      clientY: source.source.getBoundingClientRect().top + 4.5,
      start: targetStart,
      edges: [],
    });

    expect(drop.kind).toBe("target");
    if (drop.kind !== "target") return;
    expect(drop.connection).toEqual({
      source: "a",
      target: "b",
      sourceHandle: null,
      targetHandle: null,
    });
    expect(drop.handle).toBe(source.source);
  });

  test("rejects a same-type handle instead of falling through to its card", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);

    const drop = resolveConnectionDrop({
      root,
      clientX: target.source.getBoundingClientRect().left + 4.5,
      clientY: target.source.getBoundingClientRect().top + 4.5,
      start: sourceStart,
      edges: [],
    });

    expect(drop).toEqual({ kind: "none", reason: "wrong-direction" });
  });

  test("accepts the whole main card including nested controls", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);
    const play = document.createElement("button");
    play.className = "nodrag";
    place(play, { left: 560, top: 140, width: 24, height: 24 }, 5);
    target.card.append(play);

    const drop = resolveConnectionDrop({
      root,
      clientX: 570,
      clientY: 150,
      start: sourceStart,
      edges: [],
    });

    expect(drop.kind).toBe("target");
    if (drop.kind !== "target") return;
    expect(drop.connection.source).toBe("a");
    expect(drop.connection.target).toBe("b");
  });

  test("does not pass a non-card top node region to the card below it", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const lower = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    const upper = createNode(
      "c",
      { left: 480, top: 80, width: 224, height: 260 },
      { cardHitPriority: null },
    );
    root.append(source.root, lower.root, upper.root);
    hits = hits.filter((hit) => hit.element !== upper.card && hit.element !== upper.root);
    place(upper.root, { left: 480, top: 80, width: 224, height: 260 }, 6);

    const drop = resolveConnectionDrop({
      root,
      clientX: 620,
      clientY: 150,
      start: sourceStart,
      edges: [],
    });

    expect(drop).toEqual({ kind: "none", reason: "blocked" });
  });
});

describe("canvas connection resolution", () => {

  test("does not pass an overlay outside the flow to an underlying card", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);
    const dock = document.createElement("aside");
    place(dock, { left: 500, top: 100, width: 400, height: 200 }, 6);
    document.body.append(dock);

    const drop = resolveConnectionDrop({
      root,
      clientX: 600,
      clientY: 150,
      start: sourceStart,
      edges: [],
    });

    expect(drop).toEqual({ kind: "none", reason: "outside" });
  });

  test("magnetically snaps within 12 CSS px on blank canvas", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);
    const centerY = target.target.getBoundingClientRect().top + 4.5;

    const drop = resolveConnectionDrop({
      root,
      clientX: target.card.getBoundingClientRect().left - CONNECTION_SNAP_RADIUS_CSS_PX + 2,
      clientY: centerY,
      start: sourceStart,
      edges: [],
    });

    expect(drop.kind).toBe("target");
    if (drop.kind !== "target") return;
    expect(drop.connection.target).toBe("b");
  });

  test("leaves blank releases beyond the magnetic radius unconnected", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);

    const drop = resolveConnectionDrop({
      root,
      clientX: target.card.getBoundingClientRect().left - CONNECTION_SNAP_RADIUS_CSS_PX - 1,
      clientY: target.target.getBoundingClientRect().top + 4.5,
      start: sourceStart,
      edges: [],
    });

    expect(drop).toEqual({ kind: "none", reason: "no-target" });
  });

  test("chooses an eligible nearby port when the closest port would duplicate an edge", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const duplicate = createNode("b", { left: 500, top: 130, width: 224, height: 50 });
    const target = createNode("c", { left: 500, top: 143, width: 224, height: 36 });
    root.append(source.root, duplicate.root, target.root);

    expect(
      resolveConnectionDrop({
        root,
        clientX: 490,
        clientY: 155,
        start: sourceStart,
        edges: [edge("a", "b")],
      }),
    ).toMatchObject({ kind: "target", connection: { source: "a", target: "c" } });

    expect(
      resolveConnectionDrop({
        root,
        clientX: 490,
        clientY: 158,
        start: sourceStart,
        edges: [],
      }),
    ).toEqual({ kind: "none", reason: "no-target" });
  });

  test("does not use a magnetically covered handle", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);
    const cover = document.createElement("div");
    cover.className = "react-flow__node";
    place(cover, { left: 495, top: 155, width: 10, height: 10 }, 4);
    root.append(cover);

    const drop = resolveConnectionDrop({
      root,
      clientX: target.card.getBoundingClientRect().left - 10,
      clientY: target.target.getBoundingClientRect().top + 4.5,
      start: sourceStart,
      edges: [],
    });

    expect(drop).toEqual({ kind: "none", reason: "no-target" });
  });
});

describe("canvas connection resolution", () => {

  test("rejects self links and duplicate directions but allows the reverse edge", () => {
    const root = createRoot();
    const source = createNode("a", { left: 100, top: 100, width: 224, height: 126 });
    const target = createNode("b", { left: 500, top: 100, width: 224, height: 126 });
    root.append(source.root, target.root);
    const cardPoint = { clientX: 600, clientY: 150 };

    expect(
      resolveConnectionDrop({ root, ...cardPoint, start: sourceStart, edges: [] }),
    ).toMatchObject({ kind: "target" });
    expect(
      resolveConnectionDrop({
        root,
        ...cardPoint,
        start: { nodeID: "b", handleType: "source" },
        edges: [],
      }),
    ).toMatchObject({ kind: "none", reason: "self" });
    expect(
      resolveConnectionDrop({
        root,
        ...cardPoint,
        start: sourceStart,
        edges: [edge("a", "b")],
      }),
    ).toEqual({ kind: "none", reason: "duplicate" });
    expect(
      resolveConnectionDrop({
        root,
        clientX: 200,
        clientY: 150,
        start: { nodeID: "b", handleType: "source" },
        edges: [edge("a", "b")],
      }),
    ).toMatchObject({
      kind: "target",
      connection: { source: "b", target: "a" },
    });
  });

  test("rejects releases outside the flow root", () => {
    const root = createRoot();
    expect(
      resolveConnectionDrop({
        root,
        clientX: 1200,
        clientY: 150,
        start: sourceStart,
        edges: [],
      }),
    ).toEqual({ kind: "none", reason: "outside" });
  });
});

describe("canvas connection validity", () => {
  test("requires distinct endpoints and no same-direction duplicate", () => {
    expect(connectionAllowed({ source: "a", target: "a" }, [])).toBe(false);
    expect(connectionAllowed({ source: "a", target: "b" }, [edge("a", "b")])).toBe(false);
    expect(connectionAllowed({ source: "a", target: "b" }, [edge("b", "a")])).toBe(true);
  });
});
