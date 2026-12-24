import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type RefObject,
} from "react";
import {
  Position,
  getBezierPath,
  useReactFlow,
  useStoreApi,
  useViewport,
  type Edge,
} from "@xyflow/react";
import { Link } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { orderAggregateSourceIDs, type AggregateSource } from "./aggregateSources";
import type { CanvasToolMode } from "./canvasToolMode";
import {
  clearConnectionHighlight,
  exceedsWireCreateDragThreshold,
  resolveAggregateDrop,
  type AggregateDrop,
} from "./CanvasConnection";
import { CanvasConnectionVisibilityContext } from "./contexts";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { OpenAggregateWireCreateInput } from "./useWireCreateNode";

interface AggregateFrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AggregateWireProps {
  rect: AggregateFrameRect;
  members: CanvasFlowNode[];
  edges: Edge[];
  toolMode: CanvasToolMode;
  activeRef: RefObject<boolean>;
  commit: (sourceIDs: string[], targetID: string) => Promise<void>;
  onOpenWireCreate?: (input: OpenAggregateWireCreateInput) => boolean;
}

const PORT_SIZE_PX = 22;
const PORT_GAP_PX = 12;
const AUTO_PAN_EDGE_PX = 56;
const AUTO_PAN_MAX_STEP_PX = 14;

interface WireDragState {
  pointerID: number;
  memberIDs: string[];
  startClient: { x: number; y: number };
  pointer: { x: number; y: number };
}

