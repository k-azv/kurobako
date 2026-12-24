import { memo, useCallback, useEffect, useRef, type ReactElement, type RefObject } from "react";
import {
  BaseEdge,
  Position,
  getBezierPath,
  useReactFlow,
  useStore,
  useStoreApi,
  type Connection,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
} from "@xyflow/react";
import type { MediaPreview, RewirePreview } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { netAggregateSourceIDs } from "./aggregateSources";
import { canvasStore } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import { resolveNodeDisplaySize } from "./nodeGeometry";

type ConnectionHandleType = "source" | "target";

export interface ConnectionDragState {
  nodeID: string;
  handleType: ConnectionHandleType;
  cancelled: boolean;
  startClient: { x: number; y: number } | null;
  dragToken: number;
}

export interface ConnectionDropStart {
  nodeID: string;
  handleType: ConnectionHandleType;
}

type ConnectionRejectReason =
  | "outside"
  | "blocked"
  | "wrong-direction"
  | "self"
  | "duplicate"
  | "no-target";

export type ConnectionDrop =
  | {
      kind: "target";
      connection: Connection;
      card: HTMLElement | null;
      handle: HTMLElement;
    }
  | { kind: "blank" }
  | { kind: "none"; reason: ConnectionRejectReason };

interface ConnectionDropInput {
  root: HTMLElement;
  clientX: number;
  clientY: number;
  start: ConnectionDropStart;
  edges: readonly Edge[];
}

interface SnapCandidate {
  nodeID: string;
  handleType: ConnectionHandleType;
  card: HTMLElement | null;
  handle: HTMLElement;
}

export const CONNECTION_SNAP_RADIUS_CSS_PX = 12;
export const WIRE_CREATE_MIN_DRAG_DISTANCE_PX = 5;
const MIN_MAGNETIC_DISTANCE_GAP_CSS_PX = 1;
const AUTO_PAN_EDGE_PX = 56;
const AUTO_PAN_MAX_STEP_PX = 14;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function edgeOverflow(pos: number, start: number, end: number): number {
  if (pos < start + AUTO_PAN_EDGE_PX) return pos - (start + AUTO_PAN_EDGE_PX);
  if (pos > end - AUTO_PAN_EDGE_PX) return pos - (end - AUTO_PAN_EDGE_PX);
  return 0;
}

