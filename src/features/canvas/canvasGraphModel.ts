import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo } from "react";
import { type Edge } from "@xyflow/react";
import { type ViewerMedia } from "@/features/media/MediaViewer";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasPositionCoordinator } from "./canvasPositionCoordinator";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { CanvasSyncCoordinator, type ActiveDragNodeState } from "./canvasSyncCoordinator";
import { CanvasUndoHistory } from "./canvasUndoHistory";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type TextEditorSourceRect } from "./TextEditor";
import { Assets, Nodes, Projects, type CanvasNode } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { type ProjectTaskView } from "@/lib/taskState";
import { type DragSession } from "./canvasViewState";
import { errorMessage, taskLockedContentMessage } from "./canvasActionErrors";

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
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  queue: CanvasSerialQueue;
  undoHistory: CanvasUndoHistory;
  records: RefObject<CanvasNode[]>;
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
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
}

function useCanvasCoordinators(options: UseCanvasCoordinatorsOptions) {
  const {
    queue,
    undoHistory,
    records,
    projectID,
    setPositionError,
    draftControllers,
    isTaskLocked,
    setError,
    bumpTextRevision,
    audioDrawerBottoms,
    editingID,
    editorRequest,
    nextZIndex,
    taskViewRef,
    replaceNodes,
    setEdges,
  } = options;
  const { disposeDraftController, closeMatchingNodeUI, pruneNodeUI, getActiveDragNodes } =
    useCanvasNodeCleanup(options);

  const { positionCoordinator, saveCoordinator, syncCoordinator } = useMemo(() => {
    const positionCoordinator = new CanvasPositionCoordinator({
      queue,
      undoHistory,
      getRecords: () => records.current,
      savePositions: (positions) => Projects.updateNodePositions(projectID, positions),
      applySavedPositions: (positions) => syncCoordinator.applyPositions(positions),
      projectPendingPositions: (positions) => syncCoordinator.projectPendingPositions(positions),
      formatError: errorMessage,
      onError: setPositionError,
    });
    const saveCoordinator = new CanvasSaveCoordinator({
      queue,
      saveTextBody: (nodeID, body) => Nodes.updateTextNodeBody(nodeID, body),
      flushPositions: () => positionCoordinator.flushPositions(),
      getDraftControllers: () => draftControllers.current.values(),
      isTaskLocked,
      formatError: errorMessage,
      onError: setError,
      clearErrorIfCurrent: (message) => setError((current) => (current === message ? "" : current)),
      onTextSaved: (node) => {
        records.current = records.current.map((value) =>
          value.node.id === node.id ? { ...value, node } : value,
        );
      },
      onTextRevisionChange: bumpTextRevision,
    });
    const syncCoordinator = new CanvasSyncCoordinator({
      projectID,
      queue,
      fetchCanvas: Projects.getCanvas,
      fetchPositions: Projects.getCanvasPositions,
      invalidateCleanTextBody: (nodeID) => saveCoordinator.invalidateCleanTextBody(nodeID),
      discardTextState: (nodeID) => saveCoordinator.discardTextState(nodeID),
      discardPosition: (nodeID) => positionCoordinator.discardPosition(nodeID),
      disposeDraftController,
      onNodeDeleted: (nodeID) => {
        audioDrawerBottoms.current.delete(nodeID);
        if (editingID.current === nodeID) {
          editorRequest.current += 1;
        }
        closeMatchingNodeUI((candidate) => candidate === nodeID);
      },
      pruneNodeUI,
      getRecords: () => records.current,
      setRecords: (next) => {
        records.current = next;
      },
      getNextZIndex: () => nextZIndex.current,
      setNextZIndex: (next) => {
        nextZIndex.current = next;
      },
      getActiveDragNodes,
      getPendingPosition: (nodeID) => positionCoordinator.getPendingPosition(nodeID),
      getTaskView: () => ({
        lockedNodeIDs: taskViewRef.current.lockedNodeIDs,
        nodeDisplayTaskByNode: taskViewRef.current.nodeDisplayTaskByNode,
      }),
      updateNodes: replaceNodes,
      updateEdges: setEdges,
    });
    return { positionCoordinator, saveCoordinator, syncCoordinator };
  }, [
    bumpTextRevision,
    closeMatchingNodeUI,
    disposeDraftController,
    getActiveDragNodes,
    isTaskLocked,
    projectID,
    pruneNodeUI,
    queue,
    replaceNodes,
    undoHistory,
  ]);
  useEffect(() => () => saveCoordinator.clearTimers(), [saveCoordinator]);
  return {
    syncCoordinator,
    saveCoordinator,
    closeMatchingNodeUI,
    positionCoordinator,
  };
}

