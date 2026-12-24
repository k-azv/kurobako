import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Viewport } from "@xyflow/react";
import { api, type CanvasNode, type CreateCanvasNodeWithReferencesResult } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type {
  CanvasNoticeOptions,
  CanvasNoticeTarget,
} from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { errorMessage } from "./canvasAssetActions";
import { canvasStore } from "./canvasStore";
import type { CanvasToolMode } from "./canvasToolMode";
import { resolveCanvasNodeBounds, resolveNodeDisplaySize } from "./nodeGeometry";
import type { FlowInstance } from "./projectAssetPlacement";
import { findCanvasMainCard } from "./useCanvasNodeFocus";

type WireCreateMode = "single" | "aggregate";

interface WireCreatePoint {
  readonly x: number;
  readonly y: number;
}

export interface WireCreateSession {
  readonly id: number;
  readonly mode: WireCreateMode;
  readonly sourceNodeIDs: readonly string[];
  readonly originOffset: WireCreatePoint;
  readonly dropOffset: WireCreatePoint;
  readonly dropClient: WireCreatePoint;
  readonly dropFlow: WireCreatePoint;
  readonly returnFocus: Element | null;
  readonly fallbackFocus: Element | null;
}

interface OpenSingleWireCreateInput {
  readonly sourceNodeID: string;
  readonly root: HTMLElement;
  readonly dropClient: WireCreatePoint;
  readonly dragToken: number;
}

export interface OpenAggregateWireCreateInput {
  readonly sourceNodeIDs: readonly string[];
  readonly originOffset: WireCreatePoint;
  readonly root: HTMLElement;
  readonly dropClient: WireCreatePoint;
  readonly dragToken: number;
}

export interface UseWireCreateNodeOptions {
  readonly projectID: string;
  readonly canvas: RefObject<HTMLDivElement | null>;
  readonly flow: RefObject<FlowInstance | null>;
  readonly storeRecords: readonly CanvasNode[];
  readonly toolMode: CanvasToolMode;
  readonly blocked: boolean;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly beginDrag: (nodeIDs: Iterable<string>) => number;
  readonly endDrag: (token?: number) => void;
  readonly revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
  readonly setError: Dispatch<SetStateAction<string>>;
  readonly showNotice: (
    text: string,
    target?: CanvasNoticeTarget,
    options?: CanvasNoticeOptions,
  ) => void;
}

export interface WireCreateNodeController {
  readonly session: WireCreateSession | null;
  readonly openFromSingle: (input: OpenSingleWireCreateInput) => boolean;
  readonly openFromAggregate: (input: OpenAggregateWireCreateInput) => boolean;
  readonly cancel: () => void;
  readonly selectKind: (kind: NodeKind) => void;
  readonly handleViewportMove: (viewport: Viewport) => void;
}

const VIEWPORT_EPSILON = 1e-4;

function viewportMoved(origin: Viewport, next: Viewport): boolean {
  return (
    Math.abs(next.x - origin.x) > VIEWPORT_EPSILON ||
    Math.abs(next.y - origin.y) > VIEWPORT_EPSILON ||
    Math.abs(next.zoom - origin.zoom) > VIEWPORT_EPSILON
  );
}

interface SingleOriginInput {
  readonly root: HTMLElement;
  readonly rootRect: DOMRect;
  readonly sourceNodeID: string;
  readonly instance: FlowInstance;
  readonly openViewport: Viewport;
  readonly dropOffset: WireCreatePoint;
}

function singleSourceOriginOffset(input: SingleOriginInput): WireCreatePoint {
  const { root, rootRect, sourceNodeID, instance, openViewport, dropOffset } = input;
  const handle = root.querySelector<HTMLElement>(
    `.react-flow__node[data-id="${CSS.escape(sourceNodeID)}"] .react-flow__handle.source`,
  );
  if (handle) {
    const handleRect = handle.getBoundingClientRect();
    return {
      x: handleRect.left + handleRect.width / 2 - rootRect.left,
      y: handleRect.top + handleRect.height / 2 - rootRect.top,
    };
  }
  const state = canvasStore.getState();
  const bounds = resolveCanvasNodeBounds(
    sourceNodeID,
    instance,
    state.nodes.find((node) => node.id === sourceNodeID),
    state.records.find((record) => record.node.id === sourceNodeID),
  );
  if (!bounds) return dropOffset;
  return {
    x: (bounds.x + bounds.width) * openViewport.zoom + openViewport.x,
    y: (bounds.y + bounds.height / 2) * openViewport.zoom + openViewport.y,
  };
}

