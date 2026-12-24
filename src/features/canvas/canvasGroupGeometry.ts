import type { CanvasGroup, CanvasNode } from "@/api/client";
import { orderAggregateSourceIDs } from "./aggregateSources";
import { resolveCanvasNodeBounds, type BoundsFlow, type NodeLayoutBounds } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export const GROUP_PADDING_X = 20;
export const GROUP_PADDING_TOP = 32;
export const GROUP_PADDING_BOTTOM = 20;
export const GROUP_ADOPT_MIN_GAP = 24;
export const GROUP_ADOPT_SLOT_GAP = 28;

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

export function selectionContainsCompleteGroup(
  selectedNodeIDs: readonly string[],
  records: readonly CanvasNode[],
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): boolean {
  if (selectedNodeIDs.length === 0) return false;
  const selectedSet = new Set(selectedNodeIDs);
  const totalByGroup = new Map<string, number>();
  const selectedByGroup = new Map<string, number>();
  for (const record of records) {
    const groupID = effectiveNodeGroupID(record, overlays);
    if (!groupID) continue;
    totalByGroup.set(groupID, (totalByGroup.get(groupID) ?? 0) + 1);
    if (selectedSet.has(record.node.id)) {
      selectedByGroup.set(groupID, (selectedByGroup.get(groupID) ?? 0) + 1);
    }
  }
  for (const [groupID, count] of selectedByGroup) {
    if (count === totalByGroup.get(groupID)) return true;
  }
  return false;
}

export function areAllFreeNodes(
  nodeIDs: readonly string[],
  records: readonly CanvasNode[],
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): boolean {
  if (nodeIDs.length === 0) return false;
  const recordByID = new Map(records.map((record) => [record.node.id, record]));
  for (const nodeID of nodeIDs) {
    const record = recordByID.get(nodeID);
    if (!record || effectiveNodeGroupID(record, overlays) !== "") return false;
  }
  return true;
}

export function hasGroupedNode(
  nodeIDs: readonly string[],
  records: readonly CanvasNode[],
  overlays: Readonly<Record<string, GroupLayoutOverlay>>,
): boolean {
  if (nodeIDs.length === 0) return false;
  const recordByID = new Map(records.map((record) => [record.node.id, record]));
  for (const nodeID of nodeIDs) {
    const record = recordByID.get(nodeID);
    if (record && effectiveNodeGroupID(record, overlays) !== "") return true;
  }
  return false;
}

export function findDropTargetGroup(
  draggedRects: readonly NodeLayoutBounds[],
  projections: readonly CanvasGroupProjection[],
): string | null {
  if (draggedRects.length === 0 || projections.length === 0) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of draggedRects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  if (!Number.isFinite(left)) return null;
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  // projections 按有效 zIndex 升序排列，倒序遍历保证重叠编组命中视觉最上层
  for (let index = projections.length - 1; index >= 0; index -= 1) {
    const { group, bounds } = projections[index]!;
    if (
      centerX >= bounds.x &&
      centerX <= bounds.x + bounds.width &&
      centerY >= bounds.y &&
      centerY <= bounds.y + bounds.height
    ) {
      return group.id;
    }
  }
  return null;
}

export interface AdoptedNodeInput extends NodeLayoutBounds {
  readonly id: string;
}

