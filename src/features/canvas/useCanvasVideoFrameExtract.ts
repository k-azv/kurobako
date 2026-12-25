import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api } from "@/api/client";
import {
  VIDEO_FRAME_NOTICE_DURATION_MS,
  canExtractVideoFrameSource,
  formatVideoExtractFrameCreatedNotice,
  formatVideoExtractFrameError,
  formatVideoExtractFrameReloadFailedNotice,
  normalizeFrameTimestampMs,
  type PendingVideoFrameReload,
  type VideoExtractFrameMode,
  type VideoFrameExtractEdgeRef,
  type VideoFrameExtractFeedback,
  type ViewerVideoFrameExtractOutcome,
  type ViewerVideoFrameExtractRequest,
} from "@/components/shared/videoFrameExtract";
import type { CanvasNoticeController } from "./CanvasBottomFeedback";
import { errorMessage } from "./canvasAssetActions";
import type { ConnectionVisibilityMode } from "./canvasConnectionVisibility";
import type { CanvasConnectionVisibilityController } from "./useCanvasConnectionVisibility";
import { canvasStore } from "./canvasStore";
import type { FlowInstance } from "./projectAssetPlacement";
import { computeDerivedNodeRightPosition } from "./versionBranchPlacement";

export interface UseCanvasVideoFrameExtractOptions {
  readonly projectID: string;
  readonly hasOpenViewer: boolean;
  readonly flow: RefObject<FlowInstance | null>;
  readonly flushPendingCanvasLayouts: () => Promise<void>;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  readonly setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  readonly connectionVisibility: Pick<
    CanvasConnectionVisibilityController,
    "context" | "revealEdges" | "revealCreatedEdges"
  >;
  readonly focusNode: (
    nodeID: string,
    options?: { openConfig?: boolean; allowRecordFallback?: boolean },
  ) => boolean;
  readonly notices: Pick<
    CanvasNoticeController,
    "showNotice" | "showActionNotice" | "dismissNotice"
  >;
  readonly setError: Dispatch<SetStateAction<string>>;
  readonly handoffFocusToNodeCard: (nodeID: string) => void;
  readonly pauseAndReadVideoPosition: (nodeID: string) => number;
}

export interface CanvasVideoFrameExtractController {
  readonly pendingViewerReload: PendingVideoFrameReload | null;
  readonly extractFromCanvasNode: (nodeID: string, mode: VideoExtractFrameMode) => Promise<void>;
  readonly extractFromViewer: (
    request: ViewerVideoFrameExtractRequest,
  ) => Promise<ViewerVideoFrameExtractOutcome>;
  readonly retryViewerReload: () => Promise<void>;
}

