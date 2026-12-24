import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { createStore } from "zustand/vanilla";
import { activeFocusElement, focusConnectedElement } from "@/lib/focus";
import { memberIDsForGroup, projectCanvasGroups } from "./canvasGroupGeometry";
import {
  computeCanvasSearchSnapshot,
  reconcileCanvasSearchSelection,
  sameSearchTarget,
  stepCanvasSearchMatch,
  type CanvasSearchCandidate,
  type CanvasSearchMatch,
  type CanvasSearchTarget,
} from "./canvasSearch";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import { canvasStore, type CanvasStoreState } from "./canvasStore";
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
  "centerAndSelectNode" | "centerAndSelectGroup" | "handoffFocusToNodeCard" | "handoffFocusToGroup"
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
  storeState: Pick<
    CanvasStoreState,
    "nodes" | "records" | "groups" | "activeLayoutOverlays" | "activeGroupZOverrides"
  >,
  flow: FlowInstance | null,
): CanvasSearchCandidate[] {
  const { nodes, records, groups, activeLayoutOverlays, activeGroupZOverrides } = storeState;
  const recordsByID = new Map(records.map((record) => [record.node.id, record]));
  const candidates: CanvasSearchCandidate[] = [];
  for (const node of nodes) {
    const bounds = resolveCanvasNodeBounds(node.id, flow, node, recordsByID.get(node.id));
    if (!bounds) continue;
    candidates.push({
      kind: "node",
      id: node.id,
      name: node.data.name,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
  }
  const groupProjections = projectCanvasGroups({
    groups,
    records,
    nodes,
    overlays: activeLayoutOverlays,
    groupZOverrides: activeGroupZOverrides,
    flow,
  });
  for (const projection of groupProjections) {
    candidates.push({
      kind: "group",
      id: projection.group.id,
      name: projection.group.name,
      x: projection.bounds.x,
      y: projection.bounds.y,
      width: projection.bounds.width,
      height: projection.bounds.height,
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
      left.kind !== right.kind ||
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
    if (
      left.kind !== right.kind ||
      left.id !== right.id ||
      left.ranges.length !== right.ranges.length
    ) {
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

// 候选节点与编组的类型、ID、名称、位置与尺寸签名未变时跳过被动重算，避免选区拖拽或任务状态刷新触发搜索快照重建
export function useCanvasSearch(options: UseCanvasSearchOptions): CanvasSearchController {
  const {
    projectID,
    canvas,
    flow,
    nodes,
    centerAndSelectNode,
    centerAndSelectGroup,
    handoffFocusToNodeCard,
    handoffFocusToGroup,
  } = options;
  const store = useMemo(
    () => createStore<CanvasSearchStoreState>(() => createIdleCanvasSearchState()),
    [],
  );
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const searchComposingRef = useRef(false);
  const lastCandidatesRef = useRef<readonly CanvasSearchCandidate[] | null>(null);
  const centerAndSelectNodeRef = useRef(centerAndSelectNode);
  const centerAndSelectGroupRef = useRef(centerAndSelectGroup);
  const handoffFocusNodeRef = useRef(handoffFocusToNodeCard);
  const handoffFocusGroupRef = useRef(handoffFocusToGroup);
  centerAndSelectNodeRef.current = centerAndSelectNode;
  centerAndSelectGroupRef.current = centerAndSelectGroup;
  handoffFocusNodeRef.current = handoffFocusToNodeCard;
  handoffFocusGroupRef.current = handoffFocusToGroup;

  const locateTarget = useCallback((target: CanvasSearchTarget) => {
    if (target.kind === "group") {
      centerAndSelectGroupRef.current(target.id, { interpolate: "linear" });
      return;
    }
    centerAndSelectNodeRef.current(target.id, { openConfig: false, interpolate: "linear" });
  }, []);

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
      const candidates = buildSearchCandidates(canvasStore.getState(), flow.current);
      lastCandidatesRef.current = candidates;
      const snapshot = computeCanvasSearchSnapshot(candidates, rawQuery);
      if (!snapshot.normalizedQuery || snapshot.matches.length === 0) {
        store.setState({
          query: rawQuery,
          normalizedQuery: snapshot.normalizedQuery,
          matches: snapshot.matches,
          rangesByNodeID: snapshot.rangesByNodeID,
          rangesByGroupID: snapshot.rangesByGroupID,
          activeTarget: null,
          locatedTarget: null,
        });
        return;
      }
      const firstMatch = snapshot.matches[0]!;
      const target: CanvasSearchTarget = { kind: firstMatch.kind, id: firstMatch.id };
      store.setState({
        query: rawQuery,
        normalizedQuery: snapshot.normalizedQuery,
        matches: snapshot.matches,
        rangesByNodeID: snapshot.rangesByNodeID,
        rangesByGroupID: snapshot.rangesByGroupID,
        activeTarget: target,
        locatedTarget: target,
      });
      locateTarget(target);
    },
    [flow, locateTarget, store],
  );

  const stepMatch = useCallback(
    (direction: "next" | "prev") => {
      const current = store.getState();
      if (!current.open) return;
      const target = stepCanvasSearchMatch(current.matches, current.activeTarget, direction);
      if (!target) return;
      store.setState({ activeTarget: target, locatedTarget: target });
      locateTarget(target);
    },
    [locateTarget, store],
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
      current.locatedTarget !== null &&
      sameSearchTarget(current.locatedTarget, current.activeTarget)
    ) {
      const storeState = canvasStore.getState();
      if (
        current.locatedTarget.kind === "group" &&
        storeState.groups.some((group) => group.id === current.locatedTarget!.id) &&
        memberIDsForGroup(
          current.locatedTarget.id,
          storeState.records,
          storeState.activeLayoutOverlays,
        ).length > 0
      ) {
        handoffFocusGroupRef.current(current.locatedTarget.id);
        return;
      }
      if (
        current.locatedTarget.kind === "node" &&
        storeState.nodes.some((node) => node.id === current.locatedTarget!.id)
      ) {
        handoffFocusNodeRef.current(current.locatedTarget.id);
        return;
      }
    }
    requestAnimationFrame(() => {
      if (!focusConnectedElement(returnFocus)) focusConnectedElement(canvas.current);
    });
  }, [canvas, store]);

  const syncPassiveMatches = useCallback(() => {
    const state = store.getState();
    if (!state.open || state.normalizedQuery === "") return;
    const candidates = buildSearchCandidates(canvasStore.getState(), flow.current);
    if (sameCandidates(lastCandidatesRef.current, candidates)) return;
    lastCandidatesRef.current = candidates;
    const snapshot = computeCanvasSearchSnapshot(candidates, state.normalizedQuery);
    if (sameMatches(state.matches, snapshot.matches)) return;
    const selection = reconcileCanvasSearchSelection(
      snapshot.matches,
      state.matches,
      state.activeTarget,
      state.locatedTarget,
    );
    store.setState({
      normalizedQuery: snapshot.normalizedQuery,
      matches: snapshot.matches,
      rangesByNodeID: snapshot.rangesByNodeID,
      rangesByGroupID: snapshot.rangesByGroupID,
      activeTarget: selection.activeTarget,
      locatedTarget: selection.locatedTarget,
    });
  }, [flow, store]);

  useEffect(() => canvasStore.subscribe(syncPassiveMatches), [syncPassiveMatches]);

  useEffect(() => {
    syncPassiveMatches();
  }, [nodes, syncPassiveMatches]);

  const context = useMemo<CanvasSearchContextValue>(
    () => ({ store, openSearch, closeSearch, setQuery, stepMatch, setComposing, isComposing }),
    [closeSearch, isComposing, openSearch, setComposing, setQuery, stepMatch, store],
  );

  return { context, openSearch, closeSearch, searchComposingRef };
}
