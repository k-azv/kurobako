import { beforeEach, describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import {
  CONNECTION_SNAP_RADIUS_CSS_PX,
  WIRE_CREATE_MIN_DRAG_DISTANCE_PX,
  buildCanvasEdgePath,
  computeObstacleArcY,
  connectionAllowed,
  evaluateRewireCandidate,
  exceedsWireCreateDragThreshold,
  isShiftRewireHandleStart,
  resolveAggregateDrop,
  resolveConnectionDrop,
  resolveRewireDrop,
  type ConnectionDropStart,
} from "@/features/canvas/CanvasConnection";
import type { RewirePreview } from "@/api/client";
import { registerCleanup } from "./setup";

type Rect = { left: number; top: number; width: number; height: number };
let hits: Array<{ element: HTMLElement; rect: Rect; priority: number }> = [];

const containsPoint = (rect: Rect, px: number, py: number) =>
  px >= rect.left && px <= rect.left + rect.width && py >= rect.top && py <= rect.top + rect.height;

beforeEach(() => {
  hits = [];
  const originalDescriptors = {
    elementFromPoint: Object.getOwnPropertyDescriptor(document, "elementFromPoint"),
    elementsFromPoint: Object.getOwnPropertyDescriptor(document, "elementsFromPoint"),
  };
  registerCleanup(() => {
    for (const name of ["elementFromPoint", "elementsFromPoint"] as const) {
      const descriptor = originalDescriptors[name];
      if (descriptor) Object.defineProperty(document, name, descriptor);
      else Reflect.deleteProperty(document, name);
    }
  });
  document.elementFromPoint = (px: number, py: number) =>
    hits.find(({ rect }) => containsPoint(rect, px, py))?.element ?? null;
  document.elementsFromPoint = (px: number, py: number) =>
    hits.filter(({ rect }) => containsPoint(rect, px, py)).map(({ element }) => element);
});

function place(el: HTMLElement, box: Rect, priority: number | null = 0, hitBox: Rect = box) {
  el.getBoundingClientRect = () =>
    ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
      x: box.left,
      y: box.top,
      toJSON: () => ({}),
    }) as DOMRect;
  if (priority !== null) {
    hits = hits.filter((hit) => hit.element !== el);
    hits.push({ element: el, rect: hitBox, priority });
    hits.sort((lhs, rhs) => rhs.priority - lhs.priority);
  }
}
const div = (cls: string) => Object.assign(document.createElement("div"), { className: cls });
function flowRoot() {
  const [root, pane] = [div("react-flow"), div("react-flow__pane")];
  place(root, { left: 0, top: 0, width: 1000, height: 700 }, -2);
  place(pane, { left: 0, top: 0, width: 1000, height: 700 }, -1);
  root.append(pane);
  document.body.append(root);
  return root;
}
function flowNode(id: string, box: Rect, cardPri: number | null = 2) {
  const [root, card] = [div("react-flow__node"), div("node-main-card")];
  root.dataset.id = id;
  card.dataset.canvasMainCard = id;
  place(root, box, 1);
  place(card, box, cardPri);
  const mk = (kind: "target" | "source", dx: number, pos: string) => {
    const el = div(`react-flow__handle ${kind}`);
    el.dataset.nodeid = id;
    el.dataset.handlepos = pos;
    place(el, { left: box.left + dx, top: box.top + box.height / 2 - 4.5, width: 9, height: 9 }, 3);
    return el;
  };
  const [target, source] = [mk("target", -4.5, "left"), mk("source", box.width - 4.5, "right")];
  card.append(target, source);
  root.append(card);
  return { root, card, source, target };
}

const mkEdge = (src: string, dst: string): Edge => ({
  id: `${src}->${dst}`,
  source: src,
  target: dst,
});
const srcA: ConnectionDropStart = { nodeID: "a", handleType: "source" };
const dstB: ConnectionDropStart = { nodeID: "b", handleType: "target" };
const srcB: ConnectionDropStart = { nodeID: "b", handleType: "source" };
const boxA = { left: 100, top: 100, width: 224, height: 126 };
const boxB = { left: 500, top: 100, width: 224, height: 126 };
const drop = (root: HTMLElement, cx: number, cy: number, start = srcA, edges: Edge[] = []) =>
  resolveConnectionDrop({ root, clientX: cx, clientY: cy, start, edges });

