import { useContext, type ReactElement } from "react";
import type { NodeKind } from "@/components/nodeKinds";
import { CanvasResizeContext } from "@/features/canvas/contexts";
import type { ResizeHandle } from "@/features/canvas/nodeGeometry";
import { cn } from "@/lib/utils";

const MEDIA_HANDLES: readonly ResizeHandle[] = ["nw", "ne", "se", "sw"];
const TEXT_HANDLES: readonly ResizeHandle[] = ["nw", "ne", "se", "sw", "n", "e", "s", "w"];
const AUDIO_HANDLES: readonly ResizeHandle[] = ["w", "e"];

function handlesForKind(kind: NodeKind): readonly ResizeHandle[] {
  switch (kind) {
    case "audio":
      return AUDIO_HANDLES;
    case "text":
      return TEXT_HANDLES;
    default:
      return MEDIA_HANDLES;
  }
}

export interface NodeResizeHandlesProps {
  nodeID: string;
  kind: NodeKind;
  displayHeight: number;
}

export function NodeResizeHandles({
  nodeID,
  kind,
  displayHeight,
}: NodeResizeHandlesProps): ReactElement {
  const resize = useContext(CanvasResizeContext);
  const handles = handlesForKind(kind);
  // 极端超宽图缩小时高度 < 36px，角点命中区向外偏移以避开垂直中点的 28×28px 连线端口热区
  const compactHeight = displayHeight < 36;

  return (
    <div
      className="node-resize-handles pointer-events-none absolute inset-0 z-[12]"
      data-resize-handles={nodeID}
      data-compact-height={compactHeight ? "true" : undefined}
    >
      {handles.map((handle) => {
        const isSideEdge = handle === "w" || handle === "e";
        return (
          <div
            key={handle}
            className={cn(
              "node-resize-handle nodrag nowheel absolute",
              isSideEdge ? "pointer-events-none" : "pointer-events-auto",
              `node-resize-handle--${handle}`,
              isSideEdge && kind === "audio" && "node-resize-handle--audio-edge",
            )}
            data-resize-handle={handle}
            data-testid={`resize-handle-${nodeID}-${handle}`}
            tabIndex={-1}
            aria-hidden="true"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              event.preventDefault();
              const card = event.currentTarget
                .closest(".canvas-node")
                ?.querySelector<HTMLElement>("[data-canvas-main-card]");
              const measuredHeight =
                card && card.offsetHeight > 0
                  ? card.offsetHeight
                  : card?.getBoundingClientRect().height;
              const started = resize.beginResize({
                nodeID,
                kind,
                handle,
                pointerID: event.pointerId,
                clientX: event.clientX,
                clientY: event.clientY,
                measuredHeight,
              });
              if (started) {
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }
            }}
            onPointerMove={(event) => {
              event.stopPropagation();
              resize.updateResize(event.pointerId, event.clientX, event.clientY);
            }}
            onPointerUp={(event) => {
              event.stopPropagation();
              resize.commitResize(event.pointerId);
              if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                event.currentTarget.releasePointerCapture?.(event.pointerId);
              }
            }}
            onPointerCancel={(event) => {
              event.stopPropagation();
              resize.cancelResize(event.pointerId);
            }}
            onLostPointerCapture={(event) => {
              resize.cancelResize(event.pointerId);
            }}
            onClick={(event) => {
              event.stopPropagation();
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              event.preventDefault();
              resize.resetNodeSize(nodeID);
            }}
          >
            {isSideEdge ? (
              <>
                <span
                  className="node-resize-edge-band node-resize-edge-band--top pointer-events-auto"
                  aria-hidden="true"
                />
                <span
                  className="node-resize-edge-band node-resize-edge-band--bottom pointer-events-auto"
                  aria-hidden="true"
                />
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
