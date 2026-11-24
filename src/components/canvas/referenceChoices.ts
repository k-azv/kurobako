import type { CanvasNode, MediaPreview } from "../../mygo";

export type ReferenceAssetChoice = {
  id: string;
  kind: string;
  name: string;
  media?: MediaPreview | null;
};

export function canvasNodeReferenceChoices(
  nodes: readonly CanvasNode[],
): ReferenceAssetChoice[] {
  const choices: ReferenceAssetChoice[] = [];
  for (const { node } of nodes) {
    if (node.type === "text" || !node.current_asset_id) continue;
    choices.push({
      id: node.current_asset_id,
      kind: node.type,
      name: node.media?.name ?? "",
      media: node.media,
    });
  }
  return choices;
}
