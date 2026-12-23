import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from "react";
import type { Viewport } from "@xyflow/react";
import type { FileDrop } from "mygo-runtime";
import { createStore } from "zustand/vanilla";
import { api, type CanvasNode, type NodeLayout, type NodeVersion } from "@/api/client";
import {
  discardFailedEntityWrite,
  discardFailedEntityWritesNotIn,
  enqueueEntityWrite,
  flushAllEntityWriters,
  flushEntityWriter,
  retryFailedEntityWrites,
  useFailedEntityWrites,
} from "@/api/useEntityWriter";
import type { NodeKind } from "@/components/nodeKinds";
import { useMediaExport } from "@/components/shared/mediaExport";
import {
  DEFAULT_CANVAS_NOTICE_DURATION_MS,
  type CanvasNodeProjectionMap,
  CanvasNotice,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  CanvasOverlaySlotProps,
  CanvasReadState,
  HighlightedReferenceEdge,
  SavePromptSource,
  SaveToLibrarySource,
  SelectedNodeAnchor,
  ViewerMedia,
} from "@/components/shared/workspaceContracts";
import { SerialQueue } from "@/lib/asyncQueue";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";
import {
  blocksCanvasSpaceShortcut,
  blocksCanvasToolShortcut,
  hasBlockingOverlay,
  hasOpenEscapeLayer,
  isInsideCanvasSearch,
  isInsideConfigurationDock,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import {
  createCanvasAssetActions,
  createCanvasNodeActions,
  errorMessage,
  taskLockedContentMessage,
  useCanvasInteractions,
  type TextEditingSession,
} from "./canvasAssetActions";
import { netAggregateSourceIDs } from "./aggregateSources";
import { filterInteractiveSelectedEdges } from "./canvasConnectionVisibility";
import { createCanvasConnectionLine, type ConnectionDragState } from "./CanvasConnection";
import { createCanvasKeyboardMenu, type CanvasMenu } from "./CanvasContextMenu";
import { decideCanvasCaptureShortcut, decideCanvasToolShortcut } from "./canvasShortcuts";
import {
  canvasStore,
  createCanvasLayoutSaver,
  createTextSaver,
  useCanvasStore,
  type ActiveLayoutOverlay,
  type CanvasProjectSyncHandle,
  type DragSession,
} from "./canvasStore";
import { effectiveCanvasToolMode } from "./canvasToolMode";
import { CanvasSurface, type BatchExportLaunchRequest } from "./canvasSurface";
import {
  CanvasConnectionVisibilityContext,
  CanvasResizeContext,
  CanvasSearchContext,
  type ExpandedVersionStoreState,
  type SelectedNodeStore,
  type VersionSelectorContextValue,
} from "./contexts";
import { createCanvasVersionOperations } from "./configOverwritePreview";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";
import type { TextEditorHandle } from "./TextEditor";
import { useCanvasAnchor } from "./useCanvasAnchor";
import { useCanvasNodeResize } from "./useCanvasNodeResize";
import {
  useCanvasConnectionVisibility,
  type CanvasConnectionVisibilityFocusContext,
} from "./useCanvasConnectionVisibility";
import { useCanvasNodeFocus } from "./useCanvasNodeFocus";
import { useCanvasNodeNaming } from "./useCanvasNodeNaming";
import { useCanvasSearch } from "./useCanvasSearch";
import { useConfigOverwriteUi } from "./useConfigOverwriteUi";
import { useProjectHistory } from "./useProjectHistory";
import { useCanvasPlayback } from "./usePlaybackLifecycle";
import { useViewerBranchHandoff } from "./useViewerBranchHandoff";
import { useVersionDragBranch } from "./useVersionDragBranch";

export type { SelectedNodeAnchor };

export interface CanvasHandle {
  focusNode: (nodeID: string, options?: { openConfig?: boolean }) => boolean;
  flushPending: () => Promise<void>;
}

export interface CanvasProps {
  ref?: Ref<CanvasHandle>;
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  onNodeProjectionChange: (projection: CanvasNodeProjectionMap) => void;
  onCanvasReadStateChange: (state: CanvasReadState) => void;
  onFocusNode: (nodeID: string) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  renderOverlays?: (slot: CanvasOverlaySlotProps) => ReactNode;
  children: ReactNode;
}

export function normalizeCanvasShiftWheel(event: WheelEvent): void {
  const target = event.target;
  if (
    !event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    !(target instanceof Element) ||
    !target.closest(".react-flow__renderer") ||
    target.closest(".nowheel")
  ) {
    return;
  }

  // React Flow replaces deltaX with deltaY when Shift is held on Linux.
  // WebKitGTK can already deliver the movement on deltaX.
  const deltaX = event.deltaX || event.deltaY;
  if (!deltaX) return;

  event.preventDefault();
  event.stopPropagation();
  target.dispatchEvent(
    new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: event.clientX,
      clientY: event.clientY,
      deltaMode: event.deltaMode,
      deltaX,
    }),
  );
}

export function projectViewerMedia(
  viewer: ViewerMedia | null,
  nodes: readonly CanvasFlowNode[],
): ViewerMedia | null {
  if (!viewer?.nodeID) return viewer;
  const node = nodes.find((candidate) => candidate.id === viewer.nodeID);
  if (!node) return viewer;
  const selectedVersionID = node.data.selectedVersionID;
  const taskLocked = Boolean(node.data.taskLocked);
  if (viewer.selectedVersionID === selectedVersionID && Boolean(viewer.taskLocked) === taskLocked) {
    return viewer;
  }
  return { ...viewer, selectedVersionID, taskLocked };
}

