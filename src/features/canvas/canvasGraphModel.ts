import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo } from "react";
import { api, type Position, type UndoResult } from "@/api/client";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { type ViewerMedia } from "@/features/media/MediaViewer";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasSyncCoordinator, type ActiveDragNodeState } from "./canvasSyncCoordinator";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type TextEditorSourceRect } from "./TextEditor";
import { type ProjectTaskView } from "@/lib/taskState";
import { type DragSession } from "./canvasViewState";
import { errorMessage, taskLockedContentMessage } from "./canvasActionErrors";
import { canvasStore, type ActiveDragPosition } from "./canvasStore";

const TEXT_SAVE_DEBOUNCE_MS = 400;

export interface CanvasTextSaver {
  getTextBody: (nodeID: string) => string | undefined;
  setTextBodySnapshot: (nodeID: string, body: string) => void;
  stageText: (nodeID: string, body: string) => void;
  flushText: (nodeID: string) => void;
  flushTextAndWait: (nodeID: string) => Promise<void>;
  invalidateCleanTextBody: (nodeID: string) => void;
  discardTextState: (nodeID: string) => void;
  flushAllText: () => Promise<void>;
  clearTimers: () => void;
}

interface CanvasPositionSaver {
  commitMovedPositions: (positions: Position[]) => Promise<void>;
  retryFailedPositions: () => Promise<void>;
  discardPosition: (nodeID: string) => void;
  getPendingPosition: (nodeID: string) => Position | undefined;
  flushPendingPositions: () => Promise<void>;
}

function createTextSaver(options: {
  queue: CanvasSerialQueue;
  isTaskLocked: (nodeID: string) => boolean;
  onError: (message: string) => void;
  clearErrorIfCurrent: (message: string) => void;
  onRevisionChange: (nodeID: string) => void;
}): CanvasTextSaver {
  const { queue, isTaskLocked, onError, clearErrorIfCurrent, onRevisionChange } = options;
  const bodies = new Map<string, string>();
  const savedBodies = new Map<string, string>();
  const timers = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  let lastErrorMessage = "";

  const clearTimer = (nodeID: string) => {
    const timer = timers.get(nodeID);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.delete(nodeID);
    }
  };

  const flushOne = (nodeID: string): Promise<void> => {
    clearTimer(nodeID);
    const body = bodies.get(nodeID);
    if (body === undefined || body === savedBodies.get(nodeID)) {
      return inFlight.get(nodeID) ?? Promise.resolve();
    }
    if (isTaskLocked(nodeID)) {
      return Promise.resolve();
    }
    const targetBody = body;
    const task = queue
      .enqueue(async () => {
        if (!bodies.has(nodeID) || bodies.get(nodeID) !== targetBody) {
          return;
        }
        const saved = await api.nodes.updateTextNodeBody(nodeID, targetBody);
        savedBodies.set(nodeID, targetBody);
        canvasStore.getState().updateNodeRecord(saved);
        if (lastErrorMessage) {
          clearErrorIfCurrent(lastErrorMessage);
          lastErrorMessage = "";
        }
        onRevisionChange(nodeID);
      }, false)
      .catch((cause) => {
        lastErrorMessage = errorMessage(cause);
        onError(lastErrorMessage);
        throw cause;
      });
    const tracked = task.finally(() => {
      if (inFlight.get(nodeID) === tracked) {
        inFlight.delete(nodeID);
      }
    });
    inFlight.set(nodeID, tracked);
    return tracked;
  };

  return {
    getTextBody: (nodeID) => bodies.get(nodeID),
    setTextBodySnapshot: (nodeID, body) => {
      clearTimer(nodeID);
      bodies.set(nodeID, body);
      savedBodies.set(nodeID, body);
    },
    stageText: (nodeID, body) => {
      bodies.set(nodeID, body);
      clearTimer(nodeID);
      timers.set(
        nodeID,
        window.setTimeout(() => {
          timers.delete(nodeID);
          void flushOne(nodeID).catch(() => {});
        }, TEXT_SAVE_DEBOUNCE_MS),
      );
    },
    flushText: (nodeID) => {
      void flushOne(nodeID).catch(() => {});
    },
    flushTextAndWait: async (nodeID) => {
      await flushOne(nodeID);
    },
    invalidateCleanTextBody: (nodeID) => {
      if (!bodies.has(nodeID)) return;
      if (bodies.get(nodeID) !== savedBodies.get(nodeID)) return;
      if (timers.has(nodeID) || inFlight.has(nodeID)) return;
      bodies.delete(nodeID);
      savedBodies.delete(nodeID);
      onRevisionChange(nodeID);
    },
    discardTextState: (nodeID) => {
      clearTimer(nodeID);
      bodies.delete(nodeID);
      savedBodies.delete(nodeID);
    },
    flushAllText: async () => {
      const pending: Promise<void>[] = [];
      for (const nodeID of Array.from(bodies.keys())) {
        if (bodies.get(nodeID) !== savedBodies.get(nodeID) || timers.has(nodeID)) {
          pending.push(flushOne(nodeID));
        }
      }
      for (const work of inFlight.values()) {
        pending.push(work);
      }
      if (pending.length) {
        await Promise.all(pending);
      }
    },
    clearTimers: () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    },
  };
}

