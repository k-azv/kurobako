import type { TaskSummary } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useEffect,
  useMemo,
  useRef,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { type Edge } from "@xyflow/react";
import { onFileDrop, type FileDrop } from "mygo-runtime";
import { decideCanvasBubbleShortcut } from "./canvasShortcuts";
import { CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { CanvasUndoHistory } from "./canvasUndoHistory";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "./canvasVersionCoordinator";
import type { ViewerVersionOpen } from "@/features/media/MediaViewer";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type CanvasMenu } from "./CanvasContextMenu";
import { type SelectionMenuEdge } from "./canvasSelectionMenu";
import { type MenuAnchor } from "@/components/ui/menu";
import type { NodeKind } from "@/components/nodeKinds";
import { Assets, MediaFiles, Nodes, type Asset, type CanvasNode, type NodeVersion } from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import {
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  mediaFileFrom,
  mediaKindFromFile,
  mediaKindFromPath,
} from "@/features/media/mediaAssets";
import { claimDesktopFileDrop, claimDomFileDrop, firstMediaPath } from "@/features/media/fileDrop";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import { hasBlockingOverlay, isInsideConfigurationDock, isTextEntryTarget } from "@/lib/uiTargets";
import { taskLockedContentMessage } from "./canvasActionErrors";
import { mediaNodeOffset, visibleCanvasCenter } from "./canvasPlacement";
import { createCanvasKeyboardMenu } from "./canvasMenuInteractions";

interface UseCanvasVersionContextOptions {
  menu: CanvasMenu | null;
  records: RefObject<CanvasNode[]>;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  configurationNode: string | null;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  expandedVersionNodeID: string | null;
  setExpandedVersion: (nodeID: string | null) => void;
  requestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  previewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  retryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  retryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  openViewer: (nodeID: string, metadataOpen?: boolean, versionOpen?: ViewerVersionOpen) => void;
  resizeAudioDrawer: (nodeID: string, bottom: number | null) => void;
}

function useCanvasVersionContext({
  menu,
  records,
  draftControllers,
  configurationNode,
  draftControllerFor,
  taskView,
  pendingTaskActions,
  taskActionErrors,
  expandedVersionNodeID,
  setExpandedVersion,
  requestSwitchVersion,
  previewVersionConfig,
  applyVersionConfig,
  deleteGenerationVersion,
  retryVersionConfig,
  retryVersionCanvasReload,
  openViewer,
  resizeAudioDrawer,
}: UseCanvasVersionContextOptions) {
  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const failedDraftControllers = [...draftControllers.current.values()].filter(
    (controller) => controller.snapshot.hasFailure,
  );
  const configurationController = configurationNode ? draftControllerFor(configurationNode) : null;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
    : undefined;
  const configurationDisplayTask = configurationNode
    ? taskView.nodeDisplayTaskByNode.get(configurationNode)
    : undefined;
  const configurationFailureTask =
    configurationDisplayTask?.status === "failed" ? configurationDisplayTask : null;
  const configurationTaskFeedback = configurationTaskActionFeedback(
    configurationNode,
    taskView,
    pendingTaskActions,
    taskActionErrors,
  );
  const configurationTaskActionErrorTask = configurationTaskFeedback.error
    ? configurationTaskFeedback.task
    : undefined;
  const configurationPendingTaskAction = configurationTaskFeedback.pendingAction;
  const configurationTaskActionError = configurationTaskFeedback.error;
  const versionSelectorContext = useMemo(
    () => ({
      expandedNodeID: expandedVersionNodeID,
      setExpandedNodeID: setExpandedVersion,
      onRequestSwitchVersion: requestSwitchVersion,
      onPreviewVersionConfig: previewVersionConfig,
      onApplyVersionConfig: applyVersionConfig,
      onDeleteVersion: deleteGenerationVersion,
      onRetryVersionConfig: retryVersionConfig,
      onRetryVersionCanvasReload: retryVersionCanvasReload,
      onOpenVersionViewer: (
        nodeID: string,
        versionID: string,
        versions: NodeVersion[],
        selectedVersionID: string,
        returnFocus: HTMLElement | null,
      ) => openViewer(nodeID, false, { versionID, versions, selectedVersionID, returnFocus }),
      onAudioDrawerResize: resizeAudioDrawer,
    }),
    [
      applyVersionConfig,
      deleteGenerationVersion,
      expandedVersionNodeID,
      openViewer,
      previewVersionConfig,
      requestSwitchVersion,
      retryVersionCanvasReload,
      retryVersionConfig,
      resizeAudioDrawer,
      setExpandedVersion,
    ],
  );
  return {
    versionSelectorContext,
    nodeMenuRecord,
    configurationController,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction,
    configurationTaskActionError,
    configurationTaskActionErrorTask,
    failedDraftControllers,
  };
}

