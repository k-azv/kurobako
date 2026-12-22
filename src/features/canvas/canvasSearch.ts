import type { NodeNameHighlightRange } from "@/components/shared/NodeNameControl";
import { orderAggregateSourceIDs, type AggregateSource } from "./aggregateSources";
import type { FlowInstance } from "./projectAssetPlacement";

export interface CanvasSearchMatch {
  readonly nodeID: string;
  readonly ranges: readonly NodeNameHighlightRange[];
}

export type CanvasSearchCandidate = AggregateSource & { readonly name: string };

export interface CanvasSearchSnapshot {
  readonly normalizedQuery: string;
  readonly matches: readonly CanvasSearchMatch[];
  readonly rangesByNodeID: ReadonlyMap<string, readonly NodeNameHighlightRange[]>;
}

export type CanvasSearchNodeState = "current" | "match" | "none";

interface CanvasSearchSelection {
  readonly activeNodeID: string | null;
  readonly locatedNodeID: string | null;
}

interface CanvasSearchControlledNode {
  readonly type?: string;
  readonly position?: { readonly x: number; readonly y: number };
  readonly width?: number;
  readonly height?: number;
  readonly measured?: { readonly width?: number; readonly height?: number };
  readonly parentId?: string;
}

interface CanvasSearchRecord {
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
  readonly node?: { readonly type?: string };
}

const DEFAULT_NODE_WIDTH = 224;
const DEFAULT_NODE_HEIGHT = 126;
const DEFAULT_AUDIO_HEIGHT = 64;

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
    return { normalizedQuery: "", matches: [], rangesByNodeID: new Map() };
  }
  const rangesByCandidateID = new Map<string, readonly NodeNameHighlightRange[]>();
  const matchedIDs: string[] = [];
  for (const candidate of candidates) {
    const ranges = findNameMatchRanges(candidate.name, normalizedQuery);
    if (ranges.length === 0) continue;
    rangesByCandidateID.set(candidate.id, ranges);
    matchedIDs.push(candidate.id);
  }
  const matches: CanvasSearchMatch[] = [];
  const rangesByNodeID = new Map<string, readonly NodeNameHighlightRange[]>();
  for (const nodeID of orderAggregateSourceIDs(candidates, matchedIDs)) {
    const ranges = rangesByCandidateID.get(nodeID);
    if (!ranges) continue;
    matches.push({ nodeID, ranges });
    rangesByNodeID.set(nodeID, ranges);
  }
  return { normalizedQuery, matches, rangesByNodeID };
}

export function reconcileCanvasSearchSelection(
  nextMatches: readonly CanvasSearchMatch[],
  prevMatches: readonly CanvasSearchMatch[],
  prevActiveNodeID: string | null,
  prevLocatedNodeID: string | null,
): CanvasSearchSelection {
  if (nextMatches.length === 0) {
    return { activeNodeID: null, locatedNodeID: null };
  }
  if (prevActiveNodeID === null) {
    return { activeNodeID: nextMatches[0]!.nodeID, locatedNodeID: null };
  }
  if (nextMatches.some((match) => match.nodeID === prevActiveNodeID)) {
    return {
      activeNodeID: prevActiveNodeID,
      locatedNodeID: prevLocatedNodeID === prevActiveNodeID ? prevActiveNodeID : null,
    };
  }
  const previousIndex = prevMatches.findIndex((match) => match.nodeID === prevActiveNodeID);
  const nextIndex = Math.min(Math.max(previousIndex, 0), nextMatches.length - 1);
  return { activeNodeID: nextMatches[nextIndex]!.nodeID, locatedNodeID: null };
}

export function stepCanvasSearchMatch(
  matches: readonly CanvasSearchMatch[],
  activeNodeID: string | null,
  direction: "next" | "prev",
): string | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!.nodeID;
  const index =
    activeNodeID === null ? -1 : matches.findIndex((match) => match.nodeID === activeNodeID);
  if (index < 0) {
    return direction === "next" ? matches[0]!.nodeID : matches[matches.length - 1]!.nodeID;
  }
  const delta = direction === "next" ? 1 : -1;
  return matches[(index + delta + matches.length) % matches.length]!.nodeID;
}

export function resolveCanvasNodeBounds(
  nodeID: string,
  flow: Pick<FlowInstance, "getInternalNode" | "getNode"> | null,
  fallbackNode: CanvasSearchControlledNode | undefined,
  fallbackRecord: CanvasSearchRecord | undefined,
): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | null {
  const internal = flow?.getInternalNode(nodeID);
  const flowNode = flow?.getNode(nodeID);
  if (!internal && !flowNode && !fallbackNode && !fallbackRecord) return null;
  const hasParent = Boolean(internal?.parentId ?? fallbackNode?.parentId ?? flowNode?.parentId);
  let position: { readonly x: number; readonly y: number } | undefined;
  // 顶层节点直读受控最新 position 防撤销后读到 React Flow 延迟同步的旧内部坐标，分组子节点走绝对坐标
  if (hasParent) {
    position =
      internal?.internals?.positionAbsolute ?? fallbackNode?.position ?? flowNode?.position;
  } else {
    position =
      fallbackNode?.position ?? flowNode?.position ?? internal?.internals?.positionAbsolute;
  }
  if (!position && fallbackRecord) position = { x: fallbackRecord.x, y: fallbackRecord.y };
  if (!position) return null;
  const width =
    internal?.measured?.width ??
    flowNode?.measured?.width ??
    fallbackNode?.measured?.width ??
    internal?.width ??
    flowNode?.width ??
    fallbackNode?.width ??
    fallbackRecord?.width ??
    DEFAULT_NODE_WIDTH;
  const type = fallbackNode?.type ?? flowNode?.type ?? internal?.type ?? fallbackRecord?.node?.type;
  const height =
    internal?.measured?.height ??
    flowNode?.measured?.height ??
    fallbackNode?.measured?.height ??
    internal?.height ??
    flowNode?.height ??
    fallbackNode?.height ??
    fallbackRecord?.height ??
    (type === "audio" ? DEFAULT_AUDIO_HEIGHT : DEFAULT_NODE_HEIGHT);
  return { x: position.x, y: position.y, width, height };
}