interface UseCanvasDraftControllersOptions {
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  records: RefObject<CanvasNode[]>;
  setDraftVersion: Dispatch<SetStateAction<number>>;
  setTextRevisions: Dispatch<SetStateAction<Record<string, number>>>;
  setError: Dispatch<SetStateAction<string>>;
  projectID: string;
  showNotice: (text: string) => void;
}

function useCanvasDraftControllers({
  draftControllers,
  records,
  setDraftVersion,
  setTextRevisions,
  setError,
  projectID,
  showNotice,
}: UseCanvasDraftControllersOptions) {
  const draftControllerFor = useCallback((nodeID: string) => {
    const existing = draftControllers.current.get(nodeID);
    if (existing) return existing;
    let lastFailureKey = "";
    const controller = new NodeDraftController(nodeID, {
      load: (id) => Nodes.getNodeDraft(id),
      save: (id, draft) => Nodes.saveNodeDraft(id, draft),
      refreshView: (id, draft) => {
        const sourceTypes: Record<string, string> = {};
        for (const reference of draft.references) {
          if (reference.kind !== "node_reference") continue;
          const source = records.current.find(
            (record) => record.node.id === reference.source_node_id,
          );
          if (source) {
            sourceTypes[reference.source_node_id] = source.node.type;
          }
        }
        return Nodes.planNodeDraftEdit(id, {
          operation: "refresh_view",
          draft,
          source_types: sourceTypes,
        });
      },
      deleteAsset: (assetID) => Assets.deleteAsset(assetID),
      onChange: () => {
        // 仅在草稿保存失败摘要发生变化时通知 Canvas 重渲染错误条，避免每次键入触发全画布重渲染
        const snapshot = controller.snapshot;
        const failedAssets = (snapshot.failedSave?.draft.references ?? [])
          .filter((slot) => slot.kind === "independent_asset")
          .map((slot) => slot.asset_id)
          .join(",");
        const nextFailureKey = `${snapshot.hasFailure ? 1 : 0}:${snapshot.failureError}:${failedAssets}`;
        if (nextFailureKey === lastFailureKey) return;
        lastFailureKey = nextFailureKey;
        setDraftVersion((value) => value + 1);
      },
      isLive: () => records.current.some((record) => record.node.id === nodeID),
    });
    draftControllers.current.set(nodeID, controller);
    return controller;
  }, []);

  const bumpTextRevision = useCallback((nodeID: string) => {
    setTextRevisions((current) => ({
      ...current,
      [nodeID]: (current[nodeID] ?? 0) + 1,
    }));
  }, []);

  const queue = useMemo(
    () => new CanvasSerialQueue((cause) => setError(errorMessage(cause))),
    [projectID],
  );
  const undoHistory = useMemo(
    () =>
      new CanvasUndoHistory({
        queue,
        formatError: errorMessage,
        onNotice: showNotice,
      }),
    [queue, showNotice],
  );
  return { queue, undoHistory, bumpTextRevision, draftControllerFor };
}

interface UseCanvasTaskLocksOptions {
  setNodes: Dispatch<SetStateAction<CanvasFlowNode[]>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  taskViewRef: RefObject<ProjectTaskView>;
  setError: Dispatch<SetStateAction<string>>;
  taskView: ProjectTaskView;
}

