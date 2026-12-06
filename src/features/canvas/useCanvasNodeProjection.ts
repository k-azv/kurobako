import { useEffect, useMemo, useRef } from "react";
import type { CanvasFlowNode } from "./nodes/CanvasFlowNode";
import {
  projectCanvasNodes,
  sameCanvasNodeProjections,
  type CanvasNodeProjectionMap,
} from "./canvasNodeProjection";

export function useCanvasNodeProjection(
  nodes: CanvasFlowNode[],
  onChange: (projection: CanvasNodeProjectionMap) => void,
): CanvasNodeProjectionMap {
  const projectionRef = useRef<CanvasNodeProjectionMap>(new Map());
  const projection = useMemo(() => {
    const next = projectCanvasNodes(nodes);
    // 拖动与选中会高频替换节点数组，但 HUD 只应响应身份、类型或媒体变化
    if (!sameCanvasNodeProjections(projectionRef.current, next)) {
      projectionRef.current = next;
    }
    return projectionRef.current;
  }, [nodes]);
  useEffect(() => {
    onChange(projection);
  }, [onChange, projection]);
  return projection;
}
