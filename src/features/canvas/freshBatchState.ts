import type { StoreApi } from "zustand/vanilla";
import type { TaskStatus } from "@/api/client";
import { isActiveTaskStatus, isTerminalTaskStatus, type ProjectTaskView } from "@/lib/taskState";

export interface ExpandedVersionStoreState {
  readonly expandedNodeID: string | null;
  readonly freshBatchByNode?: ReadonlyMap<string, string>;
}

export const EMPTY_FRESH_BATCH_MAP: ReadonlyMap<string, string> = new Map();

export interface FreshBatchTrackerState {
  projectID: string;
  seeded: boolean;
  seenStatuses: Map<string, TaskStatus>;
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
  onlyIfTaskDiffersFrom?: string,
): void {
  const currentState = store.getState();
  const freshTaskID = currentState.freshBatchByNode?.get(nodeID);
  if (!freshTaskID) return;
  if (onlyIfTaskDiffersFrom !== undefined && freshTaskID === onlyIfTaskDiffersFrom) return;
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

  // 等待项目首次真实任务快照到达后再建立基线，避免加载态空数组提前置位后把历史终态任务误判为新出批次
  if (!tracker.seeded) {
    if (!tasksReady) return;
    for (const [taskID, task] of taskView.tasksByID) {
      tracker.seenStatuses.set(taskID, task.status);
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

  for (const [taskID, task] of taskView.tasksByID) {
    const prevStatus = tracker.seenStatuses.get(taskID);
    tracker.seenStatuses.set(taskID, task.status);
    if (prevStatus === task.status) continue;
    const isLatestForNode = taskView.latestTaskByNode.get(task.node_id)?.id === taskID;
    if (isActiveTaskStatus(task.status)) {
      if (isLatestForNode) {
        tracker.pendingAutoExpand.delete(task.node_id);
        if ((nextFresh ?? baseFresh).has(task.node_id)) editableFresh().delete(task.node_id);
      }
      continue;
    }
    if (prevStatus !== undefined && isTerminalTaskStatus(prevStatus)) continue;
    if (
      (task.status === "succeeded" || task.status === "partial_succeeded") &&
      task.requested_count > 1 &&
      task.succeeded_count >= 1
    ) {
      editableFresh().set(task.node_id, taskID);
      if (selectedNodeID === task.node_id) {
        tracker.pendingAutoExpand.set(task.node_id, taskID);
      } else {
        tracker.pendingAutoExpand.delete(task.node_id);
      }
    } else if (isLatestForNode) {
      tracker.pendingAutoExpand.delete(task.node_id);
      if ((nextFresh ?? baseFresh).has(task.node_id)) editableFresh().delete(task.node_id);
    }
  }

  const activeFresh = nextFresh ?? baseFresh;
  let nextExpanded = storeState.expandedNodeID;
  for (const [nodeID, pendingTaskID] of tracker.pendingAutoExpand) {
    if (selectedNodeID !== nodeID || activeFresh.get(nodeID) !== pendingTaskID) {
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