function createPositionSaver(options: {
  projectID: string;
  queue: CanvasSerialQueue;
  dragSessions: RefObject<Map<string, DragSession>>;
  onApplySavedPositions: (positions: readonly Position[]) => void;
  onError: (message: string) => void;
}): CanvasPositionSaver {
  const { projectID, queue, dragSessions, onApplySavedPositions, onError } = options;
  const pendingPositions = new Map<string, Position>();
  const failedPositions = new Map<string, Position>();

  const isActivelyDragged = (nodeID: string): boolean => {
    for (const session of dragSessions.current.values()) {
      if (session.promoted.has(nodeID)) return true;
    }
    return false;
  };

  const syncStoreDragOverlay = (positions: readonly Position[]) => {
    const updates: Record<string, ActiveDragPosition> = {};
    for (const position of positions) {
      updates[position.id] = { x: position.x, y: position.y, zIndex: position.z_index };
    }
    canvasStore.getState().setActiveDragPositions(updates);
  };

  const flushBatch = async (): Promise<void> => {
    if (pendingPositions.size === 0) return;
    await queue.enqueue(async () => {
      if (pendingPositions.size === 0) return;
      const batch = Array.from(pendingPositions.values());
      const committedSnapshot = new Map(batch.map((position) => [position.id, position]));
      try {
        await api.projects.updateNodePositions(projectID, batch);
      } catch (cause) {
        for (const position of batch) {
          failedPositions.set(position.id, position);
          if (pendingPositions.get(position.id) === position) {
            pendingPositions.delete(position.id);
          }
        }
        onError(errorMessage(cause));
        throw cause;
      }
      const clearedIDs: string[] = [];
      for (const [nodeID, saved] of committedSnapshot) {
        if (pendingPositions.get(nodeID) === saved) {
          pendingPositions.delete(nodeID);
        }
        failedPositions.delete(nodeID);
        if (!pendingPositions.has(nodeID) && !isActivelyDragged(nodeID)) {
          clearedIDs.push(nodeID);
        }
      }
      onApplySavedPositions(batch);
      if (clearedIDs.length) {
        canvasStore.getState().clearActiveDragPositions(clearedIDs);
      }
      if (failedPositions.size === 0) {
        onError("");
      }
    }, false);
  };

  return {
    commitMovedPositions: async (positions) => {
      if (!positions.length) return;
      for (const position of positions) {
        pendingPositions.set(position.id, position);
        failedPositions.delete(position.id);
      }
      syncStoreDragOverlay(positions);
      await flushBatch();
    },
    retryFailedPositions: async () => {
      if (failedPositions.size === 0) return;
      const retryBatch = Array.from(failedPositions.values());
      for (const position of retryBatch) {
        if (!pendingPositions.has(position.id)) {
          pendingPositions.set(position.id, position);
        }
      }
      syncStoreDragOverlay(retryBatch);
      await flushBatch();
    },
    discardPosition: (nodeID) => {
      pendingPositions.delete(nodeID);
      failedPositions.delete(nodeID);
      canvasStore.getState().clearActiveDragPositions([nodeID]);
      if (failedPositions.size === 0) {
        onError("");
      }
    },
    getPendingPosition: (nodeID) => pendingPositions.get(nodeID) ?? failedPositions.get(nodeID),
    flushPendingPositions: flushBatch,
  };
}

