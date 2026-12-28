import type {
  Dispatch,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  Background,
  ReactFlow,
  SelectionMode,
  type Connection,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeChange,
  type FinalConnectionState,
  type NodeChange,
  type NodeProps,
  type OnConnectStartParams,
  type Viewport,
} from "@xyflow/react";
import { AnimatePresence } from "motion/react";
import type { CanvasNode, Position } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { MediaExportSnapshot } from "@/components/shared/mediaExport";
import type { VideoExtractFrameMode } from "@/components/shared/videoFrameExtract";
import { NodeNameContext, type NodeNameContextValue } from "@/components/shared/NodeNameControl";
import type {
  CanvasNotice,
  CanvasReadState,
  DerivedImageEditMode,
  DerivedMediaToolKind,
  HighlightedReferenceEdge,
  SelectedNodeAnchor,
  VersionApplyError,
} from "@/components/shared/workspaceContracts";
import { hasDraggedFiles } from "@/lib/mediaAssets";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import type { TextEditingSession } from "./canvasAssetActions";
import {
  canvasEdgeTypes,
  connectionAllowed,
  ConnectionDragCancelController,
  pointerClientPoint,
  type ConnectionDragState,
} from "./CanvasConnection";
import {
  CanvasContextMenu,
  createEdgeMenuHandler,
  createGroupMenuHandler,
  createNodeMenuHandler,
  createPaneMenuHandler,
  createSelectionMenuHandler,
  type CanvasMenu,
  type CreateGroupMenuHandlerProps,
  type CreateNodeMenuHandlerProps,
  type CreateSelectionMenuHandlerProps,
  type SelectionMenuEdge,
} from "./CanvasContextMenu";
import { canvasStore, useCanvasStore, type CanvasTextSaver, type DragSession } from "./canvasStore";
import type { CanvasGroupColorKey } from "./canvasGroupColors";
import type { CanvasGroupProjection } from "./canvasGroupGeometry";
import { CanvasGroupLayer } from "./CanvasGroupLayer";
import type { CanvasGroupsController } from "./useCanvasGroups";
import { filterInteractiveEdgeChanges, projectCanvasEdges } from "./canvasConnectionVisibility";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import type { LocalMediaReloadError } from "@/components/shared/workspaceContracts";
import { CanvasBottomFeedback } from "./CanvasBottomFeedback";
import { BatchExportDialog } from "./BatchExportDialog";
import { CanvasMinimap } from "./CanvasMinimap";
import { CanvasSearchBar } from "./CanvasSearchBar";
import { CanvasToolbar, EmptyCanvasGuide } from "./CanvasToolbar";
import {
  CanvasConnectionVisibilityContext,
  CanvasMinimapContext,
  CanvasSearchContext,
  EditingTextContext,
  MultiSelectionContext,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
  type SelectedNodeStore,
  type VersionSelectorContextValue,
} from "./contexts";
import { MultiSelectionFrame } from "./MultiSelectionFrame";
import { NodeActionBar } from "./NodeActionBar";
import { RewireWire } from "./RewireWire";
import { AudioNode } from "./nodes/AudioNode";
import { ImageNode } from "./nodes/ImageNode";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import { TextNode } from "./nodes/TextNode";
import { VideoNode } from "./nodes/VideoNode";
import type { FlowInstance } from "./projectAssetPlacement";
import { TextEditor, type TextEditorHandle } from "./TextEditor";
import { VersionDragGhost, type VersionDragGhostState } from "./VersionDragGhost";
import type { OpenAggregateWireCreateInput, WireCreateSession } from "./useWireCreateNode";
import { WireCreateFrozenPreview, WireCreateMenu } from "./WireCreateOverlay";
import type { CanvasPlaybackArbitrator, VideoPositionRegistry } from "./usePlaybackLifecycle";
import type { CanvasConnectionVisibilityFocusContext } from "./useCanvasConnectionVisibility";

const CanvasFlowNodeView = memo(function CanvasFlowNodeView({
  id,
  type,
  data,
  selected,
}: NodeProps<CanvasFlowNode>): ReactElement {
  switch (type) {
    case "text":
      return <TextNode id={id} data={data} selected={selected} />;
    case "image":
      return <ImageNode id={id} data={data} selected={selected} />;
    case "video":
      return <VideoNode id={id} data={data} selected={selected} />;
    case "audio":
      return <AudioNode id={id} data={data} selected={selected} />;
  }
});

const canvasNodeTypes = {
  text: CanvasFlowNodeView,
  image: CanvasFlowNodeView,
  video: CanvasFlowNodeView,
  audio: CanvasFlowNodeView,
};

function isInteractiveNodeControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.react-flow__handle,.react-flow__node .nodrag,.node-resize-handle,.version-selector,.version-switch-dialog",
    ),
  );
}

function isNodeNameTrigger(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".node-name-trigger") !== null;
}

function isBlankCanvasTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || !target.closest(".react-flow__pane")) return false;
  return !target.closest(
    ".react-flow__node,.react-flow__edge,.react-flow__handle,.react-flow__panel,.react-flow__nodesselection,.react-flow__selection,.react-flow__connectionline,.canvas-minimap,.canvas-group,.canvas-group-header-host",
  );
}

function activePromotedZIndices(
  dragSessions: Map<string, DragSession>,
): ReadonlyMap<string, number> | undefined {
  if (dragSessions.size === 0) return undefined;
  const merged = new Map<string, number>();
  for (const session of dragSessions.values()) {
    for (const [nodeID, zIndex] of session.promoted) {
      merged.set(nodeID, zIndex);
    }
  }
  return merged;
}

