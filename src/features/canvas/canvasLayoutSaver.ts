import { api, type NodeLayout, type NodeLayoutUpdate, type Position } from "@/api/client";
import type { RefObject } from "react";
import type { StoreApi } from "zustand/vanilla";
import type { SerialQueue } from "@/lib/asyncQueue";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages } from "@/lib/i18n";
import {
  canvasStore,
  type ActiveLayoutOverlay,
  type CanvasStoreState,
  type DragSession,
} from "./canvasStore";

export interface CanvasLayoutSaver {
  commitMovedPositions: (positions: Position[]) => Promise<void>;
  commitResizedLayout: (layout: NodeLayoutUpdate) => Promise<void>;
  commitMovedGroup: (groupID: string, groupZIndex: number, positions: Position[]) => Promise<void>;
  commitAdoptedGroup: (groupID: string, positions: Position[]) => Promise<void>;
  retryFailedLayouts: () => Promise<void>;
  discardNode: (nodeID: string) => void;
  flushPendingLayouts: () => Promise<void>;
  syncOverlays: (nodeIDs?: readonly string[]) => void;
  getEffectiveLayout: (nodeID: string) => NodeLayoutUpdate | null;
}

type LayoutCommitItem =
  | { readonly kind: "move"; readonly positions: Position[] }
  | { readonly kind: "resize"; readonly layout: NodeLayoutUpdate }
  | {
      readonly kind: "move_group";
      readonly groupID: string;
      readonly groupZIndex: number;
      readonly positions: Position[];
      phase: "pending_write" | "pending_reload";
    }
  | {
      readonly kind: "adopt_group";
      readonly groupID: string;
      readonly positions: Position[];
      phase: "pending_write" | "pending_reload";
    };

function commitItemNodeIDs(item: LayoutCommitItem): string[] {
  return item.kind === "resize" ? [item.layout.id] : item.positions.map((position) => position.id);
}

async function executeTwoPhaseLayoutItem(
  head: Extract<LayoutCommitItem, { kind: "move_group" | "adopt_group" }>,
  projectID: string,
  onAdoptNodesToGroup: ((groupID: string, positions: Position[]) => Promise<void>) | undefined,
  onReloadCanvas: (() => Promise<boolean>) | undefined,
): Promise<boolean> {
  // 两阶段提交：写成功后先标记 pending_reload，若刷新失败则重试仅重跑 reload 而绝不重发写入
  if (head.phase === "pending_write") {
    if (head.kind === "move_group") {
      await api.projects.moveCanvasGroup(projectID, head.groupID, head.groupZIndex, head.positions);
    } else if (onAdoptNodesToGroup) {
      await onAdoptNodesToGroup(head.groupID, head.positions);
    } else {
      throw new Error("adoptNodesToGroup handler is not attached");
    }
    head.phase = "pending_reload";
  }
  return onReloadCanvas ? await onReloadCanvas() : true;
}