export function handleClientCenter(handle: HTMLElement): { clientX: number; clientY: number } {
  const rect = handle.getBoundingClientRect();
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

export function useEdgeAutoPan(
  active: boolean,
  getPointer: () => { readonly x: number; readonly y: number } | null,
): void {
  const store = useStoreApi();
  const flow = useReactFlow<CanvasFlowNode>();
  const getPointerRef = useRef(getPointer);
  getPointerRef.current = getPointer;

  useEffect(() => {
    if (!active) return;
    const root = store.getState().domNode;
    if (!root) return;
    let frame = 0;
    const tick = (): void => {
      const pointer = getPointerRef.current();
      if (!pointer) return;
      const rect = root.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        frame = requestAnimationFrame(tick);
        return;
      }
      const deltaX = edgeOverflow(pointer.x, rect.left, rect.right);
      const deltaY = edgeOverflow(pointer.y, rect.top, rect.bottom);
      if (deltaX !== 0 || deltaY !== 0) {
        const current = flow.getViewport();
        flow.setViewport({
          x: current.x - clamp(deltaX / AUTO_PAN_EDGE_PX, -1, 1) * AUTO_PAN_MAX_STEP_PX,
          y: current.y - clamp(deltaY / AUTO_PAN_EDGE_PX, -1, 1) * AUTO_PAN_MAX_STEP_PX,
          zoom: current.zoom,
        });
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active, flow, store]);
}

export function exceedsWireCreateDragThreshold(
  start: { readonly x: number; readonly y: number } | null | undefined,
  end: { readonly x: number; readonly y: number } | null | undefined,
): boolean {
  if (!start || !end) return false;
  if (
    !Number.isFinite(start.x) ||
    !Number.isFinite(start.y) ||
    !Number.isFinite(end.x) ||
    !Number.isFinite(end.y)
  ) {
    return false;
  }
  return Math.hypot(end.x - start.x, end.y - start.y) > WIRE_CREATE_MIN_DRAG_DISTANCE_PX;
}

const HANDLE_SELECTOR = ".react-flow__handle";
const CARD_SELECTOR = "[data-canvas-main-card]";
const NODE_SELECTOR = ".react-flow__node";
const PANE_SELECTOR = ".react-flow__pane";
const FEEDBACK_EDGE_SELECTOR = ".react-flow__edge.is-connection-feedback";
const NON_BLANK_PANE_SELECTOR =
  ".react-flow__edge:not(.is-connection-feedback),.react-flow__connectionline,.react-flow__nodesselection,.react-flow__selection,.canvas-multi-selection-hit";

function oppositeHandleType(handleType: ConnectionHandleType): ConnectionHandleType {
  return handleType === "source" ? "target" : "source";
}

function connectionBetween(
  start: ConnectionDropStart,
  nodeID: string,
  endHandleType: ConnectionHandleType,
): Connection | null {
  if (start.handleType === "source" && endHandleType === "target") {
    return {
      source: start.nodeID,
      target: nodeID,
      sourceHandle: null,
      targetHandle: null,
    };
  }
  if (start.handleType === "target" && endHandleType === "source") {
    return {
      source: nodeID,
      target: start.nodeID,
      sourceHandle: null,
      targetHandle: null,
    };
  }
  return null;
}

export function connectionAllowed(
  connection: Pick<Connection, "source" | "target">,
  edges: readonly Edge[],
): boolean {
  if (!connection.source || !connection.target) return false;
  return !rejectsConnection(connection, edges);
}

function rejectsConnection(
  connection: Pick<Connection, "source" | "target">,
  edges: readonly Edge[],
): ConnectionRejectReason | null {
  if (connection.source === connection.target) return "self";
  if (
    edges.some((edge) => edge.source === connection.source && edge.target === connection.target)
  ) {
    return "duplicate";
  }
  return null;
}

function isPointInside(rect: DOMRect, clientX: number, clientY: number): boolean {
  return (
    clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
  );
}

// Ports render an invisible hot zone for starting drags; landing must keep the old
// semantics, so skip any handle whose visual core does not contain the pointer.
function topElementAtPoint(root: HTMLElement, clientX: number, clientY: number): Element | null {
  const doc = root.ownerDocument;
  const stack =
    typeof doc.elementsFromPoint === "function" ? doc.elementsFromPoint(clientX, clientY) : [];
  if (stack.length === 0) return doc.elementFromPoint(clientX, clientY);
  for (const element of stack) {
    if (element.closest(FEEDBACK_EDGE_SELECTOR)) continue;
    const handle = element.closest<HTMLElement>(HANDLE_SELECTOR);
    if (handle && !isPointInside(handle.getBoundingClientRect(), clientX, clientY)) continue;
    return element;
  }
  return null;
}

function handleTypeOf(handle: HTMLElement): ConnectionHandleType | null {
  if (handle.classList.contains("source")) return "source";
  if (handle.classList.contains("target")) return "target";
  return null;
}

function mainCardOf(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>(CARD_SELECTOR);
}

function nodeMainCard(nodeElement: Element | null): HTMLElement | null {
  return nodeElement?.querySelector<HTMLElement>(CARD_SELECTOR) ?? null;
}

function endpointHandle(
  nodeElement: Element | null,
  handleType: ConnectionHandleType,
): HTMLElement | null {
  return nodeElement?.querySelector<HTMLElement>(`${HANDLE_SELECTOR}.${handleType}`) ?? null;
}

function resolveCandidate(
  start: ConnectionDropStart,
  candidate: SnapCandidate,
  edges: readonly Edge[],
): ConnectionDrop {
  const connection = connectionBetween(start, candidate.nodeID, candidate.handleType);
  if (!connection) return { kind: "none", reason: "wrong-direction" };
  const rejection = rejectsConnection(connection, edges);
  if (rejection) return { kind: "none", reason: rejection };
  return {
    kind: "target",
    connection,
    card: candidate.card,
    handle: candidate.handle,
  };
}

function resolveHandleHit(
  handle: HTMLElement,
  start: ConnectionDropStart,
  edges: readonly Edge[],
): ConnectionDrop {
  const handleType = handleTypeOf(handle);
  const nodeID = handle.dataset.nodeid;
  if (!handleType || !nodeID) return { kind: "none", reason: "blocked" };
  if (handleType === start.handleType) return { kind: "none", reason: "wrong-direction" };
  const card = nodeMainCard(handle.closest(NODE_SELECTOR));
  return resolveCandidate(start, { nodeID, handleType, card, handle }, edges);
}

function resolveCardHit(
  card: HTMLElement,
  start: ConnectionDropStart,
  edges: readonly Edge[],
): ConnectionDrop {
  const nodeElement = card.closest<HTMLElement>(NODE_SELECTOR);
  const nodeID = nodeElement?.dataset.id;
  if (!nodeID) return { kind: "none", reason: "blocked" };
  const handleType = oppositeHandleType(start.handleType);
  const handle = endpointHandle(nodeElement, handleType);
  if (!handle) return { kind: "none", reason: "blocked" };
  return resolveCandidate(start, { nodeID, handleType, card, handle }, edges);
}

function computedVisible(handle: HTMLElement): boolean {
  const view = handle.ownerDocument.defaultView;
  const style = view?.getComputedStyle(handle);
  if (!style) return true;
  if (style.display === "none" || style.visibility === "hidden") return false;
  const opacity = Number.parseFloat(style.opacity);
  return !Number.isFinite(opacity) || opacity > 0;
}

function visibleHandleAtPoint(handle: HTMLElement, clientX: number, clientY: number): boolean {
  if (!computedVisible(handle)) return false;
  const top = handle.ownerDocument.elementFromPoint(clientX, clientY);
  return top === handle || Boolean(top && handle.contains(top));
}

interface MagneticHandleSearch {
  root: HTMLElement;
  clientX: number;
  clientY: number;
  handleType: ConnectionHandleType;
  excludedNodeIDs: ReadonlySet<string>;
  accept: (nodeID: string) => boolean;
}

type MagneticHandleResult =
  | { kind: "target"; candidate: SnapCandidate }
  | { kind: "ambiguous" }
  | { kind: "empty" };

function closestMagneticHandle(search: MagneticHandleSearch): MagneticHandleResult {
  const { root, clientX, clientY, handleType, excludedNodeIDs, accept } = search;
  const rootRect = root.getBoundingClientRect();
  let best: { handle: HTMLElement; nodeID: string; distance: number } | null = null;
  let secondClosestDistance = Infinity;
  for (const handle of root.querySelectorAll<HTMLElement>(`${HANDLE_SELECTOR}.${handleType}`)) {
    const nodeID = handle.dataset.nodeid;
    if (!nodeID || excludedNodeIDs.has(nodeID)) continue;
    const rect = handle.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    if (!isPointInside(rootRect, centerX, centerY)) continue;
    const distance = Math.hypot(centerX - clientX, centerY - clientY);
    if (distance > CONNECTION_SNAP_RADIUS_CSS_PX) continue;
    if (distance > secondClosestDistance) continue;
    if (!accept(nodeID)) continue;
    if (!visibleHandleAtPoint(handle, centerX, centerY)) continue;
    if (best && distance >= best.distance) {
      secondClosestDistance = distance;
      continue;
    }
    secondClosestDistance = best?.distance ?? Infinity;
    best = { handle, nodeID, distance };
  }
  if (!best) return { kind: "empty" };
  if (secondClosestDistance - best.distance <= MIN_MAGNETIC_DISTANCE_GAP_CSS_PX) {
    return { kind: "ambiguous" };
  }
  return {
    kind: "target",
    candidate: {
      nodeID: best.nodeID,
      handleType,
      card: nodeMainCard(best.handle.closest(NODE_SELECTOR)),
      handle: best.handle,
    },
  };
}

function resolveBlankCanvasDrop(input: ConnectionDropInput): ConnectionDrop {
  const handleType = oppositeHandleType(input.start.handleType);
  const result = closestMagneticHandle({
    root: input.root,
    clientX: input.clientX,
    clientY: input.clientY,
    handleType,
    excludedNodeIDs: new Set([input.start.nodeID]),
    accept: (nodeID) => {
      const connection = connectionBetween(input.start, nodeID, handleType);
      return Boolean(connection) && connectionAllowed(connection!, input.edges);
    },
  });
  if (result.kind === "target") {
    return resolveCandidate(input.start, result.candidate, input.edges);
  }
  if (result.kind === "ambiguous") return { kind: "none", reason: "no-target" };
  return input.start.handleType === "source"
    ? { kind: "blank" }
    : { kind: "none", reason: "no-target" };
}

export function resolveConnectionDrop(input: ConnectionDropInput): ConnectionDrop {
  const rootRect = input.root.getBoundingClientRect();
  if (!isPointInside(rootRect, input.clientX, input.clientY)) {
    return { kind: "none", reason: "outside" };
  }
  const top = topElementAtPoint(input.root, input.clientX, input.clientY);
  if (!top || !input.root.contains(top)) return { kind: "none", reason: "outside" };

  const handle = top.closest<HTMLElement>(HANDLE_SELECTOR);
  if (handle) return resolveHandleHit(handle, input.start, input.edges);

  const card = mainCardOf(top);
  if (card) {
    if (!isPointInside(card.getBoundingClientRect(), input.clientX, input.clientY)) {
      return { kind: "none", reason: "blocked" };
    }
    return resolveCardHit(card, input.start, input.edges);
  }

  if (top.closest(NODE_SELECTOR) || !top.closest(PANE_SELECTOR)) {
    return { kind: "none", reason: "blocked" };
  }
  if (top.closest(NON_BLANK_PANE_SELECTOR)) return { kind: "none", reason: "blocked" };
  return resolveBlankCanvasDrop(input);
}

export interface AggregateDropInput {
  root: HTMLElement;
  clientX: number;
  clientY: number;
  edges: readonly Edge[];
  memberIDs: readonly string[];
}

export type AggregateDrop =
  | {
      kind: "target";
      targetID: string;
      sourceIDs: string[];
      card: HTMLElement | null;
      handle: HTMLElement;
    }
  | { kind: "blank" }
  | { kind: "none"; reason: ConnectionRejectReason };

function resolveAggregateCandidate(
  input: AggregateDropInput,
  targetID: string,
  handle: HTMLElement,
  card: HTMLElement | null,
): AggregateDrop {
  if (input.memberIDs.includes(targetID)) return { kind: "none", reason: "self" };
  const sourceIDs = netAggregateSourceIDs(input.memberIDs, input.edges, targetID);
  if (sourceIDs.length === 0) return { kind: "none", reason: "duplicate" };
  return { kind: "target", targetID, sourceIDs, card, handle };
}

export function resolveAggregateDrop(input: AggregateDropInput): AggregateDrop {
  const rootRect = input.root.getBoundingClientRect();
  if (!isPointInside(rootRect, input.clientX, input.clientY)) {
    return { kind: "none", reason: "outside" };
  }
  const top = topElementAtPoint(input.root, input.clientX, input.clientY);
  if (!top || !input.root.contains(top)) return { kind: "none", reason: "outside" };

  const handle = top.closest<HTMLElement>(HANDLE_SELECTOR);
  if (handle) {
    const handleType = handleTypeOf(handle);
    const nodeID = handle.dataset.nodeid;
    if (handleType !== "target") return { kind: "none", reason: "wrong-direction" };
    if (!nodeID) return { kind: "none", reason: "blocked" };
    return resolveAggregateCandidate(
      input,
      nodeID,
      handle,
      nodeMainCard(handle.closest(NODE_SELECTOR)),
    );
  }

  const card = mainCardOf(top);
  if (card) {
    if (!isPointInside(card.getBoundingClientRect(), input.clientX, input.clientY)) {
      return { kind: "none", reason: "blocked" };
    }
    const nodeElement = card.closest<HTMLElement>(NODE_SELECTOR);
    const nodeID = nodeElement?.dataset.id;
    const targetHandle = endpointHandle(nodeElement ?? null, "target");
    if (!nodeID || !targetHandle) return { kind: "none", reason: "blocked" };
    return resolveAggregateCandidate(input, nodeID, targetHandle, card);
  }

  if (top.closest(NODE_SELECTOR) || !top.closest(PANE_SELECTOR)) {
    return { kind: "none", reason: "blocked" };
  }
  if (top.closest(NON_BLANK_PANE_SELECTOR)) return { kind: "none", reason: "blocked" };

  const memberIDs = new Set(input.memberIDs);
  const result = closestMagneticHandle({
    root: input.root,
    clientX: input.clientX,
    clientY: input.clientY,
    handleType: "target",
    excludedNodeIDs: memberIDs,
    // 批量资格先于距离排名与歧义判定，净增为 0 或选区内的目标不参与候选
    accept: (nodeID) => netAggregateSourceIDs(input.memberIDs, input.edges, nodeID).length > 0,
  });
  if (result.kind === "target") {
    return resolveAggregateCandidate(
      input,
      result.candidate.nodeID,
      result.candidate.handle,
      result.candidate.card,
    );
  }
  if (result.kind === "ambiguous") return { kind: "none", reason: "no-target" };
  return { kind: "blank" };
}

export interface ShiftRewireHandleStartInput {
  readonly event: Pick<PointerEvent, "button" | "shiftKey" | "target">;
  readonly root: HTMLElement | null;
  readonly toolMode: CanvasToolMode;
  readonly edges: readonly Pick<Edge, "source">[];
}

export function isShiftRewireHandleStart(input: ShiftRewireHandleStartInput): boolean {
  const { event, root, toolMode, edges } = input;
  if (event.button !== 0 || !event.shiftKey || toolMode !== "select") return false;
  if (!root || !(event.target instanceof Element) || !root.contains(event.target)) return false;
  const handle = event.target.closest<HTMLElement>(HANDLE_SELECTOR);
  if (!handle || handleTypeOf(handle) !== "source") return false;
  if (handle.closest('[data-multi-selected="true"]')) return false;
  const nodeID = handle.dataset.nodeid ?? handle.closest<HTMLElement>(NODE_SELECTOR)?.dataset.id;
  if (!nodeID) return false;
  return edges.some((edge) => edge.source === nodeID);
}

export function outgoingTargetIDs(
  fromSourceID: string,
  edges: readonly Pick<Edge, "source" | "target">[],
): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const edge of edges) {
    if (edge.source !== fromSourceID || seen.has(edge.target)) continue;
    seen.add(edge.target);
    targets.push(edge.target);
  }
  return targets;
}