export interface AdoptedNodePlacement {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

function firstGapConflict(
  candidate: NodeLayoutBounds,
  occupied: readonly NodeLayoutBounds[],
  minGap: number,
): NodeLayoutBounds | null {
  const right = candidate.x + candidate.width;
  const bottom = candidate.y + candidate.height;
  for (const box of occupied) {
    const separated =
      right + minGap <= box.x ||
      box.x + box.width + minGap <= candidate.x ||
      bottom + minGap <= box.y ||
      box.y + box.height + minGap <= candidate.y;
    if (!separated) return box;
  }
  return null;
}

function hasMinGap(
  candidate: NodeLayoutBounds,
  occupied: readonly NodeLayoutBounds[],
  minGap: number,
): boolean {
  return firstGapConflict(candidate, occupied, minGap) === null;
}

function nearestBaseline(
  value: number,
  occupied: readonly NodeLayoutBounds[],
  axis: "x" | "y",
  threshold: number,
): number | null {
  let best: number | null = null;
  let bestDist = threshold + 1e-9;
  for (const box of occupied) {
    const anchor = axis === "x" ? box.x : box.y;
    const dist = Math.abs(anchor - value);
    if (dist <= bestDist) {
      bestDist = dist;
      best = anchor;
    }
  }
  return best;
}

function snapClearPlacement(
  item: AdoptedNodeInput,
  occupied: readonly NodeLayoutBounds[],
): { x: number; y: number } {
  const snappedX = nearestBaseline(item.x, occupied, "x", GROUP_ADOPT_MIN_GAP);
  const snappedY = nearestBaseline(item.y, occupied, "y", GROUP_ADOPT_MIN_GAP);
  const candidates: Array<{ x: number; y: number }> = [];
  if (snappedX !== null && snappedY !== null) {
    candidates.push({ x: snappedX, y: snappedY });
  }
  if (snappedX !== null) candidates.push({ x: snappedX, y: item.y });
  if (snappedY !== null) candidates.push({ x: item.x, y: snappedY });
  for (const candidate of candidates) {
    if (
      hasMinGap(
        { x: candidate.x, y: candidate.y, width: item.width, height: item.height },
        occupied,
        GROUP_ADOPT_MIN_GAP,
      )
    ) {
      return candidate;
    }
  }
  return { x: item.x, y: item.y };
}

function findConflictFreeGroupSlot(
  existingRects: readonly NodeLayoutBounds[],
  occupied: readonly NodeLayoutBounds[],
  item: AdoptedNodeInput,
): { x: number; y: number } {
  if (existingRects.length === 0) {
    let candidateX = item.x;
    for (let guard = 0; guard <= occupied.length; guard += 1) {
      const blocker = firstGapConflict(
        { x: candidateX, y: item.y, width: item.width, height: item.height },
        occupied,
        GROUP_ADOPT_MIN_GAP,
      );
      if (!blocker) return { x: candidateX, y: item.y };
      candidateX = blocker.x + blocker.width + GROUP_ADOPT_SLOT_GAP;
    }
    return { x: candidateX, y: item.y };
  }

  let baseLeft = Number.POSITIVE_INFINITY;
  let baseTop = Number.POSITIVE_INFINITY;
  let existingRight = Number.NEGATIVE_INFINITY;
  let existingBottom = Number.NEGATIVE_INFINITY;
  for (const rect of existingRects) {
    baseLeft = Math.min(baseLeft, rect.x);
    baseTop = Math.min(baseTop, rect.y);
    existingRight = Math.max(existingRight, rect.x + rect.width);
    existingBottom = Math.max(existingBottom, rect.y + rect.height);
  }

  // 1. 优先沿组内已有成员右侧接续对齐（间距 28px）
  const rightX = existingRight + GROUP_ADOPT_SLOT_GAP;
  if (
    hasMinGap(
      { x: rightX, y: baseTop, width: item.width, height: item.height },
      occupied,
      GROUP_ADOPT_MIN_GAP,
    )
  ) {
    return { x: rightX, y: baseTop };
  }

  // 2. 其次尝试下方行左对齐与扩展网格（每次跨越阻塞节点确保有限步终止）
  const rowLimitX = Math.max(rightX, baseLeft + item.width + GROUP_ADOPT_SLOT_GAP);
  let rowY = existingBottom + GROUP_ADOPT_SLOT_GAP;
  let maxRowBottom = rowY;
  for (let rowGuard = 0; rowGuard <= occupied.length + 1; rowGuard += 1) {
    let colX = baseLeft;
    let nextRowY = Number.POSITIVE_INFINITY;
    for (let colGuard = 0; colGuard <= occupied.length + 1; colGuard += 1) {
      const blocker = firstGapConflict(
        { x: colX, y: rowY, width: item.width, height: item.height },
        occupied,
        GROUP_ADOPT_MIN_GAP,
      );
      if (!blocker) return { x: colX, y: rowY };
      nextRowY = Math.min(nextRowY, blocker.y + blocker.height + GROUP_ADOPT_SLOT_GAP);
      maxRowBottom = Math.max(maxRowBottom, blocker.y + blocker.height + GROUP_ADOPT_SLOT_GAP);
      colX = blocker.x + blocker.width + GROUP_ADOPT_SLOT_GAP;
      if (colX > rowLimitX) break;
    }
    rowY = Number.isFinite(nextRowY) && nextRowY > rowY ? nextRowY : maxRowBottom;
  }
  return { x: baseLeft, y: rowY };
}

export function computeAdoptedNodePlacements(
  existingRects: readonly NodeLayoutBounds[],
  incoming: readonly AdoptedNodeInput[],
): AdoptedNodePlacement[] {
  if (incoming.length === 0) return [];
  const byID = new Map(incoming.map((item) => [item.id, item]));
  const orderedIDs = orderAggregateSourceIDs(
    incoming,
    incoming.map((item) => item.id),
  );
  const occupied: NodeLayoutBounds[] = existingRects.map((rect) => ({ ...rect }));
  const placements: AdoptedNodePlacement[] = [];
  for (const id of orderedIDs) {
    const item = byID.get(id)!;
    const chosen = hasMinGap(item, occupied, GROUP_ADOPT_MIN_GAP)
      ? snapClearPlacement(item, occupied)
      : findConflictFreeGroupSlot(existingRects, occupied, item);
    occupied.push({ x: chosen.x, y: chosen.y, width: item.width, height: item.height });
    placements.push({ id: item.id, x: chosen.x, y: chosen.y });
  }
  return placements;
}
