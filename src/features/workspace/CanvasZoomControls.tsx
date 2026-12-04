import { useEffect, type ReactElement } from "react";
import { Panel, useReactFlow } from "@xyflow/react";
import { Minus, Plus, Scan } from "@/components/ui/icons";
import type { Viewport } from "@/mygo";
import { focusConnectedElement } from "@/lib/focus";

export interface CanvasZoomControlsProps {
  zoom: number;
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
  onRegisterNodeFocus: (fn: (nodeID: string) => boolean) => void;
}

export function CanvasZoomControls({
  zoom,
  onRegisterViewportSync,
  onRegisterNodeFocus,
}: CanvasZoomControlsProps): ReactElement {
  const { fitView, getNode, getZoom, setCenter, setNodes, setViewport, zoomIn, zoomOut, zoomTo } =
    useReactFlow();

  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);

  useEffect(() => {
    onRegisterNodeFocus((nodeID) => {
      const node = getNode(nodeID);
      if (!node) {
        return false;
      }
      const width = node.measured?.width ?? node.width ?? 224;
      const height = node.measured?.height ?? node.height ?? 126;
      void setCenter(node.position.x + width / 2, node.position.y + height / 2, {
        zoom: getZoom(),
        duration: 260,
      });
      setNodes((current) =>
        current.map((value) => {
          const selected = value.id === nodeID;
          return value.selected === selected ? value : { ...value, selected };
        }),
      );
      // 选中态提交后再聚焦，确保主卡已按目标节点更新
      requestAnimationFrame(() => {
        const card = [...document.querySelectorAll<HTMLElement>("[data-canvas-main-card]")].find(
          (element) => element.dataset.canvasMainCard === nodeID,
        );
        focusConnectedElement(card ?? null);
      });
      return true;
    });
  }, [getNode, getZoom, onRegisterNodeFocus, setCenter, setNodes]);

  return (
    <Panel
      position="bottom-left"
      className="canvas-zoom-controls"
      data-testid="canvas-zoom-controls"
    >
      <button
        type="button"
        data-testid="zoom-out"
        onClick={() => void zoomOut({ duration: 160 })}
        aria-label="缩小"
        title="缩小"
      >
        <Minus size={15} />
      </button>
      <button
        className="zoom-level"
        type="button"
        data-testid="zoom-level"
        onClick={() => void zoomTo(1, { duration: 160 })}
        aria-label="重置为 100%"
        title="重置为 100%"
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        data-testid="zoom-in"
        onClick={() => void zoomIn({ duration: 160 })}
        aria-label="放大"
        title="放大"
      >
        <Plus size={15} />
      </button>
      <span className="zoom-divider" aria-hidden="true" />
      <button
        type="button"
        data-testid="zoom-fit"
        onClick={() => void fitView({ padding: 0.2, duration: 220 })}
        aria-label="适应画布"
        title="适应画布"
      >
        <Scan size={15} />
      </button>
    </Panel>
  );
}
