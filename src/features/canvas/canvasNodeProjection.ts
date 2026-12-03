import type { MediaPreview } from "@/mygo";
import type { NodeKind } from "@/components/nodeKinds";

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

/** Projects the mounted canvas into the identity data consumed by workspace overlays */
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
