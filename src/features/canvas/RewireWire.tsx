import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import {
  Position,
  getBezierPath,
  useStore,
  useStoreApi,
  useViewport,
  type Edge,
} from "@xyflow/react";
import { api, type RewirePreview, type RewireSkippedTarget } from "@/api/client";
import { enqueueEntityWrites, flushEntityWriter } from "@/api/useEntityWriter";
import type { NodeKind } from "@/components/nodeKinds";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { Link } from "@/components/ui/icons";
import { activeMessages } from "@/lib/i18n";
import { errorMessage } from "./canvasAssetActions";
import {
  clearConnectionHighlight,
  evaluateRewireCandidate,
  exceedsWireCreateDragThreshold,
  handleClientCenter,
  isShiftRewireHandleStart,
  outgoingTargetIDs,
  resolveRewireDrop,
  useEdgeAutoPan,
  type RewireCandidateStatus,
  type RewireDrop,
} from "./CanvasConnection";
import type { ConnectionEdgeRef } from "./canvasConnectionFeedback";
import { canvasStore } from "./canvasStore";
import { effectiveCanvasToolMode, type CanvasToolMode } from "./canvasToolMode";
import { CanvasConnectionVisibilityContext } from "./contexts";
import { resolveCanvasNodeBounds } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";

export interface ExecuteRewireCommitInput {
  readonly fromSourceID: string;
  readonly toSourceID: string;
  readonly dragToken: number;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly flushComposition: () => void;
  readonly reloadCanvas: () => Promise<void>;
  readonly endDrag: (token?: number) => void;
  readonly revealEdges: (edges: Iterable<ConnectionEdgeRef>) => void;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
  readonly setError: (message: string) => void;
  readonly isStale: () => boolean;
}

function pickZeroRewireReason(skippedTargets: readonly RewireSkippedTarget[]): string {
  const first = skippedTargets[0]?.reason ?? "";
  if (!first) return "mixed";
  return skippedTargets.every((entry) => entry.reason === first) ? first : "mixed";
}

export async function executeRewireCommit(input: ExecuteRewireCommitInput): Promise<void> {
  const {
    fromSourceID,
    toSourceID,
    dragToken,
    run,
    flushComposition,
    reloadCanvas,
    endDrag,
    revealEdges,
    showNotice,
    setError,
    isStale,
  } = input;
  let tokenReleased = false;
  const releaseDrag = (): void => {
    if (tokenReleased) return;
    tokenReleased = true;
    endDrag(dragToken);
  };
  try {
    await run(async () => {
      if (isStale()) return;
      const candidateTargets = outgoingTargetIDs(fromSourceID, canvasStore.getState().edges).filter(
        (targetID) => targetID !== toSourceID,
      );
      flushComposition();
      await Promise.all(candidateTargets.map((targetID) => flushEntityWriter(targetID)));
      if (isStale()) return;
      const result = await enqueueEntityWrites(candidateTargets, () =>
        api.nodes.rewireNodeReferences(fromSourceID, toSourceID),
      );
      if (result.rewired_target_ids.length > 0) {
        await reloadCanvas();
        releaseDrag();
        if (isStale()) return;
        revealEdges(
          result.rewired_target_ids.map((targetID) => ({ sourceID: toSourceID, targetID })),
        );
        if (result.skipped_targets.length > 0) {
          const rewiredCount = result.rewired_target_ids.length;
          const skippedCount = result.skipped_targets.length;
          const renderMessage = () =>
            activeMessages().canvasRewirePartialSkipped(rewiredCount, skippedCount);
          showNotice(renderMessage(), undefined, { renderMessage });
        }
        return;
      }
      releaseDrag();
      if (!isStale() && result.skipped_targets.length > 0) {
        const reason = pickZeroRewireReason(result.skipped_targets);
        const renderMessage = () => activeMessages().canvasRewireNoneReason(reason);
        showNotice(renderMessage(), undefined, { renderMessage });
      }
    }, false);
  } catch (cause) {
    if (!isStale()) setError(errorMessage(cause));
  } finally {
    releaseDrag();
  }
}

export interface RewireWireProps {
  readonly projectID: string;
  readonly nodes: readonly CanvasFlowNode[];
  readonly edges: readonly Edge[];
  readonly toolMode: CanvasToolMode;
  readonly blocked: boolean;
  readonly activeRef: RefObject<boolean>;
  readonly cancelRef: RefObject<() => boolean>;
  readonly onDimmedEdgeIDsChange: (ids: ReadonlySet<string> | null) => void;
  readonly commit: (fromSourceID: string, toSourceID: string, dragToken: number) => Promise<void>;
}