export type RewireCandidateStatus =
  | {
      readonly kind: "ready";
      readonly netTargetIDs: readonly string[];
      readonly totalCount: number;
    }
  | {
      readonly kind: "pending";
      readonly totalCount: number;
    }
  | {
      readonly kind: "rejected";
      readonly reason: ConnectionRejectReason;
    };

export interface EvaluateRewireCandidateInput {
  readonly fromSourceID: string;
  readonly fromSourceType: NodeKind;
  readonly candidateID: string;
  readonly candidateType: NodeKind;
  readonly edges: readonly Pick<Edge, "source" | "target">[];
  readonly preview: RewirePreview | null;
}

export function evaluateRewireCandidate(
  input: EvaluateRewireCandidateInput,
): RewireCandidateStatus {
  const { fromSourceID, fromSourceType, candidateID, candidateType, edges, preview } = input;
  if (candidateID === fromSourceID) return { kind: "rejected", reason: "self" };
  const allOutgoing = outgoingTargetIDs(fromSourceID, edges);
  const existingFromCandidate = new Set(outgoingTargetIDs(candidateID, edges));
  const topologicalTargets = allOutgoing.filter(
    (targetID) => targetID !== candidateID && !existingFromCandidate.has(targetID),
  );
  if (topologicalTargets.length === 0) {
    const onlySelf = allOutgoing.length === 1 && allOutgoing[0] === candidateID;
    return { kind: "rejected", reason: onlySelf ? "self" : "duplicate" };
  }
  if (candidateType === fromSourceType) {
    return {
      kind: "ready",
      netTargetIDs: topologicalTargets,
      totalCount: allOutgoing.length,
    };
  }
  if (!preview) {
    return { kind: "pending", totalCount: allOutgoing.length };
  }
  const compatible = new Set(preview.compatible_target_ids_by_kind[candidateType] ?? []);
  const netTargetIDs = topologicalTargets.filter((targetID) => compatible.has(targetID));
  if (netTargetIDs.length === 0) {
    return { kind: "rejected", reason: "no-target" };
  }
  return {
    kind: "ready",
    netTargetIDs,
    totalCount: allOutgoing.length,
  };
}