interface UseCanvasFileDropOptions {
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  importMediaAndBind: (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => Promise<Asset>;
  syncCoordinator: CanvasSyncCoordinator;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  importBrowserFile: (file: File, clipboard?: boolean) => Promise<Asset>;
  projectID: string;
  nodesRef: RefObject<CanvasFlowNode[]>;
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  canvas: RefObject<HTMLDivElement | null>;
  desktopDropRef: RefObject<(drop: FileDrop) => void>;
}

function useCanvasFileDrop(options: UseCanvasFileDropOptions) {
  const {
    isTaskLocked,
    setError,
    records,
    run,
    importMediaAndBind,
    syncCoordinator,
    createMedia,
    importBrowserFile,
    projectID,
    desktopDropRef,
    canvas,
  } = options;
  const resolveMediaDropTarget = (target: Element, kind: NodeKind) => {
    const nodeElement = target.closest<HTMLElement>(".react-flow__node");
    const targetID = nodeElement?.dataset.id;
    if (!targetID) return { nodeID: undefined, blocked: false };
    if (isTaskLocked(targetID)) {
      setError(taskLockedContentMessage);
      return { nodeID: undefined, blocked: true };
    }
    const targetRecord = records.current.find((value) => value.node.id === targetID);
    if (!targetRecord || targetRecord.node.type !== kind) {
      setError("请拖入兼容类型的节点");
      return { nodeID: undefined, blocked: true };
    }
    if (targetRecord.node.current_asset_id) {
      setError("请拖入兼容类型的空节点");
      return { nodeID: undefined, blocked: true };
    }
    return { nodeID: targetID, blocked: false };
  };

  const applyDroppedAssetToCanvasNode = (nodeID: string, importSource: () => Promise<Asset>) => {
    void run(async () => {
      await importMediaAndBind(importSource, async (assetID) => {
        await Nodes.fillEmptyNodeFromAsset(nodeID, assetID);
      });
      await syncCoordinator.reload(nodeID);
    });
  };

  const bindMediaDropTarget = (
    target: Element,
    kind: NodeKind,
    importSource: () => Promise<Asset>,
    createPoint: { x: number; y: number } | undefined,
  ) => {
    const { nodeID, blocked } = resolveMediaDropTarget(target, kind);
    if (blocked) return;
    if (nodeID) {
      applyDroppedAssetToCanvasNode(nodeID, importSource);
      return;
    }
    if (!createPoint) return;
    void run(() => createMedia(createPoint, importSource, mediaNodeOffset));
  };

  const drop = (event: ReactDragEvent<HTMLDivElement>) => {
    const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
    if (!dropped) {
      if (hasDraggedFiles(event.dataTransfer)) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (hasBlockingOverlay() || !claimDomFileDrop(event.nativeEvent, [dropped.name])) {
      return;
    }
    if (!(event.target instanceof Element)) return;
    const point = { x: event.clientX, y: event.clientY };
    if (dropped.kind === "file") {
      const kind = mediaKindFromFile(dropped.file);
      if (!kind) {
        setError("无法识别媒体类型");
        return;
      }
      bindMediaDropTarget(event.target, kind, () => importBrowserFile(dropped.file), point);
      return;
    }
    bindMediaDropTarget(
      event.target,
      dropped.mediaKind,
      () => Assets.importMediaFile(projectID, dropped.path),
      point,
    );
  };

  const { paste } = createCanvasPaste(options);

  desktopDropRef.current = (event) => {
    if (hasBlockingOverlay()) return;
    const target = document.elementFromPoint(event.x, event.y);
    if (
      !(target instanceof Element) ||
      !canvas.current?.contains(target) ||
      target.closest(".node-configuration")
    ) {
      return;
    }
    const path = firstMediaPath(event.paths);
    if (!path) return;
    const kind = mediaKindFromPath(path);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    if (!claimDesktopFileDrop(event)) return;
    bindMediaDropTarget(
      target,
      kind,
      () => Assets.importMediaFile(projectID, path),
      target.closest(".react-flow__pane") ? { x: event.x, y: event.y } : undefined,
    );
  };

  useEffect(() => {
    return onFileDrop((drop) => desktopDropRef.current(drop));
  }, []);
  return { paste, drop };
}

interface UseCanvasShortcutsOptions {
  nodesRef: RefObject<CanvasFlowNode[]>;
  edges: Edge[];
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  undoHistory: CanvasUndoHistory;
}

function useCanvasShortcuts({
  nodesRef,
  edges,
  deleteNodes,
  undoHistory,
}: UseCanvasShortcutsOptions) {
  const removeSelection = () => {
    const ids = nodesRef.current.filter((node) => node.selected).map((node) => node.id);
    const selectedEdges = edges.filter((edge) => edge.selected);
    deleteNodes(ids, selectedEdges);
  };

  const undo = () => {
    void undoHistory.undo();
  };

  const keyboardActions = useRef({ removeSelection, undo });
  keyboardActions.current = { removeSelection, undo };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const decision = decideCanvasBubbleShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        hasSelection: () =>
          nodesRef.current.some((node) => node.selected) || edges.some((edge) => edge.selected),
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
            case "undo":
              event.preventDefault();
              keyboardActions.current.undo();
              return;
            case "delete_selection":
              event.preventDefault();
              keyboardActions.current.removeSelection();
              return;
          }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [edges]);
}

