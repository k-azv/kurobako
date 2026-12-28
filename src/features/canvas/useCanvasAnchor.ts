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
import { focusConnectedElement } from "@/lib/focus";
import type { DragSession } from "./canvasStore";
import type { SelectedNodeStore } from "./contexts";
import { resolveNodeDisplaySize } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";

// 6px 卡外间距 + 17px 静息单行名称高度；叠加 12px 面板间距后在 0.15x~2.5x 缩放内仍覆盖 20px 编辑输入框且切入重命名零跳动
const NODE_NAME_TOP_CLEARANCE = 23;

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
    (left.nameTop === right.nameTop ||
      (left.nameTop !== undefined &&
        right.nameTop !== undefined &&
        Math.abs(left.nameTop - right.nameTop) < 0.25)) &&
    (left.drawerBottom === right.drawerBottom ||
      (left.drawerBottom !== undefined &&
        right.drawerBottom !== undefined &&
        Math.abs(left.drawerBottom - right.drawerBottom) < 0.25)) &&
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

export function computeAnchor(options: {
  nodeID: string;
  container: HTMLDivElement | null;
  flow: FlowInstance | null;
  nodes: readonly CanvasFlowNode[];
  fallbackType: NodeKind | null;
  canvasRect: DOMRect | null;
  drawerHeight: number | undefined;
  bottomHudInset: number;
}): SelectedNodeAnchor | null {
  const { nodeID, container, flow, nodes, fallbackType, canvasRect, drawerHeight, bottomHudInset } =
    options;
  if (!container) return null;
  const controlledNode = nodes.find((candidate) => candidate.id === nodeID);
  const liveFlowNode = flow?.getNode(nodeID);
  const flowNode = controlledNode ?? liveFlowNode;
  const type = (flowNode?.type ?? fallbackType) as NodeKind | null;
  if (!type) return null;

  if (flowNode && flow && canvasRect && canvasRect.width > 0) {
    const currentViewport = flow.getViewport();
    const size = resolveNodeDisplaySize({
      kind: type,
      width: flowNode.data?.layoutWidth ?? flowNode.measured?.width ?? flowNode.width,
      height: flowNode.data?.layoutHeight,
      media: flowNode.data?.media,
      measuredHeight: controlledNode?.measured?.height ?? liveFlowNode?.measured?.height,
    });
    const width = size.width * currentViewport.zoom;
    const height = size.height * currentViewport.zoom;
    const posX = canvasRect.left + flowNode.position.x * currentViewport.zoom + currentViewport.x;
    const posY = canvasRect.top + flowNode.position.y * currentViewport.zoom + currentViewport.y;
    const nameTop = posY - NODE_NAME_TOP_CLEARANCE * currentViewport.zoom;
    const drawerBottom =
      drawerHeight !== undefined ? posY + height + drawerHeight * currentViewport.zoom : undefined;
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
      nameTop,
      bottomHudInset,
      ...(drawerBottom !== undefined ? { drawerBottom } : {}),
    };
  }

  const element = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  const zoom = flow?.getZoom() ?? 1;
  const nameTop = rect.top - NODE_NAME_TOP_CLEARANCE * zoom;
  const drawerBottom =
    drawerHeight !== undefined
      ? (container
          .querySelector<HTMLElement>(`[data-testid="audio-version-drawer-${nodeID}"]`)
          ?.getBoundingClientRect().bottom ?? rect.bottom + drawerHeight)
      : undefined;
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
    nameTop,
    bottomHudInset,
    ...(drawerBottom !== undefined ? { drawerBottom } : {}),
  };
}

export interface CanvasAnchorControls {
  scheduleAnchor: () => void;
  openConfigurationNode: (nodeID: string) => void;
  setExpandedVersion: (nodeID: string | null) => void;
  resizeAudioDrawer: (nodeID: string, height: number | null) => void;
  closeCanvasLayer: () => void;
}

function hasActionBarEligibleSelection(nodes: readonly CanvasFlowNode[]): boolean {
  let selected: CanvasFlowNode | null = null;
  for (const node of nodes) {
    if (!node.selected) continue;
    if (selected) return false;
    selected = node;
  }
  return Boolean(selected && selected.type !== "text" && selected.data.media);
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
  audioDrawerHeights: RefObject<Map<string, number>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  nodes: CanvasFlowNode[];
  nodesRef: RefObject<CanvasFlowNode[]>;
  selectedNodeStore: SelectedNodeStore;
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
    audioDrawerHeights,
    setExpandedVersionNodeID,
    setConfigurationNode,
    nodes,
    nodesRef,
    selectedNodeStore,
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
      return computeAnchor({
        nodeID,
        container,
        flow: flow.current,
        nodes: nodesRef.current,
        fallbackType: selectedType.current,
        canvasRect: canvasRectRef.current,
        drawerHeight: audioDrawerHeights.current.get(nodeID),
        bottomHudInset: measureBottomHudInset(container),
      });
    },
    [audioDrawerHeights, canvas, flow, nodesRef, selectedType],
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
    // 无生成面板打开、无单选有内容媒体节点且无外部锚点订阅者时跳过每帧测量并清空陈旧锚点
    if (
      !configurationNodeRef.current &&
      !anchorCallback.current &&
      !hasActionBarEligibleSelection(nodesRef.current)
    ) {
      if (anchorFrame.current !== null) {
        cancelAnimationFrame(anchorFrame.current);
        anchorFrame.current = null;
      }
      setConfigurationAnchorPending(false);
      commitAnchor(null);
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
    nodesRef,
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
    (nodeID: string, height: number | null) => {
      if (height === null) audioDrawerHeights.current.delete(nodeID);
      else audioDrawerHeights.current.set(nodeID, height);
      scheduleAnchor();
    },
    [audioDrawerHeights, scheduleAnchor],
  );

  const setExpandedVersion = useCallback(
    (nodeID: string | null) => setExpandedVersionNodeID(nodeID),
    [setExpandedVersionNodeID],
  );
  const closeCanvasLayer = useCallback(() => {
    setExpandedVersionNodeID(null);
    setConfigurationNode(null);
    const active = document.activeElement;
    if (active === null || active === document.body || active.closest(".node-configuration")) {
      focusConnectedElement(canvas.current);
    }
  }, [canvas, setConfigurationNode, setExpandedVersionNodeID]);

  useEffect(() => {
    const selected = nodes.filter((node) => node.selected);
    selectedID.current = selected.length === 1 ? selected[0]!.id : null;
    selectedType.current = selected.length === 1 ? (selected[0]!.type as NodeKind) : null;
    if (selectedNodeStore.getState().selectedNodeID !== selectedID.current) {
      selectedNodeStore.setState({ selectedNodeID: selectedID.current });
    }
    scheduleAnchor();
  }, [nodes, scheduleAnchor, selectedID, selectedNodeStore, selectedType]);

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