export interface RewireDropInput {
  readonly root: HTMLElement;
  readonly clientX: number;
  readonly clientY: number;
  readonly fromSourceID: string;
  readonly evaluateCandidate: (nodeID: string) => RewireCandidateStatus;
}

export type RewireDrop =
  | {
      readonly kind: "target";
      readonly toSourceID: string;
      readonly netTargetIDs: readonly string[];
      readonly totalCount: number;
      readonly card: HTMLElement | null;
      readonly handle: HTMLElement;
    }
  | {
      readonly kind: "pending-target";
      readonly toSourceID: string;
      readonly totalCount: number;
      readonly card: HTMLElement | null;
      readonly handle: HTMLElement;
    }
  | { readonly kind: "none"; readonly reason: ConnectionRejectReason };

function toRewireDrop(
  nodeID: string,
  status: RewireCandidateStatus,
  card: HTMLElement | null,
  handle: HTMLElement,
): RewireDrop {
  if (status.kind === "ready") {
    return {
      kind: "target",
      toSourceID: nodeID,
      netTargetIDs: status.netTargetIDs,
      totalCount: status.totalCount,
      card,
      handle,
    };
  }
  if (status.kind === "pending") {
    return {
      kind: "pending-target",
      toSourceID: nodeID,
      totalCount: status.totalCount,
      card,
      handle,
    };
  }
  return { kind: "none", reason: status.reason };
}

