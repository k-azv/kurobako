import type { Edge } from "@xyflow/react";
import type { StoreApi } from "zustand/vanilla";
import type {
  ConnectionVisibilityStoreState,
  RecentlyCreatedEdgeStage,
} from "./canvasConnectionVisibility";

export const RECENTLY_CREATED_EDGE_HOLD_MS = 1200;
export const RECENTLY_CREATED_EDGE_FADE_MS = 150;

export interface ConnectionFeedbackControllerOptions {
  readonly store: StoreApi<ConnectionVisibilityStoreState>;
  readonly getEdges: () => readonly Edge[];
  readonly isEdgeInteractive: (edge: Edge) => boolean;
  readonly getReducedMotion: () => boolean;
}

export interface ConnectionEdgeRef {
  readonly sourceID: string;
  readonly targetID: string;
}

export interface ConnectionFeedbackController {
  revealEdges: (edges: Iterable<ConnectionEdgeRef>) => void;
  revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
  pruneRecentlyCreatedEdges: (liveEdges: readonly Edge[]) => void;
  clearRecentlyCreatedEdges: () => void;
}

export function createCanvasConnectionFeedbackController(
  options: ConnectionFeedbackControllerOptions,
): ConnectionFeedbackController {
  const { store, getEdges, isEdgeInteractive, getReducedMotion } = options;
  const timers = new Map<string, number>();

  const clearTimer = (edgeID: string): void => {
    const timer = timers.get(edgeID);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timers.delete(edgeID);
  };

  const removeEntry = (edgeID: string, expectedStage?: RecentlyCreatedEdgeStage): void => {
    clearTimer(edgeID);
    const current = store.getState().recentlyCreatedEdges;
    const existing = current.get(edgeID);
    if (!existing || (expectedStage && existing.stage !== expectedStage)) return;
    const next = new Map(current);
    next.delete(edgeID);
    store.setState({ recentlyCreatedEdges: next });
  };

  const scheduleFading = (edgeID: string, expectedStage: RecentlyCreatedEdgeStage): void => {
    const current = store.getState().recentlyCreatedEdges;
    if (current.get(edgeID)?.stage !== expectedStage) return;
    const next = new Map(current);
    next.set(edgeID, { stage: "fading" });
    store.setState({ recentlyCreatedEdges: next });
    let fadeTimer = 0;
    fadeTimer = window.setTimeout(() => {
      if (timers.get(edgeID) !== fadeTimer) return;
      timers.delete(edgeID);
      removeEntry(edgeID, "fading");
    }, RECENTLY_CREATED_EDGE_FADE_MS);
    timers.set(edgeID, fadeTimer);
  };

  const scheduleHolding = (edgeID: string): void => {
    clearTimer(edgeID);
    let holdTimer = 0;
    holdTimer = window.setTimeout(() => {
      if (timers.get(edgeID) !== holdTimer) return;
      timers.delete(edgeID);
      const current = store.getState().recentlyCreatedEdges;
      if (current.get(edgeID)?.stage !== "holding") return;
      if (getReducedMotion()) {
        removeEntry(edgeID, "holding");
        return;
      }
      scheduleFading(edgeID, "holding");
    }, RECENTLY_CREATED_EDGE_HOLD_MS);
    timers.set(edgeID, holdTimer);
  };

  const revealEdges = (edges: Iterable<ConnectionEdgeRef>): void => {
    const edgesByID = new Map(getEdges().map((edge) => [edge.id, edge]));
    const candidates = new Set<string>();
    for (const { sourceID, targetID } of edges) {
      const edge = edgesByID.get(`${sourceID}->${targetID}`);
      if (!edge || isEdgeInteractive(edge)) continue;
      candidates.add(edge.id);
    }
    if (candidates.size === 0) return;
    const current = store.getState().recentlyCreatedEdges;
    let next: Map<string, { readonly stage: RecentlyCreatedEdgeStage }> | null = null;
    for (const edgeID of candidates) {
      const existing = (next ?? current).get(edgeID);
      if (!existing || existing.stage !== "holding") {
        next ??= new Map(current);
        next.set(edgeID, { stage: "holding" });
      }
      scheduleHolding(edgeID);
    }
    if (next) store.setState({ recentlyCreatedEdges: next });
  };

  const revealCreatedEdges = (sourceIDs: Iterable<string>, targetID: string): void => {
    revealEdges(Array.from(sourceIDs, (sourceID) => ({ sourceID, targetID })));
  };

  const pruneRecentlyCreatedEdges = (liveEdges: readonly Edge[]): void => {
    const current = store.getState().recentlyCreatedEdges;
    if (current.size === 0) return;
    const liveByID = new Map(liveEdges.map((edge) => [edge.id, edge]));
    let next: Map<string, { readonly stage: RecentlyCreatedEdgeStage }> | null = null;
    for (const edgeID of current.keys()) {
      const edge = liveByID.get(edgeID);
      if (edge && !isEdgeInteractive(edge)) continue;
      clearTimer(edgeID);
      next ??= new Map(current);
      next.delete(edgeID);
    }
    if (next) store.setState({ recentlyCreatedEdges: next });
  };

  const clearRecentlyCreatedEdges = (): void => {
    for (const timer of timers.values()) window.clearTimeout(timer);
    timers.clear();
    if (store.getState().recentlyCreatedEdges.size === 0) return;
    store.setState({ recentlyCreatedEdges: new Map() });
  };

  return {
    revealEdges,
    revealCreatedEdges,
    pruneRecentlyCreatedEdges,
    clearRecentlyCreatedEdges,
  };
}
