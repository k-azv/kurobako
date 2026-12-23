import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { createStore } from "zustand/vanilla";
import type { CanvasNode } from "@/api/client";
import { activeFocusElement, focusConnectedElement } from "@/lib/focus";
import {
  computeCanvasSearchSnapshot,
  reconcileCanvasSearchSelection,
  stepCanvasSearchMatch,
  type CanvasSearchCandidate,
  type CanvasSearchMatch,
} from "./canvasSearch";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import { canvasStore } from "./canvasStore";
import {
  createIdleCanvasSearchState,
  type CanvasSearchContextValue,
  type CanvasSearchStoreState,
} from "./contexts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";
import type { CanvasNodeFocusControls } from "./useCanvasNodeFocus";

export interface UseCanvasSearchOptions extends Pick<
  CanvasNodeFocusControls,
  "centerAndSelectNode" | "handoffFocusToNodeCard"
> {
  projectID: string;
  canvas: RefObject<HTMLDivElement | null>;
  flow: RefObject<FlowInstance | null>;
  nodes: readonly CanvasFlowNode[];
}

export interface CanvasSearchController {
  readonly context: CanvasSearchContextValue;
  readonly openSearch: () => void;
  readonly closeSearch: () => void;
  readonly searchComposingRef: RefObject<boolean>;
}