describe("canvas connection resolution", () => {
  test("expanded port drag hot zones keep landing on port cores, cards, and magnetic fallback", () => {
    const root = flowRoot();
    const [nodeA, nodeB] = [flowNode("a", boxA), flowNode("b", boxB)];
    root.append(nodeA.root, nodeB.root);
    const expandPort = (el: HTMLElement) => {
      const core = el.getBoundingClientRect();
      const size = 28;
      place(el, core, 3, {
        left: core.left - (size - core.width) / 2,
        top: core.top - (size - core.height) / 2,
        width: size,
        height: size,
      });
    };
    for (const handle of [nodeA.source, nodeB.target, nodeB.source]) expandPort(handle);

    const bCard = nodeB.card.getBoundingClientRect();
    const bSource = nodeB.source.getBoundingClientRect();
    const centerY = bCard.top + bCard.height / 2;
    const adjacentCard = { x: bCard.right - 10, y: centerY - 6 };
    expect(document.elementFromPoint(adjacentCard.x, adjacentCard.y)).toBe(nodeB.source);
    expect(drop(root, adjacentCard.x, adjacentCard.y)).toMatchObject({
      kind: "target",
      connection: { source: "a", target: "b" },
    });

    expect(drop(root, bSource.left + 4.5, bSource.top + 4.5)).toEqual({
      kind: "none",
      reason: "wrong-direction",
    });

    const outsideCard = { x: bCard.left - 10, y: centerY };
    expect(document.elementFromPoint(outsideCard.x, outsideCard.y)).toBe(nodeB.target);
    expect(drop(root, outsideCard.x, outsideCard.y)).toMatchObject({
      kind: "target",
      connection: { source: "a", target: "b" },
    });

    const nodeC = flowNode("c", { left: 300, top: 140, width: 120, height: 60 });
    root.append(nodeC.root);
    place(nodeC.card, { left: 300, top: 140, width: 120, height: 60 }, 5);
    expect(document.elementFromPoint(330, 163)).toBe(nodeC.card);
    expect(drop(root, 330, 163)).toMatchObject({
      kind: "target",
      connection: { source: "a", target: "c" },
    });
  });

  test("resolves handles, card controls, snapping, and rejections across standard flow scenes", () => {
    const root = flowRoot();
    const [nodeA, nodeB] = [flowNode("a", boxA), flowNode("b", boxB)];
    const play = Object.assign(document.createElement("button"), { className: "nodrag" });
    place(play, { left: 560, top: 140, width: 24, height: 24 }, 5);
    nodeB.card.append(play);
    root.append(nodeA.root, nodeB.root);

    const [bT, aS, bS] = [nodeB.target, nodeA.source, nodeB.source].map((el) =>
      el.getBoundingClientRect(),
    );
    const snapY = bT!.top + 4.5;
    const cardLeft = nodeB.card.getBoundingClientRect().left;
    const ab = { source: "a", target: "b", sourceHandle: null, targetHandle: null };

    expect(drop(root, bT!.left + 4.5, snapY)).toMatchObject({
      kind: "target",
      connection: ab,
      handle: nodeB.target,
      card: nodeB.card,
    });
    expect(drop(root, aS!.left + 4.5, aS!.top + 4.5, dstB)).toMatchObject({
      kind: "target",
      connection: ab,
      handle: nodeA.source,
    });

    const cases: Array<[number, number, ConnectionDropStart, Edge[], Record<string, unknown>]> = [
      [bS!.left + 4.5, bS!.top + 4.5, srcA, [], { kind: "none", reason: "wrong-direction" }],
      [570, 150, srcA, [], { kind: "target", connection: { source: "a", target: "b" } }],
      [
        cardLeft - CONNECTION_SNAP_RADIUS_CSS_PX + 2,
        snapY,
        srcA,
        [],
        { kind: "target", connection: { target: "b" } },
      ],
      [
        cardLeft - CONNECTION_SNAP_RADIUS_CSS_PX - 1,
        snapY,
        srcA,
        [],
        { kind: "blank" },
      ],
      [
        cardLeft - CONNECTION_SNAP_RADIUS_CSS_PX - 1,
        snapY,
        dstB,
        [],
        { kind: "none", reason: "no-target" },
      ],
      [600, 150, srcB, [], { kind: "none", reason: "self" }],
      [600, 150, srcA, [mkEdge("a", "b")], { kind: "none", reason: "duplicate" }],
      [
        200,
        150,
        srcB,
        [mkEdge("a", "b")],
        { kind: "target", connection: { source: "b", target: "a" } },
      ],
      [1200, 150, srcA, [], { kind: "none", reason: "outside" }],
    ];
    for (const [cx, cy, st, edges, expected] of cases)
      expect(drop(root, cx, cy, st, edges)).toMatchObject(expected);

    const cover = div("react-flow__node");
    place(cover, { left: 495, top: 155, width: 10, height: 10 }, 4);
    root.append(cover);
    expect(drop(root, cardLeft - 10, snapY)).toEqual({ kind: "blank" });
  });

  test("handles blocked regions, outside overlays, and eligible nearby port fallback", () => {
    const root = flowRoot();
    const upper = flowNode("c", { left: 480, top: 80, width: 224, height: 260 }, null);
    root.append(flowNode("a", boxA).root, flowNode("b", boxB).root, upper.root);
    hits = hits.filter((hit) => hit.element !== upper.card && hit.element !== upper.root);
    place(upper.root, { left: 480, top: 80, width: 224, height: 260 }, 6);
    expect(drop(root, 620, 150)).toEqual({ kind: "none", reason: "blocked" });

    hits = [];
    const dockRoot = flowRoot();
    dockRoot.append(flowNode("a", boxA).root, flowNode("b", boxB).root);
    const dock = document.createElement("aside");
    place(dock, { left: 500, top: 100, width: 400, height: 200 }, 6);
    document.body.append(dock);
    expect(drop(dockRoot, 600, 150)).toEqual({ kind: "none", reason: "outside" });

    hits = [];
    const multiRoot = flowRoot();
    multiRoot.append(
      flowNode("a", boxA).root,
      flowNode("b", { left: 500, top: 130, width: 224, height: 50 }).root,
      flowNode("c", { left: 500, top: 143, width: 224, height: 36 }).root,
    );
    expect(drop(multiRoot, 490, 155, srcA, [mkEdge("a", "b")])).toMatchObject({
      kind: "target",
      connection: { source: "a", target: "c" },
    });
    expect(drop(multiRoot, 490, 158)).toEqual({ kind: "none", reason: "no-target" });
  });

  test("read-only connection feedback edges never block blank magnetic snapping", () => {
    const root = flowRoot();
    const [nodeA, nodeB] = [flowNode("a", boxA), flowNode("b", boxB)];
    const feedbackEdge = div("react-flow__edge is-connection-feedback");
    const feedbackPath = div("react-flow__edge-path");
    feedbackEdge.append(feedbackPath);
    root.append(nodeA.root, nodeB.root, feedbackEdge);
    const targetRect = nodeB.target.getBoundingClientRect();
    const hoverPoint = {
      left: targetRect.left - 10,
      top: targetRect.top + 1,
      width: 8,
      height: 8,
    };
    place(feedbackPath, hoverPoint, 6);
    const snapX = hoverPoint.left + 4;
    const snapY = hoverPoint.top + 4;
    expect(drop(root, snapX, snapY)).toMatchObject({
      kind: "target",
      connection: { source: "a", target: "b" },
    });

    feedbackEdge.className = "react-flow__edge";
    expect(drop(root, snapX, snapY)).toEqual({ kind: "none", reason: "blocked" });
  });

  test("multi-selection frame hit area blocks blank wire-create drops while empty pane returns blank", () => {
    const root = flowRoot();
    const pane = root.querySelector(".react-flow__pane")!;
    const hitArea = div("canvas-multi-selection-hit");
    place(hitArea, { left: 80, top: 80, width: 660, height: 180 }, 0);
    pane.append(hitArea);
    root.append(flowNode("a", boxA).root, flowNode("b", boxB).root);

    expect(drop(root, 400, 150)).toEqual({ kind: "none", reason: "blocked" });
    expect(drop(root, 850, 500)).toEqual({ kind: "blank" });
    expect(drop(root, 850, 500, dstB)).toEqual({ kind: "none", reason: "no-target" });

    expect(WIRE_CREATE_MIN_DRAG_DISTANCE_PX).toBe(5);
    expect(exceedsWireCreateDragThreshold({ x: 10, y: 10 }, { x: 13, y: 14 })).toBe(false);
    expect(exceedsWireCreateDragThreshold({ x: 10, y: 10 }, { x: 15.1, y: 10 })).toBe(true);
    expect(exceedsWireCreateDragThreshold(null, { x: 100, y: 100 })).toBe(false);
  });
});

