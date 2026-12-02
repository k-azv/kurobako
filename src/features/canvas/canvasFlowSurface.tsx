import type { OnConnectStartParams } from "@xyflow/react";
import type { ConnectionLineComponentProps } from "@xyflow/react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type ReactElement, type ReactNode } from "react";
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
  type Viewport,
} from "@xyflow/react";
import { CanvasPositionCoordinator } from "./canvasPositionCoordinator";
import { canvasNodeTypes, type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type CanvasMenu } from "./CanvasContextMenu";
import { connectionAllowed, type ConnectionDragState } from "./canvasConnection";
import { type CanvasNode } from "@/mygo";
import { type DragSession, type FlowInstance } from "./canvasViewState";
import { type RenderCanvasInput } from "./canvasSurface";
import {
  createNodeMenuHandler,
  createEdgeMenuHandler,
  createSelectionMenuHandler,
  createPaneMenuHandler,
} from "./canvasMenuInteractions";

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

interface CreateNodeDragStopHandlerProps {
  dragSessions: RefObject<Map<string, DragSession>>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  scheduleAnchor: () => void;
  records: RefObject<CanvasNode[]>;
  positionCoordinator: CanvasPositionCoordinator;
}

function createNodeDragStopHandler({
  dragSessions,
  setDragging,
  scheduleAnchor,
  records,
  positionCoordinator,
}: CreateNodeDragStopHandlerProps) {
  return (_event: MouseEvent | TouchEvent, node: CanvasFlowNode, moved: CanvasFlowNode[]) => {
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
  };
}

interface CreateNodeClickHandlerProps {
  cancelConfigurationClick: () => void;
  expandedVersionNodeID: string | null;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  configurationNode: string | null;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  configurationClick: RefObject<number | undefined>;
  scheduleAnchor: () => void;
}

function createNodeClickHandler({
  cancelConfigurationClick,
  expandedVersionNodeID,
  setExpandedVersionNodeID,
  openTextEditor,
  openViewer,
  configurationNode,
  setConfigurationNode,
  configurationClick,
  scheduleAnchor,
}: CreateNodeClickHandlerProps) {
  return (event: React.MouseEvent<Element, MouseEvent>, node: CanvasFlowNode) => {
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
  };
}

interface RenderCanvasFlowProps {
  nodes: CanvasFlowNode[];
  edges: Edge[];
  viewport: Viewport;
  flow: RefObject<FlowInstance | null>;
  scheduleAnchor: () => void;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
  connectionLineComponent: (
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ) => ReactElement | null;
  edgesRef: RefObject<Edge[]>;
  connectionDrag: RefObject<ConnectionDragState | null>;
  changeReference: (source: string, target: string, connect: boolean) => Promise<void>;
  finishConnection: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void;
  context: RenderCanvasInput;
  cancelConfigurationClick: () => void;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  edgeElement: (edgeID: string) => SVGGElement | null;
  canvas: RefObject<HTMLDivElement | null>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  anchorFrame: RefObject<number | null>;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
  dragSessions: RefObject<Map<string, DragSession>>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  children: ReactNode;
}

export function renderCanvasFlow({
  nodes,
  edges,
  viewport,
  flow,
  scheduleAnchor,
  replaceNodes,
  setEdges,
  connectionLineComponent,
  edgesRef,
  connectionDrag,
  changeReference,
  finishConnection,
  context,
  cancelConfigurationClick,
  openTextEditor,
  openViewer,
  setMenu,
  edgeElement,
  canvas,
  setConfigurationNode,
  setExpandedVersionNodeID,
  onMove,
  anchorFrame,
  promoteDraggedNodes,
  dragSessions,
  setConfigurationAnchorPending,
  setDragging,
  children,
}: RenderCanvasFlowProps): React.JSX.Element {
  return (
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
      onConnectStart={createConnectionDragStart(connectionDrag)}
      onConnect={(connection: Connection) => {
        if (connectionDrag.current) return;
        void changeReference(connection.source, connection.target, true);
      }}
      onConnectEnd={finishConnection}
      onNodeClick={createNodeClickHandler(context)}
      onNodeDoubleClick={(event, node) => {
        cancelConfigurationClick();
        if (isInteractiveNodeControl(event.target)) return;
        if (node.type === "text") {
          openTextEditor(node.id);
          return;
        }
        openViewer(node.id);
      }}
      onNodeContextMenu={createNodeMenuHandler(context)}
      onEdgeContextMenu={createEdgeMenuHandler(setMenu, edgeElement, canvas)}
      onSelectionContextMenu={createSelectionMenuHandler(context)}
      onPaneContextMenu={createPaneMenuHandler(setMenu, canvas)}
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
      onNodeDragStop={createNodeDragStopHandler(context)}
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
  );
}

function createConnectionDragStart(connectionDrag: RefObject<ConnectionDragState | null>) {
  return (_event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
    connectionDrag.current =
      params.nodeId && (params.handleType === "source" || params.handleType === "target")
        ? {
            nodeID: params.nodeId,
            handleType: params.handleType,
            cancelled: false,
          }
        : null;
  };
}
