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
  type RefObject,
  type SetStateAction,
} from "react";
import type { Viewport } from "@xyflow/react";
import type { FileDrop } from "mygo-runtime";
import { api, type CanvasNode, type NodeVersion, type UndoResult } from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import type { NodeKind } from "@/components/nodeKinds";
import {
  DraftApplyNotice,
  DraftOverwriteDialog,
  type DraftApplicationReceipt,
} from "@/features/configuration/DraftOverwriteDialog";
import type { DraftOverwritePreview } from "@/features/configuration/draftOverwrite";
import type { SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import type { ViewerMedia } from "@/features/media/MediaViewer";
import { useMediaExport } from "@/features/media/mediaExportCoordinator";
import { SerialQueue } from "@/lib/asyncQueue";
import { focusConnectedElement } from "@/lib/focus";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import {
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
import { useCanvasNodeProjection, type CanvasNodeProjectionMap } from "./canvasNodeProjection";
import { decideCanvasCaptureShortcut } from "./canvasShortcuts";
import {
  canvasStore,
  createPositionSaver,
  createTextSaver,
  useCanvasStore,
  type CanvasProjectSyncHandle,
  type CanvasReadState,
  type DragSession,
} from "./canvasStore";
import { CanvasSurface, type CanvasSurfaceProps } from "./canvasSurface";
import type { VersionSelectorContextValue } from "./contexts";
import { createCanvasVersionOperations } from "./draftOverwritePreview";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import { useCanvasNodeNaming } from "./nodes/NodeNameControl";
import type { FlowInstance } from "./projectAssetPlacement";
import type { TextEditorHandle } from "./TextEditor";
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

function sameAnchor(left: SelectedNodeAnchor | null, right: SelectedNodeAnchor | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.nodeID === right.nodeID &&
    left.type === right.type &&
    Math.abs(left.x - right.x) < 0.25 &&
    Math.abs(left.y - right.y) < 0.25 &&
    Math.abs(left.width - right.width) < 0.25 &&
    Math.abs(left.height - right.height) < 0.25 &&
    left.drawerBottom === right.drawerBottom
  );
}

function computeAnchor(options: {
  nodeID: string;
  container: HTMLDivElement | null;
  flow: FlowInstance | null;
  nodes: readonly CanvasFlowNode[];
  fallbackType: NodeKind | null;
  canvasRect: DOMRect | null;
  drawerBottom: number | undefined;
}): SelectedNodeAnchor | null {
  const { nodeID, container, flow, nodes, fallbackType, canvasRect, drawerBottom } = options;
  if (!container) return null;
  const flowNode = flow?.getNode(nodeID) ?? nodes.find((candidate) => candidate.id === nodeID);
  const type = (flowNode?.type ?? fallbackType) as NodeKind | null;
  if (!type) return null;

  if (flowNode && flow && canvasRect && canvasRect.width > 0) {
    const currentViewport = flow.getViewport();
    const width = (flowNode.measured?.width ?? flowNode.width ?? 224) * currentViewport.zoom;
    const height = (flowNode.measured?.height ?? flowNode.height ?? 126) * currentViewport.zoom;
    const posX = canvasRect.left + flowNode.position.x * currentViewport.zoom + currentViewport.x;
    const posY = canvasRect.top + flowNode.position.y * currentViewport.zoom + currentViewport.y;
    return {
      nodeID,
      type,
      x: posX,
      y: posY,
      width,
      height,
      right: posX + width,
      bottom: posY + height,
      centerX: posX + width / 2,
      centerY: posY + height / 2,
      ...(drawerBottom !== undefined ? { drawerBottom } : {}),
    };
  }

  const element = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return {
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
}

function useCanvasAnchor(options: {
  dragSessions: RefObject<Map<string, DragSession>>;
  anchorCallback: RefObject<((anchor: SelectedNodeAnchor | null) => void) | undefined>;
  anchorFrame: RefObject<number | null>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  selectedID: RefObject<string | null>;
  selectedType: RefObject<NodeKind | null>;
  canvas: RefObject<HTMLDivElement | null>;
  flow: RefObject<FlowInstance | null>;
  configurationNode: string | null;
  setSelectedAnchor: Dispatch<SetStateAction<SelectedNodeAnchor | null>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  nodes: CanvasFlowNode[];
  nodesRef: RefObject<CanvasFlowNode[]>;
  setSelectedNodeID: Dispatch<SetStateAction<string | null>>;
  viewport: Viewport;
}) {
  const {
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
    audioDrawerBottoms,
    setExpandedVersionNodeID,
    setConfigurationNode,
    nodes,
    nodesRef,
    setSelectedNodeID,
    viewport,
  } = options;
  const configurationNodeRef = useRef(configurationNode);
  configurationNodeRef.current = configurationNode;
  const canvasRectRef = useRef<DOMRect | null>(null);

  const measureNodeAnchor = useCallback(
    (nodeID: string): SelectedNodeAnchor | null => {
      const container = canvas.current;
      if (container && (!canvasRectRef.current || canvasRectRef.current.width === 0)) {
        canvasRectRef.current = container.getBoundingClientRect();
      }
      const drawerBottom = audioDrawerBottoms.current.has(nodeID)
        ? (container
            ?.querySelector<HTMLElement>(`[data-testid="audio-version-drawer-${nodeID}"]`)
            ?.getBoundingClientRect().bottom ?? audioDrawerBottoms.current.get(nodeID))
        : undefined;
      return computeAnchor({
        nodeID,
        container,
        flow: flow.current,
        nodes: nodesRef.current,
        fallbackType: selectedType.current,
        canvasRect: canvasRectRef.current,
        drawerBottom,
      });
    },
    [audioDrawerBottoms, canvas, flow, nodesRef, selectedType],
  );

  const commitAnchor = useCallback(
    (next: SelectedNodeAnchor | null) => {
      setSelectedAnchor((current) => (sameAnchor(current, next) ? current : next));
      anchorCallback.current?.(next);
    },
    [anchorCallback, setSelectedAnchor],
  );

  const scheduleAnchor = useCallback(() => {
    if (dragSessions.current.size > 0) return;
    // 无浮动配置舱打开且无外部锚点订阅者时跳过每帧测量，避免平移/缩放期间布局抖动
    if (!configurationNodeRef.current && !anchorCallback.current) {
      setConfigurationAnchorPending(false);
      return;
    }
    if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
    anchorFrame.current = requestAnimationFrame(() => {
      anchorFrame.current = null;
      if (dragSessions.current.size > 0) return;
      setConfigurationAnchorPending(false);
      const targetNodeID = configurationNodeRef.current ?? selectedID.current;
      commitAnchor(targetNodeID ? measureNodeAnchor(targetNodeID) : null);
    });
  }, [
    anchorCallback,
    anchorFrame,
    commitAnchor,
    dragSessions,
    measureNodeAnchor,
    selectedID,
    setConfigurationAnchorPending,
  ]);

  const openConfigurationNode = useCallback(
    (nodeID: string) => {
      configurationNodeRef.current = nodeID;
      setConfigurationAnchorPending(false);
      setConfigurationNode(nodeID);
      const next = measureNodeAnchor(nodeID);
      if (next) commitAnchor(next);
      else scheduleAnchor();
    },
    [
      commitAnchor,
      measureNodeAnchor,
      scheduleAnchor,
      setConfigurationAnchorPending,
      setConfigurationNode,
    ],
  );

  const resizeAudioDrawer = useCallback(
    (nodeID: string, bottom: number | null) => {
      if (bottom === null) audioDrawerBottoms.current.delete(nodeID);
      else audioDrawerBottoms.current.set(nodeID, bottom);
      scheduleAnchor();
    },
    [audioDrawerBottoms, scheduleAnchor],
  );

  const setExpandedVersion = useCallback(
    (nodeID: string | null) => setExpandedVersionNodeID(nodeID),
    [setExpandedVersionNodeID],
  );
  const closeCanvasLayer = useCallback(() => {
    setExpandedVersionNodeID(null);
    setConfigurationNode(null);
  }, [setConfigurationNode, setExpandedVersionNodeID]);

  useEffect(() => {
    const selected = nodes.filter((node) => node.selected);
    selectedID.current = selected.length === 1 ? selected[0]!.id : null;
    selectedType.current = selected.length === 1 ? (selected[0]!.type as NodeKind) : null;
    setSelectedNodeID((current) => (current === selectedID.current ? current : selectedID.current));
    scheduleAnchor();
  }, [nodes, scheduleAnchor, selectedID, selectedType, setSelectedNodeID]);

  useEffect(() => {
    scheduleAnchor();
  }, [configurationNode, scheduleAnchor, viewport]);

  useEffect(() => {
    const resize = () => {
      canvasRectRef.current = canvas.current?.getBoundingClientRect() ?? null;
      scheduleAnchor();
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [canvas, scheduleAnchor]);

  useEffect(
    () => () => {
      if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
      anchorCallback.current?.(null);
    },
    [anchorCallback, anchorFrame],
  );

  return {
    scheduleAnchor,
    openConfigurationNode,
    setExpandedVersion,
    resizeAudioDrawer,
    closeCanvasLayer,
  };
}

function useDraftOverwriteUi(options: {
  undoNodeConfig: (nodeID: string) => Promise<void>;
  showNotice: (message: string) => void;
  setError: (message: string) => void;
}) {
  const { undoNodeConfig, showNotice, setError } = options;
  const [preview, setPreview] = useState<DraftOverwritePreview | null>(null);
  const [receipt, setReceipt] = useState<DraftApplicationReceipt | null>(null);
  const resolver = useRef<((accepted: boolean) => void) | null>(null);
  const appliedAtRef = useRef(0);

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
    if (!receipt) return;
    try {
      await undoNodeConfig(receipt.nodeID);
      setReceipt(null);
      showNotice("已撤销本次应用");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销应用失败");
    }
  }, [receipt, setError, showNotice, undoNodeConfig]);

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

const EMPTY_LIBRARY_NODES: CanvasSurfaceProps["libraryCanvasNodes"] = [];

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
    children,
  } = props;

  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<FlowInstance | null>(null);
  const nodes = useCanvasStore((state) => state.nodes);
  const edges = useCanvasStore((state) => state.edges);
  const storeRecords = useCanvasStore((state) => state.records);
  const canvasReadState = useCanvasStore((state) => state.readState);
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
  const [expandedVersionNodeID, setExpandedVersionNodeID] = useState<string | null>(null);
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [selectedAnchor, setSelectedAnchor] = useState<SelectedNodeAnchor | null>(null);
  const [configurationAnchorPending, setConfigurationAnchorPending] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [saveLibrarySource, setSaveLibrarySource] =
    useState<CanvasSurfaceProps["saveLibrarySource"]>(null);
  const [savePromptSource, setSavePromptSource] = useState<{
    nodeID: string;
    assetID: string;
    nodeKind: string;
  } | null>(null);
  const [selectedNodeID, setSelectedNodeID] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<TextEditingSession | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});
  const [onboardingFocusNodeID, setOnboardingFocusNodeID] = useState<string | null>(null);

  const connectionDrag = useRef<ConnectionDragState | null>(null);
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
  const audioDrawerBottoms = useRef(new Map<string, number>());
  const desktopDropRef = useRef<(drop: FileDrop) => void>(() => {});
  const taskViewRef = useRef(taskView);
  const promptEditorFlushRef = useRef<(() => void) | null>(null);
  const syncHandleRef = useRef<CanvasProjectSyncHandle | null>(null);

  taskViewRef.current = taskView;
  editingID.current = editing?.id ?? null;
  anchorCallback.current = onSelectionAnchorChange;

  const playback = useCanvasPlayback();
  const mediaExport = useMediaExport();
  const connectionLineComponent = useMemo(() => createCanvasConnectionLine(connectionDrag), []);
  const nodeProjection = useCanvasNodeProjection(nodes, onNodeProjectionChange);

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
    const focusTarget = (): void => {
      const card = [
        ...(canvas.current?.querySelectorAll<HTMLElement>("[data-canvas-main-card]") ?? []),
      ].find((element) => element.dataset.canvasMainCard === onboardingFocusNodeID);
      focusConnectedElement(card ?? canvas.current);
    };
    focusTarget();
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || !active.matches("[data-canvas-main-card], .ticket-canvas")) {
        focusTarget();
      }
      setOnboardingFocusNodeID(null);
    });
    return () => cancelAnimationFrame(frame);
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
        audioDrawerBottoms.current.delete(nodeID);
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
      await reloadCanvas();
      if (result.notice) showNotice(result.notice);
    });
  }, [projectID, queue, reloadCanvas, showNotice]);

  const undoNodeConfig = useCallback(
    async (targetNodeID: string) => {
      try {
        await canvasStore.getState().flushBeforeUndo();
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
      await queue.enqueue(async () => {
        let result: UndoResult;
        try {
          result = await api.undo.undoNodeConfig(projectID, targetNodeID);
        } catch (cause) {
          if (isMissingUndoAssetError(cause)) {
            showNotice("素材已删除，无法撤销");
            return;
          }
          throw cause;
        }
        if (!result.applied) return;
        await reloadCanvas(targetNodeID);
        if (result.notice) showNotice(result.notice);
      });
    },
    [projectID, queue, reloadCanvas, showNotice],
  );

  const draftOverwriteUi = useDraftOverwriteUi({ undoNodeConfig, showNotice, setError });

  const versionOps = useMemo(
    () =>
      createCanvasVersionOperations({
        isTaskLocked,
        reloadCanvas,
        onCollapseVersionUI: (nodeID) => {
          setExpandedVersionNodeID((current) => (current === nodeID ? null : current));
          audioDrawerBottoms.current.delete(nodeID);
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
    audioDrawerBottoms,
    setExpandedVersionNodeID,
    setConfigurationNode,
    nodes,
    nodesRef,
    setSelectedNodeID,
    viewport,
  });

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
        insideNodeNameEditor: () =>
          event.target instanceof Element && Boolean(event.target.closest(".node-name-editor")),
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
          if (decision.action === "close_canvas_layer") {
            event.preventDefault();
            event.stopPropagation();
            setExpandedVersionNodeID(null);
            setConfigurationNode(null);
          }
          return;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [configurationNode, expandedVersionNodeID]);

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
          anchor.openConfigurationNode(nodeID);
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
    [anchor, flushAllPending, replaceNodes],
  );

  const notifyNodeResize = useCallback(
    (nodeID: string) => {
      if (selectedID.current === nodeID) anchor.scheduleAnchor();
    },
    [anchor],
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
    audioDrawerBottoms,
    closeMatchingNodeUI,
    reloadCanvas,
    edgesRef,
    connectionDrag,
    exportCoordinator: mediaExport.coordinator,
  });

  const interactions = useCanvasInteractions({
    nodesRef,
    edges,
    deleteNodes: nodeActions.deleteNodes,
    undo,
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
    nodeCount: nodes.length,
    reloadCanvas,
    run,
  });

  const expandedRef = useRef(expandedVersionNodeID);
  const expandedListenersRef = useRef(new Set<() => void>());
  useEffect(() => {
    if (expandedRef.current === expandedVersionNodeID) return;
    expandedRef.current = expandedVersionNodeID;
    for (const listener of Array.from(expandedListenersRef.current)) listener();
  }, [expandedVersionNodeID]);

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

  // Context 值在画布生命周期内保持恒定引用，展开态由节点级 useSyncExternalStore 细粒度订阅
  const versionSelectorContext = useMemo<VersionSelectorContextValue>(
    () => ({
      subscribeExpanded: (listener) => {
        expandedListenersRef.current.add(listener);
        return () => {
          expandedListenersRef.current.delete(listener);
        };
      },
      getExpandedNodeID: () => expandedRef.current,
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
    [],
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
      expandedVersionNodeID={expandedVersionNodeID}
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
      nodeProjection={nodeProjection}
      onFocusNode={onFocusNode}
      renameNodeFromMenu={nodeNaming.renameNodeFromMenu}
      setLibraryOpen={setLibraryOpen}
      viewer={projectViewerMedia(viewer, nodes)}
      setViewer={setViewer}
      exportState={mediaExport.state}
      applyVersionConfig={versionOps.applyVersionConfig}
      selectedAnchor={selectedAnchor}
      projectID={projectID}
      dragging={dragging}
      configurationAnchorPending={configurationAnchorPending}
      configurationActiveTask={configurationActiveTask}
      configurationFailureTask={configurationFailureTask}
      configurationPendingTaskAction={configurationTaskFeedback.pendingAction}
      configurationTaskActionError={configurationTaskFeedback.error}
      configurationTaskActionErrorTask={
        configurationTaskFeedback.error ? configurationTaskFeedback.task : undefined
      }
      onTaskAction={onTaskAction}
      onDismissTaskActionError={onDismissTaskActionError}
      run={run}
      undoNodeConfig={undoNodeConfig}
      closeCanvasLayer={anchor.closeCanvasLayer}
      registerPromptEditorFlush={registerPromptEditorFlush}
      libraryOpen={libraryOpen}
      selectedLibraryNode={selectedLibraryNode}
      libraryCanvasNodes={libraryCanvasNodes}
      saveLibrarySource={saveLibrarySource}
      setSaveLibrarySource={setSaveLibrarySource}
      showNotice={showNotice}
      savePromptSource={savePromptSource}
      setSavePromptSource={setSavePromptSource}
      textEditorRef={textEditorRef}
      textSaver={textSaver}
      notice={notice}
      error={error}
      positionError={positionError}
      canvasReadState={canvasReadState}
      onOnboardingNodeCreated={setOnboardingFocusNodeID}
      draftOverwriteOverlay={draftOverwriteUi.overlay}
    >
      {children}
    </CanvasSurface>
  );
});