interface UseCanvasCoordinatorsOptions {
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  queue: CanvasSerialQueue;
  projectID: string;
  setPositionError: Dispatch<SetStateAction<string>>;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  bumpTextRevision: (nodeID: string) => void;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  editingID: RefObject<string | null>;
  editorRequest: RefObject<number>;
  nextZIndex: RefObject<number>;
  taskViewRef: RefObject<ProjectTaskView>;
}

function useCanvasCoordinators(options: UseCanvasCoordinatorsOptions) {
  const {
    queue,
    projectID,
    setPositionError,
    dragSessions,
    isTaskLocked,
    setError,
    bumpTextRevision,
    audioDrawerBottoms,
    editingID,
    editorRequest,
    nextZIndex,
    taskViewRef,
  } = options;
  const { closeMatchingNodeUI, pruneNodeUI, getActiveDragNodes } = useCanvasNodeCleanup(options);

  const { positionSaver, textSaver, syncCoordinator } = useMemo(() => {
    const textSaver = createTextSaver({
      queue,
      isTaskLocked,
      onError: setError,
      clearErrorIfCurrent: (message) => setError((current) => (current === message ? "" : current)),
      onRevisionChange: bumpTextRevision,
    });
    const positionSaver = createPositionSaver({
      projectID,
      queue,
      dragSessions,
      onApplySavedPositions: (positions) => syncCoordinator.applyPositions(positions),
      onError: setPositionError,
    });
    const syncCoordinator = new CanvasSyncCoordinator({
      projectID,
      queue,
      fetchCanvas: api.projects.getCanvas,
      fetchPositions: api.projects.getCanvasPositions,
      invalidateCleanTextBody: (nodeID) => textSaver.invalidateCleanTextBody(nodeID),
      discardTextState: (nodeID) => textSaver.discardTextState(nodeID),
      discardPosition: (nodeID) => positionSaver.discardPosition(nodeID),
      onNodeDeleted: (nodeID) => {
        audioDrawerBottoms.current.delete(nodeID);
        if (editingID.current === nodeID) {
          editorRequest.current += 1;
        }
        closeMatchingNodeUI((candidate) => candidate === nodeID);
      },
      pruneNodeUI,
      getRecords: () => canvasStore.getState().records,
      applySnapshot: (snapshot, changedNodeID) => {
        canvasStore.getState().applySnapshot(snapshot, undefined, changedNodeID);
      },
      applySavedPositions: (positions) => {
        canvasStore.getState().applyPositions(positions);
      },
      getNextZIndex: () => nextZIndex.current,
      setNextZIndex: (next) => {
        nextZIndex.current = next;
      },
      getActiveDragNodes,
      getPendingPosition: (nodeID) => positionSaver.getPendingPosition(nodeID),
      getTaskView: () => ({
        lockedNodeIDs: taskViewRef.current.lockedNodeIDs,
        nodeDisplayTaskByNode: taskViewRef.current.nodeDisplayTaskByNode,
      }),
    });
    return { positionSaver, textSaver, syncCoordinator };
  }, [
    audioDrawerBottoms,
    bumpTextRevision,
    closeMatchingNodeUI,
    dragSessions,
    editingID,
    editorRequest,
    getActiveDragNodes,
    isTaskLocked,
    nextZIndex,
    projectID,
    pruneNodeUI,
    queue,
    setError,
    setPositionError,
    taskViewRef,
  ]);
  useEffect(() => () => textSaver.clearTimers(), [textSaver]);
  return {
    syncCoordinator,
    textSaver,
    positionSaver,
    closeMatchingNodeUI,
  };
}

interface UseCanvasTaskLocksOptions {
  taskViewRef: RefObject<ProjectTaskView>;
  setError: Dispatch<SetStateAction<string>>;
  taskView: ProjectTaskView;
}