interface RewireDragRefState {
  readonly pointerID: number;
  readonly fromSourceID: string;
  readonly fromSourceType: NodeKind;
  readonly startClient: { readonly x: number; readonly y: number };
  readonly previewSeq: number;
  pointer: { readonly x: number; readonly y: number };
  preview: RewirePreview | null;
}

interface ActiveRewireDrag {
  readonly fromSourceID: string;
  readonly fromSourceType: NodeKind;
  readonly pointer: { readonly x: number; readonly y: number };
  readonly preview: RewirePreview | null;
}

function targetAnchorOffset(
  root: HTMLElement,
  rootRect: DOMRect,
  targetID: string,
  nodes: readonly CanvasFlowNode[],
  viewport: { readonly x: number; readonly y: number; readonly zoom: number },
): { x: number; y: number } | null {
  const handle = root.querySelector<HTMLElement>(
    `.react-flow__node[data-id="${CSS.escape(targetID)}"] .react-flow__handle.target`,
  );
  if (handle) {
    const rect = handle.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return {
        x: rect.left + rect.width / 2 - rootRect.left,
        y: rect.top + rect.height / 2 - rootRect.top,
      };
    }
  }
  const node = nodes.find((entry) => entry.id === targetID);
  const bounds = node ? resolveCanvasNodeBounds(targetID, null, node) : null;
  if (!bounds) return null;
  return {
    x: bounds.x * viewport.zoom + viewport.x,
    y: (bounds.y + bounds.height / 2) * viewport.zoom + viewport.y,
  };
}

function evaluateWithNodes(
  fromSourceID: string,
  fromSourceType: NodeKind,
  edges: readonly Edge[],
  nodes: readonly CanvasFlowNode[],
  preview: RewirePreview | null,
): (nodeID: string) => RewireCandidateStatus {
  const typesByID = new Map<string, NodeKind>();
  for (const node of nodes) {
    if (node.type) typesByID.set(node.id, node.type);
  }
  return (nodeID: string) => {
    const candidateType = typesByID.get(nodeID);
    if (!candidateType) return { kind: "rejected", reason: "blocked" };
    return evaluateRewireCandidate({
      fromSourceID,
      fromSourceType,
      candidateID: nodeID,
      candidateType,
      edges,
      preview,
    });
  };
}

