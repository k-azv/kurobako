import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { NodeVersion } from "@/api/client";
import type {
  BranchVersionOptions,
  VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import { blockingOverlaySelector } from "@/lib/uiTargets";
import { canvasStore } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import type { VersionDragCandidate } from "./contexts";
import type { FlowInstance } from "./projectAssetPlacement";
import type { VersionDragGhostState } from "./VersionDragGhost";

const VERSION_DRAG_THRESHOLD_PX = 5;

const VERSION_DRAG_BLOCKED_START_SELECTOR = [
  ".version-apply",
  ".version-delete",
  ".audio-version-play",
  ".version-collapse",
  ".audio-version-collapse",
  ".version-switch-dialog",
  ".ui-menu-popup",
].join(",");

const VERSION_DROP_BLOCKING_SELECTOR = [
  "[data-version-selector]",
  ".node-configuration",
  ".canvas-toolbar",
  ".canvas-view-controls",
  ".canvas-minimap",
  ".workspace-top-hud",
  '[data-testid="workspace-settings-button"]',
  ".canvas-search-bar",
  ".canvas-bottom-feedback",
  blockingOverlaySelector,
].join(",");

const VERSION_DRAG_GHOST_SELECTOR = '[data-version-drag-ghost="true"]';

interface VersionDragEntry {
  readonly candidate: VersionDragCandidate;
}

type CancelKey = "Escape" | "Space";

interface GestureSuppression {
  readonly pointerID: number;
  pointerEnded: boolean;
}

export interface VersionDragBranchHandle {
  readonly startDrag: (candidate: VersionDragCandidate) => void;
  readonly handleCaptureKeyDown: (event: KeyboardEvent) => boolean;
  readonly isDragging: () => boolean;
  readonly ghost: VersionDragGhostState | null;
}

function isBlockedStartTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(VERSION_DRAG_BLOCKED_START_SELECTOR));
}

function isPointInsideRect(rect: DOMRect, clientX: number, clientY: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  );
}

function topNonGhostElement(doc: Document, clientX: number, clientY: number): Element | null {
  const stack =
    typeof doc.elementsFromPoint === "function" ? doc.elementsFromPoint(clientX, clientY) : [];
  if (stack.length === 0) {
    const single = doc.elementFromPoint(clientX, clientY);
    return single && !single.closest(VERSION_DRAG_GHOST_SELECTOR) ? single : null;
  }
  for (const element of stack) {
    if (element.closest(VERSION_DRAG_GHOST_SELECTOR)) continue;
    return element;
  }
  return null;
}

export function isValidVersionDropPoint(
  canvasRoot: HTMLElement | null,
  clientX: number,
  clientY: number,
): boolean {
  if (!canvasRoot) return false;
  const pane = canvasRoot.querySelector<HTMLElement>(".react-flow__pane");
  if (!pane || !isPointInsideRect(pane.getBoundingClientRect(), clientX, clientY)) return false;
  const top = topNonGhostElement(canvasRoot.ownerDocument, clientX, clientY);
  if (!top || !canvasRoot.contains(top)) return false;
  if (top.closest(VERSION_DROP_BLOCKING_SELECTOR)) return false;
  return Boolean(top.closest(".react-flow__pane, .react-flow__node"));
}

function toGhostState(
  canvasRoot: HTMLElement | null,
  candidate: VersionDragCandidate,
  clientX: number,
  clientY: number,
): VersionDragGhostState {
  const rect = canvasRoot?.getBoundingClientRect();
  return {
    kind: candidate.kind,
    version: candidate.version,
    offsetX: rect ? clientX - rect.left : clientX,
    offsetY: rect ? clientY - rect.top : clientY,
  };
}

function normalizeCancelKey(key: string): CancelKey | null {
  if (key === "Escape") return "Escape";
  if (key === " " || key === "Spacebar") return "Space";
  return null;
}

