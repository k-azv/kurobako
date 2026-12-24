import type { CanvasGroup, CanvasNode } from "@/api/client";
import { resolveCanvasNodeBounds, type BoundsFlow, type NodeLayoutBounds } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export const GROUP_PADDING_X = 20;
export const GROUP_PADDING_TOP = 32;
export const GROUP_PADDING_BOTTOM = 20;

export interface GroupLayoutOverlay {
  readonly groupID?: string;
}

interface CanvasGroupBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasGroupProjection {
  readonly group: CanvasGroup;
  readonly memberIDs: readonly string[];
  readonly memberNodes: readonly CanvasFlowNode[];
  readonly bounds: CanvasGroupBounds;
  readonly zIndex: number;
}

export function effectiveNodeGroupID(
  record: Pick<CanvasNode, "node" | "group_id">,
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): string {
  const overlayGroup = overlays[record.node.id]?.groupID;
  if (overlayGroup !== undefined) return overlayGroup;
  return record.group_id ?? "";
}

function computeGroupBoundsFromRects(rects: readonly NodeLayoutBounds[]): CanvasGroupBounds | null {
  if (rects.length === 0) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  if (!Number.isFinite(left)) return null;
  return {
    x: left - GROUP_PADDING_X,
    y: top - GROUP_PADDING_TOP,
    width: right - left + GROUP_PADDING_X * 2,
    height: bottom - top + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM,
  };
}

export interface ProjectCanvasGroupsOptions {
  readonly groups: readonly CanvasGroup[];
  readonly records: readonly CanvasNode[];
  readonly nodes: readonly CanvasFlowNode[];
  readonly overlays: Readonly<Record<string, GroupLayoutOverlay>>;
  readonly groupZOverrides: Readonly<Record<string, number>>;
  readonly flow?: BoundsFlow | null;
}

export function projectCanvasGroups({
  groups,
  records,
  nodes,
  overlays,
  groupZOverrides,
  flow = null,
}: ProjectCanvasGroupsOptions): CanvasGroupProjection[] {
  if (groups.length === 0) return [];
  const flowNodeByID = new Map(nodes.map((node) => [node.id, node]));
  const membersByGroup = new Map<
    string,
    { ids: string[]; nodes: CanvasFlowNode[]; rects: NodeLayoutBounds[] }
  >();
  for (const record of records) {
    const groupID = effectiveNodeGroupID(record, overlays);
    if (!groupID) continue;
    let bucket = membersByGroup.get(groupID);
    if (!bucket) {
      bucket = { ids: [], nodes: [], rects: [] };
      membersByGroup.set(groupID, bucket);
    }
    bucket.ids.push(record.node.id);
    const flowNode = flowNodeByID.get(record.node.id);
    if (flowNode) bucket.nodes.push(flowNode);
    const rect = resolveCanvasNodeBounds(record.node.id, flow, flowNode, record);
    if (rect) bucket.rects.push(rect);
  }

  const projections: Array<{ projection: CanvasGroupProjection; index: number }> = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const bucket = membersByGroup.get(group.id);
    if (!bucket || bucket.ids.length === 0) continue;
    const bounds = computeGroupBoundsFromRects(bucket.rects);
    if (!bounds) continue;
    projections.push({
      index,
      projection: {
        group,
        memberIDs: bucket.ids,
        memberNodes: bucket.nodes,
        bounds,
        zIndex: groupZOverrides[group.id] ?? group.z_index,
      },
    });
  }
  projections.sort(
    (left, right) => left.projection.zIndex - right.projection.zIndex || left.index - right.index,
  );
  return projections.map((entry) => entry.projection);
}

export function nextGroupZIndex(
  groups: readonly CanvasGroup[],
  groupZOverrides: Readonly<Record<string, number>>,
): number {
  let maxZ = 0;
  for (const group of groups) {
    if (group.z_index > maxZ) maxZ = group.z_index;
  }
  for (const zIndex of Object.values(groupZOverrides)) {
    if (zIndex > maxZ) maxZ = zIndex;
  }
  return maxZ + 1;
}

export function memberIDsForGroup(
  groupID: string,
  records: readonly CanvasNode[],
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): string[] {
  if (!groupID) return [];
  const members: string[] = [];
  for (const record of records) {
    if (effectiveNodeGroupID(record, overlays) === groupID) {
      members.push(record.node.id);
    }
  }
  return members;
}

export function selectionMatchesFullGroup(
  selectedNodeIDs: readonly string[],
  records: readonly CanvasNode[],
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): string | null {
  if (selectedNodeIDs.length === 0) return null;
  const groupByNode = new Map<string, string>();
  for (const record of records) {
    groupByNode.set(record.node.id, effectiveNodeGroupID(record, overlays));
  }
  const candidate = groupByNode.get(selectedNodeIDs[0]!) ?? "";
  if (!candidate) return null;
  const selectedSet = new Set(selectedNodeIDs);
  for (const nodeID of selectedSet) {
    if ((groupByNode.get(nodeID) ?? "") !== candidate) return null;
  }
  let totalMembers = 0;
  for (const groupID of groupByNode.values()) {
    if (groupID === candidate) totalMembers += 1;
  }
  return totalMembers === selectedSet.size ? candidate : null;
}