export function RewireWire(props: RewireWireProps): ReactElement | null {
  const { beginDrag, endDrag } = useContext(CanvasConnectionVisibilityContext);
  const viewport = useViewport();
  const store = useStoreApi();
  const domNode = useStore((state) => state.domNode);
  const [activeDrag, setActiveDrag] = useState<ActiveRewireDrag | null>(null);
  const dragRef = useRef<RewireDragRefState | null>(null);
  const dragTokenRef = useRef<number | null>(null);
  const previewSeqRef = useRef(0);
  const suppressNextHandleClickRef = useRef(false);
  const lastDimmedKeyRef = useRef("");
  const detachListenersRef = useRef<(() => void) | null>(null);
  const highlightRef = useRef<{ card: HTMLElement | null; handle: HTMLElement | null }>({
    card: null,
    handle: null,
  });
  const latest = useRef(props);
  latest.current = props;
  const endDragRef = useRef(endDrag);
  endDragRef.current = endDrag;
  const dragging = activeDrag !== null;

  const setDimmed = useCallback((ids: readonly string[] | null): void => {
    const key = ids && ids.length > 0 ? ids.join("\0") : "";
    if (lastDimmedKeyRef.current === key) return;
    lastDimmedKeyRef.current = key;
    latest.current.onDimmedEdgeIDsChange(key ? new Set(ids!) : null);
  }, []);

  const cleanupLocal = useCallback(
    (releaseToken: boolean): number | null => {
      detachListenersRef.current?.();
      detachListenersRef.current = null;
      previewSeqRef.current += 1;
      const token = dragTokenRef.current;
      dragTokenRef.current = null;
      dragRef.current = null;
      latest.current.activeRef.current = false;
      clearConnectionHighlight(highlightRef.current);
      setDimmed(null);
      setActiveDrag(null);
      if (releaseToken && token !== null) endDragRef.current(token);
      return token;
    },
    [setDimmed],
  );

  latest.current.cancelRef.current = () => {
    if (!dragRef.current) return false;
    cleanupLocal(true);
    return true;
  };

  useEdgeAutoPan(dragging, () => dragRef.current?.pointer ?? null);

  useEffect(() => {
    const onWindowPointerDown = (): void => {
      suppressNextHandleClickRef.current = false;
    };
    const onWindowClick = (event: MouseEvent): void => {
      if (!suppressNextHandleClickRef.current) return;
      const target = event.target;
      const root = store.getState().domNode;
      if (
        !(target instanceof Element) ||
        !root?.contains(target) ||
        !target.closest(".react-flow__handle")
      ) {
        return;
      }
      suppressNextHandleClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("click", onWindowClick, true);
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("click", onWindowClick, true);
    };
  }, [store]);

  useEffect(() => {
    if (!domNode) return;
    const attachDragListeners = (): void => {
      const matches = (event: PointerEvent): boolean =>
        dragRef.current !== null && event.pointerId === dragRef.current.pointerID;
      const onMove = (event: PointerEvent): void => {
        if (!matches(event)) return;
        event.preventDefault();
        event.stopPropagation();
        const active = dragRef.current!;
        const pointer = { x: event.clientX, y: event.clientY };
        active.pointer = pointer;
        setActiveDrag({
          fromSourceID: active.fromSourceID,
          fromSourceType: active.fromSourceType,
          pointer,
          preview: active.preview,
        });
      };
      const onUp = (event: PointerEvent): void => {
        if (!matches(event)) return;
        event.preventDefault();
        event.stopPropagation();
        const active = dragRef.current!;
        const dropClient = { x: event.clientX, y: event.clientY };
        if (!exceedsWireCreateDragThreshold(active.startClient, dropClient)) {
          cleanupLocal(true);
          return;
        }
        const state = canvasStore.getState();
        const drop = resolveRewireDrop({
          root: domNode,
          clientX: dropClient.x,
          clientY: dropClient.y,
          fromSourceID: active.fromSourceID,
          evaluateCandidate: evaluateWithNodes(
            active.fromSourceID,
            active.fromSourceType,
            state.edges,
            state.nodes,
            active.preview,
          ),
        });
        if (drop.kind === "target" || drop.kind === "pending-target") {
          const token = cleanupLocal(false);
          if (token !== null) {
            void latest.current.commit(active.fromSourceID, drop.toSourceID, token).catch(() => {});
          }
          return;
        }
        cleanupLocal(true);
      };
      const onCancel = (event: PointerEvent): void => {
        if (!matches(event)) return;
        event.preventDefault();
        event.stopPropagation();
        cleanupLocal(true);
      };
      const onBlur = (): void => {
        cleanupLocal(true);
      };
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("lostpointercapture", onCancel, true);
      window.addEventListener("blur", onBlur);
      detachListenersRef.current = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("lostpointercapture", onCancel, true);
        window.removeEventListener("blur", onBlur);
      };
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (dragRef.current || latest.current.blocked) return;
      const state = canvasStore.getState();
      const toolModeNow = effectiveCanvasToolMode(state);
      if (
        !isShiftRewireHandleStart({
          event,
          root: domNode,
          toolMode: toolModeNow,
          edges: state.edges,
        })
      ) {
        return;
      }
      const handle = (event.target as Element).closest<HTMLElement>(".react-flow__handle.source");
      const fromSourceID =
        handle?.dataset.nodeid ?? handle?.closest<HTMLElement>(".react-flow__node")?.dataset.id;
      const fromSourceType = fromSourceID
        ? state.nodes.find((node) => node.id === fromSourceID)?.type
        : undefined;
      if (!fromSourceID || !fromSourceType) return;

      event.preventDefault();
      event.stopPropagation();
      // 本次指针专属合成 click 抑制：直至下一次 pointerdown 或消费掉紧随的 handle click
      suppressNextHandleClickRef.current = true;
      store.setState({ connectionClickStartHandle: null });
      domNode.setPointerCapture?.(event.pointerId);

      const pointer = { x: event.clientX, y: event.clientY };
      const previewSeq = ++previewSeqRef.current;
      dragTokenRef.current = beginDrag([fromSourceID]);
      dragRef.current = {
        pointerID: event.pointerId,
        fromSourceID,
        fromSourceType,
        startClient: pointer,
        pointer,
        previewSeq,
        preview: null,
      };
      latest.current.activeRef.current = true;
      setActiveDrag({ fromSourceID, fromSourceType, pointer, preview: null });
      attachDragListeners();

      void api.nodes
        .previewRewireNodeReferences(fromSourceID)
        .then((result) => {
          const active = dragRef.current;
          if (
            !active ||
            active.previewSeq !== previewSeq ||
            previewSeqRef.current !== previewSeq ||
            result.from_source_id !== fromSourceID
          ) {
            return;
          }
          active.preview = result;
          setActiveDrag((current) =>
            current && current.fromSourceID === fromSourceID
              ? { ...current, preview: result }
              : current,
          );
        })
        .catch(() => {
          // 预览请求失败保持 pending 降级态，允许松手直接命中目标主卡/右输出口交由后端裁决
        });
    };

    domNode.addEventListener("pointerdown", onPointerDown, true);
    return () => domNode.removeEventListener("pointerdown", onPointerDown, true);
  }, [beginDrag, cleanupLocal, domNode, store]);

  useEffect(() => {
    if (!dragging) return;
    if (
      props.toolMode !== "select" ||
      props.blocked ||
      !props.nodes.some((node) => node.id === activeDrag.fromSourceID)
    ) {
      cleanupLocal(true);
    }
  }, [activeDrag, cleanupLocal, dragging, props.blocked, props.nodes, props.toolMode]);

  const previousProjectIDRef = useRef(props.projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === props.projectID) return;
    previousProjectIDRef.current = props.projectID;
    cleanupLocal(true);
  }, [cleanupLocal, props.projectID]);

  useEffect(
    () => () => {
      cleanupLocal(true);
    },
    [cleanupLocal],
  );

  const rootRect = domNode?.getBoundingClientRect() ?? null;
  let drop: RewireDrop | null = null;
  let allOutgoing: string[] = [];
  if (domNode && activeDrag) {
    allOutgoing = outgoingTargetIDs(activeDrag.fromSourceID, props.edges);
    drop = resolveRewireDrop({
      root: domNode,
      clientX: activeDrag.pointer.x,
      clientY: activeDrag.pointer.y,
      fromSourceID: activeDrag.fromSourceID,
      evaluateCandidate: evaluateWithNodes(
        activeDrag.fromSourceID,
        activeDrag.fromSourceType,
        props.edges,
        props.nodes,
        activeDrag.preview,
      ),
    });
  }
  const snap = drop?.kind === "target" ? drop : null;
  const bundleTargetIDs = snap ? snap.netTargetIDs : allOutgoing;
  const dimmedEdgeIDs = activeDrag
    ? bundleTargetIDs.map((targetID) => `${activeDrag.fromSourceID}->${targetID}`)
    : null;

  useEffect(() => {
    const nextCard = snap?.card ?? null;
    const nextHandle = snap?.handle ?? null;
    if (highlightRef.current.card !== nextCard) {
      highlightRef.current.card?.removeAttribute("data-connection-target");
      nextCard?.setAttribute("data-connection-target", "true");
      highlightRef.current.card = nextCard;
    }
    if (highlightRef.current.handle !== nextHandle) {
      highlightRef.current.handle?.removeAttribute("data-connection-snap");
      nextHandle?.setAttribute("data-connection-snap", "true");
      highlightRef.current.handle = nextHandle;
    }
    setDimmed(dimmedEdgeIDs);
  });

  if (!activeDrag || !domNode || !rootRect) return null;

  const originClient = snap
    ? handleClientCenter(snap.handle)
    : { clientX: activeDrag.pointer.x, clientY: activeDrag.pointer.y };
  const originX = originClient.clientX - rootRect.left;
  const originY = originClient.clientY - rootRect.top;
  const paths: Array<{ targetID: string; path: string }> = [];
  for (const targetID of bundleTargetIDs) {
    const anchor = targetAnchorOffset(domNode, rootRect, targetID, props.nodes, viewport);
    if (!anchor) continue;
    const [path] = getBezierPath({
      sourceX: originX,
      sourceY: originY,
      sourcePosition: Position.Right,
      targetX: anchor.x,
      targetY: anchor.y,
      targetPosition: Position.Left,
    });
    paths.push({ targetID, path });
  }
  let pillLabel = String(allOutgoing.length);
  if (snap) {
    pillLabel =
      snap.netTargetIDs.length === snap.totalCount
        ? String(snap.totalCount)
        : `${snap.netTargetIDs.length}/${snap.totalCount}`;
  }

  return (
    <div className="canvas-aggregate-wire" data-testid="canvas-rewire-wire" aria-hidden="true">
      <svg className="canvas-aggregate-wire-svg">
        {paths.map(({ targetID, path }) => (
          <path
            key={targetID}
            className="canvas-aggregate-wire-path"
            data-testid="canvas-rewire-wire-path"
            data-target-id={targetID}
            data-snap={snap ? "true" : undefined}
            d={path}
          />
        ))}
      </svg>
      <div
        className="canvas-aggregate-pill"
        data-testid="canvas-rewire-pill"
        data-snap={snap ? "true" : undefined}
        style={{ left: originX, top: originY }}
      >
        <Link size={11} aria-hidden="true" />
        <span>{pillLabel}</span>
      </div>
    </div>
  );
}
