import type { StoreApi } from "zustand/vanilla";
import {
  isActiveTaskStatus,
  isTerminalTaskStatus,
  type DisplayTaskStatus,
  type ProjectTaskView,
} from "@/lib/taskState";

export interface ExpandedVersionStoreState {
  readonly expandedNodeID: string | null;
  readonly freshBatchByNode?: ReadonlyMap<string, string>;
}

export const EMPTY_FRESH_BATCH_MAP: ReadonlyMap<string, string> = new Map();

export interface FreshBatchTrackerState {
  projectID: string;
  seeded: boolean;
  seenStatuses: Map<string, DisplayTaskStatus>;
  pendingAutoExpand: Map<string, string>;
  prevSelectedNodeID: string | null;
}

export function createFreshBatchTrackerState(projectID: string): FreshBatchTrackerState {
  return {
    projectID,
    seeded: false,
    seenStatuses: new Map(),
    pendingAutoExpand: new Map(),
    prevSelectedNodeID: null,
  };
}

export function clearFreshBatchEntry(
  store: StoreApi<ExpandedVersionStoreState>,
  tracker: FreshBatchTrackerState,
  nodeID: string,
  onlyIfUnitDiffersFrom?: string,
): void {
  const currentState = store.getState();
  const freshUnitKey = currentState.freshBatchByNode?.get(nodeID);
  if (!freshUnitKey) return;
  if (onlyIfUnitDiffersFrom !== undefined && freshUnitKey === onlyIfUnitDiffersFrom) return;
  tracker.pendingAutoExpand.delete(nodeID);
  const nextFresh = new Map(currentState.freshBatchByNode);
  nextFresh.delete(nodeID);
  store.setState({ freshBatchByNode: nextFresh });
}

export function reconcileFreshBatchState(options: {
  tracker: FreshBatchTrackerState;
  store: StoreApi<ExpandedVersionStoreState>;
  projectID: string;
  taskView: ProjectTaskView;
  tasksReady?: boolean;
  selectedNodeID: string | null;
  versionCountFor: (nodeID: string) => number;
}): void {
  const {
    tracker,
    store,
    projectID,
    taskView,
    tasksReady = true,
    selectedNodeID,
    versionCountFor,
  } = options;
  const storeState = store.getState();
  const baseFresh = storeState.freshBatchByNode ?? EMPTY_FRESH_BATCH_MAP;
  let nextFresh: Map<string, string> | null = null;
  const editableFresh = () => {
    if (!nextFresh) nextFresh = new Map(baseFresh);
    return nextFresh;
  };

  if (tracker.projectID !== projectID) {
    tracker.projectID = projectID;
    tracker.seeded = false;
    tracker.seenStatuses.clear();
    tracker.pendingAutoExpand.clear();
    tracker.prevSelectedNodeID = null;
    if (storeState.expandedNodeID !== null || baseFresh.size > 0) {
      store.setState({
        expandedNodeID: null,
        freshBatchByNode: EMPTY_FRESH_BATCH_MAP,
      });
    }
  }

  // 等待项目首次真实任务快照到达后再建立基线，避免加载态空快照提前置位后把历史终态批次误判为新出批次
  if (!tracker.seeded) {
    if (!tasksReady) return;
    for (const [unitKey, unit] of taskView.unitsByKey) {
      tracker.seenStatuses.set(unitKey, unit.status);
    }
    tracker.prevSelectedNodeID = selectedNodeID;
    tracker.seeded = true;
    return;
  }

  if (tracker.prevSelectedNodeID && tracker.prevSelectedNodeID !== selectedNodeID) {
    const deselectedID = tracker.prevSelectedNodeID;
    tracker.pendingAutoExpand.delete(deselectedID);
    if (baseFresh.has(deselectedID)) editableFresh().delete(deselectedID);
  }
  tracker.prevSelectedNodeID = selectedNodeID;

  for (const [unitKey, unit] of taskView.unitsByKey) {
    const prevStatus = tracker.seenStatuses.get(unitKey);
    tracker.seenStatuses.set(unitKey, unit.status);
    if (prevStatus === unit.status) continue;
    const isLatestForNode = taskView.latestUnitByNode.get(unit.node_id)?.key === unitKey;
    if (isActiveTaskStatus(unit.status)) {
      if (isLatestForNode) {
        tracker.pendingAutoExpand.delete(unit.node_id);
        if ((nextFresh ?? baseFresh).has(unit.node_id)) editableFresh().delete(unit.node_id);
      }
      continue;
    }
    if (prevStatus !== undefined && isTerminalTaskStatus(prevStatus)) continue;
    if (
      (unit.status === "succeeded" || unit.status === "partial_succeeded") &&
      unit.requested_count > 1 &&
      unit.succeeded_count >= 1 &&
      unit.batch_id
    ) {
      editableFresh().set(unit.node_id, unit.batch_id);
      if (selectedNodeID === unit.node_id) {
        tracker.pendingAutoExpand.set(unit.node_id, unit.batch_id);
      } else {
        tracker.pendingAutoExpand.delete(unit.node_id);
      }
    } else if (isLatestForNode) {
      tracker.pendingAutoExpand.delete(unit.node_id);
      if ((nextFresh ?? baseFresh).has(unit.node_id)) editableFresh().delete(unit.node_id);
    }
  }

  const activeFresh = nextFresh ?? baseFresh;
  let nextExpanded = storeState.expandedNodeID;
  for (const [nodeID, pendingUnitKey] of tracker.pendingAutoExpand) {
    if (selectedNodeID !== nodeID || activeFresh.get(nodeID) !== pendingUnitKey) {
      tracker.pendingAutoExpand.delete(nodeID);
      continue;
    }
    if (versionCountFor(nodeID) >= 2) {
      tracker.pendingAutoExpand.delete(nodeID);
      nextExpanded = nodeID;
    }
  }

  if (nextFresh || nextExpanded !== storeState.expandedNodeID) {
    store.setState({
      expandedNodeID: nextExpanded,
      freshBatchByNode: nextFresh ?? baseFresh,
    });
  }
}
