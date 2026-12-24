import type { NodeNameHighlightRange } from "@/components/shared/NodeNameControl";
import { orderAggregateSourceIDs, type AggregateSource } from "./aggregateSources";

type CanvasSearchKind = "node" | "group";

export interface CanvasSearchTarget {
  readonly kind: CanvasSearchKind;
  readonly id: string;
}

export type CanvasSearchMatch =
  | {
      readonly kind: "node";
      readonly id: string;
      readonly ranges: readonly NodeNameHighlightRange[];
    }
  | {
      readonly kind: "group";
      readonly id: string;
      readonly ranges: readonly NodeNameHighlightRange[];
    };

export type CanvasSearchCandidate =
  | (AggregateSource & { readonly kind: "node"; readonly name: string })
  | (AggregateSource & { readonly kind: "group"; readonly name: string });

export interface CanvasSearchSnapshot {
  readonly normalizedQuery: string;
  readonly matches: readonly CanvasSearchMatch[];
  readonly rangesByNodeID: ReadonlyMap<string, readonly NodeNameHighlightRange[]>;
  readonly rangesByGroupID: ReadonlyMap<string, readonly NodeNameHighlightRange[]>;
}

export type CanvasSearchNodeState = "current" | "match" | "none";

interface CanvasSearchSelection {
  readonly activeTarget: CanvasSearchTarget | null;
  readonly locatedTarget: CanvasSearchTarget | null;
}

export function sameSearchTarget(
  left: CanvasSearchTarget | null,
  right: CanvasSearchTarget | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.kind === right.kind && left.id === right.id;
}

function toSearchTarget(match: CanvasSearchMatch): CanvasSearchTarget {
  return { kind: match.kind, id: match.id };
}

function searchCandidateOrderKey(target: CanvasSearchTarget): string {
  // Type prefix guarantees groups sort strictly before nodes on identical centers without changing aggregate wire ordering.
  return target.kind === "group" ? `0:${target.id}` : `1:${target.id}`;
}

function collectRangesInLowerString(
  lowerName: string,
  normalizedQuery: string,
  starts: readonly number[] | null,
  ends: readonly number[] | null,
): NodeNameHighlightRange[] {
  const ranges: NodeNameHighlightRange[] = [];
  let cursor = 0;
  while (cursor <= lowerName.length - normalizedQuery.length) {
    const index = lowerName.indexOf(normalizedQuery, cursor);
    if (index === -1) break;
    const end = index + normalizedQuery.length;
    ranges.push({
      start: starts ? starts[index]! : index,
      end: ends ? ends[end - 1]! : end,
    });
    cursor = end;
  }
  return ranges;
}

export function findNameMatchRanges(
  name: string,
  normalizedQuery: string,
): readonly NodeNameHighlightRange[] {
  if (!name || !normalizedQuery) return [];
  const lowerName = name.toLowerCase();
  if (lowerName.length === name.length) {
    return collectRangesInLowerString(lowerName, normalizedQuery, null, null);
  }
  // 某些 Unicode 字符小写化后会改变 UTF-16 长度，逐码点记录原文起止偏移再映射命中区间
  const starts: number[] = [];
  const ends: number[] = [];
  let lowerNameByCodePoint = "";
  let originalOffset = 0;
  for (const codePoint of name) {
    const lowerCodePoint = codePoint.toLowerCase();
    for (let unit = 0; unit < lowerCodePoint.length; unit += 1) {
      starts.push(originalOffset);
      ends.push(originalOffset + codePoint.length);
    }
    lowerNameByCodePoint += lowerCodePoint;
    originalOffset += codePoint.length;
  }
  return collectRangesInLowerString(lowerNameByCodePoint, normalizedQuery, starts, ends);
}

export function computeCanvasSearchSnapshot(
  candidates: readonly CanvasSearchCandidate[],
  rawQuery: string,
): CanvasSearchSnapshot {
  const normalizedQuery = rawQuery.trim().toLowerCase();
  if (!normalizedQuery) {
    return {
      normalizedQuery: "",
      matches: [],
      rangesByNodeID: new Map(),
      rangesByGroupID: new Map(),
    };
  }
  const keyedSources: AggregateSource[] = [];
  const matchedByKey = new Map<string, CanvasSearchMatch>();
  const matchedKeys: string[] = [];
  for (const candidate of candidates) {
    const key = searchCandidateOrderKey(candidate);
    keyedSources.push({
      id: key,
      x: candidate.x,
      y: candidate.y,
      width: candidate.width,
      height: candidate.height,
    });
    const ranges = findNameMatchRanges(candidate.name, normalizedQuery);
    if (ranges.length === 0) continue;
    matchedByKey.set(key, { kind: candidate.kind, id: candidate.id, ranges });
    matchedKeys.push(key);
  }
  const matches: CanvasSearchMatch[] = [];
  const rangesByNodeID = new Map<string, readonly NodeNameHighlightRange[]>();
  const rangesByGroupID = new Map<string, readonly NodeNameHighlightRange[]>();
  for (const key of orderAggregateSourceIDs(keyedSources, matchedKeys)) {
    const match = matchedByKey.get(key);
    if (!match) continue;
    matches.push(match);
    if (match.kind === "group") {
      rangesByGroupID.set(match.id, match.ranges);
    } else {
      rangesByNodeID.set(match.id, match.ranges);
    }
  }
  return { normalizedQuery, matches, rangesByNodeID, rangesByGroupID };
}

export function reconcileCanvasSearchSelection(
  nextMatches: readonly CanvasSearchMatch[],
  prevMatches: readonly CanvasSearchMatch[],
  prevActiveTarget: CanvasSearchTarget | null,
  prevLocatedTarget: CanvasSearchTarget | null,
): CanvasSearchSelection {
  if (nextMatches.length === 0) {
    return { activeTarget: null, locatedTarget: null };
  }
  if (prevActiveTarget === null) {
    return { activeTarget: toSearchTarget(nextMatches[0]!), locatedTarget: null };
  }
  if (nextMatches.some((match) => sameSearchTarget(match, prevActiveTarget))) {
    return {
      activeTarget: prevActiveTarget,
      locatedTarget: sameSearchTarget(prevLocatedTarget, prevActiveTarget)
        ? prevActiveTarget
        : null,
    };
  }
  const previousIndex = prevMatches.findIndex((match) => sameSearchTarget(match, prevActiveTarget));
  const nextIndex = Math.min(Math.max(previousIndex, 0), nextMatches.length - 1);
  return { activeTarget: toSearchTarget(nextMatches[nextIndex]!), locatedTarget: null };
}

export function stepCanvasSearchMatch(
  matches: readonly CanvasSearchMatch[],
  activeTarget: CanvasSearchTarget | null,
  direction: "next" | "prev",
): CanvasSearchTarget | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return toSearchTarget(matches[0]!);
  const index =
    activeTarget === null
      ? -1
      : matches.findIndex((match) => sameSearchTarget(match, activeTarget));
  if (index < 0) {
    return toSearchTarget(direction === "next" ? matches[0]! : matches[matches.length - 1]!);
  }
  const delta = direction === "next" ? 1 : -1;
  return toSearchTarget(matches[(index + delta + matches.length) % matches.length]!);
}
