export interface AggregateSource {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AggregateEdge {
  readonly source: string;
  readonly target: string;
}

// 行聚类只做一次相邻比较：先按中心 y 排序，再以行首 y 为锚点在容差内归行，
// 避免两两容差比较违反传递性导致输入顺序影响结果
export const AGGREGATE_ROW_TOLERANCE_PX = 24;

function compareIDs(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function centerX(source: AggregateSource): number {
  return source.x + source.width / 2;
}

function centerY(source: AggregateSource): number {
  return source.y + source.height / 2;
}

export function netAggregateSourceIDs(
  memberIDs: readonly string[],
  edges: readonly AggregateEdge[],
  targetID: string,
): string[] {
  return memberIDs.filter(
    (sourceID) => !edges.some((edge) => edge.source === sourceID && edge.target === targetID),
  );
}

export function orderAggregateSourceIDs(
  members: readonly AggregateSource[],
  sourceIDs: readonly string[],
): string[] {
  const byID = new Map(members.map((member) => [member.id, member]));
  const ordered: AggregateSource[] = [];
  for (const sourceID of sourceIDs) {
    const member = byID.get(sourceID);
    if (member) ordered.push(member);
  }
  ordered.sort(
    (left, right) =>
      centerY(left) - centerY(right) ||
      centerX(left) - centerX(right) ||
      compareIDs(left.id, right.id),
  );

  const rows: AggregateSource[][] = [];
  let anchorY = 0;
  for (const member of ordered) {
    const row = rows.at(-1);
    const memberCenterY = centerY(member);
    if (!row || memberCenterY - anchorY > AGGREGATE_ROW_TOLERANCE_PX) {
      rows.push([member]);
      anchorY = memberCenterY;
      continue;
    }
    row.push(member);
  }

  return rows.flatMap((row) =>
    row
      .sort(
        (left, right) =>
          centerX(left) - centerX(right) ||
          centerY(left) - centerY(right) ||
          compareIDs(left.id, right.id),
      )
      .map((member) => member.id),
  );
}
