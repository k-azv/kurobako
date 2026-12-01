import type { Edge } from "@xyflow/react";

export type SelectionMenuEdge = Pick<Edge, "id" | "source" | "target">;

export interface SelectionMenuTargets {
  readonly nodeIDs: string[];
  readonly edges: SelectionMenuEdge[];
}

export function collectSelectionMenuTargets(
  selectedNodes: readonly { readonly id: string }[],
  edges: readonly Edge[],
): SelectionMenuTargets {
  const nodeIDs = selectedNodes.map((node) => node.id);
  const selectedNodeIDs = new Set(nodeIDs);
  return {
    nodeIDs,
    edges: edges
      .filter(
        (edge) =>
          edge.selected && !selectedNodeIDs.has(edge.source) && !selectedNodeIDs.has(edge.target),
      )
      .map(({ id, source, target }) => ({ id, source, target })),
  };
}

export function selectionMenuDeleteLabel(targets: SelectionMenuTargets): string {
  const counts = [];
  if (targets.nodeIDs.length) counts.push(`${targets.nodeIDs.length} 个节点`);
  if (targets.edges.length) counts.push(`${targets.edges.length} 条连线`);
  return `删除 ${counts.join("、")}`;
}