interface NodeClickProps {
  getExpandedVersionNodeID: () => string | null;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  configurationNode: string | null;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  openConfigurationNode: (nodeID: string) => void;
  scheduleAnchor: () => void;
  toolMode: CanvasToolMode;
}

interface NodeClickInput extends NodeClickProps {
  nodesRef: RefObject<CanvasFlowNode[]>;
  selectOnlyNode: (nodeID: string) => void;
}

export function handleNodeClick(
  input: NodeClickInput,
  event: ReactMouseEvent<Element>,
  node: CanvasFlowNode,
): void {
  if (input.toolMode !== "select") return;
  if (isNodeNameTrigger(event.target)) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      input.setConfigurationNode(null);
      if (input.getExpandedVersionNodeID()) input.setExpandedVersionNodeID(null);
      return;
    }
    if (input.configurationNode !== null && input.configurationNode !== node.id) {
      input.setConfigurationNode(null);
    }
    const expandedVersionNodeID = input.getExpandedVersionNodeID();
    if (expandedVersionNodeID && expandedVersionNodeID !== node.id) {
      input.setExpandedVersionNodeID(null);
    }
    return;
  }
  if (isInteractiveNodeControl(event.target)) return;
  if (input.getExpandedVersionNodeID()) {
    input.setExpandedVersionNodeID(null);
  }
  if (event.detail >= 2) return;
  if (event.shiftKey || event.ctrlKey || event.metaKey) {
    input.setConfigurationNode(null);
    return;
  }
  const selectedIDs = input.nodesRef.current
    .filter((value) => value.selected)
    .map((value) => value.id);
  if (selectedIDs.length >= 2 && selectedIDs.includes(node.id)) {
    input.selectOnlyNode(node.id);
    input.openConfigurationNode(node.id);
    return;
  }
  if (input.configurationNode === node.id) return;
  input.openConfigurationNode(node.id);
}

export function handleNodeDoubleClick(
  input: Pick<
    NodeClickProps,
    "setConfigurationNode" | "openTextEditor" | "openViewer" | "toolMode"
  >,
  event: ReactMouseEvent<Element>,
  node: CanvasFlowNode,
): void {
  if (input.toolMode !== "select") return;
  if (event.shiftKey || event.ctrlKey || event.metaKey) return;
  if (isInteractiveNodeControl(event.target)) return;
  input.setConfigurationNode(null);
  if (node.type === "text") {
    input.openTextEditor(node.id);
    return;
  }
  input.openViewer(node.id);
}

export type BatchExportLaunchRequest =
  | { mode: "toolbar" }
  | { mode: "selection"; nodeIDs: string[] };

export interface CanvasSurfaceProps
  extends
    NodeClickProps,
    CreateNodeMenuHandlerProps,
    CreateSelectionMenuHandlerProps,
    CreateGroupMenuHandlerProps {
  nodes: CanvasFlowNode[];
  edges: Edge[];
  projectID: string;
  batchExportRequest: BatchExportLaunchRequest | null;
  setBatchExportRequest: Dispatch<SetStateAction<BatchExportLaunchRequest | null>>;
  highlightedReferenceEdge: HighlightedReferenceEdge | null;
  isEdgeInteractive: (edge: Edge) => boolean;
  getFocusedNodeIDs: () => ReadonlySet<string>;
  dragging: boolean;
  focusContextRef: RefObject<CanvasConnectionVisibilityFocusContext>;
  viewport: Viewport;
  flow: RefObject<FlowInstance | null>;
  connectionLineComponent: (
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ) => ReactElement | null;
  edgesRef: RefObject<Edge[]>;
  connectionDrag: RefObject<ConnectionDragState | null>;
  changeReference: (source: string, target: string, connect: boolean) => Promise<void>;
  finishConnection: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void;
  edgeElement: (edgeID: string) => SVGGElement | null;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  anchorFrame: RefObject<number | null>;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  dragSessions: RefObject<Map<string, DragSession>>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  records: RefObject<CanvasNode[]>;
  commitMovedPositions: (positions: Position[]) => Promise<void>;
  commitDraggedNodes: (positions: Position[]) => Promise<void>;
  canvasGroups: CanvasGroupsController;
  children: ReactNode;
  versionSelectorContext: VersionSelectorContextValue;
  textDocuments: {
    body: (id: string) => string | undefined;
    change: (id: string, body: string) => void;
    flush: (id: string) => void;
    revision: (id: string) => number;
  };
  editing: TextEditingSession | null;
  playbackSuspension: {
    suspended: boolean;
    selectedNodeStore: SelectedNodeStore;
    arbitrator: CanvasPlaybackArbitrator;
    registerFocusListener: (listener: (suspended: boolean) => void) => () => void;
    registerPauseHandler: (pause: () => void) => () => void;
  } & VideoPositionRegistry;
  notifyNodeResize: (nodeID: string) => void;
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  nodeNameContext: NodeNameContextValue;
  renameNodeFromMenu: (nodeID: string) => void;
  hasClipboardSnapshot: boolean;
  copyNodes: (nodeIDs: string[]) => Promise<boolean>;
  pasteAtScreenPoint: (screenPoint: { x: number; y: number }) => Promise<void>;
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => Promise<string | null>;
  importLocal: (screenPoint?: { x: number; y: number }) => Promise<string | null>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  menu: CanvasMenu | null;
  nodeMenuRecord: CanvasNode | undefined;
  openSaveLibrary: (nodeID: string) => void;
  openSavePrompt: (nodeID: string) => void;
  openSaveDesignSheetSelection: (nodeIDs: string[]) => void;
  openImageEdit: (mode: DerivedImageEditMode, nodeID: string) => void;
  openDerivedMedia: (kind: DerivedMediaToolKind, nodeID: string) => void;
  extractVideoFrame: (nodeID: string, mode: VideoExtractFrameMode) => void;
  chooseMedia: (nodeID: string) => void;
  exportMedia: (nodeID: string) => void;
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  hasOpenViewer: boolean;
  hasOverlay: boolean;
  selectedAnchor: SelectedNodeAnchor | null;
  exportState: MediaExportSnapshot;
  overlays?: ReactNode;
  versionDragGhost?: VersionDragGhostState | null;
  retryFailedPositions: () => Promise<void>;
  detachedPromptError: string;
  retryDetachedPromptSaves: () => Promise<void>;
  discardDetachedPromptSaves: () => void;
  textEditorRef: RefObject<TextEditorHandle | null>;
  textSaver: CanvasTextSaver;
  closeTextEditor: () => void;
  notice: CanvasNotice | null;
  focusCanvasNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  focusCanvasGroup: (groupID: string) => boolean;
  dismissNotice: () => void;
  error: string;
  positionError: string;
  canvasReadState: CanvasReadState;
  toolMode: CanvasToolMode;
  aggregateDragRef: RefObject<boolean>;
  aggregateCommit: (sourceIDs: string[], targetID: string) => Promise<void>;
  rewireDragRef: RefObject<boolean>;
  cancelActiveRewireRef: RefObject<() => boolean>;
  rewireBlocked: boolean;
  rewireCommit: (fromSourceID: string, toSourceID: string, dragToken: number) => Promise<void>;
  wireCreateSession: WireCreateSession | null;
  onOpenWireCreateFromAggregate: (input: OpenAggregateWireCreateInput) => boolean;
  onSelectWireCreateKind: (kind: NodeKind) => void;
  onCancelWireCreate: () => void;
  onOnboardingNodeCreated: (nodeID: string) => void;
  configOverwriteOverlay: ReactNode;
  configApplyNotice: ReactNode;
  versionApplyError: VersionApplyError | null;
  reloadingVersionApplyError: boolean;
  undoingVersionApplyError: boolean;
  onRetryVersionApplyReload: (
    target: Extract<VersionApplyError, { kind: "reload-failed" }>,
  ) => void;
  onUndoVersionApplyError: (target: Extract<VersionApplyError, { kind: "reload-failed" }>) => void;
  onDismissVersionApplyError: (errorID?: string) => void;
  localMediaReloadError?: LocalMediaReloadError | null;
}

