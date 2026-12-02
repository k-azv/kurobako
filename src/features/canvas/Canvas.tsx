import { AnimatePresence } from "motion/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Background,
  ReactFlow,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type FinalConnectionState,
  type NodeChange,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import { onFileDrop, type FileDrop } from "mygo-runtime";
import { MediaViewer, type ViewerMedia } from "@/features/media/MediaViewer";
import {
  NodeConfiguration,
  type SelectedNodeAnchor,
} from "@/features/configuration/NodeConfiguration";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasPositionCoordinator } from "./canvasPositionCoordinator";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { decideCanvasBubbleShortcut, decideCanvasCaptureShortcut } from "./canvasShortcuts";
import { CanvasSyncCoordinator, type ActiveDragNodeState } from "./canvasSyncCoordinator";
import { CanvasUndoHistory, restoreSkipNotice } from "./canvasUndoHistory";
import { CanvasVersionCoordinator } from "./canvasVersionCoordinator";
import { normalizeCanvasShiftWheel } from "./canvasWheel";
import { canvasNodeTypes, type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { CanvasContextMenu, type CanvasMenu } from "./CanvasContextMenu";
import {
  collectSelectionMenuTargets,
  type SelectionMenuEdge,
  type SelectionMenuTargets,
} from "./canvasSelectionMenu";
import { CanvasToolbar } from "./CanvasToolbar";
import { createCanvasNodeFromProjectAsset, type ProjectAssetCommit } from "./projectAssetPlacement";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import { LibraryModal } from "@/features/library/LibraryModal";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import {
  SaveToLibraryDialog,
  type SaveToLibrarySource,
} from "@/features/library/SaveToLibraryDialog";
import { isMissingNode, translateLibraryError } from "@/lib/errorMessages";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { TextEditor, type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import {
  EditingTextContext,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
} from "./contexts";
import { createCanvasConnectionLine } from "./CanvasConnectionLine";
import {
  connectionAllowed,
  pointerClientPoint,
  resolveConnectionDrop,
  type ConnectionDragState,
} from "./canvasConnection";
import { useCanvasPlayback } from "./useCanvasPlayback";
import type { NodeKind } from "@/components/nodeKinds";
import {
  Assets,
  MediaFiles,
  Nodes,
  Projects,
  events,
  type Asset,
  type AssetItem,
  type CanvasNode,
  type NodeVersion,
  type SavedPrompt,
} from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import {
  assetPreview,
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaFileFrom,
  mediaKindFromFile,
  mediaKindFromPath,
  uploadBrowserMedia,
} from "@/features/media/mediaAssets";
import { claimDesktopFileDrop, claimDomFileDrop, firstMediaPath } from "@/features/media/fileDrop";
import { hasTaskLockedNode, type ProjectTaskView, type TaskAction } from "@/lib/taskState";
import {
  hasBlockingOverlay,
  hasOpenEscapeLayer,
  isInsideConfigurationDock,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";

type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;
type DragSession = {
  promoted: Map<string, number>;
};

const mediaNodeOffset = { x: -112, y: -63 };
const defaultNodeSize = { width: 224, height: 126 };
const widePlacementOffsets = [
  { x: 0, y: 0 },
  { x: 260, y: 0 },
  { x: -260, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 260, y: 150 },
  { x: -260, y: -150 },
  { x: 260, y: -150 },
  { x: -260, y: 150 },
] as const;
const narrowPlacementOffsets = [
  { x: 0, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 0, y: 300 },
  { x: 0, y: -300 },
  { x: 0, y: 450 },
  { x: 0, y: -450 },
] as const;
const taskLockedDeleteMessage = "节点存在未结束的生成任务，暂时无法删除";
const taskLockedContentMessage = "节点存在未结束的生成任务，暂时无法修改内容";

export type { SelectedNodeAnchor };

export interface CanvasProps {
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: ReactNode;
}

export function Canvas({
  projectID,
  viewport,
  taskView,
  pendingTaskActions,
  onTaskAction,
  onMove,
  registerFlush,
  registerTaskNodeFocus,
  onSelectionAnchorChange,
  children,
}: CanvasProps): ReactElement {
  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<FlowInstance | null>(null);
  const [nodes, setNodes] = useState<CanvasFlowNode[]>([]);
  const nodesRef = useRef<CanvasFlowNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const edgesRef = useRef<Edge[]>([]);
  const connectionDrag = useRef<ConnectionDragState | null>(null);
  const [menu, setMenu] = useState<CanvasMenu | null>(null);
  const [error, setError] = useState("");
  const [positionError, setPositionError] = useState("");
  const [notice, setNotice] = useState("");
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const [expandedVersionNodeID, setExpandedVersionNodeID] = useState<string | null>(null);
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [selectedAnchor, setSelectedAnchor] = useState<SelectedNodeAnchor | null>(null);
  const [configurationAnchorPending, setConfigurationAnchorPending] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [saveLibrarySource, setSaveLibrarySource] = useState<SaveToLibrarySource | null>(null);
  const [savePromptSource, setSavePromptSource] = useState<{
    nodeID: string;
    assetID: string;
    nodeKind: string;
  } | null>(null);
  const [selectedNodeID, setSelectedNodeID] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});
  const [draftVersion, setDraftVersion] = useState(0);

  useEffect(() => {
    const element = canvas.current;
    element?.addEventListener("wheel", normalizeCanvasShiftWheel, {
      capture: true,
      passive: false,
    });
    return () => element?.removeEventListener("wheel", normalizeCanvasShiftWheel, true);
  }, []);

  useEffect(() => {
    if (menu && (viewer || editing || libraryOpen || saveLibrarySource || savePromptSource)) {
      setMenu(null);
    }
  }, [editing, libraryOpen, menu, saveLibrarySource, savePromptSource, viewer]);

  const records = useRef<CanvasNode[]>([]);
  const draftControllers = useRef(new Map<string, NodeDraftController>());
  const configurationClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragSessions = useRef(new Map<string, DragSession>());
  const nextZIndex = useRef(1);
  const selectedID = useRef<string | null>(null);
  const selectedType = useRef<NodeKind | null>(null);
  const anchorFrame = useRef<number | null>(null);
  const editorRequest = useRef(0);
  const editorSession = useRef(0);
  const editingID = useRef<string | null>(null);
  const textEditorRef = useRef<TextEditorHandle | null>(null);
  const promptEditorFlush = useRef<(() => void) | null>(null);
  const anchorCallback = useRef(onSelectionAnchorChange);
  const noticeTimer = useRef<number | undefined>(undefined);
  const audioDrawerBottoms = useRef(new Map<string, number>());
  const desktopDropRef = useRef<(drop: FileDrop) => void>(() => {});
  const taskViewRef = useRef(taskView);
  const playback = useCanvasPlayback();
  const connectionLineComponent = useMemo(() => createCanvasConnectionLine(connectionDrag), []);
  taskViewRef.current = taskView;
  editingID.current = editing?.id ?? null;
  edgesRef.current = edges;
  anchorCallback.current = onSelectionAnchorChange;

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

  const selectedLibraryNode = useMemo(() => {
    if (!selectedNodeID) return undefined;
    const match = nodes.find((candidate) => candidate.id === selectedNodeID);
    if (!match) return undefined;
    return {
      nodeID: match.id,
      type: match.type ?? "image",
      taskLocked: Boolean(match.data.taskLocked),
    };
  }, [nodes, selectedNodeID]);

  const libraryCanvasNodes = useMemo(
    () =>
      nodes.map((candidate) => ({
        id: candidate.id,
        type: candidate.type ?? "image",
        hasContent: Boolean(candidate.data.currentAssetID || candidate.data.media),
        taskLocked: Boolean(candidate.data.taskLocked),
      })),
    [nodes],
  );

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

  const draftControllerFor = useCallback((nodeID: string) => {
    const existing = draftControllers.current.get(nodeID);
    if (existing) return existing;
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
      onChange: () => setDraftVersion((value) => value + 1),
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
  const cancelConfigurationClick = useCallback(() => {
    clearTimeout(configurationClick.current);
    configurationClick.current = undefined;
  }, []);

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
        cancelConfigurationClick();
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
    cancelConfigurationClick,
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

  const versionCoordinator = useMemo(
    () =>
      new CanvasVersionCoordinator({
        undoHistory,
        getDraftController: draftControllerFor,
        isTaskLocked,
        getNode: (id) => Nodes.getNode(id),
        selectNodeVersion: (id, versionID) => Nodes.selectNodeVersion(id, versionID),
        setNodeContent: (id, assetID) => Nodes.setNodeContent(id, assetID),
        applyVersionConfigToDraft: (id, versionID, expectedRevision) =>
          Nodes.applyVersionConfigToDraft(id, versionID, expectedRevision),
        deleteGenerationVersion: (id, versionID) => Nodes.deleteGenerationVersion(id, versionID),
        reloadCanvas: (changedNodeID) => syncCoordinator.reload(changedNodeID),
        onCollapseVersionUI: (nodeID) => {
          setExpandedVersionNodeID((current) => (current === nodeID ? null : current));
          audioDrawerBottoms.current.delete(nodeID);
        },
        onNotice: showNotice,
        onError: setError,
        formatError: errorMessage,
      }),
    [draftControllerFor, isTaskLocked, showNotice, syncCoordinator, undoHistory],
  );

  const requestSwitchVersion = useCallback(
    (nodeID: string, version: NodeVersion, applyConfig: boolean) =>
      applyConfig
        ? versionCoordinator.switchVersionAndApplyConfig(nodeID, version)
        : versionCoordinator.switchVersion(nodeID, version),
    [versionCoordinator],
  );

  const applyVersionConfig = useCallback(
    (nodeID: string, versionID: string) => versionCoordinator.applyVersionConfig(nodeID, versionID),
    [versionCoordinator],
  );

  const deleteGenerationVersion = useCallback(
    (nodeID: string, versionID: string) =>
      versionCoordinator.deleteGenerationVersion(nodeID, versionID),
    [versionCoordinator],
  );

  useEffect(() => {
    registerTaskNodeFocus((nodeID) => {
      cancelConfigurationClick();
      setConfigurationNode((current) => (current === nodeID ? current : null));
    });
  }, [cancelConfigurationClick, registerTaskNodeFocus]);

  const run = <Value,>(work: () => Promise<Value>, reportError = true): Promise<Value> =>
    queue.enqueue(work, reportError);

  useEffect(() => {
    const subscription = syncCoordinator.beginSubscription();
    subscription.enqueueInitialLoad();
    registerFlush(async () => {
      promptEditorFlush.current?.();
      textEditorRef.current?.flushPendingComposition();
      await saveCoordinator.flushPending();
    });
    const unsubscribe = events.resourceChanged.on(subscription.handleResourceChange);
    return () => {
      subscription.dispose();
      unsubscribe();
      saveCoordinator.clearTimers();
      cancelConfigurationClick();
    };
  }, [cancelConfigurationClick, saveCoordinator, syncCoordinator]);

  const scheduleAnchor = useCallback(() => {
    if (dragSessions.current.size > 0) return;
    const callback = anchorCallback.current;
    if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
    anchorFrame.current = requestAnimationFrame(() => {
      anchorFrame.current = null;
      if (dragSessions.current.size > 0) return;
      setConfigurationAnchorPending(false);
      const nodeID = selectedID.current;
      const type = selectedType.current;
      if (!nodeID || !type || !canvas.current) {
        setSelectedAnchor(null);
        callback?.(null);
        return;
      }
      const element = canvas.current.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${nodeID}"]`,
      );
      if (!element) {
        setSelectedAnchor(null);
        callback?.(null);
        return;
      }
      const rect = element.getBoundingClientRect();
      const drawer = canvas.current.querySelector<HTMLElement>(
        `[data-testid="audio-version-drawer-${nodeID}"]`,
      );
      const drawerBottom = drawer?.getBoundingClientRect().bottom;
      if (drawerBottom !== undefined) {
        audioDrawerBottoms.current.set(nodeID, drawerBottom);
      }
      const next = {
        nodeID,
        type,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom,
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2,
        ...(drawerBottom !== undefined ? { drawerBottom } : {}),
      };
      setSelectedAnchor(next);
      callback?.(next);
    });
  }, []);

  const resizeAudioDrawer = useCallback(
    (nodeID: string, bottom: number | null) => {
      if (bottom === null) audioDrawerBottoms.current.delete(nodeID);
      else audioDrawerBottoms.current.set(nodeID, bottom);
      scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const setExpandedVersion = useCallback((nodeID: string | null) => {
    setExpandedVersionNodeID(nodeID);
  }, []);

  const closeCanvasLayer = useCallback(() => {
    setExpandedVersionNodeID(null);
    setConfigurationNode(null);
  }, []);

  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlush.current = flush;
  }, []);

  useEffect(() => {
    const selected = nodes.filter((node) => node.selected);
    selectedID.current = selected.length === 1 ? selected[0]!.id : null;
    selectedType.current = selected.length === 1 ? (selected[0]!.type as NodeKind) : null;
    setSelectedNodeID(selectedID.current);
    scheduleAnchor();
  }, [nodes, scheduleAnchor]);

  useEffect(() => {
    scheduleAnchor();
  }, [scheduleAnchor, viewport]);

  useEffect(() => {
    const resize = () => scheduleAnchor();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [scheduleAnchor]);

  useEffect(() => {
    return () => {
      if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
      anchorCallback.current?.(null);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && connectionDrag.current) return;
      const decision = decideCanvasCaptureShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        hasCanvasLayer: () => Boolean(configurationNode || expandedVersionNodeID),
      });
      switch (decision.kind) {
        case "delegate_to_editor":
          return;
        case "block_penetration":
          event.preventDefault();
          event.stopPropagation();
          return;
        case "execute_canvas_action":
          switch (decision.action) {
            case "close_canvas_layer":
              event.preventDefault();
              event.stopPropagation();
              cancelConfigurationClick();
              setExpandedVersionNodeID(null);
              setConfigurationNode(null);
              return;
            case "cancel_pending_configuration_click":
              cancelConfigurationClick();
              return;
          }
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [cancelConfigurationClick, configurationNode, expandedVersionNodeID]);

  const notifyNodeResize = useCallback(
    (nodeID: string) => {
      if (selectedID.current === nodeID) scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const textDocuments = useMemo(
    () => ({
      body: (id: string) => saveCoordinator.getTextBody(id),
      change: (id: string, body: string) => saveCoordinator.stageText(id, body),
      flush: (id: string) => saveCoordinator.flushText(id),
      revision: (id: string) => textRevisions[id] ?? 0,
    }),
    [saveCoordinator, textRevisions],
  );

  const playbackSuspension = useMemo(
    () => ({
      suspended: Boolean(viewer || editing),
      selectedNodeID,
      arbitrator: playback.arbitrator,
      registerFocusListener: playback.registerFocusListener,
      registerPauseHandler: playback.registerPauseHandler,
    }),
    [
      editing,
      playback.arbitrator,
      playback.registerFocusListener,
      playback.registerPauseHandler,
      selectedNodeID,
      viewer,
    ],
  );

  const add = (kind: NodeKind, screenPoint?: { x: number; y: number }) => {
    setMenu(null);
    void run(async () => {
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
      const value = await Projects.createCanvasNode(projectID, kind, position.x, position.y);
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [value.node.id]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload();
    });
  };

  const importMediaAndBind = async (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => {
    let imported: Asset | undefined;
    try {
      imported = await importSource();
      await bind(imported.id);
      return imported;
    } catch (cause) {
      if (rollback) await rollback().catch(() => {});
      if (imported) await Assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
  };

  const replaceMedia = async (nodeID: string, importSource: () => Promise<Asset>) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    const before = await Nodes.getNode(nodeID);
    if (before.type === "text") {
      throw new Error("请选择对应类型的媒体");
    }
    await importMediaAndBind(importSource, async (assetID) => {
      await Nodes.setNodeContent(nodeID, assetID);
    });
    if (before.current_asset_id) {
      undoHistory.push(async () => {
        await Nodes.setNodeContent(nodeID, before.current_asset_id);
        await syncCoordinator.reload();
      });
    }
    await syncCoordinator.reload(nodeID);
  };

  const createMedia = async (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset = { x: 0, y: 0 },
  ) => {
    let imported: Asset | undefined;
    let createdID = "";
    try {
      imported = await importSource();
      if (!isNodeKind(imported.kind)) {
        throw new Error("无法识别媒体类型");
      }
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
      const canvasNode = await Projects.createCanvasNode(
        projectID,
        imported.kind,
        position.x + offset.x,
        position.y + offset.y,
      );
      createdID = canvasNode.node.id;
      await Nodes.setNodeContent(createdID, imported.id);
    } catch (cause) {
      if (createdID) {
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(() => {});
      }
      if (imported) await Assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
    undoHistory.push(async () => {
      await Projects.deleteCanvasNodes(projectID, [createdID]);
      await syncCoordinator.reload();
    });
    await syncCoordinator.reload(createdID);
  };

  const dropLibraryAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage);
      throw new Error(taskLockedContentMessage);
    }
    if (!isNodeKind(asset.kind)) {
      throw new Error("该素材不能放入画布");
    }
    if (nodeID) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== asset.kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      if (record.node.current_asset_id) {
        throw new Error("请拖入兼容类型的空节点");
      }
      await run(async () => {
        await Nodes.setNodeContent(nodeID, asset.id);
        onCommitted?.(nodeID);
        try {
          await syncCoordinator.reload(nodeID);
        } catch (cause) {
          showNotice(`素材已绑定，但画布刷新失败：${errorMessage(cause)}`);
        }
      }, false);
      return;
    }

    await run(() => placeProjectAsset(asset, point, onCommitted), false);
  };

  const placeProjectAsset = async (
    asset: Asset,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    const placed = await createCanvasNodeFromProjectAsset(asset, point, mediaNodeOffset, {
      screenToFlowPosition: (screenPoint) => flow.current!.screenToFlowPosition(screenPoint),
      createCanvasNode: (kind, flowX, flowY) =>
        Projects.createCanvasNode(projectID, kind, flowX, flowY),
      bindNodeContent: (nodeID, assetID) => Nodes.setNodeContent(nodeID, assetID),
      deleteNodes: (nodeIDs) => Projects.deleteCanvasNodes(projectID, nodeIDs),
      reloadCanvas: (nodeID) => syncCoordinator.reload(nodeID),
      pushUndo: (entry) => undoHistory.push(entry),
      onCommitted: (nodeID) => onCommitted?.(nodeID),
    });
    if (placed.refreshError) {
      showNotice(`素材已添加到画布，但画布刷新失败：${errorMessage(placed.refreshError)}`);
    }
  };

  const dropLibraryItem = async (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage);
      throw new Error(taskLockedContentMessage);
    }
    if (!isNodeKind(item.kind)) {
      throw new Error("该条目不能放入画布");
    }
    if (nodeID) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== item.kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      if (record.node.current_asset_id) {
        throw new Error("目标节点已有内容，请拖入空节点或空白画布");
      }
      await run(async () => {
        if (item.kind === "text") {
          await Nodes.fillEmptyTextNode(nodeID, item.text_body ?? "");
        } else {
          if (!item.blob_id) throw new Error("媒体条目缺少可用文件");
          await Nodes.fillEmptyNodeFromLibraryItem(nodeID, item.id);
        }
        await syncCoordinator.reload(nodeID);
      });
      return;
    }

    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created =
        item.kind === "text"
          ? await Projects.createCanvasNodeWithText(
              projectID,
              item.text_body ?? "",
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            )
          : await Projects.createCanvasNodeFromLibraryItem(
              projectID,
              item.id,
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            );
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [created.node.id]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload(created.node.id);
    });
  };

  const addLibraryItemToCanvas = async (item: AssetItem) => {
    const center = visibleCanvasCenter(canvas.current);
    await dropLibraryItem(item, undefined, center);
  };

  const addProjectAssetToCanvas = async (asset: Asset, onCommitted?: ProjectAssetCommit) => {
    const center = visibleCanvasCenter(canvas.current);
    await run(() => placeProjectAsset(asset, center, onCommitted), false);
  };

  const applyPromptToNode = async (nodeID: string, promptID: string) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    await draftControllerFor(nodeID).applyServerDraft((expectedRevision) =>
      Nodes.applySavedPrompt(nodeID, expectedRevision, promptID),
    );
    await syncCoordinator.reload(nodeID);
  };

  const dropSavedPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID) {
      if (isTaskLocked(nodeID)) {
        setError(taskLockedContentMessage);
        throw new Error(taskLockedContentMessage);
      }
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== prompt.node_kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      await run(() => applyPromptToNode(nodeID, prompt.id));
      return;
    }
    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created = await Projects.createCanvasNode(
        projectID,
        prompt.node_kind,
        position.x + mediaNodeOffset.x,
        position.y + mediaNodeOffset.y,
      );
      const createdID = created.node.id;
      try {
        await applyPromptToNode(createdID, prompt.id);
      } catch (cause) {
        draftControllers.current.get(createdID)?.dispose();
        draftControllers.current.delete(createdID);
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(() => {});
        await syncCoordinator.reload().catch(() => {});
        throw cause;
      }
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [createdID]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload(createdID);
    });
  };

  const applyLibraryPrompt = async (prompt: SavedPrompt, nodeID: string | undefined) => {
    if (nodeID) {
      await run(() => applyPromptToNode(nodeID, prompt.id));
      return;
    }
    const center = visibleCanvasCenter(canvas.current);
    await dropSavedPrompt(prompt, undefined, center);
  };

  const importBrowserFile = (file: File) => uploadBrowserMedia(projectID, file);

  const chooseMedia = (nodeID: string) => {
    if (rejectTaskLockedContentChange(nodeID)) {
      return;
    }
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      let path: string;
      try {
        path =
          record?.node.type === "image"
            ? await MediaFiles.chooseImage()
            : await MediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return;
      await replaceMedia(nodeID, () => Assets.importMediaFile(projectID, path));
    });
  };

  const importLocal = (screenPoint?: { x: number; y: number }) => {
    setMenu(null);
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    void run(async () => {
      let path: string;
      try {
        path = await MediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return;
      await createMedia(screenPoint, () => Assets.importMediaFile(projectID, path));
    });
  };

  const exportAsset = async (
    assetID: string,
    suggestedName: string,
    focusTrigger: HTMLElement | null,
    focusFallback: HTMLElement | null,
  ) => {
    let target: string;
    try {
      target = await MediaFiles.chooseExportPath(suggestedName || "media.bin");
    } finally {
      restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
    }
    if (!target) return;
    await Assets.exportAssetToFile(assetID, target);
  };

  const exportMedia = (nodeID: string) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const preview = record?.node.media;
      if (!record || !preview || !record.node.current_asset_id) {
        throw new Error("媒体内容尚未就绪");
      }
      await exportAsset(record.node.current_asset_id, preview.name, focusTrigger, focusFallback);
    });
  };

  const exportViewerMedia = (value: ViewerMedia) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]");
    void run(async () => {
      let target: string;
      try {
        target = await MediaFiles.chooseExportPath(value.media.name || "media.bin");
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!target) return;
      if (value.source === "library-item" && value.blobID) {
        await Assets.exportBlobToFile(value.blobID, target);
        return;
      }
      if (!value.assetID) throw new Error("媒体内容尚未就绪");
      await Assets.exportAssetToFile(value.assetID, target);
    });
  };

  const openViewer = (nodeID: string, metadataOpen = false) => {
    cancelConfigurationClick();
    const record = records.current.find((value) => value.node.id === nodeID)?.node;
    if (
      !record?.media ||
      (record.type !== "image" && record.type !== "video" && record.type !== "audio")
    ) {
      return;
    }
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      nodeID,
      source: "project-asset",
      assetID: record.current_asset_id,
      kind: record.type,
      media: record.media,
      metadataOpen,
      versionID: record.selected_version_id || undefined,
      taskLocked: isTaskLocked(nodeID),
    });
  };

  const openLibraryViewer = (asset: Asset) => {
    if (!isMediaKind(asset.kind)) return;
    cancelConfigurationClick();
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      source: "project-asset",
      assetID: asset.id,
      kind: asset.kind,
      media: assetPreview(asset),
    });
  };

  const openLibraryItemViewer = (item: AssetItem) => {
    if (!isMediaKind(item.kind) || !item.blob_id || !item.media) {
      return;
    }
    cancelConfigurationClick();
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      source: "library-item",
      blobID: item.blob_id,
      kind: item.kind,
      media: item.media,
    });
  };

  const openSaveLibrary = (nodeID: string) => {
    void (async () => {
      try {
        const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
        if (!record) throw new Error("节点已删除");
        if (record.type === "text") {
          await saveCoordinator.flushTextAndWait(nodeID);
          const latest = await Nodes.getNode(nodeID);
          setSaveLibrarySource({
            kind: "text",
            nodeID,
            name: latest.text_body.trim().slice(0, 24) || "剧本文本",
            body: latest.text_body,
          });
          return;
        }
        if (!record.current_asset_id || !record.media) {
          throw new Error("媒体内容尚未就绪");
        }
        setSaveLibrarySource({
          kind: "asset",
          assetID: record.current_asset_id,
          name: record.media.name || `${record.type} 素材`,
        });
      } catch (cause) {
        setError(errorMessage(cause));
      }
    })();
  };

  const openSaveAsset = (asset: Asset) => {
    setSaveLibrarySource({
      kind: "asset",
      assetID: asset.id,
      name: asset.name,
    });
  };

  const openSavePrompt = (nodeID: string) => {
    const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
    if (!record?.current_asset_id || !record.media?.has_metadata) {
      setError("该节点没有可保存的生成信息");
      return;
    }
    setSavePromptSource({
      nodeID,
      assetID: record.current_asset_id,
      nodeKind: record.type,
    });
  };

  const openTextEditor = (nodeID: string) => {
    const request = ++editorRequest.current;
    const sourceElement =
      canvas.current?.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${nodeID}"] .text-node-card`,
      ) ?? canvas.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`);
    const bounds = sourceElement?.getBoundingClientRect();
    const sourceRect = bounds
      ? {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        }
      : null;
    cancelConfigurationClick();
    setConfigurationNode(null);
    setViewer(null);
    void run(async () => {
      const nodeRecord = await Nodes.getNode(nodeID).catch((cause: unknown) => {
        if (request !== editorRequest.current || isMissingNode(cause)) {
          return null;
        }
        throw cause;
      });
      if (!nodeRecord || request !== editorRequest.current || nodeRecord.type !== "text") {
        return;
      }
      saveCoordinator.setTextBodySnapshot(nodeID, nodeRecord.text_body);
      bumpTextRevision(nodeID);
      setEditing({
        id: nodeID,
        body: nodeRecord.text_body,
        session: ++editorSession.current,
        sourceRect,
      });
    });
  };

  const closeTextEditor = () => {
    editorRequest.current += 1;
    const id = editing?.id;
    setEditing(null);
    if (id) saveCoordinator.flushText(id);
  };

  const deleteNodes = (ids: string[], selectedEdges: readonly SelectionMenuEdge[] = []) => {
    if (!ids.length && !selectedEdges.length) return;
    if (hasTaskLockedNode(ids, taskViewRef.current.lockedNodeIDs)) {
      setError(taskLockedDeleteMessage);
      return;
    }
    cancelConfigurationClick();
    for (const id of ids) audioDrawerBottoms.current.delete(id);
    closeMatchingNodeUI((candidate) => ids.includes(candidate));
    for (const id of ids) saveCoordinator.discardTextState(id);
    void run(async () => {
      const snapshot = await Projects.deleteCanvasSelection(
        projectID,
        ids,
        selectedEdges.map((edge) => ({
          source_node_id: edge.source,
          target_node_id: edge.target,
          role: "",
          slot_index: -1,
        })),
      );
      undoHistory.push(async () => {
        const result = await Projects.restoreCanvasNodes(projectID, snapshot);
        await syncCoordinator.reload();
        const skipped = restoreSkipNotice(result);
        if (skipped) showNotice(skipped);
      });
      await syncCoordinator.reload();
    });
  };

  const changeReference = (source: string, target: string, connect: boolean) => {
    if (connect && !connectionAllowed({ source, target }, edgesRef.current)) {
      return Promise.resolve();
    }
    return run(async () => {
      const applyChange = connect ? Nodes.addNodeReference : Nodes.removeNodeReference;
      const revertChange = connect ? Nodes.removeNodeReference : Nodes.addNodeReference;
      await applyChange(source, target);
      undoHistory.push(async () => {
        await revertChange(source, target);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload();
    });
  };

  const finishConnection = (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    const drag = connectionDrag.current;
    connectionDrag.current = null;
    if (!drag || drag.cancelled) return;
    const root = canvas.current?.querySelector<HTMLElement>(".react-flow");
    if (!root) return;
    const point = pointerClientPoint(event, state.pointer, root);
    if (!point) return;
    const drop = resolveConnectionDrop({
      root,
      clientX: point.clientX,
      clientY: point.clientY,
      start: drag,
      edges: edgesRef.current,
    });
    if (drop.kind === "target") {
      void changeReference(drop.connection.source, drop.connection.target, true);
    }
  };

  const removeSelection = () => {
    const ids = nodesRef.current.filter((node) => node.selected).map((node) => node.id);
    const selectedEdges = edges.filter((edge) => edge.selected);
    deleteNodes(ids, selectedEdges);
  };

  const undo = () => {
    void undoHistory.undo();
  };

  const keyboardActions = useRef({ removeSelection, undo });
  keyboardActions.current = { removeSelection, undo };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const decision = decideCanvasBubbleShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        hasSelection: () =>
          nodesRef.current.some((node) => node.selected) || edges.some((edge) => edge.selected),
      });
      switch (decision.kind) {
        case "delegate_to_editor":
          return;
        case "block_penetration":
          event.preventDefault();
          event.stopPropagation();
          return;
        case "execute_canvas_action":
          switch (decision.action) {
            case "undo":
              event.preventDefault();
              keyboardActions.current.undo();
              return;
            case "delete_selection":
              event.preventDefault();
              keyboardActions.current.removeSelection();
              return;
          }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [edges]);

  const resolveMediaDropTarget = (target: Element, kind: NodeKind) => {
    const nodeElement = target.closest<HTMLElement>(".react-flow__node");
    const targetID = nodeElement?.dataset.id;
    if (!targetID) return { nodeID: undefined, blocked: false };
    if (isTaskLocked(targetID)) {
      setError(taskLockedContentMessage);
      return { nodeID: undefined, blocked: true };
    }
    const targetRecord = records.current.find((value) => value.node.id === targetID);
    if (!targetRecord || targetRecord.node.type !== kind) {
      setError("请拖入兼容类型的节点");
      return { nodeID: undefined, blocked: true };
    }
    if (targetRecord.node.current_asset_id) {
      setError("请拖入兼容类型的空节点");
      return { nodeID: undefined, blocked: true };
    }
    return { nodeID: targetID, blocked: false };
  };

  const applyDroppedAssetToCanvasNode = (nodeID: string, importSource: () => Promise<Asset>) => {
    void run(async () => {
      await importMediaAndBind(importSource, async (assetID) => {
        await Nodes.setNodeContent(nodeID, assetID);
      });
      await syncCoordinator.reload(nodeID);
    });
  };

  const bindMediaDropTarget = (
    target: Element,
    kind: NodeKind,
    importSource: () => Promise<Asset>,
    createPoint: { x: number; y: number } | undefined,
  ) => {
    const { nodeID, blocked } = resolveMediaDropTarget(target, kind);
    if (blocked) return;
    if (nodeID) {
      applyDroppedAssetToCanvasNode(nodeID, importSource);
      return;
    }
    if (!createPoint) return;
    void run(() => createMedia(createPoint, importSource, mediaNodeOffset));
  };

  const drop = (event: ReactDragEvent<HTMLDivElement>) => {
    const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
    if (!dropped) {
      if (hasDraggedFiles(event.dataTransfer)) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (hasBlockingOverlay() || !claimDomFileDrop(event.nativeEvent, [dropped.name])) {
      return;
    }
    if (!(event.target instanceof Element)) return;
    const point = { x: event.clientX, y: event.clientY };
    if (dropped.kind === "file") {
      const kind = mediaKindFromFile(dropped.file);
      if (!kind) {
        setError("无法识别媒体类型");
        return;
      }
      bindMediaDropTarget(event.target, kind, () => importBrowserFile(dropped.file), point);
      return;
    }
    bindMediaDropTarget(
      event.target,
      dropped.mediaKind,
      () => Assets.importMediaFile(projectID, dropped.path),
      point,
    );
  };

  const pasteMedia = async (kind: NodeKind, importSource: () => Promise<Asset>) => {
    const selectedMedia = records.current.find(
      (record) =>
        record.node.type === kind &&
        nodesRef.current.some((node) => node.id === record.node.id && node.selected),
    );
    if (selectedMedia) {
      if (isTaskLocked(selectedMedia.node.id)) {
        throw new Error(taskLockedContentMessage);
      }
      await replaceMedia(selectedMedia.node.id, importSource);
      return;
    }
    await createMedia(visibleCanvasCenter(canvas.current), importSource);
  };

  const paste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (isTextEntryTarget(event.target)) return;
    const file = mediaFileFrom(event.clipboardData);
    if (!file) {
      if (hasBlockingOverlay()) return;
      void run(async () => {
        const path = firstMediaPath(await MediaFiles.readClipboardMedia());
        if (!path) return;
        const kind = mediaKindFromPath(path);
        if (!kind) throw new Error("无法识别媒体类型");
        await pasteMedia(kind, () => Assets.importMediaFile(projectID, path));
      });
      return;
    }
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    event.preventDefault();
    if (hasBlockingOverlay() || !claimDomFileDrop(undefined, [file.name])) {
      return;
    }
    void run(() => pasteMedia(kind, () => importBrowserFile(file)));
  };

  desktopDropRef.current = (event) => {
    if (hasBlockingOverlay()) return;
    const target = document.elementFromPoint(event.x, event.y);
    if (
      !(target instanceof Element) ||
      !canvas.current?.contains(target) ||
      target.closest(".node-configuration")
    ) {
      return;
    }
    const path = firstMediaPath(event.paths);
    if (!path) return;
    const kind = mediaKindFromPath(path);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    if (!claimDesktopFileDrop(event)) return;
    bindMediaDropTarget(
      target,
      kind,
      () => Assets.importMediaFile(projectID, path),
      target.closest(".react-flow__pane") ? { x: event.x, y: event.y } : undefined,
    );
  };

  useEffect(() => {
    return onFileDrop((drop) => desktopDropRef.current(drop));
  }, []);

  const promoteDraggedNodes = (nodeID: string) => {
    const current = nodesRef.current;
    const selected = current.filter((node) => node.selected).map((node) => node.id);
    const candidates = selected.includes(nodeID) ? selected : [nodeID];
    const ordered = [...candidates.filter((id) => id !== nodeID), nodeID];
    let next = nextZIndex.current;
    const assignments = new Map<string, number>();
    for (const id of ordered) {
      assignments.set(id, next);
      next += 1;
    }
    nextZIndex.current = next;
    replaceNodes((values) =>
      values.map((node) =>
        assignments.has(node.id) ? { ...node, zIndex: assignments.get(node.id)! } : node,
      ),
    );
    return assignments;
  };

  const nodeElement = (nodeID: string): HTMLElement | null =>
    canvas.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`) ?? null;

  const edgeElement = (edgeID: string): SVGGElement | null =>
    canvas.current?.querySelector<SVGGElement>(`.react-flow__edge[data-id="${edgeID}"]`) ?? null;

  const nodeMenuAnchor = (nodeID: string): MenuAnchor => {
    const bounds = canvas.current
      ?.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`)
      ?.getBoundingClientRect();
    return bounds
      ? menuRectAnchor(bounds)
      : menuPointAnchor(
          visibleCanvasCenter(canvas.current).x,
          visibleCanvasCenter(canvas.current).y,
        );
  };

  const edgeMenuAnchor = (edgeID: string): MenuAnchor => {
    const bounds = canvas.current
      ?.querySelector<HTMLElement>(`.react-flow__edge[data-id="${edgeID}"]`)
      ?.getBoundingClientRect();
    return bounds
      ? menuRectAnchor(bounds)
      : menuPointAnchor(
          visibleCanvasCenter(canvas.current).x,
          visibleCanvasCenter(canvas.current).y,
        );
  };

  const selectionMenuAnchor = (targets: SelectionMenuTargets): MenuAnchor => {
    const container = canvas.current;
    const selectionBounds = container
      ?.querySelector<HTMLElement>(".react-flow__nodesselection-rect")
      ?.getBoundingClientRect();
    if (selectionBounds?.width && selectionBounds.height) {
      return menuRectAnchor(selectionBounds);
    }
    const bounds = [
      ...targets.nodeIDs.map((nodeID) =>
        container?.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`),
      ),
      ...targets.edges.map((edge) =>
        container?.querySelector<HTMLElement>(`.react-flow__edge[data-id="${edge.id}"]`),
      ),
    ]
      .filter((element): element is HTMLElement => Boolean(element))
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.width > 0 || rect.height > 0);
    if (!bounds.length) {
      const point = visibleCanvasCenter(container);
      return menuPointAnchor(point.x, point.y);
    }
    const left = Math.min(...bounds.map((rect) => rect.left));
    const top = Math.min(...bounds.map((rect) => rect.top));
    const right = Math.max(...bounds.map((rect) => rect.right));
    const bottom = Math.max(...bounds.map((rect) => rect.bottom));
    return menuRectAnchor(new DOMRect(left, top, right - left, bottom - top));
  };

  const selectionMenu = (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ): CanvasMenu => {
    const targets = collectSelectionMenuTargets(selectedNodes, edges);
    return {
      kind: "selection",
      anchor,
      returnFocus,
      fallbackFocus: canvas.current,
      nodeIDs: targets.nodeIDs,
      edges: targets.edges,
      taskLocked: hasTaskLockedNode(targets.nodeIDs, taskViewRef.current.lockedNodeIDs),
    };
  };

  const openContextMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested) return false;
    const focusTarget = event.target instanceof Element ? event.target : null;
    const onCanvasBody =
      focusTarget === event.currentTarget ||
      focusTarget?.classList.contains("react-flow__pane") ||
      focusTarget?.classList.contains("react-flow__nodesselection-rect");
    if (!onCanvasBody && shouldPreserveNativeContextMenuForKeyboard(event.target)) return false;
    const nodeTarget =
      focusTarget instanceof HTMLElement
        ? focusTarget.closest<HTMLElement>(".react-flow__node[data-id]")
        : null;
    if (focusTarget && nodeTarget === focusTarget) {
      const nodeID = nodeTarget.dataset.id;
      const node = nodeID
        ? nodesRef.current.find((candidate) => candidate.id === nodeID)
        : undefined;
      if (!nodeID || !node) return false;
      event.preventDefault();
      event.stopPropagation();
      cancelConfigurationClick();
      setMenu({
        kind: "node",
        anchor: menuRectAnchor(nodeTarget.getBoundingClientRect()),
        returnFocus: nodeTarget,
        fallbackFocus: canvas.current,
        nodeID,
        selectedIDs: [nodeID],
        taskLocked: Boolean(node.data.taskLocked),
      });
      return true;
    }
    const edgeTarget = focusTarget?.closest<SVGGElement>(".react-flow__edge[data-id]") ?? null;
    if (focusTarget && edgeTarget === focusTarget) {
      const edgeID = edgeTarget.dataset.id;
      const edge = edgeID ? edges.find((candidate) => candidate.id === edgeID) : undefined;
      if (!edgeID || !edge) return false;
      event.preventDefault();
      event.stopPropagation();
      cancelConfigurationClick();
      setMenu({
        kind: "edge",
        anchor: menuRectAnchor(edgeTarget.getBoundingClientRect()),
        returnFocus: edgeTarget,
        fallbackFocus: canvas.current,
        edgeID,
        source: edge.source,
        target: edge.target,
      });
      return true;
    }
    if (!onCanvasBody) return false;
    event.preventDefault();
    event.stopPropagation();
    cancelConfigurationClick();
    const returnFocus = focusTarget ?? canvas.current;
    const selectedNodes = nodesRef.current.filter((node) => node.selected);
    const targets = collectSelectionMenuTargets(selectedNodes, edges);
    if (targets.nodeIDs.length + targets.edges.length > 1) {
      setMenu(selectionMenu(selectedNodes, selectionMenuAnchor(targets), returnFocus));
      return true;
    }
    if (selectedNodes.length) {
      const node = selectedNodes[0]!;
      setMenu({
        kind: "node",
        anchor: nodeMenuAnchor(node.id),
        returnFocus,
        fallbackFocus: canvas.current,
        nodeID: node.id,
        selectedIDs: selectedNodes.map((value) => value.id),
        taskLocked: Boolean(node.data.taskLocked),
      });
      return true;
    }
    const selectedEdge = edges.find((edge) => edge.selected);
    if (selectedEdge) {
      setMenu({
        kind: "edge",
        anchor: edgeMenuAnchor(selectedEdge.id),
        returnFocus,
        fallbackFocus: canvas.current,
        edgeID: selectedEdge.id,
        source: selectedEdge.source,
        target: selectedEdge.target,
      });
      return true;
    }
    const point = visibleCanvasCenter(canvas.current);
    setMenu({
      kind: "pane",
      anchor: menuPointAnchor(point.x, point.y),
      returnFocus,
      fallbackFocus: canvas.current,
      clientX: point.x,
      clientY: point.y,
    });
    return true;
  };

  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const failedDraftControllers = [...draftControllers.current.values()].filter(
    (controller) => controller.snapshot.hasFailure,
  );
  const configurationController = configurationNode ? draftControllerFor(configurationNode) : null;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
    : undefined;
  const configurationDisplayTask = configurationNode
    ? taskView.nodeDisplayTaskByNode.get(configurationNode)
    : undefined;
  const configurationFailureTask =
    configurationDisplayTask?.status === "failed" ? configurationDisplayTask : null;
  const configurationPendingTaskAction = configurationActiveTask
    ? pendingTaskActions[configurationActiveTask.id]
    : undefined;
  const versionSelectorContext = useMemo(
    () => ({
      expandedNodeID: expandedVersionNodeID,
      setExpandedNodeID: setExpandedVersion,
      onRequestSwitchVersion: requestSwitchVersion,
      onApplyVersionConfig: applyVersionConfig,
      onDeleteVersion: deleteGenerationVersion,
      onAudioDrawerResize: resizeAudioDrawer,
    }),
    [
      applyVersionConfig,
      deleteGenerationVersion,
      expandedVersionNodeID,
      requestSwitchVersion,
      resizeAudioDrawer,
      setExpandedVersion,
    ],
  );

  return (
    <VersionSelectorContext value={versionSelectorContext}>
      <TextDocumentContext value={textDocuments}>
        <EditingTextContext value={editing?.id ?? null}>
          <PlaybackSuspensionContext value={playbackSuspension}>
            <NodeResizeContext value={notifyNodeResize}>
              <div
                ref={canvas}
                className="ticket-canvas"
                tabIndex={0}
                onKeyDown={openContextMenuFromKeyboard}
                onPaste={paste}
                onDragOver={(event) => {
                  if (hasDraggedFiles(event.dataTransfer)) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                  }
                }}
                onDrop={drop}
              >
                <ReactFlow<CanvasFlowNode, Edge>
                  nodes={nodes}
                  edges={edges}
                  nodeTypes={canvasNodeTypes}
                  defaultViewport={viewport}
                  onInit={(instance) => {
                    flow.current = instance;
                    scheduleAnchor();
                  }}
                  onNodesChange={(changes: NodeChange<CanvasFlowNode>[]) => {
                    replaceNodes((current) => applyNodeChanges(changes, current));
                  }}
                  onEdgesChange={(changes: EdgeChange[]) =>
                    setEdges((current) => applyEdgeChanges(changes, current))
                  }
                  connectionRadius={0}
                  connectionLineComponent={connectionLineComponent}
                  isValidConnection={(connection: Connection | Edge) =>
                    connectionAllowed(connection, edgesRef.current)
                  }
                  onConnectStart={(_event, params) => {
                    connectionDrag.current =
                      params.nodeId &&
                      (params.handleType === "source" || params.handleType === "target")
                        ? {
                            nodeID: params.nodeId,
                            handleType: params.handleType,
                            cancelled: false,
                          }
                        : null;
                  }}
                  onConnect={(connection: Connection) => {
                    if (connectionDrag.current) return;
                    void changeReference(connection.source, connection.target, true);
                  }}
                  onConnectEnd={finishConnection}
                  onNodeClick={(event, node) => {
                    cancelConfigurationClick();
                    if (isInteractiveNodeControl(event.target)) return;
                    if (expandedVersionNodeID) {
                      setExpandedVersionNodeID(null);
                    }
                    if (event.detail >= 2) {
                      if (node.type === "text") openTextEditor(node.id);
                      else openViewer(node.id);
                      return;
                    }
                    if (configurationNode === node.id) return;
                    setConfigurationNode(null);
                    configurationClick.current = setTimeout(() => {
                      configurationClick.current = undefined;
                      setConfigurationNode(node.id);
                      scheduleAnchor();
                    }, 240);
                  }}
                  onNodeDoubleClick={(event, node) => {
                    cancelConfigurationClick();
                    if (isInteractiveNodeControl(event.target)) return;
                    if (node.type === "text") {
                      openTextEditor(node.id);
                      return;
                    }
                    openViewer(node.id);
                  }}
                  onNodeContextMenu={(event, node) => {
                    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
                    if (shouldPreserveNativeContextMenu(nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    cancelConfigurationClick();
                    if (!nodesRef.current.find((value) => value.id === node.id)?.selected) {
                      replaceNodes((current) =>
                        current.map((value) => ({
                          ...value,
                          selected: value.id === node.id,
                        })),
                      );
                    }
                    setMenu({
                      kind: "node",
                      anchor: menuPointAnchor(event.clientX, event.clientY),
                      returnFocus: nodeElement(node.id),
                      fallbackFocus: canvas.current,
                      nodeID: node.id,
                      selectedIDs: [node.id],
                      taskLocked: Boolean(node.data.taskLocked),
                    });
                  }}
                  onEdgeContextMenu={(event, edge) => {
                    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
                    if (shouldPreserveNativeContextMenu(nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    setMenu({
                      kind: "edge",
                      anchor: menuPointAnchor(event.clientX, event.clientY),
                      returnFocus: edgeElement(edge.id),
                      fallbackFocus: canvas.current,
                      edgeID: edge.id,
                      source: edge.source,
                      target: edge.target,
                    });
                  }}
                  onSelectionContextMenu={(event, selectedNodes) => {
                    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
                    if (shouldPreserveNativeContextMenu(nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    cancelConfigurationClick();
                    setMenu(
                      selectionMenu(
                        selectedNodes,
                        menuPointAnchor(event.clientX, event.clientY),
                        event.currentTarget instanceof Element
                          ? event.currentTarget
                          : canvas.current,
                      ),
                    );
                  }}
                  onPaneContextMenu={(event) => {
                    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
                    if (shouldPreserveNativeContextMenu(nativeEvent)) {
                      event.stopPropagation();
                      return;
                    }
                    event.preventDefault();
                    setMenu({
                      kind: "pane",
                      anchor: menuPointAnchor(event.clientX, event.clientY),
                      returnFocus: canvas.current,
                      fallbackFocus: canvas.current,
                      clientX: event.clientX,
                      clientY: event.clientY,
                    });
                  }}
                  onPaneClick={() => {
                    setMenu(null);
                    setConfigurationNode(null);
                    setExpandedVersionNodeID(null);
                  }}
                  onMoveStart={(event, value) => {
                    // React Flow reports the first pan-on-scroll tick only as a move start.
                    if (event?.type === "wheel") {
                      onMove(event, value);
                      scheduleAnchor();
                    }
                  }}
                  onMove={(event, value) => {
                    onMove(event, value);
                    scheduleAnchor();
                  }}
                  onNodeDragStart={(_event, node) => {
                    cancelConfigurationClick();
                    if (anchorFrame.current !== null) {
                      cancelAnimationFrame(anchorFrame.current);
                      anchorFrame.current = null;
                    }
                    const promoted = promoteDraggedNodes(node.id);
                    dragSessions.current.set(node.id, { promoted });
                    setConfigurationAnchorPending(true);
                    setDragging(true);
                  }}
                  onNodeDragStop={(_event, node, moved) => {
                    const session = dragSessions.current.get(node.id);
                    dragSessions.current.delete(node.id);
                    if (dragSessions.current.size === 0) {
                      setDragging(false);
                      scheduleAnchor();
                    }
                    const positions = moved.map((value) => ({
                      id: value.id,
                      x: value.position.x,
                      y: value.position.y,
                      z_index:
                        session?.promoted.get(value.id) ??
                        records.current.find((record) => record.node.id === value.id)?.z_index ??
                        value.zIndex ??
                        0,
                    }));
                    if (!positions.length) return;
                    void positionCoordinator.enqueueMove(positions).catch(() => {});
                  }}
                  selectionOnDrag
                  panOnDrag={[0, 1]}
                  multiSelectionKeyCode={["Shift", "Control", "Meta"]}
                  deleteKeyCode={null}
                  minZoom={0.15}
                  maxZoom={2.5}
                  panOnScroll
                  zoomOnScroll
                  zoomOnDoubleClick={false}
                  proOptions={{ hideAttribution: true }}
                  className="flow-canvas"
                  data-testid="flow-canvas"
                >
                  <Background gap={24} color="rgba(255, 255, 255, 0.06)" bgColor="#08090C" />
                  {children}
                </ReactFlow>

                <CanvasToolbar
                  onAdd={(kind) => add(kind)}
                  onImport={() => importLocal()}
                  onOpenLibrary={() => {
                    setMenu(null);
                    setLibraryOpen(true);
                  }}
                />

                {menu ? (
                  <CanvasContextMenu
                    menu={menu}
                    record={nodeMenuRecord}
                    onClose={() => setMenu(null)}
                    onAdd={(kind) =>
                      add(
                        kind,
                        menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined,
                      )
                    }
                    onImportLocal={() =>
                      importLocal(
                        menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined,
                      )
                    }
                    onFitView={() => {
                      void flow.current?.fitView({
                        padding: 0.2,
                        duration: 220,
                      });
                    }}
                    onPreview={openViewer}
                    onMetadata={(nodeID) => openViewer(nodeID, true)}
                    onSaveLibrary={openSaveLibrary}
                    onSavePrompt={openSavePrompt}
                    onReplace={chooseMedia}
                    onExport={exportMedia}
                    onEditText={openTextEditor}
                    onDeleteNodes={(ids) => deleteNodes(ids)}
                    onDeleteSelection={(ids, selectedEdges) => deleteNodes(ids, selectedEdges)}
                    onDisconnect={(source, target) => {
                      void changeReference(source, target, false);
                    }}
                  />
                ) : null}

                {viewer ? (
                  <MediaViewer
                    value={viewer}
                    close={() => setViewer(null)}
                    exportMedia={() => exportViewerMedia(viewer)}
                    onApplyConfigToDraft={
                      viewer.nodeID && viewer.versionID
                        ? (versionID) => applyVersionConfig(viewer.nodeID!, versionID)
                        : undefined
                    }
                  />
                ) : null}
                {configurationNode &&
                selectedAnchor?.nodeID === configurationNode &&
                configurationController ? (
                  <NodeConfiguration
                    key={configurationNode}
                    nodeID={configurationNode}
                    projectID={projectID}
                    anchor={selectedAnchor}
                    controller={configurationController}
                    suspended={dragging || configurationAnchorPending}
                    activeTask={configurationActiveTask}
                    failureTask={configurationFailureTask}
                    pendingTaskAction={configurationPendingTaskAction}
                    onTaskAction={onTaskAction}
                    enqueue={(work) => run(work, false)}
                    close={() => setConfigurationNode(null)}
                    closeCanvasLayer={closeCanvasLayer}
                    registerPromptEditorFlush={registerPromptEditorFlush}
                  />
                ) : null}
                <LibraryModal
                  open={libraryOpen}
                  projectID={projectID}
                  selectedNode={selectedLibraryNode}
                  canvasNodes={libraryCanvasNodes}
                  onOpenChange={setLibraryOpen}
                  onDropAsset={dropLibraryAsset}
                  onDropLibraryItem={dropLibraryItem}
                  onDropPrompt={dropSavedPrompt}
                  onAddLibraryItem={addLibraryItemToCanvas}
                  onAddProjectAsset={addProjectAssetToCanvas}
                  onApplyPrompt={applyLibraryPrompt}
                  onPreview={openLibraryViewer}
                  onPreviewLibraryItem={openLibraryItemViewer}
                  onSaveAsset={openSaveAsset}
                />
                <SaveToLibraryDialog
                  open={Boolean(saveLibrarySource)}
                  projectID={projectID}
                  source={saveLibrarySource}
                  onOpenChange={(next) => {
                    if (!next) setSaveLibrarySource(null);
                  }}
                  onSaved={(item, destination) =>
                    showNotice(
                      destination
                        ? `已保存「${item.name}」到${destination}`
                        : `已保存「${item.name}」到资源库`,
                    )
                  }
                />
                <SavePromptDialog
                  open={Boolean(savePromptSource)}
                  projectID={projectID}
                  sourceNodeID={savePromptSource?.nodeID ?? ""}
                  sourceAssetID={savePromptSource?.assetID ?? ""}
                  nodeKind={savePromptSource?.nodeKind ?? ""}
                  onOpenChange={(next) => {
                    if (!next) setSavePromptSource(null);
                  }}
                  onSaved={(prompt, destination) =>
                    showNotice(
                      destination
                        ? `已保存提示词「${prompt.name}」到${destination}`
                        : `已保存提示词「${prompt.name}」到资源库`,
                    )
                  }
                />
                <AnimatePresence>
                  {editing ? (
                    <TextEditor
                      ref={textEditorRef}
                      key={`${editing.id}-${editing.session}`}
                      nodeID={editing.id}
                      initialBody={editing.body}
                      sourceRect={editing.sourceRect}
                      readOnly={Boolean(
                        nodesRef.current.find((node) => node.id === editing.id)?.data.taskLocked,
                      )}
                      onChange={(body) => saveCoordinator.stageText(editing.id, body)}
                      onFlush={() => saveCoordinator.flushText(editing.id)}
                      onClose={closeTextEditor}
                    />
                  ) : null}
                </AnimatePresence>
                {notice && !error && !positionError && !failedDraftControllers.length ? (
                  <div className="canvas-notice" role="status" data-testid="canvas-notice">
                    {notice}
                  </div>
                ) : null}
                {error || positionError || failedDraftControllers.length ? (
                  <div
                    className="canvas-error"
                    role="alert"
                    data-save-version={draftVersion}
                    data-failed-assets={failedDraftControllers
                      .flatMap(
                        (controller) => controller.snapshot.failedSave?.draft.references ?? [],
                      )
                      .filter((slot) => slot.kind === "independent_asset")
                      .map((slot) => slot.asset_id)
                      .join(",")}
                  >
                    {error && !saveCoordinator.isTrackedDraftFailure(error) ? (
                      <span>{error}</span>
                    ) : null}
                    {positionError ? (
                      <>
                        <span>节点位置保存失败：{positionError}</span>
                        <span className="canvas-error-actions">
                          <button
                            type="button"
                            data-testid="retry-position-save"
                            onClick={() =>
                              void positionCoordinator.retryFailedPositions().catch(() => {})
                            }
                          >
                            重试保存位置
                          </button>
                        </span>
                      </>
                    ) : null}
                    {failedDraftControllers.map((controller) => (
                      <span key={controller.nodeID}>{controller.snapshot.failureError}</span>
                    ))}
                    {failedDraftControllers.length ? (
                      <span className="canvas-error-actions">
                        <button
                          type="button"
                          data-testid="retry-draft-save"
                          onClick={() => void saveCoordinator.retryFailedDrafts()}
                        >
                          重试保存
                        </button>
                        <button
                          type="button"
                          data-testid="discard-draft-save"
                          onClick={() => void saveCoordinator.discardFailedDrafts()}
                        >
                          放弃未保存修改
                        </button>
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </NodeResizeContext>
          </PlaybackSuspensionContext>
        </EditingTextContext>
      </TextDocumentContext>
    </VersionSelectorContext>
  );
}

function isInteractiveNodeControl(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        "button,input,textarea,select,[role='slider'],[contenteditable='true'],.react-flow__handle,.react-flow__node .nodrag,.version-selector,.version-switch-dialog",
      ),
    )
  );
}

function visibleCanvasCenter(canvas: HTMLElement | null) {
  const bounds = canvas?.getBoundingClientRect();
  if (!bounds) {
    return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }
  return {
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
  };
}

function defaultNodePlacement(flow: FlowInstance, canvas: HTMLElement | null, count: number) {
  const canvasBounds = canvas?.getBoundingClientRect();
  const legacy = defaultNodePosition(count);
  if (canvasBounds) {
    const topLeft = flow.flowToScreenPosition(legacy);
    const bottomRight = flow.flowToScreenPosition({
      x: legacy.x + defaultNodeSize.width,
      y: legacy.y + defaultNodeSize.height,
    });
    if (
      topLeft.x >= canvasBounds.left + 16 &&
      topLeft.y >= canvasBounds.top + 16 &&
      bottomRight.x <= canvasBounds.right - 16 &&
      bottomRight.y <= canvasBounds.bottom - 16
    ) {
      return legacy;
    }
  }
  const screenCenter = visibleCanvasCenter(canvas);
  const placementOffsets = window.innerWidth >= 760 ? widePlacementOffsets : narrowPlacementOffsets;
  const slot = placementOffsets[count % placementOffsets.length]!;
  const zoom = flow.getZoom();
  const nodeScreenWidth = defaultNodeSize.width * zoom;
  const nodeScreenHeight = defaultNodeSize.height * zoom;
  let targetScreenX = screenCenter.x + slot.x - nodeScreenWidth / 2;
  let targetScreenY = screenCenter.y + slot.y - nodeScreenHeight / 2;
  if (canvasBounds) {
    const minScreenX = canvasBounds.left + 16;
    const maxScreenX = Math.max(minScreenX, canvasBounds.right - 16 - nodeScreenWidth);
    const minScreenY = canvasBounds.top + 16;
    const maxScreenY = Math.max(minScreenY, canvasBounds.bottom - 16 - nodeScreenHeight);
    targetScreenX = Math.min(Math.max(targetScreenX, minScreenX), maxScreenX);
    targetScreenY = Math.min(Math.max(targetScreenY, minScreenY), maxScreenY);
  }
  return flow.screenToFlowPosition({
    x: targetScreenX,
    y: targetScreenY,
  });
}

function defaultNodePosition(count: number) {
  return {
    x: 100 + (count % 3) * 280,
    y: 100 + Math.floor(count / 3) * 190,
  };
}

function isNodeKind(value: string): value is NodeKind {
  return value === "text" || value === "image" || value === "video" || value === "audio";
}

function errorMessage(error: unknown) {
  return translateLibraryError(error, "媒体操作失败，请重试");
}