function mergeEdges(
  ...groups: readonly (readonly VideoFrameExtractEdgeRef[])[]
): VideoFrameExtractEdgeRef[] {
  const seen = new Set<string>();
  const merged: VideoFrameExtractEdgeRef[] = [];
  for (const group of groups) {
    for (const edge of group) {
      const key = `${edge.sourceID}->${edge.targetID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(edge);
    }
  }
  return merged;
}

function reloadBlockedMessage(pending: PendingVideoFrameReload): string {
  return formatVideoExtractFrameReloadFailedNotice(pending.createdNodeName, pending.renderReason());
}

export function useCanvasVideoFrameExtract(
  options: UseCanvasVideoFrameExtractOptions,
): CanvasVideoFrameExtractController {
  const {
    projectID,
    hasOpenViewer,
    flow,
    flushPendingCanvasLayouts,
    run,
    reloadCanvas,
    setConfigurationNode,
    setExpandedVersionNodeID,
    connectionVisibility,
    focusNode,
    notices,
    setError,
    handoffFocusToNodeCard,
    pauseAndReadVideoPosition,
  } = options;

  const [pendingViewerReload, setPendingViewerReloadState] =
    useState<PendingVideoFrameReload | null>(null);
  const pendingViewerReloadRef = useRef<PendingVideoFrameReload | null>(null);
  const epochRef = useRef(0);
  const viewerSessionRef = useRef(0);
  const requestSeqRef = useRef(0);
  const latestSuccessSeqRef = useRef(0);
  const sessionEdgesRef = useRef<VideoFrameExtractEdgeRef[]>([]);
  const pendingSuccessRef = useRef<VideoFrameExtractFeedback | null>(null);
  const reloadNoticeIDRef = useRef<number | null>(null);
  const hasOpenViewerRef = useRef(hasOpenViewer);
  const prevHasOpenViewerRef = useRef(hasOpenViewer);

  const getVisibilityModeRef = useRef<() => ConnectionVisibilityMode>(
    () => connectionVisibility.context.store.getState().mode,
  );
  const revealEdgesRef = useRef(connectionVisibility.revealEdges);
  const focusNodeRef = useRef(focusNode);
  const noticesRef = useRef(notices);
  const setErrorRef = useRef(setError);

  hasOpenViewerRef.current = hasOpenViewer;
  getVisibilityModeRef.current = () => connectionVisibility.context.store.getState().mode;
  revealEdgesRef.current = connectionVisibility.revealEdges;
  focusNodeRef.current = focusNode;
  noticesRef.current = notices;
  setErrorRef.current = setError;

  const setPendingViewerReload = useCallback((next: PendingVideoFrameReload | null) => {
    pendingViewerReloadRef.current = next;
    setPendingViewerReloadState(next);
  }, []);

  const revealIfHidden = useCallback((edges: readonly VideoFrameExtractEdgeRef[]) => {
    if (edges.length === 0 || getVisibilityModeRef.current() !== "hidden") return;
    revealEdgesRef.current(edges);
  }, []);

  const showCreatedNotice = useCallback(
    (createdNodeID: string, createdNodeName: string, ttlMs = VIDEO_FRAME_NOTICE_DURATION_MS) => {
      noticesRef.current.showNotice(
        formatVideoExtractFrameCreatedNotice(createdNodeName),
        { nodeID: createdNodeID, opensConfig: false },
        {
          durationMs: ttlMs,
          renderMessage: () => formatVideoExtractFrameCreatedNotice(createdNodeName),
        },
      );
    },
    [],
  );

  const retryViewerReloadRef = useRef<() => Promise<void>>(async () => {});

  const dismissReloadNotice = useCallback(() => {
    const id = reloadNoticeIDRef.current;
    if (id === null) return;
    reloadNoticeIDRef.current = null;
    noticesRef.current.dismissNotice(id);
  }, []);

  const showViewerReloadNotice = useCallback((pending: PendingVideoFrameReload) => {
    reloadNoticeIDRef.current = noticesRef.current.showActionNotice(
      reloadBlockedMessage(pending),
      () => retryViewerReloadRef.current(),
      { renderMessage: () => reloadBlockedMessage(pending) },
    );
  }, []);

  const handoffViewerSuccess = useCallback(() => {
    const feedback = pendingSuccessRef.current;
    const edges = sessionEdgesRef.current;
    pendingSuccessRef.current = null;
    sessionEdgesRef.current = [];
    if (feedback) {
      const remainingMs = feedback.expiresAt - Date.now();
      if (remainingMs > 0) {
        showCreatedNotice(feedback.createdNodeID, feedback.createdNodeName, remainingMs);
      }
    }
    revealIfHidden(edges);
  }, [revealIfHidden, showCreatedNotice]);

  useEffect(() => {
    epochRef.current += 1;
    latestSuccessSeqRef.current = 0;
    sessionEdgesRef.current = [];
    pendingSuccessRef.current = null;
    dismissReloadNotice();
    setPendingViewerReload(null);
    return () => {
      epochRef.current += 1;
      latestSuccessSeqRef.current = 0;
      sessionEdgesRef.current = [];
      pendingSuccessRef.current = null;
      pendingViewerReloadRef.current = null;
    };
  }, [dismissReloadNotice, projectID, setPendingViewerReload]);

  useEffect(() => {
    const wasOpen = prevHasOpenViewerRef.current;
    prevHasOpenViewerRef.current = hasOpenViewer;
    if (!wasOpen && hasOpenViewer) {
      viewerSessionRef.current += 1;
      return;
    }
    if (wasOpen && !hasOpenViewer) {
      const pending = pendingViewerReloadRef.current;
      if (pending) {
        pendingSuccessRef.current = null;
        sessionEdgesRef.current = [];
        // Keep pendingViewerReload intact so reopening the viewer stays blocked until reload succeeds.
        showViewerReloadNotice(pending);
        return;
      }
      handoffViewerSuccess();
    }
  }, [handoffViewerSuccess, hasOpenViewer, showViewerReloadNotice]);

  const finalizeCreated = useCallback(
    async (
      sourceNodeID: string,
      createdNodeID: string,
      createdNodeName: string,
      requestEpoch: number,
    ): Promise<void> => {
      try {
        await reloadCanvas(createdNodeID);
      } catch (cause) {
        if (epochRef.current !== requestEpoch) return;
        const reason = errorMessage(cause);
        let retrying = false;
        const retryReload = async (): Promise<void> => {
          if (retrying || epochRef.current !== requestEpoch) return;
          retrying = true;
          try {
            await run(async () => {
              if (epochRef.current !== requestEpoch) return;
              await finalizeCreated(sourceNodeID, createdNodeID, createdNodeName, requestEpoch);
            }, false);
          } finally {
            retrying = false;
          }
        };
        reloadNoticeIDRef.current = noticesRef.current.showActionNotice(
          formatVideoExtractFrameReloadFailedNotice(createdNodeName, reason),
          retryReload,
          {
            renderMessage: () => formatVideoExtractFrameReloadFailedNotice(createdNodeName, reason),
          },
        );
        return;
      }
      if (epochRef.current !== requestEpoch) return;
      dismissReloadNotice();
      setConfigurationNode(null);
      setExpandedVersionNodeID(null);
      canvasStore.getState().selectOnlyNode(createdNodeID);
      connectionVisibility.revealCreatedEdges([sourceNodeID], createdNodeID);
      showCreatedNotice(createdNodeID, createdNodeName);
      handoffFocusToNodeCard(createdNodeID);
    },
    [
      connectionVisibility.revealCreatedEdges,
      dismissReloadNotice,
      handoffFocusToNodeCard,
      reloadCanvas,
      run,
      setConfigurationNode,
      setExpandedVersionNodeID,
      showCreatedNotice,
    ],
  );

  const extractFromCanvasNode = useCallback(
    async (nodeID: string, mode: VideoExtractFrameMode): Promise<void> => {
      const record = canvasStore
        .getState()
        .records.find((candidate) => candidate.node.id === nodeID)?.node;
      if (
        !record ||
        !canExtractVideoFrameSource({
          kind: record.type,
          nodeID: record.id,
          assetID: record.current_asset_id,
          mediaURL: record.media?.media_url,
        }) ||
        !record.media
      ) {
        return;
      }
      // Pause and lock currentTime synchronously on click so layout flushing cannot drift the frame.
      const timestampMS = mode === "current" ? pauseAndReadVideoPosition(nodeID) : 0;
      const sourceAssetID = record.current_asset_id;
      const sourceMedia = record.media;
      const requestEpoch = epochRef.current;

      // flushPendingCanvasLayouts shares the same SerialQueue as run(), so it must run outside run().
      await flushPendingCanvasLayouts();
      if (epochRef.current !== requestEpoch) return;

      await run(async () => {
        if (epochRef.current !== requestEpoch) return;
        let created;
        try {
          const position = computeDerivedNodeRightPosition({
            sourceNodeID: nodeID,
            targetKind: "image",
            targetMedia: sourceMedia,
            flow: flow.current,
          });
          created = await api.projects.extractVideoFrameNode({
            project_id: projectID,
            source_node_id: nodeID,
            source_asset_id: sourceAssetID,
            mode,
            timestamp_ms: timestampMS,
            position_x: position.x,
            position_y: position.y,
          });
        } catch (cause) {
          if (epochRef.current !== requestEpoch) return;
          setErrorRef.current(formatVideoExtractFrameError(cause));
          return;
        }
        if (epochRef.current !== requestEpoch) return;
        await finalizeCreated(nodeID, created.node.node.id, created.node.node.name, requestEpoch);
      }, false);
    },
    [finalizeCreated, flow, flushPendingCanvasLayouts, pauseAndReadVideoPosition, projectID, run],
  );

  const retryViewerReload = useCallback(async (): Promise<void> => {
    const active = pendingViewerReloadRef.current;
    if (!active || active.retrying) return;
    const requestEpoch = epochRef.current;
    const requestViewerSession = viewerSessionRef.current;
    setPendingViewerReload({ ...active, retrying: true });

    await run(async () => {
      if (epochRef.current !== requestEpoch) return;
      const current = pendingViewerReloadRef.current;
      if (!current) return;
      try {
        await reloadCanvas(current.createdNodeID);
      } catch (cause) {
        if (epochRef.current !== requestEpoch) return;
        const renderReason = () => errorMessage(cause);
        const nextPending: PendingVideoFrameReload = {
          ...current,
          reason: renderReason(),
          renderReason,
          retrying: false,
        };
        setPendingViewerReload(nextPending);
        if (!hasOpenViewerRef.current || viewerSessionRef.current !== requestViewerSession) {
          showViewerReloadNotice(nextPending);
        }
        return;
      }
      if (epochRef.current !== requestEpoch) return;
      const mergedEdges = mergeEdges(current.edges, sessionEdgesRef.current);
      dismissReloadNotice();
      setPendingViewerReload(null);
      if (hasOpenViewerRef.current) {
        sessionEdgesRef.current = mergedEdges;
        pendingSuccessRef.current = {
          createdNodeID: current.createdNodeID,
          createdNodeName: current.createdNodeName,
          expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
        };
        return;
      }
      pendingSuccessRef.current = null;
      sessionEdgesRef.current = [];
      focusNodeRef.current(current.createdNodeID, {
        openConfig: false,
        allowRecordFallback: true,
      });
      revealIfHidden(mergedEdges);
      showCreatedNotice(current.createdNodeID, current.createdNodeName);
    }, false);
  }, [
    dismissReloadNotice,
    reloadCanvas,
    revealIfHidden,
    run,
    setPendingViewerReload,
    showCreatedNotice,
    showViewerReloadNotice,
  ]);

  retryViewerReloadRef.current = retryViewerReload;

  const extractFromViewer = useCallback(
    async (request: ViewerVideoFrameExtractRequest): Promise<ViewerVideoFrameExtractOutcome> => {
      const blocked = pendingViewerReloadRef.current;
      if (blocked) {
        return { status: "blocked", message: reloadBlockedMessage(blocked) };
      }
      const seq = ++requestSeqRef.current;
      const requestEpoch = epochRef.current;
      const requestViewerSession = viewerSessionRef.current;

      await flushPendingCanvasLayouts();
      if (epochRef.current !== requestEpoch) return { status: "stale" };

      return run(async (): Promise<ViewerVideoFrameExtractOutcome> => {
        if (epochRef.current !== requestEpoch) return { status: "stale" };
        // Re-check pendingViewerReload inside the serial queue so queued calls cannot place nodes on stale snapshots.
        const queuedBlocked = pendingViewerReloadRef.current;
        if (queuedBlocked) {
          return { status: "blocked", message: reloadBlockedMessage(queuedBlocked) };
        }
        const record = canvasStore
          .getState()
          .records.find((candidate) => candidate.node.id === request.sourceNodeID)?.node;
        if (
          !record ||
          !canExtractVideoFrameSource({
            kind: record.type,
            nodeID: record.id,
            assetID: request.sourceAssetID,
            mediaURL: record.media?.media_url,
          }) ||
          !record.media
        ) {
          const message = formatVideoExtractFrameError(new Error("node_not_found"));
          if (!hasOpenViewerRef.current || viewerSessionRef.current !== requestViewerSession) {
            setErrorRef.current(message);
          }
          return { status: "extract-failed", message };
        }

        let created;
        try {
          const targetMedia =
            request.targetMedia &&
            Number.isFinite(request.targetMedia.width) &&
            request.targetMedia.width > 0 &&
            Number.isFinite(request.targetMedia.height) &&
            request.targetMedia.height > 0
              ? request.targetMedia
              : record.media;
          const position = computeDerivedNodeRightPosition({
            sourceNodeID: request.sourceNodeID,
            targetKind: "image",
            targetMedia,
            flow: flow.current,
          });
          created = await api.projects.extractVideoFrameNode({
            project_id: projectID,
            source_node_id: request.sourceNodeID,
            source_asset_id: request.sourceAssetID,
            mode: request.mode,
            timestamp_ms:
              request.mode === "current" ? normalizeFrameTimestampMs(request.timestampMS) : 0,
            position_x: position.x,
            position_y: position.y,
          });
        } catch (cause) {
          if (epochRef.current !== requestEpoch) return { status: "stale" };
          const message = formatVideoExtractFrameError(cause);
          if (!hasOpenViewerRef.current || viewerSessionRef.current !== requestViewerSession) {
            setErrorRef.current(message);
          }
          return { status: "extract-failed", message };
        }

        if (epochRef.current !== requestEpoch) return { status: "stale" };
        const createdNodeID = created.node.node.id;
        const createdNodeName = created.node.node.name;
        const createdEdge: VideoFrameExtractEdgeRef = {
          sourceID: request.sourceNodeID,
          targetID: createdNodeID,
        };

        try {
          await reloadCanvas(createdNodeID);
        } catch (cause) {
          if (epochRef.current !== requestEpoch) return { status: "stale" };
          const renderReason = () => errorMessage(cause);
          const pending: PendingVideoFrameReload = {
            createdNodeID,
            createdNodeName,
            reason: renderReason(),
            renderReason,
            edges: mergeEdges(
              pendingViewerReloadRef.current?.edges ?? [],
              sessionEdgesRef.current,
              [createdEdge],
            ),
            retrying: false,
          };
          setPendingViewerReload(pending);
          if (!hasOpenViewerRef.current || viewerSessionRef.current !== requestViewerSession) {
            showViewerReloadNotice(pending);
          }
          return { status: "reload-failed", pending };
        }

        if (epochRef.current !== requestEpoch) return { status: "stale" };
        sessionEdgesRef.current = mergeEdges(sessionEdgesRef.current, [createdEdge]);
        const feedback: VideoFrameExtractFeedback = {
          createdNodeID,
          createdNodeName,
          expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
        };
        if (seq >= latestSuccessSeqRef.current) {
          latestSuccessSeqRef.current = seq;
          pendingSuccessRef.current = feedback;
        }
        if (!hasOpenViewerRef.current) {
          handoffViewerSuccess();
        }
        return { status: "extracted", feedback };
      }, false);
    },
    [
      flow,
      flushPendingCanvasLayouts,
      handoffViewerSuccess,
      projectID,
      reloadCanvas,
      run,
      setPendingViewerReload,
      showViewerReloadNotice,
    ],
  );

  return {
    pendingViewerReload,
    extractFromCanvasNode,
    extractFromViewer,
    retryViewerReload,
  };
}