const PRO_OPTIONS = { hideAttribution: true };
const PAN_ON_DRAG_SELECT: number[] = [1];
const PAN_ON_DRAG_HAND: number[] = [0, 1];
const MULTI_SELECTION_KEY_CODE = ["Shift", "Control", "Meta"];
const NO_PAN_CLASS_NAME = "canvas-pan-ignore";

interface CanvasFlowSurfaceProps extends CanvasSurfaceProps {
  panning: boolean;
  wheelPanning: boolean;
  onPanningChange: (panning: boolean) => void;
  onWheelPanningChange: (wheelPanning: boolean) => void;
  clearSelection: () => void;
  selectOnlyNode: (nodeID: string) => void;
}

function CanvasFlowSurface(input: CanvasFlowSurfaceProps): ReactElement {
  const inputRef = useRef(input);
  inputRef.current = input;
  const visibilityContext = useContext(CanvasConnectionVisibilityContext);
  const minimapContext = useContext(CanvasMinimapContext);
  const [dimmedRewireEdgeIDs, setDimmedRewireEdgeIDs] = useState<ReadonlySet<string> | null>(null);
  const visibilityStore = visibilityContext.store;
  const visibilityStoreRef = useRef(visibilityStore);
  visibilityStoreRef.current = visibilityStore;
  const beginDragRef = useRef(visibilityContext.beginDrag);
  beginDragRef.current = visibilityContext.beginDrag;
  const visibilityMode = useStore(visibilityStore, (state) => state.mode);
  const activeDrag = useStore(visibilityStore, (state) => state.activeDrag);
  const recentlyCreatedEdges = useStore(visibilityStore, (state) => state.recentlyCreatedEdges);
  const focusedNodeID = useStore(visibilityStore, (state) => state.focusedNodeID);
  const hoveredNodeID = useStore(visibilityStore, (state) => state.hoveredNodeID);
  const selectedGroupID = useCanvasStore((state) => state.selectedGroupID);
  const minimapPanning = useStore(minimapContext.store, (state) => state.dragging);
  const expandedVersionNodeID = useStore(
    input.versionSelectorContext.expandedStore,
    (state) => state.expandedNodeID,
  );
  const focusedNodeIDs = useMemo(
    () => input.getFocusedNodeIDs(),
    [
      activeDrag,
      expandedVersionNodeID,
      focusedNodeID,
      hoveredNodeID,
      input.configurationNode,
      input.dragging,
      input.getFocusedNodeIDs,
      input.nodes,
      input.panning,
      input.wheelPanning,
      minimapPanning,
      selectedGroupID,
    ],
  );
  const previousProjectedEdgesRef = useRef<readonly Edge[] | null>(null);
  const displayedEdges = useMemo(
    () =>
      projectCanvasEdges(input.edges, {
        mode: visibilityMode,
        focusedNodeIDs,
        highlightedReferenceEdge: input.highlightedReferenceEdge,
        activeDrag,
        dimmedEdgeIDs: dimmedRewireEdgeIDs,
        recentlyCreatedEdges,
        previousProjectedEdges: previousProjectedEdgesRef.current,
      }),
    [
      activeDrag,
      dimmedRewireEdgeIDs,
      focusedNodeIDs,
      input.edges,
      input.highlightedReferenceEdge,
      recentlyCreatedEdges,
      visibilityMode,
    ],
  );
  previousProjectedEdgesRef.current = displayedEdges;
  const handleSelectionContextMenu = useCallback(
    (event: ReactMouseEvent<Element>, selected: CanvasFlowNode[]) => {
      createSelectionMenuHandler(inputRef.current)(event, selected);
    },
    [],
  );
  const handleGroupContextMenu = useCallback(
    (
      event: ReactMouseEvent<Element>,
      projection: CanvasGroupProjection,
      returnFocus?: Element | null,
    ) => {
      createGroupMenuHandler(inputRef.current)(event, projection, returnFocus);
    },
    [],
  );

  const handlers = useMemo(
    () => ({
      onInit: (instance: FlowInstance) => {
        inputRef.current.flow.current = instance;
        inputRef.current.scheduleAnchor();
      },
      onNodesChange: (changes: NodeChange<CanvasFlowNode>[]) => {
        // 拖拽帧仅写 canvasStore 局部瞬态位置，保持零 IPC 与 ReactFlow dragging 图层隔离
        const current = inputRef.current;
        const promoted = activePromotedZIndices(current.dragSessions.current);
        canvasStore.getState().applyFlowNodeChanges(changes, promoted);
        const hasDraggingPosition = changes.some(
          (change) => change.type === "position" && change.dragging && change.position,
        );
        if (hasDraggingPosition) {
          const activeNodeIDs = new Set<string>();
          for (const [sessionKey, session] of current.dragSessions.current) {
            if (sessionKey.startsWith("group:")) continue;
            for (const id of session.promoted.keys()) activeNodeIDs.add(id);
          }
          const draggedIDs =
            activeNodeIDs.size > 0
              ? Array.from(activeNodeIDs)
              : changes.flatMap((change) =>
                  change.type === "position" && change.dragging ? [change.id] : [],
                );
          current.canvasGroups.updateDropTargetPreview(draggedIDs);
        }
      },
      onEdgesChange: (changes: EdgeChange[]) => {
        const current = inputRef.current;
        const visibility = visibilityStoreRef.current.getState();
        const filtered = filterInteractiveEdgeChanges(
          changes,
          current.edgesRef.current,
          visibility.mode,
          current.getFocusedNodeIDs(),
        );
        canvasStore.getState().applyFlowEdgeChanges(filtered);
      },
      isValidConnection: (connection: Connection | Edge) =>
        connectionAllowed(connection, inputRef.current.edgesRef.current),
      onConnectStart: (event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
        if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") {
          inputRef.current.connectionDrag.current = null;
          return;
        }
        const nodeID = params.nodeId;
        const handleType = params.handleType;
        if (nodeID && (handleType === "source" || handleType === "target")) {
          const dragToken = beginDragRef.current([nodeID]);
          const root =
            inputRef.current.canvas.current?.querySelector<HTMLElement>(".react-flow") ?? null;
          const point = pointerClientPoint(event, null, root);
          inputRef.current.connectionDrag.current = {
            nodeID,
            handleType,
            cancelled: false,
            startClient: point ? { x: point.clientX, y: point.clientY } : null,
            dragToken,
          };
          return;
        }
        inputRef.current.connectionDrag.current = null;
      },
      onConnect: (connection: Connection) => {
        if (inputRef.current.connectionDrag.current) return;
        if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") return;
        void inputRef.current.changeReference(connection.source, connection.target, true);
      },
      onConnectEnd: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
        inputRef.current.finishConnection(event, state);
      },
      onNodeClick: (event: ReactMouseEvent<Element>, node: CanvasFlowNode) => {
        handleNodeClick(inputRef.current, event, node);
      },
      onNodeDoubleClick: (event: ReactMouseEvent<Element>, node: CanvasFlowNode) => {
        handleNodeDoubleClick(inputRef.current, event, node);
      },
      onNodeContextMenu: (event: ReactMouseEvent<Element>, node: CanvasFlowNode) => {
        createNodeMenuHandler(inputRef.current)(event, node);
      },
      onNodeMouseEnter: (_event: ReactMouseEvent<Element>, node: CanvasFlowNode) => {
        visibilityContext.setHoveredNodeID(node.id);
      },
      onNodeMouseLeave: (_event: ReactMouseEvent<Element>, node: CanvasFlowNode) => {
        visibilityContext.clearHoveredNodeID(node.id);
      },
      onEdgeContextMenu: (event: ReactMouseEvent<Element>, edge: Edge) => {
        const current = inputRef.current;
        createEdgeMenuHandler(
          current.setMenu,
          current.edgeElement,
          current.canvas,
          current.isEdgeInteractive,
        )(event, edge);
      },
      onPaneContextMenu: (event: MouseEvent | ReactMouseEvent<Element>) => {
        createPaneMenuHandler(inputRef.current)(event);
      },
      onPaneClick: () => {
        const current = inputRef.current;
        if (current.toolMode === "select") {
          canvasStore.getState().clearSelectedGroup();
        }
        current.setMenu(null);
        current.setConfigurationNode(null);
        current.setExpandedVersionNodeID(null);
      },
      onMoveStart: (event: MouseEvent | TouchEvent | null, value: Viewport) => {
        if (event && event.type !== "wheel") {
          inputRef.current.onPanningChange(true);
        }
        // React Flow reports the first pan-on-scroll tick only as a move start.
        if (event?.type === "wheel") {
          inputRef.current.onWheelPanningChange(true);
          inputRef.current.onMove(event, value);
          inputRef.current.scheduleAnchor();
        }
      },
      onMove: (event: MouseEvent | TouchEvent | null, value: Viewport) => {
        inputRef.current.onMove(event, value);
        inputRef.current.scheduleAnchor();
      },
      onMoveEnd: (event: MouseEvent | TouchEvent | null) => {
        if (event?.type === "wheel") {
          inputRef.current.onWheelPanningChange(false);
        }
      },
      onNodeDragStart: (_event: MouseEvent | TouchEvent, node: CanvasFlowNode) => {
        const current = inputRef.current;
        if (current.anchorFrame.current !== null) {
          cancelAnimationFrame(current.anchorFrame.current);
          current.anchorFrame.current = null;
        }
        const promoted = current.promoteDraggedNodes(node.id);
        current.dragSessions.current.set(node.id, { promoted });
        current.setConfigurationAnchorPending(true);
        current.setDragging(true);
      },
      onNodeDragStop: (
        _event: MouseEvent | TouchEvent,
        node: CanvasFlowNode,
        moved: CanvasFlowNode[],
      ) => {
        const current = inputRef.current;
        const session = current.dragSessions.current.get(node.id);
        current.dragSessions.current.delete(node.id);
        if (current.dragSessions.current.size === 0) {
          current.setDragging(false);
          current.scheduleAnchor();
        }
        const positions = moved.map((value) => ({
          id: value.id,
          x: value.position.x,
          y: value.position.y,
          z_index:
            session?.promoted.get(value.id) ??
            current.records.current.find((record) => record.node.id === value.id)?.z_index ??
            value.zIndex ??
            0,
        }));
        if (!positions.length) {
          canvasStore.getState().setDropTargetGroupID(null);
          return;
        }
        void current.commitDraggedNodes(positions).catch(() => {});
      },
    }),
    [
      handleSelectionContextMenu,
      visibilityContext.clearHoveredNodeID,
      visibilityContext.setHoveredNodeID,
    ],
  );

  return (
    <ReactFlow<CanvasFlowNode, Edge>
      nodes={input.nodes}
      edges={displayedEdges}
      nodeTypes={canvasNodeTypes}
      edgeTypes={canvasEdgeTypes}
      defaultViewport={input.viewport}
      onInit={handlers.onInit}
      onNodesChange={handlers.onNodesChange}
      onEdgesChange={handlers.onEdgesChange}
      connectionRadius={0}
      connectionLineComponent={input.connectionLineComponent}
      isValidConnection={handlers.isValidConnection}
      onConnectStart={handlers.onConnectStart}
      onConnect={handlers.onConnect}
      onConnectEnd={handlers.onConnectEnd}
      onNodeClick={handlers.onNodeClick}
      onNodeDoubleClick={handlers.onNodeDoubleClick}
      onNodeContextMenu={handlers.onNodeContextMenu}
      onNodeMouseEnter={handlers.onNodeMouseEnter}
      onNodeMouseLeave={handlers.onNodeMouseLeave}
      onEdgeContextMenu={handlers.onEdgeContextMenu}
      onPaneContextMenu={handlers.onPaneContextMenu}
      onPaneClick={handlers.onPaneClick}
      onMoveStart={handlers.onMoveStart}
      onMove={handlers.onMove}
      onMoveEnd={handlers.onMoveEnd}
      onNodeDragStart={handlers.onNodeDragStart}
      onNodeDragStop={handlers.onNodeDragStop}
      nodeDragThreshold={5}
      nodeClickDistance={6}
      paneClickDistance={6}
      selectionOnDrag={input.toolMode === "select"}
      selectionMode={SelectionMode.Partial}
      selectionKeyCode={null}
      panActivationKeyCode={null}
      panOnDrag={input.toolMode === "select" ? PAN_ON_DRAG_SELECT : PAN_ON_DRAG_HAND}
      noPanClassName={NO_PAN_CLASS_NAME}
      elementsSelectable={input.toolMode === "select"}
      nodesDraggable={input.toolMode === "select"}
      nodesConnectable={input.toolMode === "select"}
      nodesFocusable={input.toolMode === "select"}
      edgesFocusable={input.toolMode === "select"}
      connectOnClick={input.toolMode === "select"}
      multiSelectionKeyCode={MULTI_SELECTION_KEY_CODE}
      deleteKeyCode={null}
      minZoom={0.15}
      maxZoom={2.5}
      panOnScroll
      zoomOnScroll={false}
      zoomOnPinch
      zoomOnDoubleClick={false}
      proOptions={PRO_OPTIONS}
      className="flow-canvas"
      data-testid="flow-canvas"
    >
      <ConnectionDragCancelController
        drag={input.connectionDrag}
        toolMode={input.toolMode}
        endDrag={visibilityContext.endDrag}
      />
      <Background gap={24} color="var(--canvas-dot)" bgColor="var(--surface-canvas)" />
      <CanvasGroupLayer
        toolMode={input.toolMode}
        flow={input.flow}
        edges={input.edges}
        editorStore={input.canvasGroups.editorStore}
        dragSessions={input.dragSessions}
        setDragging={input.setDragging}
        setConfigurationNode={input.setConfigurationNode}
        setExpandedVersionNodeID={input.setExpandedVersionNodeID}
        setConfigurationAnchorPending={input.setConfigurationAnchorPending}
        scheduleAnchor={input.scheduleAnchor}
        promoteGroupForDrag={input.canvasGroups.promoteGroupForDrag}
        finishGroupDrag={input.canvasGroups.finishGroupDrag}
        abortGroupDrag={input.canvasGroups.abortGroupDrag}
        beginRenameGroup={input.canvasGroups.beginRenameGroup}
        closeRenameGroup={input.canvasGroups.closeRenameGroup}
        saveRenameGroup={input.canvasGroups.saveRenameGroup}
        updateGroupColor={input.canvasGroups.updateGroupColor}
        onGroupContextMenu={handleGroupContextMenu}
        aggregateDragRef={input.aggregateDragRef}
        aggregateCommit={input.aggregateCommit}
        onOpenWireCreate={input.onOpenWireCreateFromAggregate}
      />
      <MultiSelectionFrame
        nodes={input.nodes}
        edges={input.edges}
        toolMode={input.toolMode}
        dragSessions={input.dragSessions}
        promoteDraggedNodes={input.promoteDraggedNodes}
        commitMovedPositions={input.commitDraggedNodes}
        onUpdateDropPreview={input.canvasGroups.updateDropTargetPreview}
        setDragging={input.setDragging}
        setConfigurationAnchorPending={input.setConfigurationAnchorPending}
        scheduleAnchor={input.scheduleAnchor}
        onContextMenu={handleSelectionContextMenu}
        clearSelection={input.clearSelection}
        aggregateDragRef={input.aggregateDragRef}
        aggregateCommit={input.aggregateCommit}
        onOpenWireCreate={input.onOpenWireCreateFromAggregate}
      />
      <RewireWire
        projectID={input.projectID}
        nodes={input.nodes}
        edges={input.edges}
        toolMode={input.toolMode}
        blocked={input.rewireBlocked}
        activeRef={input.rewireDragRef}
        cancelRef={input.cancelActiveRewireRef}
        onDimmedEdgeIDsChange={setDimmedRewireEdgeIDs}
        commit={input.rewireCommit}
      />
      {input.wireCreateSession ? (
        <WireCreateFrozenPreview session={input.wireCreateSession} />
      ) : null}
      {input.children}
      <CanvasMinimap />
    </ReactFlow>
  );
}

