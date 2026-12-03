import type { Dispatch, RefObject, SetStateAction } from "react";
import { type KeyboardEvent as ReactKeyboardEvent } from "react";
import { type Edge } from "@xyflow/react";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type CanvasMenu } from "./CanvasContextMenu";
import { collectSelectionMenuTargets, type SelectionMenuTargets } from "./canvasSelectionMenu";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import { hasTaskLockedNode, type ProjectTaskView } from "@/lib/taskState";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { visibleCanvasCenter } from "./canvasPlacement";

export function createPaneMenuHandler(
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>,
  canvas: RefObject<HTMLDivElement | null>,
): (event: MouseEvent | React.MouseEvent<Element, MouseEvent>) => void {
  return (event: MouseEvent | React.MouseEvent<Element, MouseEvent>) => {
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
  };
}

export interface CreateSelectionMenuHandlerProps {
  cancelConfigurationClick: () => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  canvas: RefObject<HTMLDivElement | null>;
}

export function createSelectionMenuHandler({
  cancelConfigurationClick,
  setMenu,
  selectionMenu,
  canvas,
}: CreateSelectionMenuHandlerProps): (
  event: React.MouseEvent<Element, MouseEvent>,
  selectedNodes: CanvasFlowNode[],
) => void {
  return (event: React.MouseEvent<Element, MouseEvent>, selectedNodes: CanvasFlowNode[]) => {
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
        event.currentTarget instanceof Element ? event.currentTarget : canvas.current,
      ),
    );
  };
}

export function createEdgeMenuHandler(
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>,
  edgeElement: (edgeID: string) => SVGGElement | null,
  canvas: RefObject<HTMLDivElement | null>,
): (event: React.MouseEvent<Element, MouseEvent>, edge: Edge) => void {
  return (event: React.MouseEvent<Element, MouseEvent>, edge: Edge) => {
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
  };
}

export interface CreateNodeMenuHandlerProps {
  cancelConfigurationClick: () => void;
  nodesRef: RefObject<CanvasFlowNode[]>;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  nodeElement: (nodeID: string) => HTMLElement | null;
  canvas: RefObject<HTMLDivElement | null>;
}

export function createNodeMenuHandler({
  cancelConfigurationClick,
  nodesRef,
  replaceNodes,
  setMenu,
  nodeElement,
  canvas,
}: CreateNodeMenuHandlerProps): (
  event: React.MouseEvent<Element, MouseEvent>,
  node: CanvasFlowNode,
) => void {
  return (event: React.MouseEvent<Element, MouseEvent>, node: CanvasFlowNode) => {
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
  };
}

interface CreateCanvasKeyboardMenuOptions {
  canvas: RefObject<HTMLDivElement | null>;
  edges: Edge[];
  taskViewRef: RefObject<ProjectTaskView>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  cancelConfigurationClick: () => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
}

export function createCanvasKeyboardMenu({
  canvas,
  edges,
  taskViewRef,
  nodesRef,
  cancelConfigurationClick,
  setMenu,
}: CreateCanvasKeyboardMenuOptions): {
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  nodeElement: (nodeID: string) => HTMLElement | null;
  edgeElement: (edgeID: string) => SVGGElement | null;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
} {
  const {
    selectionMenu,
    selectionMenuAnchor,
    nodeMenuAnchor,
    edgeMenuAnchor,
    nodeElement,
    edgeElement,
  } = createCanvasMenuAnchors(canvas, edges, taskViewRef);

  const { openContextMenuFromKeyboard } = createCanvasKeyboardMenuAction({
    nodesRef,
    cancelConfigurationClick,
    setMenu,
    canvas,
    edges,
    selectionMenu,
    selectionMenuAnchor,
    nodeMenuAnchor,
    edgeMenuAnchor,
  });
  return { openContextMenuFromKeyboard, nodeElement, edgeElement, selectionMenu };
}

function createCanvasMenuAnchors(
  canvas: RefObject<HTMLDivElement | null>,
  edges: Edge[],
  taskViewRef: RefObject<ProjectTaskView>,
) {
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
  return {
    selectionMenu,
    selectionMenuAnchor,
    nodeMenuAnchor,
    edgeMenuAnchor,
    nodeElement,
    edgeElement,
  };
}

interface CreateCanvasKeyboardMenuActionOptions {
  nodesRef: RefObject<CanvasFlowNode[]>;
  cancelConfigurationClick: () => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  canvas: RefObject<HTMLDivElement | null>;
  edges: Edge[];
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  selectionMenuAnchor: (targets: SelectionMenuTargets) => MenuAnchor;
  nodeMenuAnchor: (nodeID: string) => MenuAnchor;
  edgeMenuAnchor: (edgeID: string) => MenuAnchor;
}

function createCanvasKeyboardMenuAction({
  nodesRef,
  cancelConfigurationClick,
  setMenu,
  canvas,
  edges,
  selectionMenu,
  selectionMenuAnchor,
  nodeMenuAnchor,
  edgeMenuAnchor,
}: CreateCanvasKeyboardMenuActionOptions) {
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
  return { openContextMenuFromKeyboard };
}
