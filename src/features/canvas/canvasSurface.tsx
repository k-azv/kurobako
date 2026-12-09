import type {
  ClipboardEvent as ReactClipboardEvent,
  Dispatch,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";
import { memo, useMemo, useRef } from "react";
import {
  Background,
  ReactFlow,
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
import type {
  Asset,
  AssetItem,
  CanvasNode,
  Position,
  SavedPrompt,
  TaskSummary,
} from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import {
  NodeConfiguration,
  type SelectedNodeAnchor,
} from "@/features/configuration/NodeConfiguration";
import { LibraryModal } from "@/features/library/LibraryModal";
import type { ApplyPromptOutcome } from "@/features/library/libraryTypes";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import {
  SaveToLibraryDialog,
  type SaveToLibrarySource,
} from "@/features/library/SaveToLibraryDialog";
import { hasDraggedFiles } from "@/features/media/mediaAssets";
import { MediaExportFeedback } from "@/features/media/MediaExportFeedback";
import type { MediaExportSnapshot } from "@/features/media/mediaExportCoordinator";
import { MediaViewer, type ViewerMedia } from "@/features/media/MediaViewer";
import type { TaskAction, TaskActionFailure } from "@/lib/taskState";
import type { TextEditingSession } from "./canvasAssetActions";
import { connectionAllowed, type ConnectionDragState } from "./CanvasConnection";
import {
  CanvasContextMenu,
  createEdgeMenuHandler,
  createNodeMenuHandler,
  createPaneMenuHandler,
  createSelectionMenuHandler,
  type CanvasMenu,
  type CreateNodeMenuHandlerProps,
  type CreateSelectionMenuHandlerProps,
  type SelectionMenuEdge,
} from "./CanvasContextMenu";
import type { CanvasNodeProjectionMap } from "./canvasNodeProjection";
import {
  canvasStore,
  type CanvasReadState,
  type CanvasTextSaver,
  type DragSession,
} from "./canvasStore";
import { CanvasToolbar, EmptyCanvasGuide } from "./CanvasToolbar";
import {
  EditingTextContext,
  NodeNameContext,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
  type NodeNameContextValue,
  type VersionSelectorContextValue,
} from "./contexts";
import type { VersionApplyOutcome } from "./draftOverwritePreview";
import { AudioNode } from "./nodes/AudioNode";
import { ImageNode } from "./nodes/ImageNode";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import { TextNode } from "./nodes/TextNode";
import { VideoNode } from "./nodes/VideoNode";
import type { FlowInstance, ProjectAssetCommit } from "./projectAssetPlacement";
import { TextEditor, type TextEditorHandle } from "./TextEditor";
import type { CanvasPlaybackArbitrator } from "./usePlaybackLifecycle";

const CanvasFlowNodeView = memo(function CanvasFlowNodeView({
  id,
  type,
  data,
}: NodeProps<CanvasFlowNode>): ReactElement {
  switch (type) {
    case "text":
      return <TextNode id={id} data={data} />;
    case "image":
      return <ImageNode id={id} data={data} />;
    case "video":
      return <VideoNode id={id} data={data} />;
    case "audio":
      return <AudioNode id={id} data={data} />;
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
  // 画布外置节点名称按钮允许单击穿透选中并展开配置舱，双击则由 NodeNameControl 拦截进入重命名
  if (target.closest(".node-name-trigger")) return false;
  return Boolean(
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.react-flow__handle,.react-flow__node .nodrag,.version-selector,.version-switch-dialog",
    ),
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
  expandedVersionNodeID: string | null;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  configurationNode: string | null;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  openConfigurationNode: (nodeID: string) => void;
  scheduleAnchor: () => void;
}

export function handleNodeClick(
  input: NodeClickProps,
  event: ReactMouseEvent<Element>,
  node: CanvasFlowNode,
): void {
  if (isInteractiveNodeControl(event.target)) return;
  if (input.expandedVersionNodeID) {
    input.setExpandedVersionNodeID(null);
  }
  if (event.detail >= 2) return;
  if (input.configurationNode === node.id) return;
  input.openConfigurationNode(node.id);
}

export function handleNodeDoubleClick(
  input: Pick<NodeClickProps, "setConfigurationNode" | "openTextEditor" | "openViewer">,
  event: ReactMouseEvent<Element>,
  node: CanvasFlowNode,
): void {
  if (
    isInteractiveNodeControl(event.target) ||
    (event.target instanceof Element && event.target.closest(".node-name-trigger"))
  ) {
    return;
  }
  input.setConfigurationNode(null);
  if (node.type === "text") {
    input.openTextEditor(node.id);
    return;
  }
  input.openViewer(node.id);
}

export interface CanvasSurfaceProps
  extends NodeClickProps, CreateNodeMenuHandlerProps, CreateSelectionMenuHandlerProps {
  nodes: CanvasFlowNode[];
  edges: Edge[];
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
    selectedNodeID: string | null;
    arbitrator: CanvasPlaybackArbitrator;
    registerFocusListener: (listener: (suspended: boolean) => void) => () => void;
    registerPauseHandler: (pause: () => void) => () => void;
  };
  notifyNodeResize: (nodeID: string) => void;
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  nodeNameContext: NodeNameContextValue;
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
  renameNodeFromMenu: (nodeID: string) => void;
  paste: (event: ReactClipboardEvent<HTMLDivElement>) => void;
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => Promise<string | null>;
  importLocal: (screenPoint?: { x: number; y: number }) => Promise<string | null>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  menu: CanvasMenu | null;
  nodeMenuRecord: CanvasNode | undefined;
  openSaveLibrary: (nodeID: string) => void;
  openSavePrompt: (nodeID: string) => void;
  chooseMedia: (nodeID: string) => void;
  exportMedia: (nodeID: string) => void;
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  viewer: ViewerMedia | null;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  exportViewerMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  selectedAnchor: SelectedNodeAnchor | null;
  projectID: string;
  dragging: boolean;
  configurationAnchorPending: boolean;
  configurationActiveTask: TaskSummary | undefined;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  configurationTaskActionError: TaskActionFailure | undefined;
  configurationTaskActionErrorTask: TaskSummary | undefined;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  undoNodeConfig: (nodeID: string) => Promise<void>;
  retryFailedPositions: () => Promise<void>;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush: (flush: (() => void) | null) => void;
  libraryOpen: boolean;
  selectedLibraryNode:
    | { nodeID: string; type: "text" | "image" | "video" | "audio"; taskLocked: boolean }
    | undefined;
  libraryCanvasNodes: {
    id: string;
    type: "text" | "image" | "video" | "audio";
    hasContent: boolean;
    taskLocked: boolean;
  }[];
  dropLibraryAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => Promise<void>;
  dropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  dropSavedPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<ApplyPromptOutcome>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => Promise<ApplyPromptOutcome>;
  openLibraryViewer: (asset: Asset) => void;
  openLibraryItemViewer: (item: AssetItem) => void;
  openSaveAsset: (asset: Asset) => void;
  saveLibrarySource: SaveToLibrarySource | null;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  showNotice: (text: string) => void;
  savePromptSource: { nodeID: string; assetID: string; nodeKind: string } | null;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
  textEditorRef: RefObject<TextEditorHandle | null>;
  textSaver: CanvasTextSaver;
  closeTextEditor: () => void;
  notice: string;
  error: string;
  positionError: string;
  canvasReadState: CanvasReadState;
  onOnboardingNodeCreated: (nodeID: string) => void;
  draftOverwriteOverlay: ReactNode;
}

const PRO_OPTIONS = { hideAttribution: true };
const PAN_ON_DRAG: number[] = [0, 1];
const MULTI_SELECTION_KEY_CODE = ["Shift", "Control", "Meta"];

function CanvasFlowSurface(input: CanvasSurfaceProps): ReactElement {
  const inputRef = useRef(input);
  inputRef.current = input;

  const handlers = useMemo(
    () => ({
      onInit: (instance: FlowInstance) => {
        inputRef.current.flow.current = instance;
        inputRef.current.scheduleAnchor();
      },
      onNodesChange: (changes: NodeChange<CanvasFlowNode>[]) => {
        // 拖拽帧仅写 canvasStore 局部瞬态位置，保持零 IPC 与 ReactFlow dragging 图层隔离
        const promoted = activePromotedZIndices(inputRef.current.dragSessions.current);
        canvasStore.getState().applyFlowNodeChanges(changes, promoted);
      },
      onEdgesChange: (changes: EdgeChange[]) => {
        canvasStore.getState().applyFlowEdgeChanges(changes);
      },
      isValidConnection: (connection: Connection | Edge) =>
        connectionAllowed(connection, inputRef.current.edgesRef.current),
      onConnectStart: (_event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
        inputRef.current.connectionDrag.current =
          params.nodeId && (params.handleType === "source" || params.handleType === "target")
            ? { nodeID: params.nodeId, handleType: params.handleType, cancelled: false }
            : null;
      },
      onConnect: (connection: Connection) => {
        if (inputRef.current.connectionDrag.current) return;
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
      onEdgeContextMenu: (event: ReactMouseEvent<Element>, edge: Edge) => {
        const current = inputRef.current;
        createEdgeMenuHandler(current.setMenu, current.edgeElement, current.canvas)(event, edge);
      },
      onSelectionContextMenu: (
        event: ReactMouseEvent<Element>,
        selectedNodes: CanvasFlowNode[],
      ) => {
        createSelectionMenuHandler(inputRef.current)(event, selectedNodes);
      },
      onPaneContextMenu: (event: MouseEvent | ReactMouseEvent<Element>) => {
        const current = inputRef.current;
        createPaneMenuHandler(current.setMenu, current.canvas)(event);
      },
      onPaneClick: () => {
        const current = inputRef.current;
        current.setMenu(null);
        current.setConfigurationNode(null);
        current.setExpandedVersionNodeID(null);
      },
      onMoveStart: (event: MouseEvent | TouchEvent | null, value: Viewport) => {
        // React Flow reports the first pan-on-scroll tick only as a move start.
        if (event?.type === "wheel") {
          inputRef.current.onMove(event, value);
          inputRef.current.scheduleAnchor();
        }
      },
      onMove: (event: MouseEvent | TouchEvent | null, value: Viewport) => {
        inputRef.current.onMove(event, value);
        inputRef.current.scheduleAnchor();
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
        if (!positions.length) return;
        void current.commitMovedPositions(positions).catch(() => {});
      },
    }),
    [],
  );

  return (
    <ReactFlow<CanvasFlowNode, Edge>
      nodes={input.nodes}
      edges={input.edges}
      nodeTypes={canvasNodeTypes}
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
      onEdgeContextMenu={handlers.onEdgeContextMenu}
      onSelectionContextMenu={handlers.onSelectionContextMenu}
      onPaneContextMenu={handlers.onPaneContextMenu}
      onPaneClick={handlers.onPaneClick}
      onMoveStart={handlers.onMoveStart}
      onMove={handlers.onMove}
      onNodeDragStart={handlers.onNodeDragStart}
      onNodeDragStop={handlers.onNodeDragStop}
      nodeDragThreshold={5}
      nodeClickDistance={6}
      selectionOnDrag
      panOnDrag={PAN_ON_DRAG}
      multiSelectionKeyCode={MULTI_SELECTION_KEY_CODE}
      deleteKeyCode={null}
      minZoom={0.15}
      maxZoom={2.5}
      panOnScroll
      zoomOnScroll
      zoomOnDoubleClick={false}
      proOptions={PRO_OPTIONS}
      className="flow-canvas"
      data-testid="flow-canvas"
    >
      <Background gap={24} color="rgba(255, 255, 255, 0.06)" bgColor="#08090C" />
      {input.children}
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
    paste,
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
    chooseMedia,
    exportMedia,
    openTextEditor,
    deleteNodes,
    changeReference,
    setLibraryOpen,
    viewer,
    setViewer,
    exportViewerMedia,
    exportState,
    applyVersionConfig,
    configurationNode,
    selectedAnchor,
    projectID,
    dragging,
    configurationAnchorPending,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction,
    configurationTaskActionError,
    configurationTaskActionErrorTask,
    onTaskAction,
    onDismissTaskActionError,
    run,
    undoNodeConfig,
    setConfigurationNode,
    closeCanvasLayer,
    registerPromptEditorFlush,
    libraryOpen,
    selectedLibraryNode,
    libraryCanvasNodes,
    nodeProjection,
    onFocusNode,
    dropLibraryAsset,
    dropLibraryItem,
    dropSavedPrompt,
    addLibraryItemToCanvas,
    addProjectAssetToCanvas,
    applyLibraryPrompt,
    openLibraryViewer,
    openLibraryItemViewer,
    openSaveAsset,
    saveLibrarySource,
    setSaveLibrarySource,
    showNotice,
    savePromptSource,
    setSavePromptSource,
    textEditorRef,
    nodesRef,
    textSaver,
    closeTextEditor,
    notice,
    error,
    positionError,
    retryFailedPositions,
    canvasReadState,
    onOnboardingNodeCreated,
    draftOverwriteOverlay,
  } = context;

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
                  <CanvasFlowSurface {...context} />

                  {canvasReadState === "ready" && nodes.length === 0 ? (
                    <EmptyCanvasGuide
                      onAdd={async (kind) => {
                        const nodeID = await add(kind);
                        if (nodeID) onOnboardingNodeCreated(nodeID);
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
                  />

                  {menu ? (
                    <CanvasContextMenu
                      menu={menu}
                      record={nodeMenuRecord}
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
                        void flow.current?.fitView({ padding: 0.2, duration: 220 });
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
                      exportMedia={exportViewerMedia}
                      exportState={exportState}
                      versionSwitchFlow={versionSelectorContext}
                      onApplyConfigToDraft={
                        viewer.nodeID && viewer.versionID
                          ? (versionID) => applyVersionConfig(viewer.nodeID!, versionID)
                          : undefined
                      }
                    />
                  ) : null}
                  {!viewer ? <MediaExportFeedback state={exportState} placement="canvas" /> : null}

                  {configurationNode && selectedAnchor?.nodeID === configurationNode ? (
                    <NodeConfiguration
                      nodeID={configurationNode}
                      projectID={projectID}
                      anchor={selectedAnchor}
                      suspended={dragging || configurationAnchorPending}
                      activeTask={configurationActiveTask}
                      failureTask={configurationFailureTask}
                      taskActionError={configurationTaskActionError}
                      taskActionErrorTask={configurationTaskActionErrorTask}
                      onTaskActionErrorDismiss={onDismissTaskActionError}
                      pendingTaskAction={configurationPendingTaskAction}
                      onTaskAction={onTaskAction}
                      enqueue={(work) => run(work, false)}
                      onUndo={() => undoNodeConfig(configurationNode)}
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
                    nodeProjection={nodeProjection}
                    onFocusNode={onFocusNode}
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
                        onChange={(body) => textSaver.stageText(editing.id, body)}
                        onFlush={() => textSaver.flushText(editing.id)}
                        onClose={closeTextEditor}
                      />
                    ) : null}
                  </AnimatePresence>

                  {draftOverwriteOverlay}

                  {notice && !error && !positionError ? (
                    <div className="canvas-notice" role="status" data-testid="canvas-notice">
                      {notice}
                    </div>
                  ) : null}

                  {error || positionError ? (
                    <div className="canvas-error" role="alert">
                      {error ? <span>{error}</span> : null}
                      {positionError ? (
                        <>
                          <span>节点位置保存失败：{positionError}</span>
                          <span className="canvas-error-actions">
                            <button
                              type="button"
                              data-testid="retry-position-save"
                              onClick={() => void retryFailedPositions().catch(() => {})}
                            >
                              重试保存位置
                            </button>
                          </span>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </NodeResizeContext>
            </PlaybackSuspensionContext>
          </EditingTextContext>
        </TextDocumentContext>
      </VersionSelectorContext>
    </NodeNameContext>
  );
}
