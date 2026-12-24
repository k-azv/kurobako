import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { focusConnectedElement } from "@/lib/focus";
import { canvasStore } from "./canvasStore";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";

export interface UseCanvasNodeFocusOptions {
  canvas: RefObject<HTMLDivElement | null>;
  flow: RefObject<FlowInstance | null>;
  hasNodes: boolean;
  reducedMotion: boolean;
  openConfigurationNode: (nodeID: string) => void;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
}

export interface CanvasNodeFocusControls {
  centerAndSelectNode: (
    nodeID: string,
    options: { openConfig: boolean; allowRecordFallback?: boolean; interpolate?: "linear" },
  ) => boolean;
  handoffFocusToNodeCard: (nodeID: string) => void;
  focusNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  scheduleOnboardingFocus: (nodeID: string) => void;
}

export function findCanvasMainCard(
  canvasRoot: HTMLDivElement | null,
  nodeID: string,
): HTMLElement | null {
  const cards = canvasRoot?.querySelectorAll<HTMLElement>("[data-canvas-main-card]");
  if (!cards) return null;
  return [...cards].find((element) => element.dataset.canvasMainCard === nodeID) ?? null;
}

function canRetryCardFocus(canvasRoot: HTMLDivElement | null, attempts: number): boolean {
  if (attempts === 0) return true;
  const active = document.activeElement;
  return active === null || active === document.body || active === canvasRoot;
}

export function useCanvasNodeFocus(options: UseCanvasNodeFocusOptions): CanvasNodeFocusControls {
  const { canvas, flow, hasNodes, reducedMotion, openConfigurationNode } = options;
  const { setConfigurationNode, setExpandedVersionNodeID } = options;
  const [onboardingFocusNodeID, setOnboardingFocusNodeID] = useState<string | null>(null);
  const focusHandoffFrame = useRef<number | null>(null);
  const focusHandoffRequest = useRef(0);

  useEffect(() => {
    if (!onboardingFocusNodeID || !hasNodes) return;
    let cancelled = false;
    let frame = 0;
    let attempts = 0;

    // React Flow 新建节点在 ResizeObserver 首帧测量前带有 visibility: hidden，直接 focus() 会被浏览器忽略并跌回 body
    const focusTarget = (): boolean => {
      const card = findCanvasMainCard(canvas.current, onboardingFocusNodeID);
      if (card && focusConnectedElement(card) && document.activeElement === card) {
        return true;
      }
      focusConnectedElement(canvas.current);
      return false;
    };

    const handoff = (): void => {
      if (cancelled) return;
      if (!canRetryCardFocus(canvas.current, attempts) || focusTarget() || attempts >= 10) {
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
  }, [canvas, hasNodes, onboardingFocusNodeID]);

  useEffect(
    () => () => {
      focusHandoffRequest.current += 1;
      if (focusHandoffFrame.current !== null) {
        cancelAnimationFrame(focusHandoffFrame.current);
        focusHandoffFrame.current = null;
      }
    },
    [],
  );

  const centerAndSelectNode = useCallback(
    (
      nodeID: string,
      centerOptions: { openConfig: boolean; allowRecordFallback?: boolean; interpolate?: "linear" },
    ): boolean => {
      const instance = flow.current;
      if (!instance) return false;
      const storeState = canvasStore.getState();
      const fallbackNode = storeState.nodes.find((node) => node.id === nodeID);
      const record = centerOptions.allowRecordFallback
        ? storeState.records.find((entry) => entry.node.id === nodeID)
        : undefined;
      if (!instance.getNode(nodeID) && !record) return false;
      const bounds = resolveCanvasNodeBounds(nodeID, instance, fallbackNode, record);
      if (!bounds) return false;
      focusHandoffRequest.current += 1;
      if (focusHandoffFrame.current !== null) {
        cancelAnimationFrame(focusHandoffFrame.current);
        focusHandoffFrame.current = null;
      }
      canvasStore.getState().selectOnlyNode(nodeID);
      if (centerOptions.openConfig) {
        openConfigurationNode(nodeID);
      } else {
        setConfigurationNode((current) => (current === nodeID ? current : null));
      }
      setExpandedVersionNodeID((current) => (current === nodeID ? current : null));
      void instance.setCenter(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, {
        zoom: instance.getZoom(),
        duration: reducedMotion ? 0 : 260,
        ...(centerOptions.interpolate ? { interpolate: centerOptions.interpolate } : {}),
      });
      return true;
    },
    [openConfigurationNode, reducedMotion, setConfigurationNode, setExpandedVersionNodeID],
  );

  const handoffFocusToNodeCard = useCallback(
    (nodeID: string): void => {
      const requestSeq = ++focusHandoffRequest.current;
      if (focusHandoffFrame.current !== null) {
        cancelAnimationFrame(focusHandoffFrame.current);
        focusHandoffFrame.current = null;
      }
      let attempts = 0;
      const focusCard = (): void => {
        if (requestSeq !== focusHandoffRequest.current) return;
        if (!canRetryCardFocus(canvas.current, attempts)) {
          focusHandoffFrame.current = null;
          return;
        }
        const card = findCanvasMainCard(canvas.current, nodeID);
        if (card && focusConnectedElement(card) && document.activeElement === card) {
          focusHandoffFrame.current = null;
          return;
        }
        attempts += 1;
        if (attempts >= 10) {
          focusHandoffFrame.current = null;
          const active = document.activeElement;
          if (active === null || active === document.body) {
            focusConnectedElement(canvas.current);
          }
          return;
        }
        focusHandoffFrame.current = requestAnimationFrame(focusCard);
      };
      // 刚恢复节点需等待首帧挂载与可见性测量完成，有限帧重试避免焦点跌回 body
      focusHandoffFrame.current = requestAnimationFrame(focusCard);
    },
    [canvas],
  );

  const focusNode = useCallback(
    (
      nodeID: string,
      focusOptions?: { openConfig?: boolean; allowRecordFallback?: boolean },
    ): boolean => {
      const centered = centerAndSelectNode(nodeID, {
        openConfig: Boolean(focusOptions?.openConfig),
        allowRecordFallback: focusOptions?.allowRecordFallback,
      });
      if (!centered) return false;
      handoffFocusToNodeCard(nodeID);
      return true;
    },
    [centerAndSelectNode, handoffFocusToNodeCard],
  );

  return {
    centerAndSelectNode,
    handoffFocusToNodeCard,
    focusNode,
    scheduleOnboardingFocus: setOnboardingFocusNodeID,
  };
}
