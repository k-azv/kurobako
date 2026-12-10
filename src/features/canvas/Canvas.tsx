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
import {
  api,
  formatApiError,
  type CanvasNode,
  type NodeVersion,
  type UndoResult,
} from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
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
import { DraftApplyNotice, DraftOverwriteDialog } from "@/components/shared/DraftOverwriteDialog";
import { useMediaExport } from "@/components/shared/mediaExport";
import type {
  CanvasNodeProjectionMap,
  CanvasOverlaySlotProps,
  CanvasReadState,
  DraftApplicationReceipt,
  SavePromptSource,
  SaveToLibrarySource,
  SelectedNodeAnchor,
  ViewerMedia,
} from "@/components/shared/workspaceContracts";
import { SerialQueue } from "@/lib/asyncQueue";
import type { DraftOverwritePreview } from "@/lib/draftOverwrite";
import { focusConnectedElement } from "@/lib/focus";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import {
  blocksCanvasSpaceShortcut,
  blocksCanvasToolShortcut,
  hasBlockingOverlay,
  hasOpenEscapeLayer,
  isInsideConfigurationDock,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import {
  createCanvasAssetActions,
  createCanvasNodeActions,
  errorMessage,
  isMissingUndoAssetError,
  taskLockedContentMessage,
  useCanvasInteractions,
  type TextEditingSession,
} from "./canvasAssetActions";
import { createCanvasConnectionLine, type ConnectionDragState } from "./CanvasConnection";
import { createCanvasKeyboardMenu, type CanvasMenu } from "./CanvasContextMenu";
import { decideCanvasCaptureShortcut, decideCanvasToolShortcut } from "./canvasShortcuts";
import {
  canvasStore,
  createPositionSaver,
  createTextSaver,
  useCanvasStore,
  type CanvasProjectSyncHandle,
  type DragSession,
} from "./canvasStore";
import { effectiveCanvasToolMode } from "./canvasToolMode";
import { CanvasSurface } from "./canvasSurface";
import type { ExpandedVersionStoreState, VersionSelectorContextValue } from "./contexts";
import { createCanvasVersionOperations } from "./draftOverwritePreview";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";
import type { TextEditorHandle } from "./TextEditor";
import { useCanvasAnchor } from "./useCanvasAnchor";
import { useCanvasNodeNaming } from "./useCanvasNodeNaming";
import { useCanvasPlayback } from "./usePlaybackLifecycle";

export type { SelectedNodeAnchor };

export interface CanvasHandle {
  focusNode: (nodeID: string, options?: { openDraft?: boolean }) => boolean;
  flushPending: () => Promise<void>;
}

export interface CanvasProps {
  ref?: Ref<CanvasHandle>;
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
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

function useDraftOverwriteUi(options: {
  projectID: string;
  queue: SerialQueue;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}) {
  const { projectID, queue, reloadCanvas, showNotice, setError } = options;
  const [preview, setPreview] = useState<DraftOverwritePreview | null>(null);
  const [receipt, setReceipt] = useState<DraftApplicationReceipt | null>(null);
  const resolver = useRef<((accepted: boolean) => void) | null>(null);
  const appliedAtRef = useRef(0);
  const undoingRef = useRef(false);

  const settle = useCallback((accepted: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    setPreview(null);
    resolve?.(accepted);
  }, []);

  const confirmDraftOverwrite = useCallback((next: DraftOverwritePreview) => {
    resolver.current?.(false);
    setPreview(next);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  useEffect(
    () => () => {
      resolver.current?.(false);
      resolver.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!receipt) return;
    const nodeID = receipt.nodeID;
    const graceDeadline = appliedAtRef.current + 300;
    return subscribeResourceChanges((change) => {
      if (Date.now() < graceDeadline) return;
      if (change.resource === "node" && change.id === nodeID) {
        setReceipt(null);
      }
    });
  }, [receipt]);

  const onDraftApplied = useCallback((next: DraftApplicationReceipt) => {
    appliedAtRef.current = Date.now();
    setReceipt(next);
  }, []);

  const handleUndo = useCallback(async () => {
    if (!receipt || undoingRef.current) return;
    const currentReceipt = receipt;
    const { nodeID, undoCommandID } = currentReceipt;
    const scope = currentReceipt.undoScope ?? "config";
    if (!undoCommandID) {
      setReceipt((current) => (current === currentReceipt ? null : current));
      showNotice("该操作已撤销或已失效");
      return;
    }
    undoingRef.current = true;
    try {
      try {
        await canvasStore.getState().flushBeforeUndo();
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      }
      const result = await queue.enqueue(async () => {
        const undone = await api.undo.undoCommand(projectID, scope, nodeID, undoCommandID);
        setReceipt((current) => (current === currentReceipt ? null : current));
        if (undone.applied) {
          await reloadCanvas(scope === "config" ? nodeID : undefined);
        }
        return undone;
      }, false);
      if (!result.applied) {
        showNotice(result.notice || "该操作已撤销或已失效");
        return;
      }
      showNotice(result.notice || "已撤销本次应用");
    } catch (cause) {
      if (isMissingUndoAssetError(cause)) {
        setReceipt((current) => (current === currentReceipt ? null : current));
        showNotice("素材已删除，无法撤销");
        return;
      }
      setError(formatApiError(cause, "library", "撤销应用失败"));
    } finally {
      undoingRef.current = false;
    }
  }, [projectID, queue, receipt, reloadCanvas, setError, showNotice]);

  const overlay = (
    <>
      {preview ? (
        <DraftOverwriteDialog
          preview={preview}
          onCancel={() => settle(false)}
          onConfirm={() => settle(true)}
        />
      ) : null}
      {receipt ? (
        <DraftApplyNotice
          receipt={receipt}
          onUndo={() => void handleUndo()}
          onDismiss={() => setReceipt(null)}
        />
      ) : null}
    </>
  );

  return { confirmDraftOverwrite, onDraftApplied, overlay };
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
  const [notice, setNotice] = useState("");
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const expandedStore = useMemo(
    () => createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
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
  const [saveLibrarySource, setSaveLibrarySource] = useState<SaveToLibrarySource | null>(null);
  const [savePromptSource, setSavePromptSource] = useState<SavePromptSource | null>(null);
  const [selectedNodeID, setSelectedNodeID] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<TextEditingSession | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});
  const [onboardingFocusNodeID, setOnboardingFocusNodeID] = useState<string | null>(null);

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
  const fileDialogOpenRef = useRef(false);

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
    if (menu && (viewer || editing || libraryOpen || saveLibrarySource || savePromptSource)) {
      setMenu(null);
    }
  }, [editing, libraryOpen, menu, saveLibrarySource, savePromptSource, viewer]);

  useEffect(() => {
    onCanvasReadStateChange(canvasReadState);
  }, [canvasReadState, onCanvasReadStateChange]);

  useEffect(() => {
    if (!onboardingFocusNodeID || !nodes.length) return;
    let cancelled = false;
    let frame = 0;
    let attempts = 0;

    // React Flow 新建节点在 ResizeObserver 首帧测量前带有 visibility: hidden，直接 focus() 会被浏览器忽略并跌回 body
    const focusTarget = (): boolean => {
      const card = [
        ...(canvas.current?.querySelectorAll<HTMLElement>("[data-canvas-main-card]") ?? []),
      ].find((element) => element.dataset.canvasMainCard === onboardingFocusNodeID);
      if (card && focusConnectedElement(card) && document.activeElement === card) {
        return true;
      }
      focusConnectedElement(canvas.current);
      return false;
    };

    const canRetryHandoff = (): boolean => {
      if (attempts === 0) return true;
      const active = document.activeElement;
      return active === null || active === document.body || active === canvas.current;
    };

    const handoff = (): void => {
      if (cancelled) return;
      if (!canRetryHandoff() || focusTarget() || attempts >= 10) {
        setOnboardingFocusNodeID(null);
        return;
      }
      attempts += 1;
      frame = requestAnimationFrame(handoff);
    };

    handoff();
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [nodes.length, onboardingFocusNodeID]);

  const showNotice = useCallback((text: string) => {
    setError("");
    setNotice(text);
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice("");
      noticeTimer.current = undefined;
    }, 3200);
  }, []);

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
      setError(taskLockedContentMessage);
      return true;
    },
    [isTaskLocked],
  );

  useEffect(() => {
    canvasStore.getState().applyTaskView({
      lockedNodeIDs: taskView.lockedNodeIDs,
      nodeDisplayTaskByNode: taskView.nodeDisplayTaskByNode,
    });
  }, [taskView]);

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
        onRevisionChange: bumpTextRevision,
      }),
    [bumpTextRevision, isTaskLocked, queue],
  );

  const positionSaver = useMemo(
    () =>
      createPositionSaver({
        projectID,
        queue,
        dragSessions,
        onApplySavedPositions: (positions) => {
          syncHandleRef.current?.applySavedPositions(positions);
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
      discardPosition: (nodeID) => positionSaver.discardPosition(nodeID),
      onNodeDeleted: (nodeID) => {
        audioDrawerHeights.current.delete(nodeID);
        discardFailedEntityWrite(nodeID);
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
  }, [closeMatchingNodeUI, positionSaver, projectID, pruneNodeUI, queue, textSaver]);

  useEffect(() => () => canvasStore.getState().reset(), [projectID]);

  const reloadCanvas = useCallback(async (changedNodeID?: string): Promise<void> => {
    await syncHandleRef.current?.reload(changedNodeID);
  }, []);

  const run = useCallback(
    <Value,>(work: () => Promise<Value>, reportError = true): Promise<Value> =>
      queue.enqueue(work, reportError),
    [queue],
  );

  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlushRef.current = flush;
  }, []);

  const flushAllPending = useCallback(async () => {
    promptEditorFlushRef.current?.();
    textEditorRef.current?.flushPendingComposition();
    await Promise.all([
      textSaver.flushAllText(),
      positionSaver.flushPendingPositions(),
      flushAllEntityWriters(),
    ]);
    await queue.waitTail();
  }, [positionSaver, queue, textSaver]);

  useEffect(() => canvasStore.getState().registerPreUndoFlush(flushAllPending), [flushAllPending]);

  const undo = useCallback(async (): Promise<boolean> => {
    try {
      await canvasStore.getState().flushBeforeUndo();
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
    return queue.enqueue(async () => {
      let result: UndoResult;
      try {
        result = await api.undo.undo(projectID);
      } catch (cause) {
        if (isMissingUndoAssetError(cause)) {
          showNotice("素材已删除，无法撤销");
          return false;
        }
        throw cause;
      }
      if (!result.applied) {
        showNotice(result.notice || "没有可撤销的操作");
        return false;
      }
      await reloadCanvas();
      if (result.notice) showNotice(result.notice);
      return true;
    });
  }, [projectID, queue, reloadCanvas, showNotice]);

  const undoNodeConfig = useCallback(
    async (targetNodeID: string): Promise<boolean> => {
      try {
        await canvasStore.getState().flushBeforeUndo();
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
      return queue.enqueue(async () => {
        let result: UndoResult;
        try {
          result = await api.undo.undoNodeConfig(projectID, targetNodeID);
        } catch (cause) {
          if (isMissingUndoAssetError(cause)) {
            showNotice("素材已删除，无法撤销");
            return false;
          }
          throw cause;
        }
        if (!result.applied) {
          if (result.notice) showNotice(result.notice);
          return false;
        }
        await reloadCanvas(targetNodeID);
        if (result.notice) showNotice(result.notice);
        return true;
      });
    },
    [projectID, queue, reloadCanvas, showNotice],
  );

  const commitAggregateReferences = useCallback(
    async (sourceIDs: string[], targetID: string): Promise<void> => {
      await run(async () => {
        // 先排空 IME 组合与目标节点未提交草稿，避免迟到的草稿保存覆盖刚写入的连线
        promptEditorFlushRef.current?.();
        textEditorRef.current?.flushPendingComposition();
        await flushEntityWriter(targetID);
        await enqueueEntityWrite(targetID, () => api.nodes.addNodeReferences(sourceIDs, targetID));
        await reloadCanvas(targetID);
      });
    },
    [reloadCanvas, run],
  );

  const draftOverwriteUi = useDraftOverwriteUi({
    projectID,
    queue,
    reloadCanvas,
    showNotice,
    setError,
  });

  const versionOps = useMemo(
    () =>
      createCanvasVersionOperations({
        isTaskLocked,
        reloadCanvas,
        onCollapseVersionUI: (nodeID) => {
          setExpandedVersionNodeID((current) => (current === nodeID ? null : current));
          audioDrawerHeights.current.delete(nodeID);
        },
        onNotice: showNotice,
        onError: setError,
        confirmDraftOverwrite: draftOverwriteUi.confirmDraftOverwrite,
        onDraftApplied: draftOverwriteUi.onDraftApplied,
      }),
    [
      draftOverwriteUi.confirmDraftOverwrite,
      draftOverwriteUi.onDraftApplied,
      isTaskLocked,
      reloadCanvas,
      setExpandedVersionNodeID,
      showNotice,
    ],
  );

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
    setSelectedNodeID,
    viewport,
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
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
      });
      if (decision.kind === "block_penetration") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (decision.kind === "execute_canvas_action") {
        if (decision.action === "close_canvas_layer") {
          event.preventDefault();
          event.stopPropagation();
          setExpandedVersionNodeID(null);
          setConfigurationNode(null);
        }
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
            state.nodes.some((node) => node.selected) || state.edges.some((edge) => edge.selected)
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
  }, [configurationNode, expandedStore, setExpandedVersionNodeID]);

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

  const { scheduleAnchor, openConfigurationNode } = anchor;

  useImperativeHandle(
    ref,
    () => ({
      focusNode: (nodeID, options) => {
        const instance = flow.current;
        const node = instance?.getNode(nodeID);
        if (!instance || !node) return false;
        const width = node.measured?.width ?? node.width ?? 224;
        const height = node.measured?.height ?? node.height ?? 126;
        if (options?.openDraft) {
          openConfigurationNode(nodeID);
        } else {
          setConfigurationNode((current) => (current === nodeID ? current : null));
        }
        replaceNodes((current) =>
          current.map((value) => {
            const selected = value.id === nodeID;
            return value.selected === selected ? value : { ...value, selected };
          }),
        );
        void instance.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
          zoom: instance.getZoom(),
          duration: 260,
        });
        // 选中态提交后再聚焦，确保主卡已按目标节点更新
        requestAnimationFrame(() => {
          const cards = canvas.current?.querySelectorAll<HTMLElement>("[data-canvas-main-card]");
          const card = cards
            ? [...cards].find((element) => element.dataset.canvasMainCard === nodeID)
            : null;
          focusConnectedElement(card ?? null);
        });
        return true;
      },
      flushPending: flushAllPending,
    }),
    [flushAllPending, openConfigurationNode, replaceNodes],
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
    }),
    [textRevisions, textSaver],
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
    confirmDraftOverwrite: draftOverwriteUi.confirmDraftOverwrite,
    onDraftApplied: draftOverwriteUi.onDraftApplied,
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
    connectionDrag,
    exportCoordinator: mediaExport.controller,
    fileDialogOpen: fileDialogOpenRef,
  });

  const interactions = useCanvasInteractions({
    nodesRef,
    edges,
    deleteNodes: nodeActions.deleteNodes,
    undo: async () => {
      await undo();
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

  const keyboardMenu = createCanvasKeyboardMenu({ canvas, edges, taskViewRef, nodesRef, setMenu });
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

  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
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

  const detachedPromptFailures = useMemo(() => {
    const entries = Object.values(failedEntityWrites);
    if (entries.length === 0) return [];
    const liveIDs = new Set(storeRecords.map((record) => record.node.id));
    return entries.filter(
      (entry) => entry.entityID !== configurationNode && liveIDs.has(entry.entityID),
    );
  }, [configurationNode, failedEntityWrites, storeRecords]);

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

  const overlaySlot: CanvasOverlaySlotProps = {
    projectID,
    viewer: projectViewerMedia(viewer, nodes),
    setViewer,
    exportViewerMedia: nodeActions.exportViewerMedia,
    exportState: mediaExport.state,
    versionSwitchFlow: versionSelectorContext,
    applyVersionConfig: versionOps.applyVersionConfig,
    configurationNode,
    setConfigurationNode,
    selectedAnchor,
    dragging,
    configurationAnchorPending,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction: configurationTaskFeedback.pendingAction,
    configurationTaskActionError: configurationTaskFeedback.error,
    configurationTaskActionErrorTask: configurationTaskFeedback.error
      ? configurationTaskFeedback.task
      : undefined,
    onTaskAction,
    onDismissTaskActionError,
    enqueueConfigWork: (work) => run(work, false),
    undoNodeConfig,
    closeCanvasLayer: anchor.closeCanvasLayer,
    registerPromptEditorFlush,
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
    <CanvasSurface
      {...assetActions}
      {...nodeActions}
      {...interactions}
      {...keyboardMenu}
      nodes={nodes}
      edges={edges}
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
      commitMovedPositions={positionSaver.commitMovedPositions}
      retryFailedPositions={positionSaver.retryFailedPositions}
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
      hasOpenViewer={Boolean(viewer)}
      exportState={mediaExport.state}
      overlays={renderOverlays?.(overlaySlot)}
      textEditorRef={textEditorRef}
      textSaver={textSaver}
      notice={notice}
      error={error}
      positionError={positionError}
      canvasReadState={canvasReadState}
      toolMode={toolMode}
      aggregateDragRef={aggregateDragRef}
      aggregateCommit={commitAggregateReferences}
      onOnboardingNodeCreated={setOnboardingFocusNodeID}
      draftOverwriteOverlay={draftOverwriteUi.overlay}
    >
      {children}
    </CanvasSurface>
  );
});
