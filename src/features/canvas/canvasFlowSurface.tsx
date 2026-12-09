import type { OnConnectStartParams } from "@xyflow/react";
import type { ConnectionLineComponentProps } from "@xyflow/react";
import type { Dispatch, MouseEvent as ReactMouseEvent, RefObject, SetStateAction } from "react";
import { useMemo, useRef, type ReactElement, type ReactNode } from "react";
import {
  Background,
  ReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type FinalConnectionState,
  type NodeChange,
  type Viewport,
} from "@xyflow/react";
import { type CanvasNode, type Position } from "@/api/client";
import { canvasNodeTypes, type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { connectionAllowed, type ConnectionDragState } from "./canvasConnection";
import { type DragSession, type FlowInstance } from "./canvasViewState";
import { canvasStore } from "./canvasStore";
import {
  createNodeMenuHandler,
  type CreateNodeMenuHandlerProps,
  type CreateSelectionMenuHandlerProps,
  createEdgeMenuHandler,
  createSelectionMenuHandler,
  createPaneMenuHandler,
} from "./canvasMenuInteractions";

function isInteractiveNodeControl(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  // 画布外置节点名称按钮允许单击穿透选中并展开配置舱，双击则由 NodeNameControl 拦截进入重命名
  if (target.closest(".node-name-trigger")) return false;
  return Boolean(
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.react-flow__handle,.react-flow__node .nodrag,.version-selector,.version-switch-dialog",
    ),
  );
}

interface CreateNodeDragStopHandlerProps {
  dragSessions: RefObject<Map<string, DragSession>>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  scheduleAnchor: () => void;
  records: RefObject<CanvasNode[]>;
  commitMovedPositions: (positions: Position[]) => Promise<void>;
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

function handleNodeDragStop(
  {
    dragSessions,
    setDragging,
    scheduleAnchor,
    records,
    commitMovedPositions,
  }: CreateNodeDragStopHandlerProps,
  node: CanvasFlowNode,
  moved: CanvasFlowNode[],
) {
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
  void commitMovedPositions(positions).catch(() => {});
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

export interface RenderCanvasFlowInput
  extends
    NodeClickProps,
    CreateNodeDragStopHandlerProps,
    CreateNodeMenuHandlerProps,
    CreateSelectionMenuHandlerProps {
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
  children: ReactNode;
}

const PRO_OPTIONS = { hideAttribution: true };
const PAN_ON_DRAG: number[] = [0, 1];
const MULTI_SELECTION_KEY_CODE = ["Shift", "Control", "Meta"];

function useStableFlowHandlers(inputRef: RefObject<RenderCanvasFlowInput>) {
  return useMemo(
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
            ? {
                nodeID: params.nodeId,
                handleType: params.handleType,
                cancelled: false,
              }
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
        handleNodeDragStop(inputRef.current, node, moved);
      },
    }),
    [inputRef],
  );
}

export function CanvasFlowSurface(input: RenderCanvasFlowInput): React.JSX.Element {
  const inputRef = useRef(input);
  inputRef.current = input;
  const handlers = useStableFlowHandlers(inputRef);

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