export function resolveRewireDrop(input: RewireDropInput): RewireDrop {
  const { root, clientX, clientY, fromSourceID, evaluateCandidate } = input;
  const rootRect = root.getBoundingClientRect();
  if (!isPointInside(rootRect, clientX, clientY)) {
    return { kind: "none", reason: "outside" };
  }
  const top = topElementAtPoint(root, clientX, clientY);
  if (!top || !root.contains(top)) return { kind: "none", reason: "outside" };

  const handle = top.closest<HTMLElement>(HANDLE_SELECTOR);
  if (handle) {
    if (handleTypeOf(handle) !== "source") return { kind: "none", reason: "wrong-direction" };
    const nodeID = handle.dataset.nodeid;
    if (!nodeID) return { kind: "none", reason: "blocked" };
    return toRewireDrop(
      nodeID,
      evaluateCandidate(nodeID),
      nodeMainCard(handle.closest(NODE_SELECTOR)),
      handle,
    );
  }

  const card = mainCardOf(top);
  if (card) {
    if (!isPointInside(card.getBoundingClientRect(), clientX, clientY)) {
      return { kind: "none", reason: "blocked" };
    }
    const nodeElement = card.closest<HTMLElement>(NODE_SELECTOR);
    const nodeID = nodeElement?.dataset.id;
    const sourceHandle = endpointHandle(nodeElement ?? null, "source");
    if (!nodeID || !sourceHandle) return { kind: "none", reason: "blocked" };
    return toRewireDrop(nodeID, evaluateCandidate(nodeID), card, sourceHandle);
  }

  if (top.closest(NODE_SELECTOR) || !top.closest(PANE_SELECTOR)) {
    return { kind: "none", reason: "blocked" };
  }
  if (top.closest(NON_BLANK_PANE_SELECTOR)) return { kind: "none", reason: "blocked" };

  const result = closestMagneticHandle({
    root,
    clientX,
    clientY,
    handleType: "source",
    excludedNodeIDs: new Set([fromSourceID]),
    accept: (nodeID) => evaluateCandidate(nodeID).kind === "ready",
  });
  if (result.kind !== "target") return { kind: "none", reason: "no-target" };
  return toRewireDrop(
    result.candidate.nodeID,
    evaluateCandidate(result.candidate.nodeID),
    result.candidate.card,
    result.candidate.handle,
  );
}