describe("canvas aggregate connection resolution", () => {
  const members = ["a", "b"];
  const aggregate = (root: HTMLElement, cx: number, cy: number, edges: Edge[] = []) =>
    resolveAggregateDrop({ root, clientX: cx, clientY: cy, edges, memberIDs: members });

  test("accepts external targets and rejects member or zero-net targets", () => {
    const root = flowRoot();
    const [nodeA, nodeB, nodeC] = [
      flowNode("a", boxA),
      flowNode("b", boxB),
      flowNode("c", { left: 900, top: 400, width: 224, height: 126 }),
    ];
    root.append(nodeA.root, nodeB.root, nodeC.root);
    const [aCard, cCard, cTarget] = [nodeA.card, nodeC.card, nodeC.target].map((el) =>
      el.getBoundingClientRect(),
    );

    expect(aggregate(root, aCard!.left + 40, aCard!.top + 40)).toMatchObject({
      kind: "none",
      reason: "self",
    });
    expect(aggregate(root, cCard!.left + 40, cCard!.top + 40)).toMatchObject({
      kind: "target",
      targetID: "c",
      sourceIDs: ["a", "b"],
      card: nodeC.card,
    });
    expect(
      aggregate(root, cCard!.left + 40, cCard!.top + 40, [mkEdge("a", "c")]),
    ).toMatchObject({ kind: "target", targetID: "c", sourceIDs: ["b"] });
    expect(
      aggregate(root, cCard!.left + 40, cCard!.top + 40, [mkEdge("a", "c"), mkEdge("b", "c")]),
    ).toEqual({ kind: "none", reason: "duplicate" });
    expect(aggregate(root, cTarget!.left + 4.5, cTarget!.top + 4.5)).toMatchObject({
      kind: "target",
      targetID: "c",
      handle: nodeC.target,
    });
  });

  test("filters ineligible magnetic candidates before distance ranking and ambiguity", () => {
    const root = flowRoot();
    const invalid = flowNode("d", { left: 560, top: 900, width: 120, height: 60 });
    const valid = flowNode("c", { left: 560, top: 980, width: 120, height: 60 });
    root.append(invalid.root, valid.root);
    // 指针空白点位于两个目标输入端口之间，更近的 d 已由全部成员连满
    place(invalid.target, { left: 690, top: 395, width: 9, height: 9 }, 3);
    place(valid.target, { left: 705, top: 395, width: 9, height: 9 }, 3);
    const edges = [mkEdge("a", "d"), mkEdge("b", "d")];

    expect(aggregate(root, 700, 400, edges)).toMatchObject({
      kind: "target",
      targetID: "c",
      sourceIDs: ["a", "b"],
    });
  });

  test("keeps the magnetic ambiguity gap between two eligible targets", () => {
    const root = flowRoot();
    const left = flowNode("c", { left: 560, top: 900, width: 120, height: 60 });
    const right = flowNode("d", { left: 560, top: 980, width: 120, height: 60 });
    root.append(left.root, right.root);
    // 两个输入端口中心到空白指针距离相同且都不包含指针，歧义判定维持静默取消
    place(left.target, { left: 691, top: 395, width: 9, height: 9 }, 3);
    place(right.target, { left: 705, top: 395, width: 9, height: 9 }, 3);
    expect(aggregate(root, 702.5, 400)).toEqual({ kind: "none", reason: "no-target" });
    expect(aggregate(root, 900, 600)).toEqual({ kind: "blank" });

    const hitArea = div("canvas-multi-selection-hit");
    place(hitArea, { left: 80, top: 80, width: 660, height: 180 }, 0);
    root.querySelector(".react-flow__pane")!.append(hitArea);
    expect(aggregate(root, 400, 150)).toEqual({ kind: "none", reason: "blocked" });
  });
});

