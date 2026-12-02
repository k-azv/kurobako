import type { CanvasPlaybackArbitrator } from "./canvasPlaybackCoordinator";
import type { CanvasPlaybackState } from "./useCanvasPlayback";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo } from "react";
import { type Viewport } from "@xyflow/react";
import { type ViewerMedia } from "@/features/media/MediaViewer";
import { type SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { decideCanvasCaptureShortcut } from "./canvasShortcuts";
import { CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { CanvasUndoHistory } from "./canvasUndoHistory";
import { CanvasVersionCoordinator } from "./canvasVersionCoordinator";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import { type ConnectionDragState } from "./canvasConnection";
import type { NodeKind } from "@/components/nodeKinds";
import { Nodes, events, type NodeVersion } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import {
  hasBlockingOverlay,
  hasOpenEscapeLayer,
  isInsideConfigurationDock,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import { type DragSession } from "./canvasViewState";
import { errorMessage } from "./canvasActionErrors";

interface UseCanvasPlaybackContextOptions {
  connectionDrag: RefObject<ConnectionDragState | null>;
  configurationNode: string | null;
  expandedVersionNodeID: string | null;
  cancelConfigurationClick: () => void;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  selectedID: RefObject<string | null>;
  scheduleAnchor: () => void;
  saveCoordinator: CanvasSaveCoordinator;
  textRevisions: Record<string, number>;
  viewer: ViewerMedia | null;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  selectedNodeID: string | null;
  playback: CanvasPlaybackState;
}

function useCanvasPlaybackContext({
  connectionDrag,
  configurationNode,
  expandedVersionNodeID,
  cancelConfigurationClick,
  setExpandedVersionNodeID,
  setConfigurationNode,
  selectedID,
  scheduleAnchor,
  saveCoordinator,
  textRevisions,
  viewer,
  editing,
  selectedNodeID,
  playback,
}: UseCanvasPlaybackContextOptions) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && connectionDrag.current) return;
      const decision = decideCanvasCaptureShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        hasOpenEscapeLayer: () => hasOpenEscapeLayer(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        hasCanvasLayer: () => Boolean(configurationNode || expandedVersionNodeID),
      });
      switch (decision.kind) {
        case "delegate_to_editor":
          return;
        case "block_penetration":
          event.preventDefault();
          event.stopPropagation();
          return;
        case "execute_canvas_action":
          switch (decision.action) {
            case "close_canvas_layer":
              event.preventDefault();
              event.stopPropagation();
              cancelConfigurationClick();
              setExpandedVersionNodeID(null);
              setConfigurationNode(null);
              return;
            case "cancel_pending_configuration_click":
              cancelConfigurationClick();
              return;
          }
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [cancelConfigurationClick, configurationNode, expandedVersionNodeID]);

  const notifyNodeResize = useCallback(
    (nodeID: string) => {
      if (selectedID.current === nodeID) scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const textDocuments = useMemo(
    () => ({
      body: (id: string) => saveCoordinator.getTextBody(id),
      change: (id: string, body: string) => saveCoordinator.stageText(id, body),
      flush: (id: string) => saveCoordinator.flushText(id),
      revision: (id: string) => textRevisions[id] ?? 0,
    }),
    [saveCoordinator, textRevisions],
  );

  const playbackSuspension = useMemo(
    () => ({
      suspended: Boolean(viewer || editing),
      selectedNodeID,
      arbitrator: playback.arbitrator,
      registerFocusListener: playback.registerFocusListener,
      registerPauseHandler: playback.registerPauseHandler,
    }),
    [
      editing,
      playback.arbitrator,
      playback.registerFocusListener,
      playback.registerPauseHandler,
      selectedNodeID,
      viewer,
    ],
  );
  return { textDocuments, playbackSuspension, notifyNodeResize };
}

interface UseCanvasAnchorOptions {
  dragSessions: RefObject<Map<string, DragSession>>;
  anchorCallback: RefObject<((anchor: SelectedNodeAnchor | null) => void) | undefined>;
  anchorFrame: RefObject<number | null>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  selectedID: RefObject<string | null>;
  selectedType: RefObject<"text" | "image" | "video" | "audio" | null>;
  canvas: RefObject<HTMLDivElement | null>;
  setSelectedAnchor: Dispatch<SetStateAction<SelectedNodeAnchor | null>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  promptEditorFlush: RefObject<(() => void) | null>;
  nodes: CanvasFlowNode[];
  setSelectedNodeID: Dispatch<SetStateAction<string | null>>;
  viewport: Viewport;
}

function useCanvasAnchor({
  dragSessions,
  anchorCallback,
  anchorFrame,
  setConfigurationAnchorPending,
  selectedID,
  selectedType,
  canvas,
  setSelectedAnchor,
  audioDrawerBottoms,
  setExpandedVersionNodeID,
  setConfigurationNode,
  promptEditorFlush,
  nodes,
  setSelectedNodeID,
  viewport,
}: UseCanvasAnchorOptions) {
  const scheduleAnchor = useCallback(() => {
    if (dragSessions.current.size > 0) return;
    const callback = anchorCallback.current;
    if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
    anchorFrame.current = requestAnimationFrame(() => {
      anchorFrame.current = null;
      if (dragSessions.current.size > 0) return;
      setConfigurationAnchorPending(false);
      const nodeID = selectedID.current;
      const type = selectedType.current;
      if (!nodeID || !type || !canvas.current) {
        setSelectedAnchor(null);
        callback?.(null);
        return;
      }
      const element = canvas.current.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${nodeID}"]`,
      );
      if (!element) {
        setSelectedAnchor(null);
        callback?.(null);
        return;
      }
      const rect = element.getBoundingClientRect();
      const drawer = canvas.current.querySelector<HTMLElement>(
        `[data-testid="audio-version-drawer-${nodeID}"]`,
      );
      const drawerBottom = drawer?.getBoundingClientRect().bottom;
      if (drawerBottom !== undefined) {
        audioDrawerBottoms.current.set(nodeID, drawerBottom);
      }
      const next = {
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
        ...(drawerBottom !== undefined ? { drawerBottom } : {}),
      };
      setSelectedAnchor(next);
      callback?.(next);
    });
  }, []);

  const resizeAudioDrawer = useCallback(
    (nodeID: string, bottom: number | null) => {
      if (bottom === null) audioDrawerBottoms.current.delete(nodeID);
      else audioDrawerBottoms.current.set(nodeID, bottom);
      scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const setExpandedVersion = useCallback((nodeID: string | null) => {
    setExpandedVersionNodeID(nodeID);
  }, []);

  const closeCanvasLayer = useCallback(() => {
    setExpandedVersionNodeID(null);
    setConfigurationNode(null);
  }, []);

  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlush.current = flush;
  }, []);

  useEffect(() => {
    const selected = nodes.filter((node) => node.selected);
    selectedID.current = selected.length === 1 ? selected[0]!.id : null;
    selectedType.current = selected.length === 1 ? (selected[0]!.type as NodeKind) : null;
    setSelectedNodeID(selectedID.current);
    scheduleAnchor();
  }, [nodes, scheduleAnchor]);

  useEffect(() => {
    scheduleAnchor();
  }, [scheduleAnchor, viewport]);

  useEffect(() => {
    const resize = () => scheduleAnchor();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [scheduleAnchor]);

  useEffect(() => {
    return () => {
      if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current);
      anchorCallback.current?.(null);
    };
  }, []);
  return {
    scheduleAnchor,
    setExpandedVersion,
    resizeAudioDrawer,
    closeCanvasLayer,
    registerPromptEditorFlush,
  };
}

interface UseCanvasVersionsOptions {
  undoHistory: CanvasUndoHistory;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  isTaskLocked: (nodeID: string) => boolean;
  syncCoordinator: CanvasSyncCoordinator;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  showNotice: (text: string) => void;
  setError: Dispatch<SetStateAction<string>>;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  cancelConfigurationClick: () => void;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  queue: CanvasSerialQueue;
  registerFlush: (fn: () => Promise<void>) => void;
  promptEditorFlush: RefObject<(() => void) | null>;
  textEditorRef: RefObject<TextEditorHandle | null>;
  saveCoordinator: CanvasSaveCoordinator;
}

function useCanvasVersions({
  undoHistory,
  draftControllerFor,
  isTaskLocked,
  syncCoordinator,
  setExpandedVersionNodeID,
  audioDrawerBottoms,
  showNotice,
  setError,
  registerTaskNodeFocus,
  cancelConfigurationClick,
  setConfigurationNode,
  queue,
  registerFlush,
  promptEditorFlush,
  textEditorRef,
  saveCoordinator,
}: UseCanvasVersionsOptions) {
  const versionCoordinator = useMemo(
    () =>
      new CanvasVersionCoordinator({
        undoHistory,
        getDraftController: draftControllerFor,
        isTaskLocked,
        getNode: (id) => Nodes.getNode(id),
        selectNodeVersion: (id, versionID) => Nodes.selectNodeVersion(id, versionID),
        setNodeContent: (id, assetID) => Nodes.setNodeContent(id, assetID),
        applyVersionConfigToDraft: (id, versionID, expectedRevision) =>
          Nodes.applyVersionConfigToDraft(id, versionID, expectedRevision),
        deleteGenerationVersion: (id, versionID) => Nodes.deleteGenerationVersion(id, versionID),
        reloadCanvas: (changedNodeID) => syncCoordinator.reload(changedNodeID),
        onCollapseVersionUI: (nodeID) => {
          setExpandedVersionNodeID((current) => (current === nodeID ? null : current));
          audioDrawerBottoms.current.delete(nodeID);
        },
        onNotice: showNotice,
        onError: setError,
        formatError: errorMessage,
      }),
    [draftControllerFor, isTaskLocked, showNotice, syncCoordinator, undoHistory],
  );

  const requestSwitchVersion = useCallback(
    (nodeID: string, version: NodeVersion, applyConfig: boolean) =>
      applyConfig
        ? versionCoordinator.switchVersionAndApplyConfig(nodeID, version)
        : versionCoordinator.switchVersion(nodeID, version),
    [versionCoordinator],
  );

  const applyVersionConfig = useCallback(
    (nodeID: string, versionID: string) => versionCoordinator.applyVersionConfig(nodeID, versionID),
    [versionCoordinator],
  );

  const deleteGenerationVersion = useCallback(
    (nodeID: string, versionID: string) =>
      versionCoordinator.deleteGenerationVersion(nodeID, versionID),
    [versionCoordinator],
  );

  useEffect(() => {
    registerTaskNodeFocus((nodeID) => {
      cancelConfigurationClick();
      setConfigurationNode((current) => (current === nodeID ? current : null));
    });
  }, [cancelConfigurationClick, registerTaskNodeFocus]);

  const run = <Value>(work: () => Promise<Value>, reportError = true): Promise<Value> =>
    queue.enqueue(work, reportError);

  useEffect(() => {
    const subscription = syncCoordinator.beginSubscription();
    subscription.enqueueInitialLoad();
    registerFlush(async () => {
      promptEditorFlush.current?.();
      textEditorRef.current?.flushPendingComposition();
      await saveCoordinator.flushPending();
    });
    const unsubscribe = events.resourceChanged.on(subscription.handleResourceChange);
    return () => {
      subscription.dispose();
      unsubscribe();
      saveCoordinator.clearTimers();
      cancelConfigurationClick();
    };
  }, [cancelConfigurationClick, saveCoordinator, syncCoordinator]);
  return { run, requestSwitchVersion, applyVersionConfig, deleteGenerationVersion };
}

interface UseCanvasNodeLayersInput {
  undoHistory: CanvasUndoHistory;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  isTaskLocked: (nodeID: string) => boolean;
  syncCoordinator: CanvasSyncCoordinator;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  showNotice: (text: string) => void;
  setError: Dispatch<SetStateAction<string>>;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  cancelConfigurationClick: () => void;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  queue: CanvasSerialQueue;
  registerFlush: (fn: () => Promise<void>) => void;
  promptEditorFlush: RefObject<(() => void) | null>;
  textEditorRef: RefObject<TextEditorHandle | null>;
  saveCoordinator: CanvasSaveCoordinator;
  dragSessions: RefObject<Map<string, DragSession>>;
  anchorCallback: RefObject<((anchor: SelectedNodeAnchor | null) => void) | undefined>;
  anchorFrame: RefObject<number | null>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  selectedID: RefObject<string | null>;
  selectedType: RefObject<"text" | "image" | "video" | "audio" | null>;
  canvas: RefObject<HTMLDivElement | null>;
  setSelectedAnchor: Dispatch<SetStateAction<SelectedNodeAnchor | null>>;
  nodes: CanvasFlowNode[];
  setSelectedNodeID: Dispatch<SetStateAction<string | null>>;
  viewport: Viewport;
  connectionDrag: RefObject<ConnectionDragState | null>;
  configurationNode: string | null;
  expandedVersionNodeID: string | null;
  textRevisions: Record<string, number>;
  viewer: ViewerMedia | null;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  selectedNodeID: string | null;
  playback: CanvasPlaybackState;
}

interface CanvasNodeLayersResult {
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  setExpandedVersion: (nodeID: string | null) => void;
  requestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
  ) => Promise<void>;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<string>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<void>;
  resizeAudioDrawer: (nodeID: string, bottom: number | null) => void;
  textDocuments: {
    body: (id: string) => string | undefined;
    change: (id: string, body: string) => void;
    flush: (id: string) => void;
    revision: (id: string) => number;
  };
  playbackSuspension: {
    suspended: boolean;
    selectedNodeID: string | null;
    arbitrator: CanvasPlaybackArbitrator;
    registerFocusListener: (listener: (suspended: boolean) => void) => () => void;
    registerPauseHandler: (pause: () => void) => () => void;
  };
  notifyNodeResize: (nodeID: string) => void;
  scheduleAnchor: () => void;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush: (flush: (() => void) | null) => void;
}

export function useCanvasNodeLayers(context: UseCanvasNodeLayersInput): CanvasNodeLayersResult {
  const { run, requestSwitchVersion, applyVersionConfig, deleteGenerationVersion } =
    useCanvasVersions(context);

  const {
    scheduleAnchor,
    setExpandedVersion,
    resizeAudioDrawer,
    closeCanvasLayer,
    registerPromptEditorFlush,
  } = useCanvasAnchor(context);

  const { textDocuments, playbackSuspension, notifyNodeResize } = useCanvasPlaybackContext({
    ...context,
    scheduleAnchor,
  });
  return {
    run,
    setExpandedVersion,
    requestSwitchVersion,
    applyVersionConfig,
    deleteGenerationVersion,
    resizeAudioDrawer,
    textDocuments,
    playbackSuspension,
    notifyNodeResize,
    scheduleAnchor,
    closeCanvasLayer,
    registerPromptEditorFlush,
  };
}