export function pointerClientPoint(
  event: MouseEvent | TouchEvent,
  pointer: { x: number; y: number } | null,
  root: HTMLElement | null,
): { clientX: number; clientY: number } | null {
  if ("clientX" in event) {
    return { clientX: event.clientX, clientY: event.clientY };
  }
  const touch = event.changedTouches[0] ?? event.touches[0];
  if (touch) return { clientX: touch.clientX, clientY: touch.clientY };
  if (!pointer || !root) return null;
  const rect = root.getBoundingClientRect();
  return { clientX: rect.left + pointer.x, clientY: rect.top + pointer.y };
}

function handlePosition(handle: HTMLElement): Position {
  const value = handle.dataset.handlepos;
  if (value === Position.Left) return Position.Left;
  if (value === Position.Right) return Position.Right;
  if (value === Position.Top) return Position.Top;
  if (value === Position.Bottom) return Position.Bottom;
  return Position.Left;
}

function oppositePosition(position: Position): Position {
  switch (position) {
    case Position.Left:
      return Position.Right;
    case Position.Right:
      return Position.Left;
    case Position.Top:
      return Position.Bottom;
    case Position.Bottom:
      return Position.Top;
  }
}

export interface ConnectionHighlight {
  card: HTMLElement | null;
  handle: HTMLElement | null;
}

export function syncConnectionHighlight(
  highlight: ConnectionHighlight,
  nextCard: HTMLElement | null,
  nextHandle: HTMLElement | null,
): void {
  if (highlight.card !== nextCard) {
    highlight.card?.removeAttribute("data-connection-target");
    nextCard?.setAttribute("data-connection-target", "true");
    highlight.card = nextCard;
  }
  if (highlight.handle !== nextHandle) {
    highlight.handle?.removeAttribute("data-connection-snap");
    nextHandle?.setAttribute("data-connection-snap", "true");
    highlight.handle = nextHandle;
  }
}

export function clearConnectionHighlight(highlight: ConnectionHighlight): void {
  highlight.card?.removeAttribute("data-connection-target");
  highlight.handle?.removeAttribute("data-connection-snap");
  highlight.card = null;
  highlight.handle = null;
}

function isHandleInsideCanvas(
  domNode: HTMLElement | null | undefined,
  target: EventTarget | null,
): boolean {
  return (
    target instanceof Element &&
    Boolean(domNode?.contains(target)) &&
    target.closest(HANDLE_SELECTOR) !== null
  );
}

export function useSuppressNextHandleClick(store: ReturnType<typeof useStoreApi>): () => void {
  const suppressRef = useRef(false);

  useEffect(() => {
    const onPointerDown = (): void => {
      suppressRef.current = false;
    };
    const onClick = (event: MouseEvent): void => {
      if (!suppressRef.current || !isHandleInsideCanvas(store.getState().domNode, event.target)) {
        return;
      }
      suppressRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("click", onClick, true);
    };
  }, [store]);

  return useCallback(() => {
    suppressRef.current = true;
  }, []);
}

function previewTargetPoint(
  snap: Extract<ConnectionDrop, { kind: "target" }> | null,
  clientPoint: { clientX: number; clientY: number } | null,
): { x: number; y: number } | null {
  if (snap) {
    const rect = snap.handle.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  }
  if (!clientPoint) return null;
  return { x: clientPoint.clientX, y: clientPoint.clientY };
}

interface CanvasConnectionLineProps extends ConnectionLineComponentProps<CanvasFlowNode> {
  drag: { current: ConnectionDragState | null };
}