function useCanvasTaskLocks({ taskViewRef, setError, taskView }: UseCanvasTaskLocksOptions) {
  const replaceNodes = useCallback((update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => {
    canvasStore.getState().updateNodes(update);
  }, []);

  const isTaskLocked = useCallback(
    (nodeID: string) => taskViewRef.current.lockedNodeIDs.has(nodeID),
    [taskViewRef],
  );

  const rejectTaskLockedContentChange = useCallback(
    (nodeID: string) => {
      if (!isTaskLocked(nodeID)) {
        return false;
      }
      setError(taskLockedContentMessage);
      return true;
    },
    [isTaskLocked, setError],
  );

  useEffect(() => {
    canvasStore.getState().applyTaskView({
      lockedNodeIDs: taskView.lockedNodeIDs,
      nodeDisplayTaskByNode: taskView.nodeDisplayTaskByNode,
    });
  }, [taskView]);

  return { isTaskLocked, replaceNodes, rejectTaskLockedContentChange };
}

function useCanvasNotice(
  setError: Dispatch<SetStateAction<string>>,
  setNotice: Dispatch<SetStateAction<string>>,
  noticeTimer: RefObject<number | undefined>,
) {
  const showNotice = useCallback(
    (text: string) => {
      setError("");
      setNotice(text);
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
      noticeTimer.current = window.setTimeout(() => {
        setNotice("");
        noticeTimer.current = undefined;
      }, 3200);
    },
    [noticeTimer, setError, setNotice],
  );

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
    };
  }, [noticeTimer]);
  return { showNotice };
}

function isMissingUndoAssetError(cause: unknown): boolean {
  const message = errorMessage(cause).toLowerCase();
  return message.includes("asset") && (message.includes("not found") || message.includes("已删除"));
}

interface UseCanvasGraphModelInput {
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  noticeTimer: RefObject<number | undefined>;
  selectedNodeID: string | null;
  libraryOpen: boolean;
  nodes: CanvasFlowNode[];
  nodesRef: RefObject<CanvasFlowNode[]>;
  taskViewRef: RefObject<ProjectTaskView>;
  taskView: ProjectTaskView;
  setTextRevisions: Dispatch<SetStateAction<Record<string, number>>>;
  projectID: string;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  setPositionError: Dispatch<SetStateAction<string>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  editingID: RefObject<string | null>;
  editorRequest: RefObject<number>;
  nextZIndex: RefObject<number>;
}

interface CanvasGraphModelResult {
  isTaskLocked: (nodeID: string) => boolean;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  queue: CanvasSerialQueue;
  textSaver: CanvasTextSaver;
  positionSaver: CanvasPositionSaver;
  flushPending: () => Promise<void>;
  undo: () => Promise<void>;
  rejectTaskLockedContentChange: (nodeID: string) => boolean;
  bumpTextRevision: (nodeID: string) => void;
  closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  selectedLibraryNode:
    | { nodeID: string; type: "text" | "image" | "video" | "audio"; taskLocked: boolean }
    | undefined;
  libraryCanvasNodes: {
    id: string;
    type: "text" | "image" | "video" | "audio";
    hasContent: boolean;
    taskLocked: boolean;
  }[];
}

const EMPTY_LIBRARY_NODES: CanvasGraphModelResult["libraryCanvasNodes"] = [];