interface UseCanvasInteractionsInput {
  nodesRef: RefObject<CanvasFlowNode[]>;
  edges: Edge[];
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  undoHistory: CanvasUndoHistory;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  importMediaAndBind: (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => Promise<Asset>;
  syncCoordinator: CanvasSyncCoordinator;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  importBrowserFile: (file: File, clipboard?: boolean) => Promise<Asset>;
  projectID: string;
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  canvas: RefObject<HTMLDivElement | null>;
  desktopDropRef: RefObject<(drop: FileDrop) => void>;
  nextZIndex: RefObject<number>;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  taskViewRef: RefObject<ProjectTaskView>;
  cancelConfigurationClick: () => void;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  menu: CanvasMenu | null;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  configurationNode: string | null;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  expandedVersionNodeID: string | null;
  setExpandedVersion: (nodeID: string | null) => void;
  requestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  previewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  retryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  retryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  openViewer: (nodeID: string, metadataOpen?: boolean, versionOpen?: ViewerVersionOpen) => void;
  resizeAudioDrawer: (nodeID: string, bottom: number | null) => void;
}

interface CanvasInteractionsResult {
  versionSelectorContext: {
    expandedNodeID: string | null;
    setExpandedNodeID: (nodeID: string | null) => void;
    onRequestSwitchVersion: (
      nodeID: string,
      version: NodeVersion,
      applyConfig: boolean,
      previewPlan?: DraftPreviewPlan,
    ) => Promise<VersionSwitchResult>;
    onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
    onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
    onDeleteVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
    onRetryVersionConfig: (
      nodeID: string,
      version: NodeVersion,
      previewPlan?: DraftPreviewPlan,
    ) => Promise<VersionApplyOutcome>;
    onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
    onOpenVersionViewer: (
      nodeID: string,
      versionID: string,
      versions: NodeVersion[],
      selectedVersionID: string,
      returnFocus: HTMLElement | null,
    ) => void;
    onAudioDrawerResize: (nodeID: string, bottom: number | null) => void;
  };
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  paste: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  nodeElement: (nodeID: string) => HTMLElement | null;
  edgeElement: (edgeID: string) => SVGGElement | null;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
  nodeMenuRecord: CanvasNode | undefined;
  configurationController: NodeDraftController | null;
  configurationActiveTask: TaskSummary | undefined;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  configurationTaskActionError: TaskActionFailure | undefined;
  configurationTaskActionErrorTask: TaskSummary | undefined;
  failedDraftControllers: NodeDraftController[];
}

export function useCanvasInteractions(
  context: UseCanvasInteractionsInput,
): CanvasInteractionsResult {
  const { nodesRef, nextZIndex, replaceNodes } = context;

  useCanvasShortcuts(context);

  const { paste, drop } = useCanvasFileDrop(context);

  const promoteDraggedNodes = (nodeID: string) => {
    const current = nodesRef.current;
    const selected = current.filter((node) => node.selected).map((node) => node.id);
    const candidates = selected.includes(nodeID) ? selected : [nodeID];
    const ordered = [...candidates.filter((id) => id !== nodeID), nodeID];
    let next = nextZIndex.current;
    const assignments = new Map<string, number>();
    for (const id of ordered) {
      assignments.set(id, next);
      next += 1;
    }
    nextZIndex.current = next;
    replaceNodes((values) =>
      values.map((node) =>
        assignments.has(node.id) ? { ...node, zIndex: assignments.get(node.id)! } : node,
      ),
    );
    return assignments;
  };

  const { openContextMenuFromKeyboard, nodeElement, edgeElement, selectionMenu } =
    createCanvasKeyboardMenu(context);

  const {
    versionSelectorContext,
    nodeMenuRecord,
    configurationController,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction,
    configurationTaskActionError,
    configurationTaskActionErrorTask,
    failedDraftControllers,
  } = useCanvasVersionContext(context);
  return {
    versionSelectorContext,
    openContextMenuFromKeyboard,
    paste,
    drop,
    nodeElement,
    edgeElement,
    selectionMenu,
    promoteDraggedNodes,
    nodeMenuRecord,
    configurationController,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction,
    configurationTaskActionError,
    configurationTaskActionErrorTask,
    failedDraftControllers,
  };
}

interface CreateCanvasPasteOptions {
  records: RefObject<CanvasNode[]>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  isTaskLocked: (nodeID: string) => boolean;
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  canvas: RefObject<HTMLDivElement | null>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  projectID: string;
  setError: Dispatch<SetStateAction<string>>;
  importBrowserFile: (file: File, clipboard?: boolean) => Promise<Asset>;
}

function createCanvasPaste({
  records,
  nodesRef,
  isTaskLocked,
  replaceMedia,
  createMedia,
  canvas,
  run,
  projectID,
  setError,
  importBrowserFile,
}: CreateCanvasPasteOptions) {
  const pasteMedia = async (kind: NodeKind, importSource: () => Promise<Asset>) => {
    const selectedMedia = records.current.find(
      (record) =>
        record.node.type === kind &&
        nodesRef.current.some((node) => node.id === record.node.id && node.selected),
    );
    if (selectedMedia) {
      if (isTaskLocked(selectedMedia.node.id)) {
        throw new Error(taskLockedContentMessage);
      }
      await replaceMedia(selectedMedia.node.id, importSource);
      return;
    }
    await createMedia(visibleCanvasCenter(canvas.current), importSource);
  };

  const paste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (isTextEntryTarget(event.target)) return;
    const file = mediaFileFrom(event.clipboardData);
    if (!file) {
      if (hasBlockingOverlay()) return;
      void run(async () => {
        const path = firstMediaPath(await MediaFiles.readClipboardMedia());
        if (!path) return;
        const kind = mediaKindFromPath(path);
        if (!kind) throw new Error("无法识别媒体类型");
        await pasteMedia(kind, () => Assets.importMediaFile(projectID, path));
      });
      return;
    }
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    event.preventDefault();
    if (hasBlockingOverlay() || !claimDomFileDrop(undefined, [file.name])) {
      return;
    }
    void run(() => pasteMedia(kind, () => importBrowserFile(file, true)));
  };
  return { paste };
}