function CanvasConnectionLine({
  fromX,
  fromY,
  fromPosition,
  pointer,
  drag,
}: CanvasConnectionLineProps): ReactElement | null {
  const store = useStoreApi();
  const flow = useReactFlow<CanvasFlowNode>();
  // Edge auto-pan moves handles under a stationary pointer.
  useStore((state) => state.transform);
  const edges = useStore((state) => state.edges);
  const highlight = useRef<{ card: HTMLElement | null; handle: HTMLElement | null }>({
    card: null,
    handle: null,
  });

  useEffect(
    () => () => {
      clearConnectionHighlight(highlight.current);
    },
    [],
  );

  const root = store.getState().domNode;
  const active = drag.current;
  const rootRect = root?.getBoundingClientRect();
  const clientPoint =
    rootRect && active
      ? {
          clientX: rootRect.left + pointer.x,
          clientY: rootRect.top + pointer.y,
        }
      : null;
  const drop: ConnectionDrop | null =
    root && clientPoint && active
      ? resolveConnectionDrop({
          root,
          clientX: clientPoint.clientX,
          clientY: clientPoint.clientY,
          start: active,
          edges,
        })
      : null;

  const snap = drop?.kind === "target" ? drop : null;
  const targetClient = previewTargetPoint(snap, clientPoint);
  const targetPosition = snap ? handlePosition(snap.handle) : oppositePosition(fromPosition);

  useEffect(() => {
    syncConnectionHighlight(highlight.current, snap?.card ?? null, snap?.handle ?? null);
  });

  if (!targetClient) return null;
  const target = flow.screenToFlowPosition(targetClient);
  const [path] = getBezierPath({
    sourceX: fromX,
    sourceY: fromY,
    sourcePosition: fromPosition,
    targetX: target.x,
    targetY: target.y,
    targetPosition,
  });
  return (
    <path
      className="react-flow__connection-path canvas-connection-preview"
      d={path}
      data-snap={snap ? "true" : undefined}
    />
  );
}

interface ConnectionDragCancelControllerProps {
  drag: RefObject<ConnectionDragState | null>;
  toolMode: CanvasToolMode;
  endDrag: (token?: number) => void;
}

export function ConnectionDragCancelController({
  drag,
  toolMode,
  endDrag,
}: ConnectionDragCancelControllerProps): null {
  const store = useStoreApi();
  const pendingHandleStartRef = useRef(false);
  const suppressNextHandleClick = useSuppressNextHandleClick(store);

  const cancelConnectionDrag = useCallback(() => {
    const active = drag.current;
    const pending = pendingHandleStartRef.current;
    if ((!active || active.cancelled) && !pending) return;
    if (active && !active.cancelled) {
      active.cancelled = true;
      endDrag(active.dragToken);
    }
    pendingHandleStartRef.current = false;
    const { cancelConnection, domNode } = store.getState();
    cancelConnection();
    // Click-connect start survives a drag cancelled before mouseup; clear it so the
    // release click matches a fresh click and suppress that click for handle targets.
    store.setState({ connectionClickStartHandle: null });
    suppressNextHandleClick();
    // React Flow 12 ends edge auto-pan and removes drag listeners on mouseup.
    // The cancelled flag prevents its onConnect and onConnectEnd from committing.
    domNode?.getRootNode().dispatchEvent(new MouseEvent("mouseup"));
  }, [drag, endDrag, store, suppressNextHandleClick]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const state = canvasStore.getState();
      const toolModeNow = effectiveCanvasToolMode(state);
      if (toolModeNow !== "select") return;
      if (
        isShiftRewireHandleStart({
          event,
          root: store.getState().domNode,
          toolMode: toolModeNow,
          edges: state.edges,
        })
      ) {
        return;
      }
      if (isHandleInsideCanvas(store.getState().domNode, event.target)) {
        pendingHandleStartRef.current = true;
      }
    };
    const clearPendingHandleStart = () => {
      pendingHandleStartRef.current = false;
    };
    const onPointerCancel = () => {
      cancelConnectionDrag();
      pendingHandleStartRef.current = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = drag.current;
      const pending = pendingHandleStartRef.current;
      if ((!active || active.cancelled) && !pending) return;
      event.preventDefault();
      event.stopPropagation();
      cancelConnectionDrag();
    };
    const onBlur = () => {
      cancelConnectionDrag();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", clearPendingHandleStart, true);
    window.addEventListener("mouseup", clearPendingHandleStart, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", clearPendingHandleStart, true);
      window.removeEventListener("mouseup", clearPendingHandleStart, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      // StrictMode 首轮挂载清理没有进行中的拖线；仅真实卸载时终止拖线
      cancelConnectionDrag();
    };
  }, [cancelConnectionDrag, drag, store]);

  useEffect(() => {
    if (toolMode !== "select") cancelConnectionDrag();
  }, [cancelConnectionDrag, toolMode]);

  return null;
}

