import { useEffect, useRef, type ReactElement } from "react";
import {
  Position,
  getBezierPath,
  useReactFlow,
  useStore,
  useStoreApi,
  type ConnectionLineComponentProps,
} from "@xyflow/react";
import type { CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import {
  resolveConnectionDrop,
  type ConnectionDragState,
  type ConnectionDrop,
} from "@/features/canvas/canvasConnection";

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

function clearHighlight(highlight: { card: HTMLElement | null; handle: HTMLElement | null }): void {
  highlight.card?.removeAttribute("data-connection-target");
  highlight.handle?.removeAttribute("data-connection-snap");
  highlight.card = null;
  highlight.handle = null;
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

export function CanvasConnectionLine({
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

  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = drag.current;
      if (!active || active.cancelled) return;
      active.cancelled = true;
      event.preventDefault();
      event.stopPropagation();
      const { cancelConnection, domNode } = store.getState();
      cancelConnection();
      // React Flow 12 ends edge auto-pan and removes drag listeners on mouseup.
      // The cancelled flag prevents its onConnect and onConnectEnd from committing.
      domNode?.getRootNode().dispatchEvent(new MouseEvent("mouseup"));
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [drag, store]);

  useEffect(
    () => () => {
      clearHighlight(highlight.current);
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

export function createCanvasConnectionLine(drag: {
  current: ConnectionDragState | null;
}): (props: ConnectionLineComponentProps<CanvasFlowNode>) => ReactElement | null {
  return function CanvasConnectionLineWithDrag(
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ): ReactElement | null {
    return <CanvasConnectionLine {...props} drag={drag} />;
  };
}