export function useWireCreateNode(options: UseWireCreateNodeOptions): WireCreateNodeController {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [session, setSession] = useState<WireCreateSession | null>(null);
  const sessionRef = useRef<WireCreateSession | null>(null);
  const sessionSeqRef = useRef(0);
  const dragTokenRef = useRef<number | null>(null);
  const openViewportRef = useRef<Viewport | null>(null);
  const activeProjectIDRef = useRef(options.projectID);
  activeProjectIDRef.current = options.projectID;
  const disposedRef = useRef(false);

  const cancel = useCallback((): void => {
    const token = dragTokenRef.current;
    dragTokenRef.current = null;
    openViewportRef.current = null;
    const hadSession = sessionRef.current !== null;
    sessionRef.current = null;
    if (hadSession) setSession(null);
    if (token !== null) optionsRef.current.endDrag(token);
  }, []);

  interface OpenSessionInput {
    readonly mode: WireCreateMode;
    readonly sourceNodeIDs: readonly string[];
    readonly root: HTMLElement;
    readonly dropClient: WireCreatePoint;
    readonly dragToken: number;
    readonly resolveOrigin: (
      instance: FlowInstance,
      rootRect: DOMRect,
      openViewport: Viewport,
      dropOffset: WireCreatePoint,
    ) => WireCreatePoint;
    readonly returnFocus: Element | null;
  }

  const openSession = useCallback((input: OpenSessionInput): boolean => {
    const current = optionsRef.current;
    const instance = current.flow.current;
    if (!instance || input.sourceNodeIDs.length === 0 || current.blocked) return false;
    if (current.toolMode !== "select") return false;
    const rootRect = input.root.getBoundingClientRect();
    const dropOffset: WireCreatePoint = {
      x: input.dropClient.x - rootRect.left,
      y: input.dropClient.y - rootRect.top,
    };
    const openViewport = instance.getViewport();
    const originOffset = input.resolveOrigin(instance, rootRect, openViewport, dropOffset);
    const dropFlow = instance.screenToFlowPosition(input.dropClient);
    const previousToken = dragTokenRef.current;
    if (previousToken !== null && previousToken !== input.dragToken) {
      current.endDrag(previousToken);
    }
    const next: WireCreateSession = {
      id: ++sessionSeqRef.current,
      mode: input.mode,
      sourceNodeIDs: [...input.sourceNodeIDs],
      originOffset,
      dropOffset,
      dropClient: input.dropClient,
      dropFlow,
      returnFocus: input.returnFocus,
      fallbackFocus: current.canvas.current,
    };
    dragTokenRef.current = input.dragToken;
    openViewportRef.current = openViewport;
    sessionRef.current = next;
    setSession(next);
    return true;
  }, []);

  const openFromSingle = useCallback(
    (input: OpenSingleWireCreateInput): boolean => {
      const sourceCard = findCanvasMainCard(optionsRef.current.canvas.current, input.sourceNodeID);
      return openSession({
        mode: "single",
        sourceNodeIDs: [input.sourceNodeID],
        root: input.root,
        dropClient: input.dropClient,
        dragToken: input.dragToken,
        resolveOrigin: (instance, rootRect, openViewport, dropOffset) =>
          singleSourceOriginOffset({
            root: input.root,
            rootRect,
            sourceNodeID: input.sourceNodeID,
            instance,
            openViewport,
            dropOffset,
          }),
        returnFocus: sourceCard ?? optionsRef.current.canvas.current,
      });
    },
    [openSession],
  );

  const openFromAggregate = useCallback(
    (input: OpenAggregateWireCreateInput): boolean =>
      openSession({
        mode: "aggregate",
        sourceNodeIDs: input.sourceNodeIDs,
        root: input.root,
        dropClient: input.dropClient,
        dragToken: input.dragToken,
        resolveOrigin: () => input.originOffset,
        returnFocus: optionsRef.current.canvas.current,
      }),
    [openSession],
  );

  const selectKind = useCallback((kind: NodeKind): void => {
    const active = sessionRef.current;
    if (!active) return;
    const commitToken = dragTokenRef.current;
    dragTokenRef.current = null;
    openViewportRef.current = null;
    sessionRef.current = null;
    setSession(null);

    const { projectID, run, reloadCanvas, endDrag, revealCreatedEdges, setError, showNotice } =
      optionsRef.current;
    const { setConfigurationNode, setExpandedVersionNodeID, handoffFocusToNodeCard } =
      optionsRef.current;
    const displaySize = resolveNodeDisplaySize({ kind });
    const positionX = active.dropFlow.x;
    const positionY = active.dropFlow.y - displaySize.height / 2;
    const sourceNodeIDs = [...active.sourceNodeIDs];

    void run(async () => {
      let created: CreateCanvasNodeWithReferencesResult;
      try {
        created = await api.projects.createCanvasNodeWithReferences(
          projectID,
          kind,
          positionX,
          positionY,
          sourceNodeIDs,
        );
      } catch (cause) {
        if (commitToken !== null) endDrag(commitToken);
        if (!disposedRef.current && activeProjectIDRef.current === projectID) {
          setError(errorMessage(cause));
        }
        return;
      }
      const createdNodeID = created.node.node.id;
      try {
        await reloadCanvas(createdNodeID);
      } catch (cause) {
        if (commitToken !== null) endDrag(commitToken);
        if (!disposedRef.current && activeProjectIDRef.current === projectID) {
          showNotice(
            activeMessages().canvasCreateNodeReloadFailed(errorMessage(cause)),
            undefined,
            {
              renderMessage: () =>
                activeMessages().canvasCreateNodeReloadFailed(errorMessage(cause)),
            },
          );
        }
        return;
      }
      if (disposedRef.current || activeProjectIDRef.current !== projectID) {
        if (commitToken !== null) endDrag(commitToken);
        return;
      }
      setConfigurationNode(null);
      setExpandedVersionNodeID(null);
      canvasStore.getState().selectOnlyNode(createdNodeID);
      if (commitToken !== null) endDrag(commitToken);
      revealCreatedEdges(created.connected_source_ids, createdNodeID);
      handoffFocusToNodeCard(createdNodeID);
    }, false);
  }, []);

  const handleViewportMove = useCallback(
    (viewport: Viewport): void => {
      const origin = openViewportRef.current;
      if (!origin || !sessionRef.current) return;
      if (viewportMoved(origin, viewport)) cancel();
    },
    [cancel],
  );

  const previousProjectIDRef = useRef(options.projectID);
  useEffect(() => {
    if (previousProjectIDRef.current === options.projectID) return;
    previousProjectIDRef.current = options.projectID;
    cancel();
  }, [cancel, options.projectID]);

  useEffect(() => {
    if (session && (options.toolMode !== "select" || options.blocked)) {
      cancel();
    }
  }, [cancel, options.blocked, options.toolMode, session]);

  useEffect(() => {
    if (!session) return;
    const handleBlur = () => cancel();
    window.addEventListener("blur", handleBlur);
    return () => window.removeEventListener("blur", handleBlur);
  }, [cancel, session]);

  useEffect(() => {
    if (!session) return;
    const liveIDs = new Set(options.storeRecords.map((record) => record.node.id));
    const liveSources = session.sourceNodeIDs.filter((id) => liveIDs.has(id));
    if (liveSources.length === 0) {
      cancel();
      return;
    }
    if (liveSources.length === session.sourceNodeIDs.length) return;
    dragTokenRef.current = optionsRef.current.beginDrag(liveSources);
    const updated: WireCreateSession = { ...session, sourceNodeIDs: liveSources };
    sessionRef.current = updated;
    setSession(updated);
  }, [cancel, options.storeRecords, session]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      cancel();
    };
  }, [cancel]);

  return {
    session,
    openFromSingle,
    openFromAggregate,
    cancel,
    selectKind,
    handleViewportMove,
  };
}