export function createCanvasLayoutSaver(options: {
  projectID: string;
  queue: SerialQueue;
  store?: StoreApi<CanvasStoreState>;
  dragSessions?: RefObject<Map<string, DragSession>>;
  getActiveGestureOverlay?: (nodeID: string) => ActiveLayoutOverlay | undefined;
  getActiveGroupZOverride?: (groupID: string) => number | undefined;
  onApplySavedLayouts: (layouts: readonly NodeLayout[]) => void;
  onReloadCanvas?: () => Promise<boolean>;
  onAdoptNodesToGroup?: (groupID: string, positions: Position[]) => Promise<void>;
  onError: (message: string) => void;
}): CanvasLayoutSaver {
  const {
    projectID,
    queue,
    store = canvasStore,
    dragSessions,
    getActiveGestureOverlay,
    getActiveGroupZOverride,
    onApplySavedLayouts,
    onReloadCanvas,
    onAdoptNodesToGroup,
    onError,
  } = options;
  // 按手势完成顺序严格 FIFO 排队，绝不合并覆盖同一节点的连续操作或让后续手势越过失败队首
  const items: LayoutCommitItem[] = [];
  let failedCause: unknown = null;

  const isActivelyDragged = (nodeID: string): boolean => {
    if (!dragSessions) return false;
    for (const session of dragSessions.current.values()) {
      if (session.promoted.has(nodeID)) return true;
    }
    return false;
  };

  const queuedOverlayForNode = (nodeID: string): ActiveLayoutOverlay | undefined => {
    let overlay: ActiveLayoutOverlay | undefined;
    for (const item of items) {
      if (item.kind === "move" || item.kind === "move_group" || item.kind === "adopt_group") {
        const match = item.positions.find((position) => position.id === nodeID);
        if (!match) continue;
        overlay = {
          ...overlay,
          x: match.x,
          y: match.y,
          zIndex: match.z_index,
          ...(item.kind === "adopt_group" ? { groupID: item.groupID } : {}),
        };
      } else if (item.layout.id === nodeID) {
        overlay = {
          ...overlay,
          x: item.layout.x,
          y: item.layout.y,
          width: item.layout.width,
          height: item.layout.height,
        };
      }
    }
    return overlay;
  };

  const queuedGroupZForGroup = (groupID: string): number | undefined => {
    let zIndex: number | undefined;
    for (const item of items) {
      if (item.kind === "move_group" && item.groupID === groupID) {
        zIndex = item.groupZIndex;
      }
    }
    return zIndex;
  };

  const syncGroupZOverrides = (groupIDs?: readonly string[]) => {
    const state = store.getState();
    const candidates = new Set<string>(groupIDs ?? []);
    if (!groupIDs) {
      for (const id of Object.keys(state.activeGroupZOverrides)) candidates.add(id);
      for (const item of items) {
        if (item.kind === "move_group") candidates.add(item.groupID);
      }
    }
    const clearIDs: string[] = [];
    for (const groupID of candidates) {
      const nextZ = getActiveGroupZOverride?.(groupID) ?? queuedGroupZForGroup(groupID);
      if (nextZ !== undefined) state.setActiveGroupZOverride(groupID, nextZ);
      else clearIDs.push(groupID);
    }
    if (clearIDs.length > 0) state.clearActiveGroupZOverrides(clearIDs);
  };

  const syncOverlays = (nodeIDs?: readonly string[], groupIDs?: readonly string[]) => {
    const state = store.getState();
    const candidates = new Set<string>(nodeIDs ?? []);
    if (!nodeIDs) {
      for (const id of Object.keys(state.activeLayoutOverlays)) candidates.add(id);
      for (const item of items) {
        for (const id of commitItemNodeIDs(item)) candidates.add(id);
      }
    }
    const updates: Record<string, ActiveLayoutOverlay> = {};
    const clearIDs: string[] = [];
    for (const nodeID of candidates) {
      const queued = queuedOverlayForNode(nodeID);
      const gesture = getActiveGestureOverlay?.(nodeID);
      if (gesture) {
        updates[nodeID] = { ...queued, ...gesture };
      } else if (queued) {
        updates[nodeID] = queued;
      } else if (!isActivelyDragged(nodeID)) {
        clearIDs.push(nodeID);
      }
    }
    if (clearIDs.length > 0) state.clearActiveLayoutOverlays(clearIDs);
    if (Object.keys(updates).length > 0) state.setActiveLayoutOverlays(updates, true);
    syncGroupZOverrides(groupIDs);
  };

  const commitItemToRecords = (item: LayoutCommitItem) => {
    const currentRecords = store.getState().records;
    if (item.kind === "move") {
      const byID = new Map(currentRecords.map((record) => [record.node.id, record]));
      const saved: NodeLayout[] = [];
      for (const position of item.positions) {
        const record = byID.get(position.id);
        if (!record) continue;
        saved.push({
          id: position.id,
          x: position.x,
          y: position.y,
          width: record.width,
          height: record.height,
          z_index: position.z_index,
        });
      }
      if (saved.length > 0) onApplySavedLayouts(saved);
      return;
    }
    if (item.kind === "resize") {
      const record = currentRecords.find((candidate) => candidate.node.id === item.layout.id);
      if (!record) return;
      onApplySavedLayouts([{ ...item.layout, z_index: record.z_index }]);
    }
  };

  const flushQueue = async (includeFailed: boolean): Promise<void> => {
    if (items.length === 0) return;
    if (!includeFailed && failedCause !== null) return;
    await queue.enqueue(async () => {
      if (includeFailed && failedCause !== null) {
        failedCause = null;
      }
      while (items.length > 0 && failedCause === null) {
        const head = items[0]!;
        const affectedIDs = commitItemNodeIDs(head);
        const affectedGroupIDs = head.kind === "move_group" ? [head.groupID] : undefined;
        try {
          if (head.kind === "move") {
            await api.projects.updateNodePositions(projectID, head.positions);
          } else if (head.kind === "resize") {
            await api.projects.updateNodeLayout(projectID, head.layout);
          } else {
            const accepted = await executeTwoPhaseLayoutItem(
              head,
              projectID,
              onAdoptNodesToGroup,
              onReloadCanvas,
            );
            if (!accepted) break;
          }
        } catch (cause) {
          failedCause = cause;
          onError(translateLibraryError(cause, activeMessages().canvasMediaOperationFailed()));
          throw cause;
        }
        if (items[0] === head) {
          items.shift();
        }
        commitItemToRecords(head);
        syncOverlays(affectedIDs, affectedGroupIDs);
        if (failedCause === null) {
          onError("");
        }
      }
    }, false);
  };

  return {
    commitMovedPositions: async (positions) => {
      if (!positions.length) return;
      const cloned = positions.map((position) => ({ ...position }));
      items.push({ kind: "move", positions: cloned });
      syncOverlays(cloned.map((position) => position.id));
      await flushQueue(false);
    },
    commitResizedLayout: async (layout) => {
      const cloned = { ...layout };
      items.push({ kind: "resize", layout: cloned });
      syncOverlays([cloned.id]);
      await flushQueue(false);
    },
    commitMovedGroup: async (groupID, groupZIndex, positions) => {
      const cloned = positions.map((position) => ({ ...position }));
      items.push({
        kind: "move_group",
        groupID,
        groupZIndex,
        positions: cloned,
        phase: "pending_write",
      });
      syncOverlays(
        cloned.map((position) => position.id),
        [groupID],
      );
      await flushQueue(false);
    },
    commitAdoptedGroup: async (groupID, positions) => {
      if (!positions.length) return;
      const cloned = positions.map((position) => ({ ...position }));
      items.push({
        kind: "adopt_group",
        groupID,
        positions: cloned,
        phase: "pending_write",
      });
      syncOverlays(cloned.map((position) => position.id));
      await flushQueue(false);
    },
    retryFailedLayouts: async () => {
      if (items.length === 0 || failedCause === null) return;
      await flushQueue(true);
    },
    discardNode: (nodeID) => {
      const previousHead = items[0];
      const discardedGroupIDs: string[] = [];
      const nextItems: LayoutCommitItem[] = [];
      for (const item of items) {
        if (item.kind === "move") {
          const remaining = item.positions.filter((position) => position.id !== nodeID);
          if (remaining.length > 0) {
            nextItems.push({ kind: "move", positions: remaining });
          }
        } else if (item.kind === "move_group") {
          const remaining = item.positions.filter((position) => position.id !== nodeID);
          if (remaining.length > 0) {
            nextItems.push({ ...item, positions: remaining });
          } else {
            discardedGroupIDs.push(item.groupID);
          }
        } else if (item.kind === "adopt_group") {
          const remaining = item.positions.filter((position) => position.id !== nodeID);
          if (remaining.length > 0) {
            nextItems.push({ ...item, positions: remaining });
          }
        } else if (item.layout.id !== nodeID) {
          nextItems.push(item);
        }
      }
      items.length = 0;
      items.push(...nextItems);
      if (failedCause !== null && (items.length === 0 || items[0] !== previousHead)) {
        failedCause = null;
        onError("");
      }
      syncOverlays([nodeID], discardedGroupIDs.length > 0 ? discardedGroupIDs : undefined);
    },
    flushPendingLayouts: () => flushQueue(true),
    syncOverlays: (nodeIDs) => syncOverlays(nodeIDs),
    getEffectiveLayout: (nodeID) => {
      const record = store.getState().records.find((candidate) => candidate.node.id === nodeID);
      if (!record) return null;
      const queued = queuedOverlayForNode(nodeID);
      return {
        id: nodeID,
        x: queued?.x ?? record.x,
        y: queued?.y ?? record.y,
        width: queued?.width ?? record.width,
        height: queued?.height ?? record.height,
      };
    },
  };
}
