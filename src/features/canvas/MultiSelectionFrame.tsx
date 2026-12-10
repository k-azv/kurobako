import {
  useRef,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { useViewport, ViewportPortal, type Edge } from "@xyflow/react";
import type { Position } from "@/api/client";
import { AggregateWire } from "./AggregateWire";
import { canvasStore, type DragSession } from "./canvasStore";
import type { CanvasToolMode } from "./canvasToolMode";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

const DEFAULT_NODE_WIDTH = 224;
const DEFAULT_NODE_HEIGHT = 126;
const DRAG_THRESHOLD_PX = 5;
const HIT_PADDING_PX = 6;

interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FrameDragState {
  pointerID: number;
  anchorID: string;
  startX: number;
  startY: number;
  zoom: number;
  origins: Map<string, { x: number; y: number }>;
  promoted: Map<string, number> | null;
  moved: boolean;
}

interface MultiSelectionFrameProps {
  nodes: CanvasFlowNode[];
  edges: Edge[];
  toolMode: CanvasToolMode;
  dragSessions: RefObject<Map<string, DragSession>>;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
  commitMovedPositions: (positions: Position[]) => Promise<void>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  scheduleAnchor: () => void;
  onContextMenu: (event: ReactMouseEvent<Element>, selected: CanvasFlowNode[]) => void;
  clearSelection: () => void;
  aggregateDragRef: RefObject<boolean>;
  aggregateCommit: (sourceIDs: string[], targetID: string) => Promise<void>;
}

function frameRect(selected: readonly CanvasFlowNode[]): FrameRect | null {
  if (selected.length < 2) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const node of selected) {
    const width = node.measured?.width ?? DEFAULT_NODE_WIDTH;
    const height = node.measured?.height ?? DEFAULT_NODE_HEIGHT;
    left = Math.min(left, node.position.x);
    top = Math.min(top, node.position.y);
    right = Math.max(right, node.position.x + width);
    bottom = Math.max(bottom, node.position.y + height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function MultiSelectionFrame(props: MultiSelectionFrameProps): ReactElement | null {
  const selected = props.nodes.filter((node) => node.selected);
  const rect = frameRect(selected);
  const viewport = useViewport();
  const drag = useRef<FrameDragState | null>(null);

  if (!rect) return null;

  const applyDelta = (state: FrameDragState, clientX: number, clientY: number) => {
    const dx = (clientX - state.startX) / state.zoom;
    const dy = (clientY - state.startY) / state.zoom;
    const updates: Record<string, { x: number; y: number; zIndex?: number }> = {};
    for (const [nodeID, origin] of state.origins) {
      const zIndex = state.promoted?.get(nodeID);
      updates[nodeID] = {
        x: origin.x + dx,
        y: origin.y + dy,
        ...(zIndex !== undefined ? { zIndex } : {}),
      };
    }
    canvasStore.getState().setActiveDragPositions(updates);
  };

  const commitDrag = (state: FrameDragState, clientX: number, clientY: number) => {
    const dx = (clientX - state.startX) / state.zoom;
    const dy = (clientY - state.startY) / state.zoom;
    const records = new Map(
      canvasStore.getState().records.map((record) => [record.node.id, record]),
    );
    const positions: Position[] = [];
    for (const [nodeID, origin] of state.origins) {
      positions.push({
        id: nodeID,
        x: origin.x + dx,
        y: origin.y + dy,
        z_index: state.promoted?.get(nodeID) ?? records.get(nodeID)?.z_index ?? 0,
      });
    }
    props.dragSessions.current.delete(state.anchorID);
    if (props.dragSessions.current.size === 0) {
      props.setDragging(false);
      props.scheduleAnchor();
    }
    void props.commitMovedPositions(positions).catch(() => {});
  };

  const finishDrag = (state: FrameDragState, moved: boolean, clientX: number, clientY: number) => {
    drag.current = null;
    if (!moved) {
      props.clearSelection();
      return;
    }
    commitDrag(state, clientX, clientY);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (props.toolMode !== "select" || event.button !== 0 || drag.current) return;
    const origins = new Map<string, { x: number; y: number }>();
    for (const node of selected) {
      origins.set(node.id, { x: node.position.x, y: node.position.y });
    }
    drag.current = {
      pointerID: event.pointerId,
      anchorID: selected[0]!.id,
      startX: event.clientX,
      startY: event.clientY,
      zoom: viewport.zoom,
      origins,
      promoted: null,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.stopPropagation();
    event.preventDefault();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointerID !== event.pointerId) return;
    if (!state.moved) {
      if (
        Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < DRAG_THRESHOLD_PX
      ) {
        return;
      }
      state.moved = true;
      state.promoted = props.promoteDraggedNodes(state.anchorID);
      props.dragSessions.current.set(state.anchorID, { promoted: state.promoted });
      props.setConfigurationAnchorPending(true);
      props.setDragging(true);
    }
    applyDelta(state, event.clientX, event.clientY);
    event.stopPropagation();
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointerID !== event.pointerId) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    finishDrag(state, state.moved, event.clientX, event.clientY);
    event.stopPropagation();
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointerID !== event.pointerId) return;
    finishDrag(state, state.moved, event.clientX, event.clientY);
  };

  const openSelectionMenu = (event: ReactMouseEvent<Element>) => {
    event.preventDefault();
    event.stopPropagation();
    props.onContextMenu(event, selected);
  };

  const padding = HIT_PADDING_PX / viewport.zoom;

  return (
    <>
      <ViewportPortal>
        <div
          className="canvas-multi-selection-hit"
          data-testid="canvas-multi-selection-hit"
          style={{
            left: rect.x - padding,
            top: rect.y - padding,
            width: rect.width + padding * 2,
            height: rect.height + padding * 2,
            pointerEvents: props.toolMode === "select" ? "all" : "none",
          }}
          tabIndex={-1}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={openSelectionMenu}
        />
      </ViewportPortal>
      <div
        className="canvas-multi-selection-rect"
        data-testid="canvas-multi-selection"
        style={{
          left: rect.x * viewport.zoom + viewport.x,
          top: rect.y * viewport.zoom + viewport.y,
          width: rect.width * viewport.zoom,
          height: rect.height * viewport.zoom,
        }}
        tabIndex={-1}
        onContextMenu={openSelectionMenu}
      />
      <AggregateWire
        rect={rect}
        members={selected}
        edges={props.edges}
        toolMode={props.toolMode}
        activeRef={props.aggregateDragRef}
        commit={props.aggregateCommit}
      />
    </>
  );
}