describe("canvas connection validity", () => {
  test.each<[Parameters<typeof connectionAllowed>[0], Edge[], boolean]>([
    [{ source: "a", target: "a" }, [], false],
    [{ source: "a", target: "b" }, [mkEdge("a", "b")], false],
    [{ source: "a", target: "b" }, [mkEdge("b", "a")], true],
  ])("connectionAllowed(#%#)", (conn, edges, expected) =>
    expect(connectionAllowed(conn, edges)).toBe(expected),
  );
});

describe("canvas obstacle detour bezier geometry", () => {
  test.each([
    {
      name: "OCR wide obstacle counterexample",
      edge: { source: "a", target: "c", sourceX: 0, sourceY: 0, targetX: 400, targetY: 0 },
      obstacle: { id: "b", position: { x: 88, y: -72 }, measured: { width: 224, height: 144 } },
    },
    {
      name: "standard 3-node layout",
      edge: { source: "a", target: "c", sourceX: 224, sourceY: 63, targetX: 648, targetY: 63 },
      obstacle: { id: "b", position: { x: 324, y: 0 }, measured: { width: 224, height: 126 } },
    },
    {
      name: "resized image obstacle with stale measured size",
      edge: { source: "a", target: "c", sourceX: 0, sourceY: 200, targetX: 1100, targetY: 200 },
      obstacle: {
        id: "b",
        type: "image",
        position: { x: 250, y: 0 },
        measured: { width: 224, height: 126 },
        data: {
          layoutWidth: 600,
          layoutHeight: 300,
          media: { width: 800, height: 400 } as never,
        },
      },
    },
  ])("keeps smooth cubic curve outside obstacle bounds ($name)", ({ edge, obstacle }) => {
    const arcY = computeObstacleArcY(edge, [obstacle]);
    expect(arcY).not.toBeNull();
    const path = buildCanvasEdgePath(edge, arcY!);
    const match = path.match(
      /^M ([\d.-]+) ([\d.-]+) C ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+)$/,
    );
    expect(match).not.toBeNull();
    const [, x0, y0, x1, y1, x2, y2, x3, y3] = match!.map(Number) as number[];
    const cubic = (p0: number, p1: number, p2: number, p3: number, ratio: number) =>
      (1 - ratio) ** 3 * p0 +
      3 * (1 - ratio) ** 2 * ratio * p1 +
      3 * (1 - ratio) * ratio ** 2 * p2 +
      ratio ** 3 * p3;
    const minX = obstacle.position.x;
    const expectedWidth =
      "data" in obstacle && obstacle.data ? obstacle.data.layoutWidth : obstacle.measured.width;
    const expectedHeight =
      "data" in obstacle && obstacle.data ? obstacle.data.layoutHeight : obstacle.measured.height;
    const maxX = obstacle.position.x + expectedWidth;
    const minY = obstacle.position.y;
    const maxY = obstacle.position.y + expectedHeight;
    for (let step = 0; step <= 200; step += 1) {
      const ratio = step / 200;
      const px = cubic(x0!, x1!, x2!, x3!, ratio);
      const py = cubic(y0!, y1!, y2!, y3!, ratio);
      const insideObstacle = px > minX && px < maxX && py > minY && py < maxY;
      expect(insideObstacle).toBe(false);
    }
    expect(cubic(y0!, y1!, y2!, y3!, 0.5)).toBeCloseTo(arcY!, 5);
  });
});