export function createCanvasConnectionLine(drag: {
  current: ConnectionDragState | null;
}): (props: ConnectionLineComponentProps<CanvasFlowNode>) => ReactElement | null {
  return function CanvasConnectionLineWithDrag(
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ): ReactElement | null {
    return <CanvasConnectionLine {...props} drag={drag} />;
  };
}

const EDGE_CLEARANCE_PX = 40;

type ObstacleNode = Pick<Node, "id" | "position" | "measured"> & {
  readonly type?: string;
  readonly data?: {
    readonly layoutWidth?: number;
    readonly layoutHeight?: number;
    readonly media?: MediaPreview | null;
  };
};

export function buildCanvasEdgePath(
  edge: Pick<EdgeProps, "sourceX" | "sourceY" | "targetX" | "targetY">,
  arcY: number,
): string {
  const { sourceX, sourceY, targetX, targetY } = edge;
  const span = Math.max(80, Math.abs(targetX - sourceX) * 0.28);
  const dir = targetX >= sourceX ? 1 : -1;
  const avgY = (sourceY + targetY) / 2;
  const ctrlY = avgY + (arcY - avgY) * (4 / 3);
  return `M ${sourceX} ${sourceY} C ${sourceX + dir * span} ${ctrlY}, ${targetX - dir * span} ${ctrlY}, ${targetX} ${targetY}`;
}

export function computeObstacleArcY(
  edge: Pick<EdgeProps, "source" | "target" | "sourceX" | "sourceY" | "targetX" | "targetY">,
  nodes: readonly ObstacleNode[],
): number | null {
  const { source, target, sourceX, sourceY, targetX, targetY } = edge;
  const minX = Math.min(sourceX, targetX);
  const maxX = Math.max(sourceX, targetX);
  if (maxX - minX < 180) return null;
  const deltaX = targetX - sourceX;
  let obstacleTop = Infinity;
  let obstacleBottom = -Infinity;
  for (const node of nodes) {
    if (node.id === source || node.id === target) continue;
    const size = resolveNodeDisplaySize({
      kind: (node.type ?? "text") as NodeKind,
      width: node.data?.layoutWidth ?? node.measured?.width,
      height: node.data?.layoutHeight,
      media: node.data?.media,
      measuredHeight: node.measured?.height,
    });
    const nodeWidth = size.width;
    const nodeHeight = size.height;
    if (node.position.x + nodeWidth <= minX + 16 || node.position.x >= maxX - 16) continue;
    const midX = node.position.x + nodeWidth / 2;
    const progress =
      Math.abs(deltaX) > 1 ? Math.max(0, Math.min(1, (midX - sourceX) / deltaX)) : 0.5;
    const lineY = sourceY + (targetY - sourceY) * progress;
    if (lineY >= node.position.y - 14 && lineY <= node.position.y + nodeHeight + 14) {
      obstacleTop = Math.min(obstacleTop, node.position.y);
      obstacleBottom = Math.max(obstacleBottom, node.position.y + nodeHeight);
    }
  }
  if (!Number.isFinite(obstacleTop)) return null;
  const avgY = (sourceY + targetY) / 2;
  const belowY = obstacleBottom + EDGE_CLEARANCE_PX;
  const aboveY = obstacleTop - EDGE_CLEARANCE_PX;
  return Math.abs(belowY - avgY) <= Math.abs(avgY - aboveY) ? belowY : aboveY;
}

const CanvasEdge = memo(function CanvasEdge(props: EdgeProps): ReactElement {
  const { id, source, target, sourceX, sourceY, targetX, targetY, markerEnd, style } = props;
  const obstacleCacheRef = useRef<{
    nodes: readonly Node[] | null;
    source: string;
    target: string;
    sourceX: number;
    sourceY: number;
    targetX: number;
    targetY: number;
    arcY: number | null;
  } | null>(null);
  const arcY = useStore((state) => {
    const cached = obstacleCacheRef.current;
    if (
      cached &&
      cached.nodes === state.nodes &&
      cached.source === source &&
      cached.target === target &&
      cached.sourceX === sourceX &&
      cached.sourceY === sourceY &&
      cached.targetX === targetX &&
      cached.targetY === targetY
    ) {
      return cached.arcY;
    }
    const nextArcY = computeObstacleArcY(props, state.nodes);
    obstacleCacheRef.current = {
      nodes: state.nodes,
      source,
      target,
      sourceX,
      sourceY,
      targetX,
      targetY,
      arcY: nextArcY,
    };
    return nextArcY;
  });
  let path: string;
  if (arcY !== null) {
    path = buildCanvasEdgePath(props, arcY);
  } else {
    [path] = getBezierPath(props);
  }
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />;
});

export const canvasEdgeTypes: EdgeTypes = { default: CanvasEdge };