interface ActiveWireDrag {
  readonly memberIDs: readonly string[];
  readonly pointer: { readonly x: number; readonly y: number };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function aggregateSource(node: CanvasFlowNode): AggregateSource {
  const bounds = resolveCanvasNodeBounds(node.id, null, node);
  if (bounds) return { id: node.id, ...bounds };
  return { id: node.id, x: node.position.x, y: node.position.y, width: 0, height: 0 };
}

function aggregatePortOffset(
  rect: AggregateFrameRect,
  viewport: { readonly x: number; readonly y: number; readonly zoom: number },
): { x: number; y: number } {
  return {
    x:
      rect.x * viewport.zoom +
      viewport.x +
      rect.width * viewport.zoom +
      PORT_GAP_PX +
      PORT_SIZE_PX / 2,
    y: rect.y * viewport.zoom + viewport.y + (rect.height * viewport.zoom) / 2,
  };
}

function handleCenter(handle: HTMLElement): { clientX: number; clientY: number } {
  const rect = handle.getBoundingClientRect();
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

export function AggregateWire(props: AggregateWireProps): ReactElement | null {
  const { messages } = useLocale();
  const { beginDrag, endDrag } = useContext(CanvasConnectionVisibilityContext);
  const viewport = useViewport();
  const store = useStoreApi();
  const flow = useReactFlow<CanvasFlowNode>();
  const [activeDrag, setActiveDrag] = useState<ActiveWireDrag | null>(null);
  const drag = useRef<WireDragState | null>(null);
  const dragTokenRef = useRef<number | null>(null);
  const highlight = useRef<{ card: HTMLElement | null; handle: HTMLElement | null }>({
    card: null,
    handle: null,
  });
  const latest = useRef(props);
  latest.current = props;
  const dragging = activeDrag !== null;

  const cleanup = useCallback((): void => {
    const token = dragTokenRef.current;
    dragTokenRef.current = null;
    drag.current = null;
    latest.current.activeRef.current = false;
    clearConnectionHighlight(highlight.current);
    setActiveDrag(null);
    if (token !== null) endDrag(token);
  }, [endDrag]);

  useEffect(() => {
    if (!dragging) return;
    const matches = (event: PointerEvent): boolean =>
      drag.current !== null && event.pointerId === drag.current.pointerID;

    const move = (event: PointerEvent): void => {
      if (!matches(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const pointer = { x: event.clientX, y: event.clientY };
      drag.current!.pointer = pointer;
      setActiveDrag({ memberIDs: drag.current!.memberIDs, pointer });
    };
    const finish = (event: PointerEvent): void => {
      if (!matches(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const state = drag.current!;
      const root = store.getState().domNode;
      const dropClient = { x: event.clientX, y: event.clientY };
      const drop = root
        ? resolveAggregateDrop({
            root,
            clientX: dropClient.x,
            clientY: dropClient.y,
            edges: latest.current.edges,
            memberIDs: state.memberIDs,
          })
        : null;
      if (drop?.kind === "target") {
        cleanup();
        const ordered = orderAggregateSourceIDs(
          latest.current.members.map(aggregateSource),
          drop.sourceIDs,
        );
        if (ordered.length === 0) return;
        void latest.current.commit(ordered, drop.targetID).catch(() => {});
        return;
      }
      const token = dragTokenRef.current;
      if (
        drop?.kind === "blank" &&
        exceedsWireCreateDragThreshold(state.startClient, dropClient) &&
        root &&
        token !== null
      ) {
        const ordered = orderAggregateSourceIDs(
          latest.current.members.map(aggregateSource),
          state.memberIDs,
        );
        const opened =
          ordered.length > 0 &&
          Boolean(
            latest.current.onOpenWireCreate?.({
              sourceNodeIDs: ordered,
              originOffset: aggregatePortOffset(latest.current.rect, flow.getViewport()),
              root,
              dropClient,
              dragToken: token,
            }),
          );
        if (opened) {
          // 令牌所有权已移交给画布级待创建会话，此处不得调用 endDrag
          dragTokenRef.current = null;
          drag.current = null;
          latest.current.activeRef.current = false;
          clearConnectionHighlight(highlight.current);
          setActiveDrag(null);
          return;
        }
      }
      cleanup();
    };
    const cancel = (event: PointerEvent): void => {
      if (!matches(event)) return;
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    };
    const blur = (): void => {
      cleanup();
    };

    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("lostpointercapture", cancel, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("lostpointercapture", cancel, true);
      window.removeEventListener("blur", blur);
    };
  }, [cleanup, dragging, flow, store]);

  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cleanup, dragging]);

  useEffect(() => {
    if (dragging && props.toolMode !== "select") cleanup();
  }, [cleanup, dragging, props.toolMode]);

  useEffect(
    () => () => {
      const token = dragTokenRef.current;
      dragTokenRef.current = null;
      drag.current = null;
      latest.current.activeRef.current = false;
      clearConnectionHighlight(highlight.current);
      if (token !== null) endDrag(token);
    },
    [endDrag],
  );

  useEffect(() => {
    if (!dragging) return;
    const root = store.getState().domNode;
    if (!root) return;
    let frame = 0;
    const tick = (): void => {
      const state = drag.current;
      if (!state) return;
      const rect = root.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        frame = requestAnimationFrame(tick);
        return;
      }
      const pointerX = state.pointer.x;
      const pointerY = state.pointer.y;
      let deltaX = 0;
      let deltaY = 0;
      if (pointerX < rect.left + AUTO_PAN_EDGE_PX) {
        deltaX = pointerX - (rect.left + AUTO_PAN_EDGE_PX);
      } else if (pointerX > rect.right - AUTO_PAN_EDGE_PX) {
        deltaX = pointerX - (rect.right - AUTO_PAN_EDGE_PX);
      }
      if (pointerY < rect.top + AUTO_PAN_EDGE_PX) {
        deltaY = pointerY - (rect.top + AUTO_PAN_EDGE_PX);
      } else if (pointerY > rect.bottom - AUTO_PAN_EDGE_PX) {
        deltaY = pointerY - (rect.bottom - AUTO_PAN_EDGE_PX);
      }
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
  }, [dragging, flow, store]);

  const root = store.getState().domNode;
  const rootRect = root?.getBoundingClientRect() ?? null;
  const dragPoint = activeDrag
    ? { clientX: activeDrag.pointer.x, clientY: activeDrag.pointer.y }
    : null;
  const drop: AggregateDrop | null =
    root && dragPoint && activeDrag
      ? resolveAggregateDrop({
          root,
          clientX: dragPoint.clientX,
          clientY: dragPoint.clientY,
          edges: props.edges,
          memberIDs: activeDrag.memberIDs,
        })
      : null;
  const snap = drop?.kind === "target" ? drop : null;

  useEffect(() => {
    const nextCard = snap?.card ?? null;
    const nextHandle = snap?.handle ?? null;
    if (highlight.current.card !== nextCard) {
      highlight.current.card?.removeAttribute("data-connection-target");
      nextCard?.setAttribute("data-connection-target", "true");
      highlight.current.card = nextCard;
    }
    if (highlight.current.handle !== nextHandle) {
      highlight.current.handle?.removeAttribute("data-connection-snap");
      nextHandle?.setAttribute("data-connection-snap", "true");
      highlight.current.handle = nextHandle;
    }
  });

  if (props.toolMode !== "select") return null;

  const { x: portLeft, y: portTop } = aggregatePortOffset(props.rect, viewport);

  let wirePath: string | null = null;
  let pillStyle: { left: number; top: number } | null = null;
  if (dragPoint && rootRect) {
    const target = snap ? handleCenter(snap.handle) : dragPoint;
    const [path] = getBezierPath({
      sourceX: portLeft,
      sourceY: portTop,
      sourcePosition: Position.Right,
      targetX: target.clientX - rootRect.left,
      targetY: target.clientY - rootRect.top,
      targetPosition: Position.Left,
    });
    wirePath = path;
    pillStyle = {
      left: target.clientX - rootRect.left,
      top: target.clientY - rootRect.top,
    };
  }

  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (props.toolMode !== "select" || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.stopPropagation();
    const memberIDs = props.members.map((member) => member.id);
    const pointer = { x: event.clientX, y: event.clientY };
    drag.current = {
      pointerID: event.pointerId,
      memberIDs,
      startClient: pointer,
      pointer,
    };
    props.activeRef.current = true;
    dragTokenRef.current = beginDrag(memberIDs);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setActiveDrag({ memberIDs, pointer });
  };

  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        className={`canvas-aggregate-port${dragging ? " is-dragging" : ""}`}
        data-testid="canvas-aggregate-port"
        aria-label={messages.canvasAggregatePortAriaLabel(props.members.length)}
        style={{ left: portLeft, top: portTop }}
        onPointerDown={startDrag}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerID !== event.pointerId) return;
          cleanup();
        }}
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <span className="canvas-aggregate-port-count">{props.members.length}</span>
      </button>
      {dragPoint && wirePath !== null && pillStyle ? (
        <div className="canvas-aggregate-wire" data-testid="canvas-aggregate-wire">
          <svg className="canvas-aggregate-wire-svg">
            <path
              className="canvas-aggregate-wire-path"
              d={wirePath}
              data-snap={snap ? "true" : undefined}
            />
          </svg>
          <div
            className="canvas-aggregate-pill"
            data-testid="canvas-aggregate-pill"
            data-snap={snap ? "true" : undefined}
            style={pillStyle}
          >
            <Link size={11} aria-hidden="true" />
            <span>{snap ? `+${snap.sourceIDs.length}` : props.members.length}</span>
          </div>
        </div>
      ) : null}
    </>
  );
}