describe("canvas shift rewire start and three-state drop resolution", () => {
  const mkPreview = (compatibleByKind: Record<string, string[]>): RewirePreview => ({
    from_source_id: "a",
    from_source_type: "image",
    outgoing_target_ids: ["t1", "t2", "t3"],
    compatible_target_ids_by_kind: {
      text: [],
      image: ["t1", "t2", "t3"],
      video: [],
      audio: [],
      ...compatibleByKind,
    },
  });

  test("isShiftRewireHandleStart claims only Shift+LMB on a single-selected source handle with outgoing edges in select mode", () => {
    const root = flowRoot();
    const nodeA = flowNode("a", boxA);
    const article = document.createElement("article");
    article.className = "canvas-node";
    article.append(nodeA.card);
    nodeA.root.append(article);
    root.append(nodeA.root);

    const baseEdges = [mkEdge("a", "t1")];
    const event = (overrides: Partial<PointerEvent> = {}) => ({
      button: 0,
      shiftKey: true,
      target: nodeA.source as EventTarget,
      ...overrides,
    });

    expect(
      isShiftRewireHandleStart({ event: event(), root, toolMode: "select", edges: baseEdges }),
    ).toBe(true);
    expect(
      isShiftRewireHandleStart({
        event: event({ shiftKey: false }),
        root,
        toolMode: "select",
        edges: baseEdges,
      }),
    ).toBe(false);
    expect(
      isShiftRewireHandleStart({
        event: event({ button: 2 }),
        root,
        toolMode: "select",
        edges: baseEdges,
      }),
    ).toBe(false);
    expect(
      isShiftRewireHandleStart({ event: event(), root, toolMode: "hand", edges: baseEdges }),
    ).toBe(false);
    expect(
      isShiftRewireHandleStart({
        event: event({ target: nodeA.target }),
        root,
        toolMode: "select",
        edges: baseEdges,
      }),
    ).toBe(false);
    expect(
      isShiftRewireHandleStart({ event: event(), root, toolMode: "select", edges: [] }),
    ).toBe(false);

    const aggregatePort = div("canvas-aggregate-port");
    root.append(aggregatePort);
    expect(
      isShiftRewireHandleStart({
        event: event({ target: aggregatePort }),
        root,
        toolMode: "select",
        edges: baseEdges,
      }),
    ).toBe(false);

    article.dataset.multiSelected = "true";
    expect(
      isShiftRewireHandleStart({ event: event(), root, toolMode: "select", edges: baseEdges }),
    ).toBe(false);
  });

  test("evaluateRewireCandidate distinguishes ready, pending, and rejected across same-type and cross-type candidates", () => {
    const edges = [
      mkEdge("a", "t1"),
      mkEdge("a", "t2"),
      mkEdge("a", "b-dup"),
      mkEdge("b-dup", "t1"),
      mkEdge("v-none", "t1"),
    ];

    expect(
      evaluateRewireCandidate({
        fromSourceID: "a",
        fromSourceType: "image",
        candidateID: "a",
        candidateType: "image",
        edges,
        preview: null,
      }),
    ).toEqual({ kind: "rejected", reason: "self" });

    // 同类候选零延迟就绪，并排除自身与已有 b-dup -> t1 重复边
    expect(
      evaluateRewireCandidate({
        fromSourceID: "a",
        fromSourceType: "image",
        candidateID: "b-dup",
        candidateType: "image",
        edges,
        preview: null,
      }),
    ).toEqual({ kind: "ready", netTargetIDs: ["t2"], totalCount: 3 });

    // 跨类型候选在预览未返回或失败时保持 pending
    expect(
      evaluateRewireCandidate({
        fromSourceID: "a",
        fromSourceType: "image",
        candidateID: "v-pending",
        candidateType: "video",
        edges,
        preview: null,
      }),
    ).toEqual({ kind: "pending", totalCount: 3 });

    // 预览返回后交集非空为 ready，交集为空为 rejected
    expect(
      evaluateRewireCandidate({
        fromSourceID: "a",
        fromSourceType: "image",
        candidateID: "v-partial",
        candidateType: "video",
        edges,
        preview: mkPreview({ video: ["t2", "b-dup"] }),
      }),
    ).toEqual({ kind: "ready", netTargetIDs: ["t2", "b-dup"], totalCount: 3 });

    expect(
      evaluateRewireCandidate({
        fromSourceID: "a",
        fromSourceType: "image",
        candidateID: "v-none",
        candidateType: "video",
        edges,
        preview: mkPreview({ video: ["t1"] }),
      }),
    ).toEqual({ kind: "rejected", reason: "no-target" });
  });

  test("resolveRewireDrop handles card/source hits, pending-target, left-handle rejection, blank cancellation, and ready-only magnetic snap", () => {
    const root = flowRoot();
    const nodeA = flowNode("a", boxA);
    const nodeReady = flowNode("ready", { left: 500, top: 100, width: 224, height: 126 });
    const nodePending = flowNode("pending", { left: 500, top: 300, width: 224, height: 126 });
    const nodeRejected = flowNode("rejected", { left: 500, top: 500, width: 224, height: 126 });
    root.append(nodeA.root, nodeReady.root, nodePending.root, nodeRejected.root);

    const evaluateCandidate = (nodeID: string) => {
      if (nodeID === "ready" || nodeID === "ready-1" || nodeID === "ready-2") {
        return { kind: "ready" as const, netTargetIDs: ["t1", "t2"], totalCount: 3 };
      }
      if (nodeID === "pending") {
        return { kind: "pending" as const, totalCount: 3 };
      }
      return { kind: "rejected" as const, reason: "no-target" as const };
    };
    const dropRewire = (clientX: number, clientY: number) =>
      resolveRewireDrop({ root, clientX, clientY, fromSourceID: "a", evaluateCandidate });

    const readySource = nodeReady.source.getBoundingClientRect();
    const readyTarget = nodeReady.target.getBoundingClientRect();
    const pendingSource = nodePending.source.getBoundingClientRect();

    // 命中主卡或右输出口返回 target
    expect(dropRewire(560, 150)).toMatchObject({
      kind: "target",
      toSourceID: "ready",
      netTargetIDs: ["t1", "t2"],
      totalCount: 3,
      card: nodeReady.card,
      handle: nodeReady.source,
    });
    expect(dropRewire(readySource.left + 4.5, readySource.top + 4.5)).toMatchObject({
      kind: "target",
      toSourceID: "ready",
      handle: nodeReady.source,
    });

    // pending 命中主卡/右输出口返回 pending-target；空白磁吸不吸附 pending
    expect(dropRewire(560, 350)).toMatchObject({
      kind: "pending-target",
      toSourceID: "pending",
      totalCount: 3,
      card: nodePending.card,
      handle: nodePending.source,
    });
    expect(dropRewire(pendingSource.right + 6, pendingSource.top + 4.5)).toEqual({
      kind: "none",
      reason: "no-target",
    });

    // rejected 主卡与自身均拒绝；左输入口始终返回 wrong-direction
    expect(dropRewire(560, 550)).toEqual({ kind: "none", reason: "no-target" });
    expect(dropRewire(200, 150)).toEqual({ kind: "none", reason: "no-target" });
    expect(dropRewire(readyTarget.left + 4.5, readyTarget.top + 4.5)).toEqual({
      kind: "none",
      reason: "wrong-direction",
    });

    // 合法空白 12px 磁吸仅吸附 ready 右输出口；远处空白永不返回 blank
    expect(dropRewire(readySource.right + 6, readySource.top + 4.5)).toMatchObject({
      kind: "target",
      toSourceID: "ready",
      handle: nodeReady.source,
    });
    expect(dropRewire(readySource.right + CONNECTION_SNAP_RADIUS_CSS_PX + 20, 150)).toEqual({
      kind: "none",
      reason: "no-target",
    });

    // 非反馈边与小地图外浮层阻断穿透，反馈边允许磁吸穿透
    const feedbackEdge = div("react-flow__edge is-connection-feedback");
    const feedbackPath = div("react-flow__edge-path");
    feedbackEdge.append(feedbackPath);
    root.append(feedbackEdge);
    place(feedbackPath, { left: readySource.right + 2, top: readySource.top, width: 8, height: 8 }, 6);
    expect(dropRewire(readySource.right + 6, readySource.top + 4)).toMatchObject({
      kind: "target",
      toSourceID: "ready",
    });
    feedbackEdge.className = "react-flow__edge";
    expect(dropRewire(readySource.right + 6, readySource.top + 4)).toEqual({
      kind: "none",
      reason: "blocked",
    });

    // 磁吸歧义（两 ready 右输出口距离差 <= 1px）静默取消；pending/rejected 不干扰唯一 ready
    hits = [];
    const ambigRoot = flowRoot();
    const ambigA = flowNode("ready-1", { left: 200, top: 100, width: 100, height: 60 });
    const ambigB = flowNode("ready-2", { left: 200, top: 200, width: 100, height: 60 });
    const ambigP = flowNode("pending", { left: 200, top: 300, width: 100, height: 60 });
    ambigRoot.append(ambigA.root, ambigB.root, ambigP.root);
    place(ambigA.source, { left: 400, top: 395, width: 9, height: 9 }, 3);
    place(ambigB.source, { left: 416, top: 395, width: 9, height: 9 }, 3);
    place(ambigP.source, { left: 408, top: 382, width: 9, height: 9 }, 3);
    expect(
      resolveRewireDrop({
        root: ambigRoot,
        clientX: 412.5,
        clientY: 400,
        fromSourceID: "a",
        evaluateCandidate,
      }),
    ).toEqual({ kind: "none", reason: "no-target" });
  });
});