export function useVersionDragBranch(
  canvasRef: RefObject<HTMLDivElement | null>,
  flowRef: RefObject<FlowInstance | null>,
  toolMode: CanvasToolMode,
  onBranch: (
    sourceNodeID: string,
    version: NodeVersion,
    options: BranchVersionOptions,
  ) => Promise<VersionBranchOutcome>,
): VersionDragBranchHandle {
  const [ghostState, setGhostState] = useState<VersionDragGhostState | null>(null);
  const pendingRef = useRef<VersionDragEntry | null>(null);
  const activeRef = useRef<VersionDragEntry | null>(null);
  const suppressedCancelKeyRef = useRef<CancelKey | null>(null);
  const suppressionRef = useRef<GestureSuppression | null>(null);
  const suppressionTimerRef = useRef<number | null>(null);
  const listeningRef = useRef(false);
  const onBranchRef = useRef(onBranch);
  onBranchRef.current = onBranch;

  const detachRef = useRef<() => void>(() => {});

  const clearSuppression = useCallback(() => {
    if (suppressionTimerRef.current !== null) {
      window.clearTimeout(suppressionTimerRef.current);
      suppressionTimerRef.current = null;
    }
    suppressionRef.current = null;
  }, []);

  const syncListeners = useCallback(() => {
    if (
      !pendingRef.current &&
      !activeRef.current &&
      !suppressionRef.current &&
      suppressedCancelKeyRef.current === null
    ) {
      detachRef.current();
    }
  }, []);

  const cancelDrag = useCallback(
    (clearClickSuppression = false) => {
      pendingRef.current = null;
      if (activeRef.current) {
        activeRef.current = null;
        setGhostState(null);
      }
      if (clearClickSuppression) clearSuppression();
      syncListeners();
    },
    [clearSuppression, syncListeners],
  );

  const settleSuppressionOnPointerEnd = useCallback(
    (pointerID: number) => {
      const current = suppressionRef.current;
      if (!current || current.pointerID !== pointerID) return;
      current.pointerEnded = true;
      if (suppressionTimerRef.current !== null) {
        window.clearTimeout(suppressionTimerRef.current);
      }
      // 跨元素拖放松手通常不派发 dblclick（WebKitGTK 下甚至不派发 click）；
      // 若不在此后一个宏任务自动清理，后续无 pointerdown 前导的程序化或无障碍 click 会被永久吞掉
      suppressionTimerRef.current = window.setTimeout(() => {
        suppressionTimerRef.current = null;
        if (suppressionRef.current === current && current.pointerEnded) {
          clearSuppression();
          syncListeners();
        }
      }, 0);
    },
    [clearSuppression, syncListeners],
  );

  const handlersRef = useRef<{
    onPointerDown: (event: PointerEvent) => void;
    onPointerMove: (event: PointerEvent) => void;
    onPointerUp: (event: PointerEvent) => void;
    onPointerCancel: (event: PointerEvent) => void;
    onClick: (event: MouseEvent) => void;
    onKeyDown: () => void;
    onKeyUp: (event: KeyboardEvent) => void;
    onBlur: () => void;
  } | null>(null);

  if (!handlersRef.current) {
    const clearEndedSuppression = () => {
      if (suppressionRef.current?.pointerEnded) {
        clearSuppression();
        syncListeners();
      }
    };
    const onPointerDown = () => {
      clearEndedSuppression();
    };
    const onKeyDown = () => {
      clearEndedSuppression();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      const suppressed = suppressedCancelKeyRef.current;
      if (!suppressed || normalizeCancelKey(event.key) !== suppressed) return;
      suppressedCancelKeyRef.current = null;
      syncListeners();
    };
    const onPointerMove = (event: PointerEvent) => {
      const active = activeRef.current;
      if (active && event.pointerId === active.candidate.pointerID) {
        event.preventDefault();
        event.stopPropagation();
        setGhostState(
          toGhostState(canvasRef.current, active.candidate, event.clientX, event.clientY),
        );
        return;
      }
      const pending = pendingRef.current;
      if (!pending || event.pointerId !== pending.candidate.pointerID) return;
      if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") {
        cancelDrag(false);
        return;
      }
      const distance = Math.hypot(
        event.clientX - pending.candidate.clientX,
        event.clientY - pending.candidate.clientY,
      );
      if (distance <= VERSION_DRAG_THRESHOLD_PX) return;
      pendingRef.current = null;
      activeRef.current = { candidate: pending.candidate };
      // 激活即锁定本次指针手势的 click/dblclick 抑制，防止中途取消后移回原条目松手误触切换或预览
      suppressionRef.current = {
        pointerID: pending.candidate.pointerID,
        pointerEnded: false,
      };
      pending.candidate.onActivated();
      setGhostState(
        toGhostState(canvasRef.current, pending.candidate, event.clientX, event.clientY),
      );
      event.preventDefault();
      event.stopPropagation();
    };
    const onPointerUp = (event: PointerEvent) => {
      const active = activeRef.current;
      if (active && event.pointerId === active.candidate.pointerID) {
        const candidate = active.candidate;
        activeRef.current = null;
        pendingRef.current = null;
        setGhostState(null);
        settleSuppressionOnPointerEnd(event.pointerId);
        const canvasRoot = canvasRef.current;
        const flow = flowRef.current;
        if (flow && isValidVersionDropPoint(canvasRoot, event.clientX, event.clientY)) {
          const flowPoint = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
          void onBranchRef.current(candidate.sourceNodeID, candidate.version, {
            source: "drag",
            flowPoint,
          });
        }
        syncListeners();
        return;
      }
      const pending = pendingRef.current;
      if (pending && event.pointerId === pending.candidate.pointerID) {
        pendingRef.current = null;
      }
      settleSuppressionOnPointerEnd(event.pointerId);
      syncListeners();
    };
    const onPointerCancel = (event: PointerEvent) => {
      const matchingPending = pendingRef.current?.candidate.pointerID === event.pointerId;
      const matchingActive = activeRef.current?.candidate.pointerID === event.pointerId;
      if (matchingPending || matchingActive) {
        pendingRef.current = null;
        activeRef.current = null;
        setGhostState(null);
      }
      settleSuppressionOnPointerEnd(event.pointerId);
      syncListeners();
    };
    const onClick = (event: MouseEvent) => {
      const current = suppressionRef.current;
      if (!current) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.type === "dblclick" && current.pointerEnded) {
        clearSuppression();
        syncListeners();
      }
    };
    const onBlur = () => {
      suppressedCancelKeyRef.current = null;
      cancelDrag(true);
    };
    handlersRef.current = {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClick,
      onKeyDown,
      onKeyUp,
      onBlur,
    };
  }

  const detachListeners = useCallback(() => {
    if (!listeningRef.current || !handlersRef.current) return;
    const handlers = handlersRef.current;
    window.removeEventListener("pointerdown", handlers.onPointerDown, true);
    window.removeEventListener("pointermove", handlers.onPointerMove, true);
    window.removeEventListener("pointerup", handlers.onPointerUp, true);
    window.removeEventListener("pointercancel", handlers.onPointerCancel, true);
    window.removeEventListener("click", handlers.onClick, true);
    window.removeEventListener("dblclick", handlers.onClick, true);
    window.removeEventListener("keydown", handlers.onKeyDown, true);
    window.removeEventListener("keyup", handlers.onKeyUp, true);
    window.removeEventListener("blur", handlers.onBlur);
    listeningRef.current = false;
  }, []);
  detachRef.current = detachListeners;

  const attachListeners = useCallback(() => {
    if (listeningRef.current || !handlersRef.current) return;
    const handlers = handlersRef.current;
    window.addEventListener("pointerdown", handlers.onPointerDown, true);
    window.addEventListener("pointermove", handlers.onPointerMove, true);
    window.addEventListener("pointerup", handlers.onPointerUp, true);
    window.addEventListener("pointercancel", handlers.onPointerCancel, true);
    window.addEventListener("click", handlers.onClick, true);
    window.addEventListener("dblclick", handlers.onClick, true);
    window.addEventListener("keydown", handlers.onKeyDown, true);
    window.addEventListener("keyup", handlers.onKeyUp, true);
    window.addEventListener("blur", handlers.onBlur);
    listeningRef.current = true;
  }, []);

  const startDrag = useCallback(
    (candidate: VersionDragCandidate) => {
      if (effectiveCanvasToolMode(canvasStore.getState()) !== "select") return;
      if (!candidate.version.media?.media_url) return;
      if (isBlockedStartTarget(candidate.target)) return;
      if (pendingRef.current || activeRef.current) return;
      pendingRef.current = { candidate };
      attachListeners();
    },
    [attachListeners],
  );

  const handleCaptureKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      const cancelKey = normalizeCancelKey(event.key);
      if (!cancelKey) return false;
      if (suppressedCancelKeyRef.current === cancelKey) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return true;
      }
      if (!activeRef.current) return false;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      suppressedCancelKeyRef.current = cancelKey;
      cancelDrag(false);
      return true;
    },
    [cancelDrag],
  );

  useEffect(() => {
    if (toolMode !== "select") cancelDrag(false);
  }, [cancelDrag, toolMode]);

  useEffect(
    () => () => {
      pendingRef.current = null;
      activeRef.current = null;
      suppressedCancelKeyRef.current = null;
      clearSuppression();
      detachListeners();
    },
    [clearSuppression, detachListeners],
  );

  const isDragging = useCallback((): boolean => activeRef.current !== null, []);

  return { startDrag, handleCaptureKeyDown, isDragging, ghost: ghostState };
}
