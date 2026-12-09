import { useEffect, useMemo, useRef } from "react";
import type { MediaPreview } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export interface CanvasNodeProjection {
  name: string;
  kind: NodeKind;
  media: MediaPreview | null;
}

export type CanvasNodeProjectionMap = ReadonlyMap<string, CanvasNodeProjection>;

interface ProjectableCanvasNode {
  id: string;
  type?: NodeKind;
  data: {
    name: string;
    media?: MediaPreview | null;
  };
}

export function projectCanvasNodes(
  nodes: readonly ProjectableCanvasNode[],
): CanvasNodeProjectionMap {
  return new Map(
    nodes.map((node) => [
      node.id,
      {
        name: node.data.name,
        kind: node.type ?? "image",
        media: node.data.media ?? null,
      },
    ]),
  );
}

export function sameCanvasNodeProjections(
  left: CanvasNodeProjectionMap,
  right: CanvasNodeProjectionMap,
): boolean {
  if (left.size !== right.size) return false;
  for (const [nodeID, next] of right) {
    const previous = left.get(nodeID);
    if (
      !previous ||
      previous.name !== next.name ||
      previous.kind !== next.kind ||
      previous.media?.media_url !== next.media?.media_url
    ) {
      return false;
    }
  }
  return true;
}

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