export function useCanvasGraphModel(context: UseCanvasGraphModelInput): CanvasGraphModelResult {
  const { setError, setNotice, noticeTimer, selectedNodeID, libraryOpen, nodes, projectID } =
    context;

  const { showNotice } = useCanvasNotice(setError, setNotice, noticeTimer);

  const selectedLibraryNode = useMemo(() => {
    if (!libraryOpen || !selectedNodeID) return undefined;
    const match = nodes.find((candidate) => candidate.id === selectedNodeID);
    if (!match) return undefined;
    return {
      nodeID: match.id,
      type: match.type ?? "image",
      taskLocked: Boolean(match.data.taskLocked),
    };
  }, [libraryOpen, nodes, selectedNodeID]);

  const libraryCanvasNodes = useMemo(
    () =>
      libraryOpen
        ? nodes.map((candidate) => ({
            id: candidate.id,
            type: candidate.type ?? "image",
            hasContent: Boolean(candidate.data.currentAssetID || candidate.data.media),
            taskLocked: Boolean(candidate.data.taskLocked),
          }))
        : EMPTY_LIBRARY_NODES,
    [libraryOpen, nodes],
  );

  const { isTaskLocked, replaceNodes, rejectTaskLockedContentChange } = useCanvasTaskLocks(context);

  const bumpTextRevision = useCallback(
    (nodeID: string) => {
      context.setTextRevisions((current) => ({
        ...current,
        [nodeID]: (current[nodeID] ?? 0) + 1,
      }));
    },
    [context.setTextRevisions],
  );

  const queue = useMemo(
    () => new CanvasSerialQueue((cause) => setError(errorMessage(cause))),
    [projectID, setError],
  );

  const { syncCoordinator, textSaver, positionSaver, closeMatchingNodeUI } = useCanvasCoordinators({
    ...context,
    queue,
    isTaskLocked,
    bumpTextRevision,
  });

  const flushPending = useCallback(async () => {
    await Promise.all([
      textSaver.flushAllText(),
      positionSaver.flushPendingPositions(),
      flushAllEntityWriters(),
    ]);
    await queue.waitTail();
  }, [positionSaver, queue, textSaver]);

  const undo = useCallback(async () => {
    try {
      await canvasStore.getState().flushBeforeUndo();
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
    await queue.enqueue(async () => {
      let result: UndoResult;
      try {
        result = await api.undo.undo(projectID);
      } catch (cause) {
        if (isMissingUndoAssetError(cause)) {
          showNotice("素材已删除，无法撤销");
          return;
        }
        throw cause;
      }
      if (!result.applied) {
        showNotice("没有可撤销的操作");
        return;
      }
      await syncCoordinator.reload();
      if (result.notice) {
        showNotice(result.notice);
      }
    });
  }, [projectID, queue, setError, showNotice, syncCoordinator]);

  return {
    isTaskLocked,
    syncCoordinator,
    showNotice,
    queue,
    textSaver,
    positionSaver,
    flushPending,
    undo,
    rejectTaskLockedContentChange,
    bumpTextRevision,
    closeMatchingNodeUI,
    replaceNodes,
    selectedLibraryNode,
    libraryCanvasNodes,
  };
}

interface UseCanvasNodeCleanupOptions {
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
}

function useCanvasNodeCleanup({
  setConfigurationNode,
  setExpandedVersionNodeID,
  setEditing,
  setViewer,
  dragSessions,
  nodesRef,
}: UseCanvasNodeCleanupOptions) {
  const closeMatchingNodeUI = useCallback(
    (shouldClose: (nodeID: string) => boolean) => {
      setConfigurationNode((current) => (current && shouldClose(current) ? null : current));
      setExpandedVersionNodeID((current) => (current && shouldClose(current) ? null : current));
      setEditing((current) => (current && shouldClose(current.id) ? null : current));
      setViewer((current) => {
        if (!current?.nodeID) return current;
        return shouldClose(current.nodeID) ? null : current;
      });
    },
    [setConfigurationNode, setEditing, setExpandedVersionNodeID, setViewer],
  );

  const pruneNodeUI = useCallback(
    (liveNodeIDs: ReadonlySet<string>) => {
      closeMatchingNodeUI((candidate) => !liveNodeIDs.has(candidate));
    },
    [closeMatchingNodeUI],
  );

  const getActiveDragNodes = useCallback((): ReadonlyMap<string, ActiveDragNodeState> => {
    const activeDragNodes = new Map<string, ActiveDragNodeState>();
    for (const session of dragSessions.current.values()) {
      for (const nodeID of session.promoted.keys()) {
        const currentNode = nodesRef.current.find((candidate) => candidate.id === nodeID);
        if (!currentNode) continue;
        activeDragNodes.set(nodeID, {
          position: currentNode.position,
          zIndex: currentNode.zIndex,
        });
      }
    }
    return activeDragNodes;
  }, [dragSessions, nodesRef]);
  return {
    closeMatchingNodeUI,
    pruneNodeUI,
    getActiveDragNodes,
  };
}