function useCanvasTaskLocks({
  setNodes,
  nodesRef,
  taskViewRef,
  setError,
  taskView,
}: UseCanvasTaskLocksOptions) {
  const replaceNodes = useCallback((update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => {
    setNodes((current) => {
      const next = update(current);
      nodesRef.current = next;
      return next;
    });
  }, []);

  const isTaskLocked = useCallback(
    (nodeID: string) => taskViewRef.current.lockedNodeIDs.has(nodeID),
    [],
  );

  const rejectTaskLockedContentChange = useCallback(
    (nodeID: string) => {
      if (!isTaskLocked(nodeID)) {
        return false;
      }
      setError(taskLockedContentMessage);
      return true;
    },
    [isTaskLocked],
  );

  useEffect(() => {
    replaceNodes((current) => {
      const { lockedNodeIDs, nodeDisplayTaskByNode } = taskView;
      let changed = false;
      const next = current.map((node) => {
        const taskLocked = lockedNodeIDs.has(node.id);
        const displayTask = nodeDisplayTaskByNode.get(node.id) ?? null;
        if (
          Boolean(node.data.taskLocked) === taskLocked &&
          (node.data.displayTask ?? null) === displayTask
        ) {
          return node;
        }
        changed = true;
        return {
          ...node,
          data: { ...node.data, taskLocked, displayTask },
        };
      });
      return changed ? next : current;
    });
  }, [replaceNodes, taskView]);
  return { isTaskLocked, replaceNodes, rejectTaskLockedContentChange };
}

function useCanvasNotice(
  setError: Dispatch<SetStateAction<string>>,
  setNotice: Dispatch<SetStateAction<string>>,
  noticeTimer: RefObject<number | undefined>,
) {
  const showNotice = useCallback((text: string) => {
    setError("");
    setNotice(text);
    if (noticeTimer.current !== undefined) {
      window.clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = window.setTimeout(() => {
      setNotice("");
      noticeTimer.current = undefined;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
    };
  }, []);
  return { showNotice };
}

interface UseCanvasGraphModelInput {
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  noticeTimer: RefObject<number | undefined>;
  selectedNodeID: string | null;
  libraryOpen: boolean;
  nodes: CanvasFlowNode[];
  setNodes: Dispatch<SetStateAction<CanvasFlowNode[]>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  taskViewRef: RefObject<ProjectTaskView>;
  taskView: ProjectTaskView;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  records: RefObject<CanvasNode[]>;
  setDraftVersion: Dispatch<SetStateAction<number>>;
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
  setEdges: Dispatch<SetStateAction<Edge[]>>;
}

interface CanvasGraphModelResult {
  undoHistory: CanvasUndoHistory;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  isTaskLocked: (nodeID: string) => boolean;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  queue: CanvasSerialQueue;
  saveCoordinator: CanvasSaveCoordinator;
  rejectTaskLockedContentChange: (nodeID: string) => boolean;
  bumpTextRevision: (nodeID: string) => void;
  closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  positionCoordinator: CanvasPositionCoordinator;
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
  const { setError, setNotice, noticeTimer, selectedNodeID, libraryOpen, nodes } = context;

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

  const { queue, undoHistory, bumpTextRevision, draftControllerFor } = useCanvasDraftControllers({
    ...context,
    showNotice,
  });
  const { syncCoordinator, saveCoordinator, closeMatchingNodeUI, positionCoordinator } =
    useCanvasCoordinators({
      ...context,
      queue,
      undoHistory,
      isTaskLocked,
      bumpTextRevision,
      replaceNodes,
    });
  return {
    undoHistory,
    draftControllerFor,
    isTaskLocked,
    syncCoordinator,
    showNotice,
    queue,
    saveCoordinator,
    rejectTaskLockedContentChange,
    bumpTextRevision,
    closeMatchingNodeUI,
    replaceNodes,
    positionCoordinator,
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
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  nodesRef: RefObject<CanvasFlowNode[]>;
}

function useCanvasNodeCleanup({
  setConfigurationNode,
  setExpandedVersionNodeID,
  setEditing,
  setViewer,
  draftControllers,
  dragSessions,
  nodesRef,
}: UseCanvasNodeCleanupOptions) {
  const closeMatchingNodeUI = useCallback((shouldClose: (nodeID: string) => boolean) => {
    setConfigurationNode((current) => (current && shouldClose(current) ? null : current));
    setExpandedVersionNodeID((current) => (current && shouldClose(current) ? null : current));
    setEditing((current) => (current && shouldClose(current.id) ? null : current));
    setViewer((current) => {
      if (!current?.nodeID) return current;
      return shouldClose(current.nodeID) ? null : current;
    });
  }, []);

  const pruneNodeUI = useCallback(
    (liveNodeIDs: ReadonlySet<string>) => {
      closeMatchingNodeUI((candidate) => !liveNodeIDs.has(candidate));
    },
    [closeMatchingNodeUI],
  );

  const disposeDraftController = useCallback((nodeID: string) => {
    draftControllers.current.get(nodeID)?.dispose();
    draftControllers.current.delete(nodeID);
  }, []);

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
  }, []);
  return {
    disposeDraftController,
    closeMatchingNodeUI,
    pruneNodeUI,
    getActiveDragNodes,
  };
}
