import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Viewport } from "@xyflow/react";
import type { NodeKind } from "@/components/nodeKinds";
import type { SelectedNodeAnchor } from "@/components/shared/workspaceContracts";
import { computeCanvasBottomHudInset } from "@/lib/canvasHudLayout";
import type { DragSession } from "./canvasStore";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";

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
    left.drawerBottom === right.drawerBottom &&
    left.bottomHudInset === right.bottomHudInset
  );
}

function isVisibleFeedbackContainer(element: HTMLElement | null): element is HTMLElement {
  if (!element || element.childElementCount === 0) return false;
  return getComputedStyle(element).display !== "none";
}

function measureBottomHudInset(container: HTMLDivElement | null): number {
  const feedbackElement = container?.querySelector<HTMLElement>(
    '[data-testid="canvas-bottom-feedback"]',
  );
  const feedbackHeight = isVisibleFeedbackContainer(feedbackElement ?? null)
    ? Math.ceil(feedbackElement!.getBoundingClientRect().height)
    : 0;
  return computeCanvasBottomHudInset(feedbackHeight);
}

function computeAnchor(options: {
  nodeID: string;
  container: HTMLDivElement | null;
  flow: FlowInstance | null;
  nodes: readonly CanvasFlowNode[];
  fallbackType: NodeKind | null;
  canvasRect: DOMRect | null;
  drawerBottom: number | undefined;
  bottomHudInset: number;
}): SelectedNodeAnchor | null {
  const { nodeID, container, flow, nodes, fallbackType, canvasRect, drawerBottom, bottomHudInset } =
    options;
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
      bottomHudInset,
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
    bottomHudInset,
    ...(drawerBottom !== undefined ? { drawerBottom } : {}),
  };
}

export interface CanvasAnchorControls {
  scheduleAnchor: () => void;
  openConfigurationNode: (nodeID: string) => void;
  setExpandedVersion: (nodeID: string | null) => void;
  resizeAudioDrawer: (nodeID: string, bottom: number | null) => void;
  closeCanvasLayer: () => void;
}

export function useCanvasAnchor(options: {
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
}): CanvasAnchorControls {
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
        bottomHudInset: measureBottomHudInset(container),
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
    // 无生成面板打开且无外部锚点订阅者时跳过每帧测量，避免平移/缩放期间布局抖动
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
    const feedbackElement = canvas.current?.querySelector<HTMLElement>(
      '[data-testid="canvas-bottom-feedback"]',
    );
    const feedbackObserver =
      feedbackElement && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => scheduleAnchor())
        : null;
    if (feedbackElement && feedbackObserver) {
      feedbackObserver.observe(feedbackElement);
    }
    return () => {
      window.removeEventListener("resize", resize);
      feedbackObserver?.disconnect();
    };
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