function buildSearchCandidates(
  nodes: readonly CanvasFlowNode[],
  flow: FlowInstance | null,
  records: readonly CanvasNode[],
): CanvasSearchCandidate[] {
  const recordsByID = new Map(records.map((record) => [record.node.id, record]));
  const candidates: CanvasSearchCandidate[] = [];
  for (const node of nodes) {
    const bounds = resolveCanvasNodeBounds(node.id, flow, node, recordsByID.get(node.id));
    if (!bounds) continue;
    candidates.push({
      id: node.id,
      name: node.data.name,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
  }
  return candidates;
}

function sameCandidates(
  previous: readonly CanvasSearchCandidate[] | null,
  next: readonly CanvasSearchCandidate[],
): boolean {
  if (!previous || previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    const left = previous[index]!;
    const right = next[index]!;
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.x !== right.x ||
      left.y !== right.y ||
      left.width !== right.width ||
      left.height !== right.height
    ) {
      return false;
    }
  }
  return true;
}

function sameMatches(
  previous: readonly CanvasSearchMatch[],
  next: readonly CanvasSearchMatch[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    const left = previous[index]!;
    const right = next[index]!;
    if (left.nodeID !== right.nodeID || left.ranges.length !== right.ranges.length) {
      return false;
    }
    for (let rangeIndex = 0; rangeIndex < right.ranges.length; rangeIndex += 1) {
      const leftRange = left.ranges[rangeIndex]!;
      const rightRange = right.ranges[rangeIndex]!;
      if (leftRange.start !== rightRange.start || leftRange.end !== rightRange.end) {
        return false;
      }
    }
  }
  return true;
}

// 候选节点的 ID、名称、位置与尺寸签名未变时跳过被动重算，避免选区拖拽或任务状态刷新触发搜索快照重建
export function useCanvasSearch(options: UseCanvasSearchOptions): CanvasSearchController {
  const { projectID, canvas, flow, nodes, centerAndSelectNode, handoffFocusToNodeCard } = options;
  const store = useMemo(
    () => createStore<CanvasSearchStoreState>(() => createIdleCanvasSearchState()),
    [],
  );
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const searchComposingRef = useRef(false);
  const lastCandidatesRef = useRef<readonly CanvasSearchCandidate[] | null>(null);
  const centerAndSelectRef = useRef(centerAndSelectNode);
  const handoffFocusRef = useRef(handoffFocusToNodeCard);
  centerAndSelectRef.current = centerAndSelectNode;
  handoffFocusRef.current = handoffFocusToNodeCard;

  const resetSession = useCallback(() => {
    returnFocusRef.current = null;
    searchComposingRef.current = false;
    lastCandidatesRef.current = null;
    store.setState(createIdleCanvasSearchState());
  }, [store]);

  const previousProjectIDRef = useRef(projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === projectID) return;
    previousProjectIDRef.current = projectID;
    resetSession();
  }, [projectID, resetSession]);

  useEffect(() => resetSession, [resetSession]);

  const openSearch = useCallback(() => {
    const current = store.getState();
    if (!current.open) {
      returnFocusRef.current = activeFocusElement();
      searchComposingRef.current = false;
      lastCandidatesRef.current = null;
      store.setState({
        ...createIdleCanvasSearchState(),
        open: true,
        focusRequestSeq: current.focusRequestSeq + 1,
      });
      return;
    }
    store.setState({ focusRequestSeq: current.focusRequestSeq + 1 });
  }, [store]);

  const setComposing = useCallback((composing: boolean) => {
    searchComposingRef.current = composing;
  }, []);

  const isComposing = useCallback(() => searchComposingRef.current, []);

  const setQuery = useCallback(
    (rawQuery: string, options?: { composing?: boolean }) => {
      const current = store.getState();
      if (!current.open) return;
      if (options?.composing) {
        if (current.query !== rawQuery) store.setState({ query: rawQuery });
        return;
      }
      const normalizedQuery = rawQuery.trim().toLowerCase();
      if (normalizedQuery === current.normalizedQuery) {
        if (current.query !== rawQuery) store.setState({ query: rawQuery });
        return;
      }
      const storeState = canvasStore.getState();
      const candidates = buildSearchCandidates(storeState.nodes, flow.current, storeState.records);
      lastCandidatesRef.current = candidates;
      const snapshot = computeCanvasSearchSnapshot(candidates, rawQuery);
      if (!snapshot.normalizedQuery || snapshot.matches.length === 0) {
        store.setState({
          query: rawQuery,
          normalizedQuery: snapshot.normalizedQuery,
          matches: snapshot.matches,
          rangesByNodeID: snapshot.rangesByNodeID,
          activeNodeID: null,
          locatedNodeID: null,
        });
        return;
      }
      const targetNodeID = snapshot.matches[0]!.nodeID;
      store.setState({
        query: rawQuery,
        normalizedQuery: snapshot.normalizedQuery,
        matches: snapshot.matches,
        rangesByNodeID: snapshot.rangesByNodeID,
        activeNodeID: targetNodeID,
        locatedNodeID: targetNodeID,
      });
      centerAndSelectRef.current(targetNodeID, { openConfig: false, interpolate: "linear" });
    },
    [flow, store],
  );

  const stepMatch = useCallback(
    (direction: "next" | "prev") => {
      const current = store.getState();
      if (!current.open) return;
      const targetNodeID = stepCanvasSearchMatch(current.matches, current.activeNodeID, direction);
      if (!targetNodeID) return;
      store.setState({ activeNodeID: targetNodeID, locatedNodeID: targetNodeID });
      centerAndSelectRef.current(targetNodeID, { openConfig: false, interpolate: "linear" });
    },
    [store],
  );

  const closeSearch = useCallback(() => {
    const current = store.getState();
    if (!current.open) return;
    const returnFocus = returnFocusRef.current;
    returnFocusRef.current = null;
    searchComposingRef.current = false;
    lastCandidatesRef.current = null;
    store.setState(createIdleCanvasSearchState());
    if (
      current.locatedNodeID !== null &&
      current.locatedNodeID === current.activeNodeID &&
      canvasStore.getState().nodes.some((node) => node.id === current.locatedNodeID)
    ) {
      handoffFocusRef.current(current.locatedNodeID);
      return;
    }
    requestAnimationFrame(() => {
      if (!focusConnectedElement(returnFocus)) focusConnectedElement(canvas.current);
    });
  }, [canvas, store]);

  useEffect(() => {
    const state = store.getState();
    if (!state.open || state.normalizedQuery === "") return;
    const storeState = canvasStore.getState();
    const candidates = buildSearchCandidates(nodes, flow.current, storeState.records);
    if (sameCandidates(lastCandidatesRef.current, candidates)) return;
    lastCandidatesRef.current = candidates;
    const snapshot = computeCanvasSearchSnapshot(candidates, state.normalizedQuery);
    if (sameMatches(state.matches, snapshot.matches)) return;
    const selection = reconcileCanvasSearchSelection(
      snapshot.matches,
      state.matches,
      state.activeNodeID,
      state.locatedNodeID,
    );
    store.setState({
      normalizedQuery: snapshot.normalizedQuery,
      matches: snapshot.matches,
      rangesByNodeID: snapshot.rangesByNodeID,
      activeNodeID: selection.activeNodeID,
      locatedNodeID: selection.locatedNodeID,
    });
  }, [flow, nodes, store]);

  const context = useMemo<CanvasSearchContextValue>(
    () => ({ store, openSearch, closeSearch, setQuery, stepMatch, setComposing, isComposing }),
    [closeSearch, isComposing, openSearch, setComposing, setQuery, stepMatch, store],
  );

  return { context, openSearch, closeSearch, searchComposingRef };
}