export function projectViewerVersions(
  viewer: ViewerMedia | null,
  nodeID: string,
  versions: readonly NodeVersion[],
): ViewerMedia | null {
  if (!viewer || viewer.nodeID !== nodeID || viewer.versions === undefined) return viewer;
  if (
    viewer.versions.length === versions.length &&
    viewer.versions.every((version, index) => {
      const other = versions[index];
      return (
        version.id === other?.id &&
        version.version_number === other.version_number &&
        version.output_asset_id === other.output_asset_id &&
        version.media?.media_url === other.media?.media_url
      );
    })
  ) {
    return viewer;
  }
  return { ...viewer, versions: [...versions] };
}

const EMPTY_LIBRARY_NODES: CanvasOverlaySlotProps["libraryCanvasNodes"] = [];

export const Canvas = memo(function Canvas(props: CanvasProps): ReactElement {
  const {
    ref,
    projectID,
    viewport,
    taskView,
    pendingTaskActions,
    taskActionErrors,
    taskActionNotices,
    onTaskAction,
    onDismissTaskActionError,
    onMove,
    onNodeProjectionChange,
    onCanvasReadStateChange,
    onFocusNode,
    onSelectionAnchorChange,
    renderOverlays,
    children,
  } = props;

  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<FlowInstance | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const nodes = useCanvasStore((state) => state.nodes);
  const edges = useCanvasStore((state) => state.edges);
  const storeRecords = useCanvasStore((state) => state.records);
  const nodeProjection = useCanvasStore((state) => state.nodeProjection);
  const canvasReadState = useCanvasStore((state) => state.readState);
  const toolMode = useCanvasStore(effectiveCanvasToolMode);
  const failedEntityWrites = useFailedEntityWrites();
  const nodesRef = useRef<CanvasFlowNode[]>(nodes);
  const edgesRef = useRef(edges);
  const records = useRef<CanvasNode[]>(storeRecords as CanvasNode[]);
  nodesRef.current = nodes;
  edgesRef.current = edges;
  records.current = storeRecords as CanvasNode[];

  useEffect(() => {
    const syncRefs = () => {
      const state = canvasStore.getState();
      nodesRef.current = state.nodes;
      edgesRef.current = state.edges;
      records.current = state.records as CanvasNode[];
    };
    syncRefs();
    return canvasStore.subscribe(syncRefs);
  }, []);

  const [menu, setMenu] = useState<CanvasMenu | null>(null);
  const [error, setError] = useState("");
  const [positionError, setPositionError] = useState("");
  const [notice, setNotice] = useState<CanvasNotice | null>(null);
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const [highlightedReferenceEdge, setHighlightedReferenceEdge] =
    useState<HighlightedReferenceEdge | null>(null);
  useEffect(() => {
    setHighlightedReferenceEdge(null);
  }, [configurationNode]);
  const expandedStore = useMemo(
    () => createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
    [],
  );
  const selectedNodeStore = useMemo<SelectedNodeStore>(
    () => createStore(() => ({ selectedNodeID: null })),
    [],
  );
  const getExpandedVersionNodeID = useCallback(
    () => expandedStore.getState().expandedNodeID,
    [expandedStore],
  );
  const setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>> = useCallback(
    (update) => {
      const current = expandedStore.getState().expandedNodeID;
      const next = typeof update === "function" ? update(current) : update;
      if (current === next) return;
      expandedStore.setState({ expandedNodeID: next });
    },
    [expandedStore],
  );
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [selectedAnchor, setSelectedAnchor] = useState<SelectedNodeAnchor | null>(null);
  const [configurationAnchorPending, setConfigurationAnchorPending] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [batchExportRequest, setBatchExportRequest] = useState<BatchExportLaunchRequest | null>(
    null,
  );
  const [saveLibrarySource, setSaveLibrarySource] = useState<SaveToLibrarySource | null>(null);
  const [savePromptSource, setSavePromptSource] = useState<SavePromptSource | null>(null);
  const [dragging, setDragging] = useState(false);
  const focusContextRef = useRef<CanvasConnectionVisibilityFocusContext>({
    configurationNodeID: null,
    dragging: false,
    panning: false,
    wheelPanning: false,
  });
  focusContextRef.current.configurationNodeID = configurationNode;
  focusContextRef.current.dragging = dragging;
  const [editing, setEditing] = useState<TextEditingSession | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});

  const connectionDrag = useRef<ConnectionDragState | null>(null);
  const aggregateDragRef = useRef(false);
  const dragSessions = useRef(new Map<string, DragSession>());
  const nextZIndex = useRef(1);
  const selectedID = useRef<string | null>(null);
  const selectedType = useRef<NodeKind | null>(null);
  const anchorFrame = useRef<number | null>(null);
  const editorRequest = useRef(0);
  const editorSession = useRef(0);
  const editingID = useRef<string | null>(null);
  const textEditorRef = useRef<TextEditorHandle | null>(null);
  const anchorCallback = useRef(onSelectionAnchorChange);
  const noticeTimer = useRef<number | undefined>(undefined);
  const audioDrawerHeights = useRef(new Map<string, number>());
  const desktopDropRef = useRef<(drop: FileDrop) => void>(() => {});
  const taskViewRef = useRef(taskView);
  const promptEditorFlushRef = useRef<(() => void) | null>(null);
  const syncHandleRef = useRef<CanvasProjectSyncHandle | null>(null);
  const discardNodeFeedbackRef = useRef<(nodeID: string) => void>(() => {});
  const fileDialogOpenRef = useRef(false);
  const cancelActiveResizeRef = useRef<() => boolean>(() => false);
  const cancelIfResizeNodeRef = useRef<(nodeID: string) => void>(() => {});
  const getActiveResizeOverlayRef = useRef<(nodeID: string) => ActiveLayoutOverlay | undefined>(
    () => undefined,
  );

  taskViewRef.current = taskView;
  editingID.current = editing?.id ?? null;
  anchorCallback.current = onSelectionAnchorChange;

  const playback = useCanvasPlayback();
  const mediaExport = useMediaExport();
  const connectionLineComponent = useMemo(() => createCanvasConnectionLine(connectionDrag), []);

  useEffect(() => {
    onNodeProjectionChange(nodeProjection);
  }, [nodeProjection, onNodeProjectionChange]);

  useEffect(() => {
    const element = canvas.current;
    element?.addEventListener("wheel", normalizeCanvasShiftWheel, {
      capture: true,
      passive: false,
    });
    return () => element?.removeEventListener("wheel", normalizeCanvasShiftWheel, true);
  }, []);

  useEffect(() => {
    if (
      menu &&
      (viewer ||
        editing ||
        libraryOpen ||
        batchExportRequest !== null ||
        saveLibrarySource ||
        savePromptSource)
    ) {
      setMenu(null);
    }
  }, [batchExportRequest, editing, libraryOpen, menu, saveLibrarySource, savePromptSource, viewer]);

  useEffect(() => {
    onCanvasReadStateChange(canvasReadState);
  }, [canvasReadState, onCanvasReadStateChange]);

  const dismissNotice = useCallback(() => {
    if (noticeTimer.current !== undefined) {
      window.clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    setNotice(null);
  }, []);

  const showNotice = useCallback(
    (text: string, target?: CanvasNoticeTarget, options?: CanvasNoticeOptions) => {
      setError("");
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
        noticeTimer.current = undefined;
      }
      const rawDuration = options?.durationMs ?? DEFAULT_CANVAS_NOTICE_DURATION_MS;
      const durationMs = Number.isFinite(rawDuration)
        ? Math.max(0, rawDuration)
        : DEFAULT_CANVAS_NOTICE_DURATION_MS;
      if (durationMs === 0) {
        setNotice(null);
        return;
      }
      const next: CanvasNotice = { message: text };
      if (target) next.target = target;
      if (options?.renderMessage) next.renderMessage = options.renderMessage;
      setNotice(next);
      noticeTimer.current = window.setTimeout(() => {
        setNotice(null);
        noticeTimer.current = undefined;
      }, durationMs);
    },
    [],
  );

  useEffect(
    () => () => {
      if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const replaceNodes = useCallback((update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => {
    canvasStore.getState().updateNodes(update);
  }, []);

  const isTaskLocked = useCallback(
    (nodeID: string) => taskViewRef.current.lockedNodeIDs.has(nodeID),
    [],
  );

  const rejectTaskLockedContentChange = useCallback(
    (nodeID: string) => {
      if (!isTaskLocked(nodeID)) return false;
      setError(taskLockedContentMessage());
      return true;
    },
    [isTaskLocked],
  );

  const [dismissedLengthTaskIDs, setDismissedLengthTaskIDs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const dismissNodeLengthHint = useCallback((nodeID: string) => {
    const latest = taskViewRef.current.latestTaskByNode.get(nodeID);
    if (latest?.status !== "succeeded" || latest.finish_reason !== "length") return;
    setDismissedLengthTaskIDs((current) => {
      if (current.has(latest.id)) return current;
      const next = new Set(current);
      next.add(latest.id);
      return next;
    });
  }, []);
  const effectiveLatestTaskByNode = useMemo(() => {
    if (dismissedLengthTaskIDs.size === 0) return taskView.latestTaskByNode;
    const next = new Map(taskView.latestTaskByNode);
    for (const [nodeID, task] of next) {
      if (dismissedLengthTaskIDs.has(task.id)) {
        next.set(nodeID, { ...task, finish_reason: "" });
      }
    }
    return next;
  }, [dismissedLengthTaskIDs, taskView.latestTaskByNode]);

  useEffect(() => {
    canvasStore.getState().applyTaskView({
      lockedNodeIDs: taskView.lockedNodeIDs,
      nodeDisplayTaskByNode: taskView.nodeDisplayTaskByNode,
      latestTaskByNode: effectiveLatestTaskByNode,
    });
  }, [effectiveLatestTaskByNode, taskView]);

  const bumpTextRevision = useCallback((nodeID: string) => {
    setTextRevisions((current) => ({ ...current, [nodeID]: (current[nodeID] ?? 0) + 1 }));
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
      discardFailedEntityWritesNotIn(liveNodeIDs);
    },
    [closeMatchingNodeUI],
  );

  const queue = useMemo(
    () => new SerialQueue((cause) => setError(errorMessage(cause))),
    [projectID],
  );

  const textSaver = useMemo(
    () =>
      createTextSaver({
        queue,
        isTaskLocked,
        onError: setError,
        clearErrorIfCurrent: (message) =>
          setError((current) => (current === message ? "" : current)),
        onRevisionChange: (nodeID) => {
          dismissNodeLengthHint(nodeID);
          bumpTextRevision(nodeID);
        },
      }),
    [bumpTextRevision, dismissNodeLengthHint, isTaskLocked, queue],
  );

  const layoutSaver = useMemo(
    () =>
      createCanvasLayoutSaver({
        projectID,
        queue,
        dragSessions,
        getActiveGestureOverlay: (nodeID) => getActiveResizeOverlayRef.current(nodeID),
        onApplySavedLayouts: (layouts) => {
          syncHandleRef.current?.applySavedLayouts(layouts);
        },
        onError: setPositionError,
      }),
    [projectID, queue],
  );

  useEffect(() => () => textSaver.clearTimers(), [textSaver]);

  useEffect(() => {
    const sync = canvasStore.getState().startProjectSync({
      projectID,
      queue,
      getNextZIndex: () => nextZIndex.current,
      setNextZIndex: (next) => {
        nextZIndex.current = next;
      },
      invalidateCleanTextBody: (nodeID) => textSaver.invalidateCleanTextBody(nodeID),
      discardTextState: (nodeID) => textSaver.discardTextState(nodeID),
      discardNode: (nodeID) => layoutSaver.discardNode(nodeID),
      onNodeDeleted: (nodeID) => {
        cancelIfResizeNodeRef.current(nodeID);
        audioDrawerHeights.current.delete(nodeID);
        discardFailedEntityWrite(nodeID);
        discardNodeFeedbackRef.current(nodeID);
        if (editingID.current === nodeID) editorRequest.current += 1;
        closeMatchingNodeUI((candidate) => candidate === nodeID);
      },
      pruneNodeUI,
    });
    syncHandleRef.current = sync;
    sync.enqueueInitialLoad();
    return () => {
      sync.dispose();
      if (syncHandleRef.current === sync) syncHandleRef.current = null;
    };
  }, [closeMatchingNodeUI, layoutSaver, projectID, pruneNodeUI, queue, textSaver]);

  useEffect(() => () => canvasStore.getState().reset(), [projectID]);

  const reloadCanvas = useCallback(async (changedNodeID?: string): Promise<void> => {
    await syncHandleRef.current?.reload(changedNodeID);
  }, []);

  const applySavedLayouts = useCallback((layouts: readonly NodeLayout[]) => {
    syncHandleRef.current?.applySavedLayouts(layouts);
  }, []);

  const run = useCallback(
    <Value,>(work: () => Promise<Value>, reportError = true): Promise<Value> =>
      queue.enqueue(work, reportError),
    [queue],
  );

  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlushRef.current = flush;
  }, []);

  const flushPendingCanvasLayouts = useCallback(async () => {
    cancelActiveResizeRef.current();
    await layoutSaver.flushPendingLayouts();
  }, [layoutSaver]);

  const flushAllPending = useCallback(async () => {
    cancelActiveResizeRef.current();
    promptEditorFlushRef.current?.();
    textEditorRef.current?.flushPendingComposition();
    await Promise.all([
      textSaver.flushAllText(),
      layoutSaver.flushPendingLayouts(),
      flushAllEntityWriters(),
    ]);
    await queue.waitTail();
  }, [layoutSaver, queue, textSaver]);

  useEffect(() => canvasStore.getState().registerPreUndoFlush(flushAllPending), [flushAllPending]);

  const { undo, redo } = useProjectHistory({
    projectID,
    queue,
    reloadCanvas,
    applySavedLayouts,
    showNotice,
    setError,
    dismissNodeLengthHint,
  });

  const connectionVisibility = useCanvasConnectionVisibility({
    projectID,
    canvas,
    onClearSelectedEdges: () => canvasStore.getState().clearSelectedEdges(),
    focusContextRef,
    expandedStore,
    getReducedMotion: () => reducedMotion,
  });

  const commitAggregateReferences = useCallback(
    async (sourceIDs: string[], targetID: string): Promise<void> => {
      await run(async () => {
        // 延迟刷新期间可能有重复或部分重叠的批量提交，队列内按最新边集合复算净增
        const netIDs = netAggregateSourceIDs(sourceIDs, canvasStore.getState().edges, targetID);
        if (netIDs.length === 0) return;
        // 先排空 IME 组合与目标节点未提交配置，避免迟到的配置保存覆盖刚写入的连线
        promptEditorFlushRef.current?.();
        textEditorRef.current?.flushPendingComposition();
        await flushEntityWriter(targetID);
        await enqueueEntityWrite(targetID, () => api.nodes.addNodeReferences(netIDs, targetID));
        await reloadCanvas(targetID);
        connectionVisibility.revealCreatedEdges(netIDs, targetID);
      });
    },
    [connectionVisibility.revealCreatedEdges, reloadCanvas, run],
  );

  const configOverwriteUi = useConfigOverwriteUi({
    projectID,
    queue,
    hasOpenViewer: Boolean(viewer),
    reloadCanvas,
    showNotice,
    setError,
  });
  discardNodeFeedbackRef.current = configOverwriteUi.discardNodeFeedback;

  const versionOps = useMemo(
    () =>
      createCanvasVersionOperations({
        projectID,
        getFlow: () => flow.current,
        enqueue: run,
        isTaskLocked,
        reloadCanvas,
        onCollapseVersionUI: (nodeID) => {
          setExpandedVersionNodeID((current) => (current === nodeID ? null : current));
          audioDrawerHeights.current.delete(nodeID);
        },
        onNotice: showNotice,
        onError: setError,
        confirmConfigOverwrite: configOverwriteUi.confirmConfigOverwrite,
        onConfigApplied: configOverwriteUi.onConfigApplied,
        onVersionApplyError: configOverwriteUi.onVersionApplyError,
        onClearVersionApplyError: configOverwriteUi.clearNodeVersionApplyError,
        allocateCommitSeq: configOverwriteUi.allocateCommitSeq,
      }),
    [
      configOverwriteUi.allocateCommitSeq,
      configOverwriteUi.clearNodeVersionApplyError,
      configOverwriteUi.confirmConfigOverwrite,
      configOverwriteUi.onConfigApplied,
      configOverwriteUi.onVersionApplyError,
      isTaskLocked,
      projectID,
      reloadCanvas,
      run,
      setExpandedVersionNodeID,
      showNotice,
    ],
  );

  const versionDrag = useVersionDragBranch(canvas, flow, toolMode, versionOps.branchVersionToNode);

  const anchor = useCanvasAnchor({
    dragSessions,
    anchorCallback,
    anchorFrame,
    setConfigurationAnchorPending,
    selectedID,
    selectedType,
    canvas,
    flow,
    configurationNode,
    setSelectedAnchor,
    audioDrawerHeights,
    setExpandedVersionNodeID,
    setConfigurationNode,
    nodes,
    nodesRef,
    selectedNodeStore,
    viewport,
  });

  const { scheduleAnchor, openConfigurationNode } = anchor;

  const canvasResize = useCanvasNodeResize({
    flow,
    layoutSaver,
    toolMode,
    anchorFrame,
    scheduleAnchor,
  });
  cancelActiveResizeRef.current = canvasResize.cancelActiveResize;
  cancelIfResizeNodeRef.current = canvasResize.cancelIfNode;
  getActiveResizeOverlayRef.current = canvasResize.getActiveResizeOverlay;
  const effectiveDragging = dragging || canvasResize.resizing;
  focusContextRef.current.dragging = effectiveDragging;

  const { centerAndSelectNode, handoffFocusToNodeCard, focusNode, scheduleOnboardingFocus } =
    useCanvasNodeFocus({
      canvas,
      flow,
      hasNodes: nodes.length > 0,
      reducedMotion,
      openConfigurationNode,
      setConfigurationNode,
      setExpandedVersionNodeID,
    });

  const {
    context: searchContext,
    openSearch,
    closeSearch,
    searchComposingRef,
  } = useCanvasSearch({
    projectID,
    canvas,
    flow,
    nodes,
    centerAndSelectNode,
    handoffFocusToNodeCard,
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && cancelActiveResizeRef.current()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (versionDrag.handleCaptureKeyDown(event)) return;
      if (event.key === "Escape" && (connectionDrag.current || aggregateDragRef.current)) return;
      const decision = decideCanvasCaptureShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        insideNodeNameEditor: () =>
          event.target instanceof Element && Boolean(event.target.closest(".node-name-editor")),
        hasCanvasLayer: () => Boolean(configurationNode || expandedStore.getState().expandedNodeID),
        isConnectionDragging: () => Boolean(connectionDrag.current || aggregateDragRef.current),
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideSearchBar: () => isInsideCanvasSearch(event.target),
        isSearchOpen: () => searchContext.store.getState().open,
        isSearchComposing: () => searchComposingRef.current,
      });
      if (decision.kind === "block_penetration") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (decision.kind === "execute_canvas_action") {
        switch (decision.action) {
          case "close_canvas_layer":
            event.preventDefault();
            event.stopPropagation();
            setExpandedVersionNodeID(null);
            setConfigurationNode(null);
            return;
          case "open_search":
            event.preventDefault();
            event.stopPropagation();
            openSearch();
            return;
          case "close_search":
            event.preventDefault();
            event.stopPropagation();
            closeSearch();
            return;
        }
      }
      if (event.key === "Escape" && isImeComposingKeyEvent(event, searchComposingRef.current)) {
        return;
      }

      const toolDecision = decideCanvasToolShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        blocksToolKey: () => blocksCanvasToolShortcut(event.target),
        blocksSpaceKey: () => blocksCanvasSpaceShortcut(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        hasCanvasLayer: () => Boolean(configurationNode || expandedStore.getState().expandedNodeID),
        hasSelection: () => {
          const state = canvasStore.getState();
          return (
            state.nodes.some((node) => node.selected) ||
            filterInteractiveSelectedEdges(state.edges, connectionVisibility.isEdgeInteractive)
              .length > 0
          );
        },
        toolMode: canvasStore.getState().toolMode,
        spacePanActive: canvasStore.getState().spacePanActive,
      });
      if (toolDecision.kind === "delegate_to_editor") return;
      event.preventDefault();
      event.stopPropagation();
      switch (toolDecision.action) {
        case "set_select":
          canvasStore.getState().setToolMode("select");
          return;
        case "set_hand":
          canvasStore.getState().setToolMode("hand");
          return;
        case "activate_space_pan":
          canvasStore.getState().setSpacePanActive(true);
          return;
        case "clear_selection":
          canvasStore.getState().clearSelection();
          setExpandedVersionNodeID(null);
          setConfigurationNode(null);
          return;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [
    closeSearch,
    configurationNode,
    connectionVisibility.isEdgeInteractive,
    expandedStore,
    openSearch,
    searchComposingRef,
    searchContext.store,
    setConfigurationNode,
    setExpandedVersionNodeID,
    versionDrag.handleCaptureKeyDown,
  ]);

  useEffect(() => {
    const releaseSpacePan = () => {
      const state = canvasStore.getState();
      if (state.spacePanActive) state.setSpacePanActive(false);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === " " || event.key === "Spacebar") releaseSpacePan();
    };
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", releaseSpacePan);
    return () => {
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", releaseSpacePan);
    };
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focusNode: (nodeID, options) => focusNode(nodeID, { openConfig: options?.openConfig }),
      flushPending: flushAllPending,
    }),
    [flushAllPending, focusNode],
  );

  const notifyNodeResize = useCallback(
    (nodeID: string) => {
      if (selectedID.current === nodeID) scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const textDocuments = useMemo(
    () => ({
      body: (id: string) => textSaver.getTextBody(id),
      change: (id: string, body: string) => textSaver.stageText(id, body),
      flush: (id: string) => textSaver.flushText(id),
      revision: (id: string) => textRevisions[id] ?? 0,
      reportLoadedBody: (id: string, body: string | undefined) =>
        textSaver.setLoadedTextBody(id, body),
    }),
    [textRevisions, textSaver],
  );

  const playbackSuspension = useMemo(
    () => ({
      suspended: Boolean(viewer || editing),
      selectedNodeStore,
      arbitrator: playback.arbitrator,
      registerFocusListener: playback.registerFocusListener,
      registerPauseHandler: playback.registerPauseHandler,
    }),
    [
      editing,
      playback.arbitrator,
      playback.registerFocusListener,
      playback.registerPauseHandler,
      selectedNodeStore,
      viewer,
    ],
  );

  const assetActions = createCanvasAssetActions({
    setMenu,
    run,
    flow,
    canvas,
    records,
    projectID,
    reloadCanvas,
    showNotice,
    isTaskLocked,
    setError,
    confirmConfigOverwrite: configOverwriteUi.confirmConfigOverwrite,
    onConfigApplied: configOverwriteUi.onConfigApplied,
    onVersionApplyError: configOverwriteUi.onVersionApplyError,
    onClearVersionApplyError: configOverwriteUi.clearNodeVersionApplyError,
    allocateCommitSeq: configOverwriteUi.allocateCommitSeq,
  });

  const nodeActions = createCanvasNodeActions({
    projectID,
    rejectTaskLockedContentChange,
    canvas,
    run,
    records,
    replaceMedia: assetActions.replaceMedia,
    setMenu,
    createMedia: assetActions.createMedia,
    setConfigurationNode,
    setEditing,
    setViewer,
    isTaskLocked,
    textSaver,
    setSaveLibrarySource,
    setError,
    setSavePromptSource,
    editorRequest,
    bumpTextRevision,
    editorSession,
    editing,
    taskViewRef,
    audioDrawerHeights,
    closeMatchingNodeUI,
    reloadCanvas,
    edgesRef,
    connectionVisibility,
    connectionDrag,
    exportCoordinator: mediaExport.controller,
    fileDialogOpen: fileDialogOpenRef,
    flushPendingLayouts: flushPendingCanvasLayouts,
  });

  const interactions = useCanvasInteractions({
    nodesRef,
    edges,
    isEdgeInteractive: connectionVisibility.isEdgeInteractive,
    deleteNodes: nodeActions.deleteNodes,
    undo: async () => {
      await undo();
    },
    redo: async () => {
      await redo();
    },
    isTaskLocked,
    setError,
    records,
    run,
    fillEmptyMedia: assetActions.fillEmptyMedia,
    createMedia: assetActions.createMedia,
    replaceMedia: assetActions.replaceMedia,
    canvas,
    desktopDropRef,
    nextZIndex,
    replaceNodes,
  });

  const keyboardMenu = createCanvasKeyboardMenu({
    canvas,
    edges,
    taskViewRef,
    nodesRef,
    setMenu,
    isEdgeInteractive: connectionVisibility.isEdgeInteractive,
    getTextBody: textSaver.getReadableTextBody,
  });
  const nodeNaming = useCanvasNodeNaming({
    canvas,
    records,
    storeRecords,
    reloadCanvas,
    run,
  });

  const versionActionRef = useRef({
    setExpandedVersion: anchor.setExpandedVersion,
    versionOps,
    openViewer: nodeActions.openViewer,
    resizeAudioDrawer: anchor.resizeAudioDrawer,
  });
  versionActionRef.current = {
    setExpandedVersion: anchor.setExpandedVersion,
    versionOps,
    openViewer: nodeActions.openViewer,
    resizeAudioDrawer: anchor.resizeAudioDrawer,
  };

  // Context 值在画布生命周期内保持恒定引用，展开态由节点级 Zustand store 细粒度订阅
  const versionSelectorContext = useMemo<VersionSelectorContextValue>(
    () => ({
      expandedStore,
      setExpandedNodeID: (nodeID) => versionActionRef.current.setExpandedVersion(nodeID),
      onRequestSwitchVersion: (nodeID, version, applyConfig, previewPlan) =>
        applyConfig
          ? versionActionRef.current.versionOps.switchVersionAndApplyConfig(
              nodeID,
              version,
              previewPlan,
            )
          : versionActionRef.current.versionOps.switchVersion(nodeID, version),
      onPreviewVersionConfig: (nodeID, versionID) =>
        versionActionRef.current.versionOps.previewVersionConfig(nodeID, versionID),
      onApplyVersionConfig: (nodeID, versionID) =>
        versionActionRef.current.versionOps.applyVersionConfig(nodeID, versionID),
      onBranchVersion: (nodeID, version, options) =>
        versionActionRef.current.versionOps.branchVersionToNode(nodeID, version, options),
      onStartVersionDrag: versionDrag.startDrag,
      onDeleteVersion: (nodeID, versionID) =>
        versionActionRef.current.versionOps.deleteGenerationVersion(nodeID, versionID),
      onRetryVersionConfig: (nodeID, version, previewPlan) =>
        versionActionRef.current.versionOps.retryVersionConfig(nodeID, version, previewPlan),
      onRetryVersionCanvasReload: (nodeID) =>
        versionActionRef.current.versionOps.retryVersionCanvasReload(nodeID),
      onOpenVersionViewer: (nodeID, versionID, versions, selectedVersionID, returnFocus) =>
        versionActionRef.current.openViewer(nodeID, false, {
          versionID,
          versions,
          selectedVersionID,
          returnFocus,
        }),
      onVersionListChange: (nodeID, versions) => {
        setViewer((current) => projectViewerVersions(current, nodeID, versions));
      },
      onAudioDrawerResize: (nodeID, bottom) =>
        versionActionRef.current.resizeAudioDrawer(nodeID, bottom),
    }),
    [expandedStore],
  );

  const selectedLibraryNode = useMemo(() => {
    if (!libraryOpen) return undefined;
    const selected = nodes.filter((node) => node.selected);
    if (selected.length !== 1) return undefined;
    const match = selected[0]!;
    return {
      nodeID: match.id,
      type: match.type ?? "image",
      taskLocked: Boolean(match.data.taskLocked),
    };
  }, [libraryOpen, nodes]);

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

  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
    : undefined;
  const configurationLatestTask = configurationNode
    ? effectiveLatestTaskByNode.get(configurationNode)
    : undefined;
  const configurationDisplayTask = configurationNode
    ? taskView.nodeDisplayTaskByNode.get(configurationNode)
    : undefined;
  const configurationFailureTask =
    configurationDisplayTask?.status === "failed" ? configurationDisplayTask : null;
  const configurationTaskFeedback = configurationTaskActionFeedback(
    configurationNode,
    taskView,
    pendingTaskActions,
    taskActionErrors,
  );
  const configurationTaskActionNotice = configurationTaskFeedback.task
    ? taskActionNotices[configurationTaskFeedback.task.id]
    : undefined;

  const detachedPromptFailures = useMemo(() => {
    const entries = Object.values(failedEntityWrites);
    if (entries.length === 0) return [];
    const liveIDs = new Set(storeRecords.map((record) => record.node.id));
    return entries.filter(
      (entry) => entry.entityID !== configurationNode && liveIDs.has(entry.entityID),
    );
  }, [configurationNode, failedEntityWrites, storeRecords]);

  const hasBottomViewer = Boolean(viewer);
  const branchVersionToNode = useViewerBranchHandoff(
    projectID,
    hasBottomViewer,
    versionOps.branchVersionToNode,
    showNotice,
    setError,
  );
  const hasDetachedPromptError = detachedPromptFailures.length > 0;
  useEffect(() => {
    scheduleAnchor();
  }, [
    configOverwriteUi.hasActiveReceipt,
    configOverwriteUi.versionApplyError,
    error,
    hasBottomViewer,
    hasDetachedPromptError,
    mediaExport.state,
    notice,
    positionError,
    scheduleAnchor,
  ]);

  const retryDetachedPromptSaves = useCallback(async () => {
    const ids = detachedPromptFailures.map((entry) => entry.entityID);
    if (ids.length === 0) return;
    await retryFailedEntityWrites(ids);
  }, [detachedPromptFailures]);

  const discardDetachedPromptSaves = useCallback(() => {
    for (const entry of detachedPromptFailures) {
      discardFailedEntityWrite(entry.entityID);
    }
  }, [detachedPromptFailures]);

  const effectiveViewer = projectViewerMedia(viewer, nodes);
  const viewerNodeID = effectiveViewer?.nodeID;
  const viewerApplyFeedback: CanvasOverlaySlotProps["versionApplyFeedback"] = {
    activeReceipt:
      viewerNodeID && configOverwriteUi.activeReceipt?.nodeID === viewerNodeID
        ? configOverwriteUi.activeReceipt
        : null,
    undoingReceipt: configOverwriteUi.undoingReceipt,
    onUndoReceipt: configOverwriteUi.undoActiveReceipt,
    versionApplyError:
      viewerNodeID && configOverwriteUi.versionApplyError?.nodeID === viewerNodeID
        ? configOverwriteUi.versionApplyError
        : null,
    reloadingError: configOverwriteUi.reloadingVersionApplyError,
    undoingError: configOverwriteUi.undoingVersionApplyError,
    onRetryReload: configOverwriteUi.retryVersionApplyReload,
    onUndoError: configOverwriteUi.undoVersionApplyError,
  };

  const overlaySlot: CanvasOverlaySlotProps = {
    projectID,
    viewer: effectiveViewer,
    setViewer,
    exportViewerMedia: nodeActions.exportViewerMedia,
    exportState: mediaExport.state,
    versionSwitchFlow: versionSelectorContext,
    applyVersionConfig: versionOps.applyVersionConfig,
    branchVersionToNode,
    versionApplyFeedback: viewerApplyFeedback,
    configurationNode,
    setConfigurationNode,
    selectedAnchor,
    dragging: effectiveDragging,
    configurationAnchorPending,
    configurationActiveTask,
    configurationLatestTask,
    configurationFailureTask,
    configurationPendingTaskAction: configurationTaskFeedback.pendingAction,
    configurationTaskActionError: configurationTaskFeedback.error,
    configurationTaskActionErrorTask: configurationTaskFeedback.error
      ? configurationTaskFeedback.task
      : undefined,
    configurationTaskActionNotice,
    onTaskAction,
    onDismissTaskActionError,
    enqueueConfigWork: (work) => run(work, false),
    flushPendingCanvasLayouts,
    undoProject: undo,
    redoProject: redo,
    closeCanvasLayer: anchor.closeCanvasLayer,
    registerPromptEditorFlush,
    onHighlightReferenceEdge: setHighlightedReferenceEdge,
    libraryOpen,
    setLibraryOpen,
    selectedLibraryNode,
    libraryCanvasNodes,
    nodeProjection,
    onFocusNode,
    dropLibraryAsset: assetActions.dropLibraryAsset,
    dropLibraryItem: assetActions.dropLibraryItem,
    dropSavedPrompt: assetActions.dropSavedPrompt,
    addLibraryItemToCanvas: assetActions.addLibraryItemToCanvas,
    addProjectAssetToCanvas: assetActions.addProjectAssetToCanvas,
    applyLibraryPrompt: assetActions.applyLibraryPrompt,
    openLibraryViewer: nodeActions.openLibraryViewer,
    openLibraryItemViewer: nodeActions.openLibraryItemViewer,
    openSaveAsset: nodeActions.openSaveAsset,
    saveLibrarySource,
    setSaveLibrarySource,
    savePromptSource,
    setSavePromptSource,
    showNotice,
  };

  return (
    <CanvasSearchContext value={searchContext}>
      <CanvasConnectionVisibilityContext value={connectionVisibility.context}>
        <CanvasResizeContext value={canvasResize.context}>
          <CanvasSurface
            {...assetActions}
            {...nodeActions}
            {...interactions}
            {...keyboardMenu}
            nodes={nodes}
            edges={edges}
            highlightedReferenceEdge={highlightedReferenceEdge}
            isEdgeInteractive={connectionVisibility.isEdgeInteractive}
            getFocusedNodeIDs={connectionVisibility.getFocusedNodeIDs}
            dragging={effectiveDragging}
          focusContextRef={focusContextRef}
          viewport={viewport}
          flow={flow}
          canvas={canvas}
          connectionLineComponent={connectionLineComponent}
          edgesRef={edgesRef}
          nodesRef={nodesRef}
          records={records}
          connectionDrag={connectionDrag}
          onMove={onMove}
          anchorFrame={anchorFrame}
          setConfigurationAnchorPending={setConfigurationAnchorPending}
          dragSessions={dragSessions}
          setDragging={setDragging}
          commitMovedPositions={layoutSaver.commitMovedPositions}
          retryFailedPositions={layoutSaver.retryFailedLayouts}
          detachedPromptError={detachedPromptFailures[0]?.error ?? ""}
          retryDetachedPromptSaves={retryDetachedPromptSaves}
          discardDetachedPromptSaves={discardDetachedPromptSaves}
          getExpandedVersionNodeID={getExpandedVersionNodeID}
          setExpandedVersionNodeID={setExpandedVersionNodeID}
          configurationNode={configurationNode}
          setConfigurationNode={setConfigurationNode}
          openConfigurationNode={anchor.openConfigurationNode}
          scheduleAnchor={anchor.scheduleAnchor}
          replaceNodes={replaceNodes}
          setMenu={setMenu}
          menu={menu}
          nodeMenuRecord={nodeMenuRecord}
          versionSelectorContext={versionSelectorContext}
          textDocuments={textDocuments}
          editing={editing}
          playbackSuspension={playbackSuspension}
          notifyNodeResize={notifyNodeResize}
          nodeNameContext={nodeNaming.context}
          renameNodeFromMenu={nodeNaming.renameNodeFromMenu}
          setLibraryOpen={setLibraryOpen}
          projectID={projectID}
          batchExportRequest={batchExportRequest}
          setBatchExportRequest={setBatchExportRequest}
          hasOpenViewer={Boolean(viewer)}
          exportState={mediaExport.state}
          overlays={renderOverlays?.(overlaySlot)}
          versionDragGhost={versionDrag.ghost}
          textEditorRef={textEditorRef}
          textSaver={textSaver}
          notice={notice}
          focusCanvasNode={focusNode}
          dismissNotice={dismissNotice}
          error={error}
          positionError={positionError}
          canvasReadState={canvasReadState}
          toolMode={toolMode}
          aggregateDragRef={aggregateDragRef}
          aggregateCommit={commitAggregateReferences}
          onOnboardingNodeCreated={scheduleOnboardingFocus}
          configOverwriteOverlay={configOverwriteUi.overlay}
          configApplyNotice={configOverwriteUi.configApplyNotice}
          versionApplyError={configOverwriteUi.versionApplyError}
          reloadingVersionApplyError={configOverwriteUi.reloadingVersionApplyError}
          undoingVersionApplyError={configOverwriteUi.undoingVersionApplyError}
          onRetryVersionApplyReload={configOverwriteUi.retryVersionApplyReload}
          onUndoVersionApplyError={configOverwriteUi.undoVersionApplyError}
          onDismissVersionApplyError={configOverwriteUi.dismissVersionApplyError}
        >
          {children}
        </CanvasSurface>
        </CanvasResizeContext>
      </CanvasConnectionVisibilityContext>
    </CanvasSearchContext>
  );
});