export function CanvasSurface(context: CanvasSurfaceProps): ReactElement {
  const {
    versionSelectorContext,
    textDocuments,
    editing,
    playbackSuspension,
    notifyNodeResize,
    canvas,
    openContextMenuFromKeyboard,
    nodeNameContext,
    renameNodeFromMenu,
    hasClipboardSnapshot,
    copyNodes,
    pasteAtScreenPoint,
    drop,
    add,
    importLocal,
    nodes,
    menu,
    nodeMenuRecord,
    setMenu,
    flow,
    openViewer,
    openSaveLibrary,
    openSavePrompt,
    openSaveDesignSheetSelection,
    openImageEdit,
    openDerivedMedia,
    extractVideoFrame,
    chooseMedia,
    exportMedia,
    openTextEditor,
    deleteNodes,
    changeReference,
    setLibraryOpen,
    projectID,
    batchExportRequest,
    setBatchExportRequest,
    hasOpenViewer,
    hasOverlay,
    selectedAnchor,
    exportState,
    overlays,
    versionDragGhost,
    textEditorRef,
    textSaver,
    closeTextEditor,
    notice,
    focusCanvasNode,
    focusCanvasGroup,
    dismissNotice,
    error,
    positionError,
    retryFailedPositions,
    detachedPromptError,
    retryDetachedPromptSaves,
    discardDetachedPromptSaves,
    canvasReadState,
    onOnboardingNodeCreated,
    configOverwriteOverlay,
    configApplyNotice,
    versionApplyError,
    reloadingVersionApplyError,
    undoingVersionApplyError,
    onRetryVersionApplyReload,
    onUndoVersionApplyError,
    onDismissVersionApplyError,
    localMediaReloadError = null,
    toolMode,
    setConfigurationNode,
    setExpandedVersionNodeID,
    configurationNode,
    dragging,
    focusContextRef,
  } = context;
  const reducedMotion = usePrefersReducedMotion();
  const searchContext = useContext(CanvasSearchContext);
  const connectionVisibility = useContext(CanvasConnectionVisibilityContext);
  const minimapContext = useContext(CanvasMinimapContext);
  const hasActiveSearchQuery = useStore(
    searchContext.store,
    (state) => state.open && state.normalizedQuery.length > 0,
  );

  const [panning, setPanning] = useState(false);
  const [wheelPanning, setWheelPanning] = useState(false);
  const updatePanning = useCallback(
    (next: boolean) => {
      focusContextRef.current.panning = next;
      setPanning(next);
    },
    [focusContextRef],
  );
  const updateWheelPanning = useCallback(
    (next: boolean) => {
      focusContextRef.current.wheelPanning = next;
      setWheelPanning(next);
    },
    [focusContextRef],
  );
  const multiSelectionMembers = useMemo(() => {
    const selectedIDs = nodes.filter((node) => node.selected).map((node) => node.id);
    return selectedIDs.length >= 2 ? new Set(selectedIDs) : null;
  }, [nodes]);

  useEffect(() => {
    const clearPointerPanning = () => updatePanning(false);
    const resetPanningOnBlur = () => {
      updatePanning(false);
      updateWheelPanning(false);
    };
    window.addEventListener("pointerup", clearPointerPanning, true);
    window.addEventListener("pointercancel", clearPointerPanning, true);
    window.addEventListener("mouseup", clearPointerPanning, true);
    window.addEventListener("blur", resetPanningOnBlur);
    return () => {
      window.removeEventListener("pointerup", clearPointerPanning, true);
      window.removeEventListener("pointercancel", clearPointerPanning, true);
      window.removeEventListener("mouseup", clearPointerPanning, true);
      window.removeEventListener("blur", resetPanningOnBlur);
    };
  }, [updatePanning, updateWheelPanning]);

  useEffect(() => {
    if (menu?.kind !== "edge") return;
    const edgeID = menu.edgeID;
    const checkEdgeAvailable = () => {
      const edge = canvasStore.getState().edges.find((candidate) => candidate.id === edgeID);
      if (!edge || !context.isEdgeInteractive(edge)) setMenu(null);
    };
    checkEdgeAvailable();
    const unsubscribeCanvas = canvasStore.subscribe(checkEdgeAvailable);
    const unsubscribeVisibility = connectionVisibility.store.subscribe(checkEdgeAvailable);
    const unsubscribeExpanded = versionSelectorContext.expandedStore.subscribe(checkEdgeAvailable);
    const unsubscribeMinimap = minimapContext.store.subscribe(checkEdgeAvailable);
    return () => {
      unsubscribeCanvas();
      unsubscribeVisibility();
      unsubscribeExpanded();
      unsubscribeMinimap();
    };
  }, [
    configurationNode,
    connectionVisibility.store,
    context.isEdgeInteractive,
    dragging,
    menu,
    minimapContext.store,
    panning,
    setMenu,
    versionSelectorContext.expandedStore,
    wheelPanning,
  ]);

  const closeBlankCanvasLayers = useCallback(() => {
    setMenu(null);
    setConfigurationNode(null);
    setExpandedVersionNodeID(null);
  }, [setConfigurationNode, setExpandedVersionNodeID, setMenu]);

  const clearSelection = useCallback(() => {
    canvasStore.getState().clearSelection();
    closeBlankCanvasLayers();
  }, [closeBlankCanvasLayers]);

  const selectOnlyNode = useCallback((nodeID: string) => {
    canvasStore.getState().selectOnlyNode(nodeID);
  }, []);

  const minimapPanning = useStore(minimapContext.store, (state) => state.dragging);
  const actionBarNode = useMemo(() => {
    if (
      toolMode !== "select" ||
      dragging ||
      panning ||
      minimapPanning ||
      hasOverlay ||
      menu !== null ||
      context.wireCreateSession !== null ||
      versionDragGhost != null
    ) {
      return null;
    }
    let single: CanvasFlowNode | null = null;
    for (const node of nodes) {
      if (!node.selected) continue;
      if (single) return null;
      single = node;
    }
    if (!single || single.type === "text" || !single.data.media) return null;
    return single;
  }, [
    context.wireCreateSession,
    dragging,
    hasOverlay,
    menu,
    minimapPanning,
    nodes,
    panning,
    toolMode,
    versionDragGhost,
  ]);
  const exportBusy = exportState.status === "choosing" || exportState.status === "writing";

  return (
    <NodeNameContext value={nodeNameContext}>
      <VersionSelectorContext value={versionSelectorContext}>
        <TextDocumentContext value={textDocuments}>
          <EditingTextContext value={editing?.id ?? null}>
            <PlaybackSuspensionContext value={playbackSuspension}>
              <NodeResizeContext value={notifyNodeResize}>
                <div
                  ref={canvas}
                  className="ticket-canvas"
                  tabIndex={0}
                  data-canvas-tool={toolMode}
                  data-search-active={hasActiveSearchQuery ? "true" : undefined}
                  data-canvas-panning={panning && toolMode === "hand" ? "true" : undefined}
                  onPointerDownCapture={(event) => {
                    if (event.button !== 0 || !isBlankCanvasTarget(event.target)) return;
                    if (toolMode === "select") {
                      canvasStore.getState().clearSelectedGroup();
                    }
                    closeBlankCanvasLayers();
                  }}
                  onClickCapture={(event) => {
                    if (
                      toolMode !== "hand" ||
                      event.button !== 0 ||
                      !isBlankCanvasTarget(event.target)
                    ) {
                      return;
                    }
                    event.stopPropagation();
                    closeBlankCanvasLayers();
                  }}
                  onKeyDown={openContextMenuFromKeyboard}
                  onDragOver={(event) => {
                    if (hasDraggedFiles(event.dataTransfer)) {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "copy";
                    }
                  }}
                  onDrop={drop}
                >
                  <MultiSelectionContext value={multiSelectionMembers}>
                    <CanvasFlowSurface
                      {...context}
                      panning={panning}
                      wheelPanning={wheelPanning}
                      onPanningChange={updatePanning}
                      onWheelPanningChange={updateWheelPanning}
                      clearSelection={clearSelection}
                      selectOnlyNode={selectOnlyNode}
                    />
                  </MultiSelectionContext>

                  <CanvasSearchBar />

                  {canvasReadState === "ready" && nodes.length === 0 ? (
                    <EmptyCanvasGuide
                      onAdd={async (kind) => {
                        const nodeID = await add(kind);
                        if (nodeID) {
                          onOnboardingNodeCreated(nodeID);
                          return true;
                        }
                        return false;
                      }}
                      onImport={async () => {
                        const nodeID = await importLocal();
                        if (nodeID) onOnboardingNodeCreated(nodeID);
                      }}
                    />
                  ) : null}

                  <CanvasToolbar
                    onAdd={(kind) => {
                      void add(kind);
                    }}
                    onImport={() => {
                      void importLocal();
                    }}
                    onOpenLibrary={() => {
                      setMenu(null);
                      setLibraryOpen(true);
                    }}
                    onOpenBatchExport={() => {
                      setMenu(null);
                      setBatchExportRequest({ mode: "toolbar" });
                    }}
                  />

                  <BatchExportDialog
                    open={batchExportRequest !== null}
                    projectID={projectID}
                    initialSelectedNodeIDs={
                      batchExportRequest?.mode === "selection"
                        ? batchExportRequest.nodeIDs
                        : undefined
                    }
                    textEditorRef={textEditorRef}
                    textSaver={textSaver}
                    onClose={() => setBatchExportRequest(null)}
                  />

                  {actionBarNode && selectedAnchor ? (
                    <NodeActionBar
                      node={actionBarNode}
                      anchor={selectedAnchor}
                      configurationNode={configurationNode}
                      exportBusy={exportBusy}
                      onPreview={openViewer}
                      onExport={exportMedia}
                      onOpenImageEdit={openImageEdit}
                      onTrimVideo={(nodeID) => openDerivedMedia("video_trim", nodeID)}
                      onSpeedVideo={(nodeID) => openDerivedMedia("video_speed", nodeID)}
                      onMuxAudio={(nodeID) => openDerivedMedia("video_mux_audio", nodeID)}
                      onOverlayText={(nodeID) => openDerivedMedia("video_overlay_text", nodeID)}
                      onWatermarkVideo={(nodeID) =>
                        openDerivedMedia("video_overlay_watermark", nodeID)
                      }
                      onFadeAudio={(nodeID) => openDerivedMedia("audio_fade", nodeID)}
                      onExtractFrame={extractVideoFrame}
                      getVideoTimeMs={playbackSuspension.readVideoPosition}
                    />
                  ) : null}

                  {menu ? (
                    <CanvasContextMenu
                      menu={menu}
                      record={nodeMenuRecord}
                      hasClipboardSnapshot={hasClipboardSnapshot}
                      onClose={() => setMenu(null)}
                      onAdd={(kind) =>
                        void add(
                          kind,
                          menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined,
                        )
                      }
                      onImportLocal={() =>
                        void importLocal(
                          menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined,
                        )
                      }
                      onFitView={() => {
                        void flow.current?.fitView({
                          padding: 0.2,
                          duration: reducedMotion ? 0 : 200,
                        });
                      }}
                      onPreview={openViewer}
                      onMetadata={(nodeID) => openViewer(nodeID, true)}
                      onSaveLibrary={openSaveLibrary}
                      onSavePrompt={openSavePrompt}
                      onReplace={chooseMedia}
                      onExport={exportMedia}
                      exportBusy={exportBusy}
                      onEditText={openTextEditor}
                      onRename={renameNodeFromMenu}
                      onCopyNodes={(ids) => {
                        void copyNodes(ids);
                      }}
                      onPasteAtPoint={(point) => {
                        void pasteAtScreenPoint(point);
                      }}
                      onDeleteNodes={(ids) => deleteNodes(ids)}
                      onDeleteSelection={(ids, selectedEdges) => deleteNodes(ids, selectedEdges)}
                      onExportSelection={(nodeIDs) => {
                        setMenu(null);
                        setBatchExportRequest({ mode: "selection", nodeIDs });
                      }}
                      onSaveDesignSheetSelection={(nodeIDs) => {
                        setMenu(null);
                        openSaveDesignSheetSelection(nodeIDs);
                      }}
                      onDisconnect={(source, target) => {
                        const liveEdge = canvasStore
                          .getState()
                          .edges.find((edge) => edge.source === source && edge.target === target);
                        if (!liveEdge || !context.isEdgeInteractive(liveEdge)) {
                          setMenu(null);
                          return;
                        }
                        void changeReference(source, target, false);
                      }}
                      onGroupNodes={(nodeIDs) => {
                        void context.canvasGroups.createGroup(nodeIDs);
                      }}
                      onRemoveFromGroup={(nodeIDs) => {
                        void context.canvasGroups.removeNodesFromGroup(nodeIDs);
                      }}
                      onUngroup={(groupID) => {
                        void context.canvasGroups.ungroup(groupID);
                      }}
                      onRenameGroup={context.canvasGroups.renameGroupFromMenu}
                      onUpdateGroupColor={(groupID, color: CanvasGroupColorKey) => {
                        void context.canvasGroups.updateGroupColor(groupID, color);
                      }}
                    />
                  ) : null}

                  {context.wireCreateSession ? (
                    <WireCreateMenu
                      session={context.wireCreateSession}
                      onSelectKind={context.onSelectWireCreateKind}
                      onCancel={context.onCancelWireCreate}
                    />
                  ) : null}

                  {overlays}

                  {versionDragGhost ? <VersionDragGhost ghost={versionDragGhost} /> : null}

                  <AnimatePresence>
                    {editing ? (
                      <TextEditor
                        ref={textEditorRef}
                        key={`${editing.id}-${editing.session}`}
                        nodeID={editing.id}
                        initialBody={editing.body}
                        sourceRect={editing.sourceRect}
                        readOnly={Boolean(
                          nodes.find((node) => node.id === editing.id)?.data.taskLocked,
                        )}
                        onChange={(body) => textSaver.stageText(editing.id, body)}
                        onFlush={() => textSaver.flushText(editing.id)}
                        onClose={closeTextEditor}
                      />
                    ) : null}
                  </AnimatePresence>

                  {configOverwriteOverlay}

                  <CanvasBottomFeedback
                    notice={notice}
                    focusCanvasNode={focusCanvasNode}
                    focusCanvasGroup={focusCanvasGroup}
                    dismissNotice={dismissNotice}
                    error={error}
                    positionError={positionError}
                    detachedPromptError={detachedPromptError}
                    retryFailedPositions={retryFailedPositions}
                    retryDetachedPromptSaves={retryDetachedPromptSaves}
                    discardDetachedPromptSaves={discardDetachedPromptSaves}
                    hasOpenViewer={hasOpenViewer}
                    versionApplyError={versionApplyError}
                    reloadingVersionApplyError={reloadingVersionApplyError}
                    undoingVersionApplyError={undoingVersionApplyError}
                    onRetryVersionApplyReload={onRetryVersionApplyReload}
                    onUndoVersionApplyError={onUndoVersionApplyError}
                    onDismissVersionApplyError={onDismissVersionApplyError}
                    localMediaReloadError={localMediaReloadError}
                    configApplyNotice={configApplyNotice}
                    exportState={exportState}
                  />
                </div>
              </NodeResizeContext>
            </PlaybackSuspensionContext>
          </EditingTextContext>
        </TextDocumentContext>
      </VersionSelectorContext>
    </NodeNameContext>
  );
}
