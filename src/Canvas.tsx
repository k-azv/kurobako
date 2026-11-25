import { AnimatePresence } from "motion/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Background,
  ReactFlow,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import { onFileDrop, type FileDrop } from "mygo-runtime";
import { MediaViewer, type ViewerMedia } from "./MediaViewer";
import { NodeConfiguration } from "./NodeConfiguration";
import {
  canvasNodeTypes,
  type CanvasFlowNode,
} from "./components/canvas/CanvasFlowNode";
import {
  CanvasContextMenu,
  type CanvasMenu,
} from "./components/canvas/CanvasContextMenu";
import { CanvasToolbar } from "./components/canvas/CanvasToolbar";
import { LibraryModal } from "./components/canvas/LibraryModal";
import {
  SavePromptDialog,
  SaveToLibraryDialog,
  type SaveToLibrarySource,
} from "./components/canvas/SaveLibraryDialogs";
import {
  isMissingNode,
  translateLibraryError,
} from "./errorMessages";
import {
  TextEditor,
  type TextEditorSourceRect,
} from "./components/canvas/TextEditor";
import {
  EditingTextContext,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
} from "./components/canvas/contexts";
import type { NodeKind } from "./components/canvas/nodeKinds";
import {
  Assets,
  MediaFiles,
  Nodes,
  Projects,
  events,
  type ApplyVersionConfigResult,
  type Asset,
  type AssetItem,
  type CanvasNode,
  type NodeVersion,
  type Position,
  type RestoreNodesResult,
  type SavedPrompt,
} from "./mygo";
import { NodeDraftController } from "./nodeDraftController";
import {
  assetPreview,
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaFileFrom,
  mediaKindFromFile,
  mediaKindFromPath,
  uploadBrowserMedia,
} from "./mediaAssets";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
} from "./fileDrop";
import {
  hasTaskLockedNode,
  type ProjectTaskView,
  type TaskAction,
} from "./taskState";
import {
  hasBlockingOverlay,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "./uiTargets";

type Undo = () => Promise<void>;
type FlowInstance = ReactFlowInstance<CanvasFlowNode, Edge>;
type DragSnapshot = {
  id: string;
  x: number;
  y: number;
  z_index: number;
};
type DragSession = {
  before: DragSnapshot[];
  promoted: Map<string, number>;
};
type PendingPositionSave = {
  position: Position;
  revision: number;
};

const mediaNodeOffset = { x: -112, y: -63 };
const defaultNodeSize = { width: 224, height: 126 };
const widePlacementOffsets = [
  { x: 0, y: 0 },
  { x: 260, y: 0 },
  { x: -260, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 260, y: 150 },
  { x: -260, y: -150 },
  { x: 260, y: -150 },
  { x: -260, y: 150 },
] as const;
const narrowPlacementOffsets = [
  { x: 0, y: 0 },
  { x: 0, y: 150 },
  { x: 0, y: -150 },
  { x: 0, y: 300 },
  { x: 0, y: -300 },
  { x: 0, y: 450 },
  { x: 0, y: -450 },
] as const;
const taskLockedDeleteMessage =
  "节点存在未结束的生成任务，暂时无法删除";
const taskLockedContentMessage =
  "节点存在未结束的生成任务，暂时无法修改内容";

export interface SelectedNodeAnchor {
  nodeID: string;
  type: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
  drawerBottom?: number;
}

export function Canvas({
  projectID,
  viewport,
  taskView,
  pendingTaskActions,
  onTaskAction,
  onMove,
  registerFlush,
  registerTaskNodeFocus,
  onSelectionAnchorChange,
  children,
}: {
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: React.ReactNode;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const flow = useRef<FlowInstance | null>(null);
  const [nodes, setNodes] = useState<CanvasFlowNode[]>([]);
  const nodesRef = useRef<CanvasFlowNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [menu, setMenu] = useState<CanvasMenu | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [configurationNode, setConfigurationNode] = useState<string | null>(null);
  const [expandedVersionNodeID, setExpandedVersionNodeID] = useState<
    string | null
  >(null);
  const [viewer, setViewer] = useState<ViewerMedia | null>(null);
  const [selectedAnchor, setSelectedAnchor] =
    useState<SelectedNodeAnchor | null>(null);
  const [configurationAnchorPending, setConfigurationAnchorPending] =
    useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [saveLibrarySource, setSaveLibrarySource] =
    useState<SaveToLibrarySource | null>(null);
  const [savePromptSource, setSavePromptSource] = useState<{
    nodeID: string;
    assetID: string;
    nodeKind: string;
  } | null>(null);
  const [selectedNodeID, setSelectedNodeID] = useState<string | null>(null);
  const [playingNodeID, setPlayingNodeID] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null>(null);
  const [textRevisions, setTextRevisions] = useState<Record<string, number>>({});
  const [draftVersion, setDraftVersion] = useState(0);

  const records = useRef<CanvasNode[]>([]);
  const history = useRef<Undo[]>([]);
  const queue = useRef(Promise.resolve());
  const draftControllers = useRef(new Map<string, NodeDraftController>());
  const dirtyText = useRef(new Map<string, string>());
  const textBodies = useRef(new Map<string, string>());
  const textSaveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const loadGeneration = useRef(0);
  const configurationClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragSessions = useRef(new Map<string, DragSession>());
  const pendingPositionSaves = useRef(
    new Map<string, PendingPositionSave>(),
  );
  const positionSaveRevision = useRef(0);
  const nextZIndex = useRef(1);
  const selectedID = useRef<string | null>(null);
  const selectedType = useRef<NodeKind | null>(null);
  const requestedPlayback = useRef<string | null>(null);
  const anchorFrame = useRef<number | null>(null);
  const editorRequest = useRef(0);
  const editorSession = useRef(0);
  const editingID = useRef<string | null>(null);
  const anchorCallback = useRef(onSelectionAnchorChange);
  const noticeTimer = useRef<number | undefined>(undefined);
  const audioDrawerBottoms = useRef(new Map<string, number>());
  const loadRef = useRef<((changedNodeID?: string) => Promise<void>) | null>(
    null,
  );
  const desktopDropRef = useRef<(drop: FileDrop) => void>(() => {});
  const taskViewRef = useRef(taskView);
  taskViewRef.current = taskView;
  editingID.current = editing?.id ?? null;
  anchorCallback.current = onSelectionAnchorChange;

  const showNotice = useCallback((text: string) => {
    setError("");
    setNotice(text);
    if (noticeTimer.current !== undefined) {
      window.clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = window.setTimeout(() => {
      setNotice("");
      noticeTimer.current = undefined;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== undefined) {
        window.clearTimeout(noticeTimer.current);
      }
    };
  }, []);

  const selectedLibraryNode = useMemo(() => {
    if (!selectedNodeID) return undefined;
    const match = nodes.find((candidate) => candidate.id === selectedNodeID);
    if (!match) return undefined;
    return {
      nodeID: match.id,
      type: match.type ?? "image",
      taskLocked: Boolean(match.data.taskLocked),
    };
  }, [nodes, selectedNodeID]);

  const libraryCanvasNodes = useMemo(
    () =>
      nodes.map((candidate) => ({
        id: candidate.id,
        type: candidate.type ?? "image",
        hasContent: Boolean(
          candidate.data.currentAssetID || candidate.data.media,
        ),
        taskLocked: Boolean(candidate.data.taskLocked),
      })),
    [nodes],
  );

  const replaceNodes = useCallback((update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => {
    setNodes((current) => {
      const next = update(current);
      nodesRef.current = next;
      return next;
    });
  }, []);

  const isTaskLocked = useCallback(
    (nodeID: string) => taskViewRef.current.lockedNodeIDs.has(nodeID),
    [],
  );

  const rejectTaskLockedContentChange = useCallback(
    (nodeID: string) => {
      if (!isTaskLocked(nodeID)) {
        return false;
      }
      setError(taskLockedContentMessage);
      return true;
    },
    [isTaskLocked],
  );

  useEffect(() => {
    replaceNodes((current) => {
      const { lockedNodeIDs, nodeDisplayTaskByNode } = taskView;
      let changed = false;
      const next = current.map((node) => {
        const taskLocked = lockedNodeIDs.has(node.id);
        const displayTask = nodeDisplayTaskByNode.get(node.id) ?? null;
        if (
          Boolean(node.data.taskLocked) === taskLocked &&
          (node.data.displayTask ?? null) === displayTask
        ) {
          return node;
        }
        changed = true;
        return {
          ...node,
          data: { ...node.data, taskLocked, displayTask },
        };
      });
      return changed ? next : current;
    });
  }, [replaceNodes, taskView]);

  const draftControllerFor = useCallback((nodeID: string) => {
    const existing = draftControllers.current.get(nodeID);
    if (existing) return existing;
    const controller = new NodeDraftController(nodeID, {
      load: (id) => Nodes.getNodeDraft(id),
      save: (id, draft) => Nodes.saveNodeDraft(id, draft),
      refreshView: (id, draft) => {
        const sourceTypes: Record<string, string> = {};
        for (const reference of draft.references) {
          if (reference.kind !== "node_reference") continue;
          const source = records.current.find(
            (record) =>
              record.node.id === reference.source_node_id,
          );
          if (source) {
            sourceTypes[reference.source_node_id] = source.node.type;
          }
        }
        return Nodes.planNodeDraftEdit(id, {
          operation: "refresh_view",
          draft,
          source_types: sourceTypes,
        });
      },
      deleteAsset: (assetID) => Assets.deleteAsset(assetID),
      onChange: () => setDraftVersion((value) => value + 1),
      isLive: () =>
        records.current.some((record) => record.node.id === nodeID),
    });
    draftControllers.current.set(nodeID, controller);
    return controller;
  }, []);

  const applyVersionDraft = useCallback(
    (
      nodeID: string,
      versionID: string,
      options: { coupledToken?: string } = {},
    ) =>
      draftControllerFor(nodeID).applyVersionConfig(
        async (expectedRevision) => {
          const result = await Nodes.applyVersionConfigToDraft(
            nodeID,
            versionID,
            expectedRevision,
          );
          return {
            draft: result.draft,
            notice: versionApplyNotice(result),
          };
        },
        options,
      ),
    [draftControllerFor],
  );

  const applyVersionConfig = useCallback(
    async (nodeID: string, versionID: string) => {
      if (isTaskLocked(nodeID)) {
        throw new Error(taskLockedContentMessage);
      }
      try {
        const applied = await applyVersionDraft(nodeID, versionID);
        await loadRef.current?.(nodeID);
        const notice = applied.notice
          ? `已应用到草稿；${applied.notice}`
          : "已应用到草稿";
        showNotice(notice);
        return notice;
      } catch (cause) {
        throw new Error(errorMessage(cause));
      }
    },
    [applyVersionDraft, isTaskLocked, showNotice],
  );

  const requestSwitchVersion = useCallback(
    async (
      nodeID: string,
      version: NodeVersion,
      applyConfig: boolean,
    ) => {
      if (isTaskLocked(nodeID)) {
        throw new Error(taskLockedContentMessage);
      }
      const before = await Nodes.getNode(nodeID);
      if (before.selected_version_id === version.id) return;
      const controller = draftControllerFor(nodeID);
      const coupledToken = `${nodeID}:switch:${version.id}:${Date.now()}`;
      try {
        await Nodes.selectNodeVersion(nodeID, version.id);
      } catch (cause) {
        throw new Error(errorMessage(cause));
      }
      let coupled = false;
      let applyError = "";
      if (applyConfig) {
        try {
          const applied = await applyVersionDraft(nodeID, version.id, {
            coupledToken,
          });
          coupled = applied.coupledTracked;
          if (applied.notice) showNotice(applied.notice);
        } catch (cause) {
          applyError = errorMessage(cause);
        }
      }
      history.current.push(async () => {
        const current = await Nodes.getNode(nodeID);
        if (current.selected_version_id !== version.id) return;
        if (before.selected_version_id) {
          try {
            await Nodes.selectNodeVersion(
              nodeID,
              before.selected_version_id,
            );
          } catch (cause) {
            if (!before.current_asset_id) throw cause;
            await Nodes.setNodeContent(nodeID, before.current_asset_id);
          }
        } else if (before.current_asset_id) {
          await Nodes.setNodeContent(nodeID, before.current_asset_id);
        }
        if (coupled) {
          const result = await controller.tryUndoCoupledApply(coupledToken);
          if (result.skippedDueToIndependentEdit) {
            showNotice("已恢复选用版本，保留后续草稿修改");
          }
          if (result.error) setError(result.error);
        }
        await loadRef.current?.(nodeID);
      });
      await loadRef.current?.(nodeID);
      if (applyError) setError(applyError);
    },
    [applyVersionDraft, draftControllerFor, isTaskLocked, showNotice],
  );

  const deleteGenerationVersion = useCallback(
    async (nodeID: string, versionID: string) => {
      if (isTaskLocked(nodeID)) {
        setError(taskLockedContentMessage);
        return;
      }
      try {
        const remaining = await Nodes.deleteGenerationVersion(
          nodeID,
          versionID,
        );
        if (remaining.length < 2) {
          setExpandedVersionNodeID((current) =>
            current === nodeID ? null : current,
          );
          audioDrawerBottoms.current.delete(nodeID);
        }
        await loadRef.current?.(nodeID);
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    [isTaskLocked],
  );

  const bumpTextRevision = useCallback((nodeID: string) => {
    setTextRevisions((current) => ({
      ...current,
      [nodeID]: (current[nodeID] ?? 0) + 1,
    }));
  }, []);

  const clearTextTimer = (id: string) => {
    const timer = textSaveTimers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      textSaveTimers.current.delete(id);
    }
  };

  const discardTextState = (id: string) => {
    clearTextTimer(id);
    dirtyText.current.delete(id);
    textBodies.current.delete(id);
    bumpTextRevision(id);
  };

  const cancelConfigurationClick = useCallback(() => {
    clearTimeout(configurationClick.current);
    configurationClick.current = undefined;
  }, []);

  useEffect(() => {
    registerTaskNodeFocus((nodeID) => {
      cancelConfigurationClick();
      setConfigurationNode((current) =>
        current === nodeID ? current : null,
      );
    });
  }, [cancelConfigurationClick, registerTaskNodeFocus]);

  const load = async (changedNodeID?: string) => {
    const generation = ++loadGeneration.current;
    const canvasValue = await Projects.getCanvas(projectID);
    if (generation !== loadGeneration.current) return;
    const liveNodeIDs = new Set(canvasValue.nodes.map((value) => value.node.id));
    for (const record of records.current) {
      if (!liveNodeIDs.has(record.node.id)) {
        discardTextState(record.node.id);
        draftControllers.current.get(record.node.id)?.dispose();
        draftControllers.current.delete(record.node.id);
      }
    }
    records.current = canvasValue.nodes;
    nextZIndex.current = Math.max(
      nextZIndex.current,
      ...canvasValue.nodes.map((value) => value.z_index + 1),
    );
    setEdges((current) =>
      canvasValue.nodes.flatMap((value) =>
        (value.node.node_references ?? []).map((reference) => ({
          id: `${reference.source_node_id}->${value.node.id}`,
          source: reference.source_node_id,
          target: value.node.id,
          selected:
            current.find(
              (edge) =>
                edge.source === reference.source_node_id &&
                edge.target === value.node.id,
            )?.selected ?? false,
        })),
      ),
    );
    const activeDragNodes = new Map<string, CanvasFlowNode>();
    for (const session of dragSessions.current.values()) {
      for (const nodeID of session.promoted.keys()) {
        const currentNode = nodesRef.current.find(
          (candidate) => candidate.id === nodeID,
        );
        if (currentNode) activeDragNodes.set(nodeID, currentNode);
      }
    }
    const currentTaskView = taskViewRef.current;
    replaceNodes((currentNodes) =>
      canvasValue.nodes.map((value) => {
        const existing = currentNodes.find((candidate) => candidate.id === value.node.id);
        const activeDrag = activeDragNodes.get(value.node.id);
        return {
          ...existing,
          id: value.node.id,
          type: value.node.type as NodeKind,
          position: activeDrag ? activeDrag.position : { x: value.x, y: value.y },
          zIndex: activeDrag ? activeDrag.zIndex : value.z_index,
          data: {
            currentAssetID: value.node.current_asset_id,
            media: value.node.media ?? null,
            versionCount: value.node.version_count,
            selectedVersionID: value.node.selected_version_id,
            revision:
              ((existing?.data.revision as number | undefined) ?? 0) +
              (changedNodeID === value.node.id ? 1 : 0),
            taskLocked: currentTaskView.lockedNodeIDs.has(value.node.id),
            displayTask:
              currentTaskView.nodeDisplayTaskByNode.get(value.node.id) ??
              null,
          },
          selected: existing?.selected ?? false,
        };
      }),
    );
    setConfigurationNode((current) =>
      current && liveNodeIDs.has(current) ? current : null,
    );
    setExpandedVersionNodeID((current) =>
      current && liveNodeIDs.has(current) ? current : null,
    );
    setEditing((current) =>
      current && liveNodeIDs.has(current.id) ? current : null,
    );
    setViewer((current) => {
      if (!current?.nodeID) return current;
      return liveNodeIDs.has(current.nodeID) ? current : null;
    });
  };
  loadRef.current = load;

  const run = (work: () => Promise<void>, reportError = true) => {
    const next = queue.current.then(work);
    queue.current = next.catch(() => {});
    if (reportError) {
      void next.catch((cause) => setError(errorMessage(cause)));
    }
    return next;
  };

  const saveText = async (id: string, body: string) => {
    const nodeRecord = await Nodes.updateTextNodeBody(id, body);
    records.current = records.current.map((value) =>
      value.node.id === id ? { ...value, node: nodeRecord } : value,
    );
    if (dirtyText.current.get(id) === body) {
      dirtyText.current.delete(id);
    }
  };

  const flushTextAndWait = useCallback(async (id: string) => {
    clearTextTimer(id);
    const body = dirtyText.current.get(id);
    if (body === undefined) return;
    await run(() => saveText(id, body), false);
  }, []);

  const flushText = useCallback((id: string) => {
    void flushTextAndWait(id).catch((cause) => {
      setError(errorMessage(cause));
    });
  }, [flushTextAndWait]);

  const stageText = useCallback((id: string, body: string) => {
    if (isTaskLocked(id)) {
      return;
    }
    dirtyText.current.set(id, body);
    textBodies.current.set(id, body);
    bumpTextRevision(id);
    clearTextTimer(id);
    textSaveTimers.current.set(
      id,
      setTimeout(() => {
        textSaveTimers.current.delete(id);
        const latest = dirtyText.current.get(id);
        if (latest !== undefined) {
          void run(() => saveText(id, latest));
        }
      }, 260),
    );
  }, [bumpTextRevision, isTaskLocked]);

  const flushPending = async () => {
    for (const timer of textSaveTimers.current.values()) clearTimeout(timer);
    textSaveTimers.current.clear();
    while (true) {
      await queue.current;
      const pending = [...dirtyText.current.entries()];
      if (!pending.length) break;
      let failed = false;
      let failure: unknown;
      const retry = queue.current.then(async () => {
        for (const [id, body] of pending) {
          try {
            await saveText(id, body);
          } catch (cause) {
            failed = true;
            failure ??= cause;
          }
        }
      });
      queue.current = retry.catch(() => {});
      await retry;
      if (failed) {
        const cause = failure ?? new Error("文本内容仍有未保存的变更");
        setError(errorMessage(cause));
        throw cause;
      }
    }
    await queue.current;
    if (pendingPositionSaves.current.size > 0) {
      const pending = [...pendingPositionSaves.current.entries()].map(
        ([id, save]) => ({ id, ...save }),
      );
      try {
        await Projects.updateNodePositions(
          projectID,
          pending.map((save) => save.position),
        );
        for (const save of pending) {
          if (
            pendingPositionSaves.current.get(save.id)?.revision ===
            save.revision
          ) {
            pendingPositionSaves.current.delete(save.id);
          }
        }
      } catch (cause) {
        setError(errorMessage(cause));
        throw cause;
      }
    }
    const results = await Promise.allSettled(
      [...draftControllers.current.values()].map((controller) =>
        controller.flush(),
      ),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected",
    );
    if (failure) {
      setError(errorMessage(failure.reason));
      throw failure.reason;
    }
    const failedDraft = [...draftControllers.current.values()].find(
      (controller) => controller.snapshot.failedSave,
    );
    if (failedDraft?.snapshot.failedSave) {
      const cause = new Error(failedDraft.snapshot.failedSave.error);
      setError(cause.message);
      throw cause;
    }
  };

  useEffect(() => {
    let active = true;
    void run(async () => {
      if (active) await load();
    });
    registerFlush(flushPending);
    const unsubscribe = events.resourceChanged.on((change) => {
      if (!active) return;
      if (
        change.resource === "node" &&
        change.id &&
        !dirtyText.current.has(change.id)
      ) {
        textBodies.current.delete(change.id);
        bumpTextRevision(change.id);
      }
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id
      ) {
        const deletedID = change.id;
        cancelConfigurationClick();
        setConfigurationNode((current) =>
          current === deletedID ? null : current,
        );
        setExpandedVersionNodeID((current) =>
          current === deletedID ? null : current,
        );
        audioDrawerBottoms.current.delete(deletedID);
        if (editingID.current === deletedID) {
          editorRequest.current += 1;
        }
        setEditing((current) =>
          current?.id === deletedID ? null : current,
        );
        setViewer((current) =>
          current?.nodeID === deletedID ? null : current,
        );
        discardTextState(deletedID);
      }
      if (
        (change.resource === "project" &&
          change.id === projectID &&
          change.kind !== "viewport-updated") ||
        (change.resource === "node" &&
          records.current.some((record) => record.node.id === change.id)) ||
        (change.resource === "asset" &&
          records.current.some(
            (record) => record.node.current_asset_id === change.id,
          ))
      ) {
        void run(async () => {
          if (active) await load(change.resource === "node" ? change.id : undefined);
        });
      }
    });
    return () => {
      active = false;
      loadGeneration.current += 1;
      unsubscribe();
      for (const timer of textSaveTimers.current.values()) clearTimeout(timer);
      textSaveTimers.current.clear();
      cancelConfigurationClick();
    };
  }, [bumpTextRevision, cancelConfigurationClick, projectID]);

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

  useEffect(() => {
    const selected = nodes.filter((node) => node.selected);
    selectedID.current = selected.length === 1 ? selected[0]!.id : null;
    selectedType.current =
      selected.length === 1 ? (selected[0]!.type as NodeKind) : null;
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

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (hasOpenLayer(event.target)) return;
      if (hasOpenLayer()) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".node-configuration")
      ) {
        return;
      }
      if (menu) {
        event.preventDefault();
        event.stopPropagation();
        cancelConfigurationClick();
        setMenu(null);
        return;
      }
      cancelConfigurationClick();
      if (configurationNode || expandedVersionNodeID) {
        event.preventDefault();
        event.stopPropagation();
        setExpandedVersionNodeID(null);
        setConfigurationNode(null);
      }
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [
    cancelConfigurationClick,
    configurationNode,
    expandedVersionNodeID,
    menu,
  ]);

  const notifyNodeResize = useCallback(
    (nodeID: string) => {
      if (selectedID.current === nodeID) scheduleAnchor();
    },
    [scheduleAnchor],
  );

  const textDocuments = useMemo(
    () => ({
      body: (id: string) => textBodies.current.get(id),
      change: stageText,
      flush: flushText,
      revision: (id: string) => textRevisions[id] ?? 0,
    }),
    [flushText, stageText, textRevisions],
  );

  const startPlayback = useCallback((nodeID: string) => {
    requestedPlayback.current = nodeID;
    setPlayingNodeID(nodeID);
  }, []);

  const reportPlayback = useCallback((nodeID: string) => {
    // 播放事件可能晚于后续请求到达，已达到的旧节点不能重新取得播放权
    if (requestedPlayback.current === nodeID) setPlayingNodeID(nodeID);
  }, []);

  const finishPlayback = useCallback((nodeID: string) => {
    if (requestedPlayback.current === nodeID) {
      requestedPlayback.current = null;
    }
    setPlayingNodeID((current) => (current === nodeID ? null : current));
  }, []);

  const playbackSuspension = useMemo(
    () => ({
      suspended: Boolean(viewer || editing),
      selectedNodeID,
      playingNodeID,
      startPlayback,
      reportPlayback,
      finishPlayback,
    }),
    [
      editing,
      finishPlayback,
      playingNodeID,
      reportPlayback,
      selectedNodeID,
      startPlayback,
      viewer,
    ],
  );

  const add = (kind: NodeKind, screenPoint?: { x: number; y: number }) => {
    setMenu(null);
    void run(async () => {
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(
            flow.current!,
            canvas.current,
            records.current.length,
          );
      const value = await Projects.createCanvasNode(
        projectID,
        kind,
        position.x,
        position.y,
      );
      history.current.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [value.node.id]);
        await load();
      });
      await load();
    });
  };

  const importMediaAndBind = async (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => {
    let imported: Asset | undefined;
    try {
      imported = await importSource();
      await bind(imported.id);
      return imported;
    } catch (cause) {
      if (rollback) await rollback().catch(() => {});
      if (imported) await Assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
  };

  const replaceMedia = async (nodeID: string, importSource: () => Promise<Asset>) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    const before = await Nodes.getNode(nodeID);
    if (before.type === "text") {
      throw new Error("请选择对应类型的媒体");
    }
    await importMediaAndBind(importSource, async (assetID) => {
      await Nodes.setNodeContent(nodeID, assetID);
    });
    if (before.current_asset_id) {
      history.current.push(async () => {
        await Nodes.setNodeContent(nodeID, before.current_asset_id);
        await load();
      });
    }
    await load(nodeID);
  };

  const createMedia = async (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset = { x: 0, y: 0 },
  ) => {
    let imported: Asset | undefined;
    let createdID = "";
    try {
      imported = await importSource();
      if (!isNodeKind(imported.kind)) {
        throw new Error("无法识别媒体类型");
      }
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(
            flow.current!,
            canvas.current,
            records.current.length,
          );
      const canvasNode = await Projects.createCanvasNode(
        projectID,
        imported.kind,
        position.x + offset.x,
        position.y + offset.y,
      );
      createdID = canvasNode.node.id;
      await Nodes.setNodeContent(createdID, imported.id);
    } catch (cause) {
      if (createdID) {
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(() => {});
      }
      if (imported) await Assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
    history.current.push(async () => {
      await Projects.deleteCanvasNodes(projectID, [createdID]);
      await load();
    });
    await load(createdID);
  };

  const dropLibraryAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage);
      throw new Error(taskLockedContentMessage);
    }
    if (!isNodeKind(asset.kind)) {
      throw new Error("该素材不能放入画布");
    }
    if (nodeID) {
      const record = records.current.find(
        (candidate) => candidate.node.id === nodeID,
      );
      if (!record || record.node.type !== asset.kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      if (record.node.current_asset_id) {
        throw new Error("请拖入兼容类型的空节点");
      }
      await run(async () => {
        await Nodes.setNodeContent(nodeID, asset.id);
        await load(nodeID);
      });
      return;
    }

    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created = await Projects.createCanvasNode(
        projectID,
        asset.kind,
        position.x - 112,
        position.y - 63,
      );
      const createdID = created.node.id;
      try {
        await Nodes.setNodeContent(createdID, asset.id);
      } catch (cause) {
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(
          () => {},
        );
        throw cause;
      }
      history.current.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [createdID]);
        await load();
      });
      await load(createdID);
    });
  };

  const dropLibraryItem = async (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage);
      throw new Error(taskLockedContentMessage);
    }
    if (!isNodeKind(item.kind)) {
      throw new Error("该条目不能放入画布");
    }
    if (nodeID) {
      const record = records.current.find(
        (candidate) => candidate.node.id === nodeID,
      );
      if (!record || record.node.type !== item.kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      if (record.node.current_asset_id) {
        throw new Error("目标节点已有内容，请拖入空节点或空白画布");
      }
      await run(async () => {
        if (item.kind === "text") {
          await Nodes.fillEmptyTextNode(nodeID, item.text_body ?? "");
        } else {
          if (!item.blob_id) throw new Error("媒体条目缺少可用文件");
          await Nodes.fillEmptyNodeFromLibraryItem(nodeID, item.id);
        }
        await load(nodeID);
      });
      return;
    }

    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created =
        item.kind === "text"
          ? await Projects.createCanvasNodeWithText(
              projectID,
              item.text_body ?? "",
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            )
          : await Projects.createCanvasNodeFromLibraryItem(
              projectID,
              item.id,
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            );
      history.current.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [created.node.id]);
        await load();
      });
      await load(created.node.id);
    });
  };

  const addLibraryItemToCanvas = async (item: AssetItem) => {
    const center = visibleCanvasCenter(canvas.current);
    await dropLibraryItem(item, undefined, center);
  };

  const applyPromptToNode = async (
    nodeID: string,
    promptID: string,
  ) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    await draftControllerFor(nodeID).applyServerDraft(
      (expectedRevision) =>
        Nodes.applySavedPrompt(nodeID, expectedRevision, promptID),
    );
    await load(nodeID);
  };

  const dropSavedPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID) {
      if (isTaskLocked(nodeID)) {
        setError(taskLockedContentMessage);
        throw new Error(taskLockedContentMessage);
      }
      const record = records.current.find(
        (candidate) => candidate.node.id === nodeID,
      );
      if (!record || record.node.type !== prompt.node_kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      await run(() => applyPromptToNode(nodeID, prompt.id));
      return;
    }
    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created = await Projects.createCanvasNode(
        projectID,
        prompt.node_kind,
        position.x + mediaNodeOffset.x,
        position.y + mediaNodeOffset.y,
      );
      const createdID = created.node.id;
      try {
        await applyPromptToNode(createdID, prompt.id);
      } catch (cause) {
        draftControllers.current.get(createdID)?.dispose();
        draftControllers.current.delete(createdID);
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(
          () => {},
        );
        await load().catch(() => {});
        throw cause;
      }
      history.current.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [createdID]);
        await load();
      });
      await load(createdID);
    });
  };

  const applyLibraryPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => {
    if (nodeID) {
      await run(() => applyPromptToNode(nodeID, prompt.id));
      return;
    }
    const center = visibleCanvasCenter(canvas.current);
    await dropSavedPrompt(prompt, undefined, center);
  };

  const importBrowserFile = (file: File) =>
    uploadBrowserMedia(projectID, file);

  const chooseMedia = (nodeID: string) => {
    if (rejectTaskLockedContentChange(nodeID)) {
      return;
    }
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const path =
        record?.node.type === "image"
          ? await MediaFiles.chooseImage()
          : await MediaFiles.chooseMedia();
      if (!path) return;
      await replaceMedia(nodeID, () => Assets.importMediaFile(projectID, path));
    });
  };

  const importLocal = (screenPoint?: { x: number; y: number }) => {
    setMenu(null);
    void run(async () => {
      const path = await MediaFiles.chooseMedia();
      if (!path) return;
      await createMedia(screenPoint, () => Assets.importMediaFile(projectID, path));
    });
  };

  const exportAsset = async (assetID: string, suggestedName: string) => {
    const target = await MediaFiles.chooseExportPath(
      suggestedName || "media.bin",
    );
    if (!target) return;
    await Assets.exportAssetToFile(assetID, target);
  };

  const exportMedia = (nodeID: string) => {
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const preview = record?.node.media;
      if (!record || !preview || !record.node.current_asset_id) {
        throw new Error("媒体内容尚未就绪");
      }
      await exportAsset(record.node.current_asset_id, preview.name);
    });
  };

  const exportViewerMedia = (value: ViewerMedia) => {
    void run(async () => {
      const target = await MediaFiles.chooseExportPath(
        value.media.name || "media.bin",
      );
      if (!target) return;
      if (value.source === "library-item" && value.blobID) {
        await Assets.exportBlobToFile(value.blobID, target);
        return;
      }
      if (!value.assetID) throw new Error("媒体内容尚未就绪");
      await Assets.exportAssetToFile(value.assetID, target);
    });
  };

  const openViewer = (nodeID: string, metadataOpen = false) => {
    cancelConfigurationClick();
    const record = records.current.find((value) => value.node.id === nodeID)?.node;
    if (
      !record?.media ||
      (record.type !== "image" &&
        record.type !== "video" &&
        record.type !== "audio")
    ) {
      return;
    }
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      nodeID,
      source: "project-asset",
      assetID: record.current_asset_id,
      kind: record.type,
      media: record.media,
      metadataOpen,
      versionID: record.selected_version_id || undefined,
      taskLocked: isTaskLocked(nodeID),
    });
  };

  const openLibraryViewer = (asset: Asset) => {
    if (!isMediaKind(asset.kind)) return;
    cancelConfigurationClick();
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      source: "project-asset",
      assetID: asset.id,
      kind: asset.kind,
      media: assetPreview(asset),
    });
  };

  const openLibraryItemViewer = (item: AssetItem) => {
    if (
      !isMediaKind(item.kind) ||
      !item.blob_id ||
      !item.media
    ) {
      return;
    }
    cancelConfigurationClick();
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      source: "library-item",
      blobID: item.blob_id,
      kind: item.kind,
      media: item.media,
    });
  };

  const openSaveLibrary = (nodeID: string) => {
    void (async () => {
      try {
        const record = records.current.find(
          (candidate) => candidate.node.id === nodeID,
        )?.node;
        if (!record) throw new Error("节点已删除");
        if (record.type === "text") {
          await flushTextAndWait(nodeID);
          const latest = await Nodes.getNode(nodeID);
          setSaveLibrarySource({
            kind: "text",
            nodeID,
            name:
              latest.text_body.trim().slice(0, 24) || "剧本文本",
            body: latest.text_body,
          });
          return;
        }
        if (!record.current_asset_id || !record.media) {
          throw new Error("媒体内容尚未就绪");
        }
        setSaveLibrarySource({
          kind: "asset",
          assetID: record.current_asset_id,
          name: record.media.name || `${record.type} 素材`,
        });
      } catch (cause) {
        setError(errorMessage(cause));
      }
    })();
  };

  const openSaveAsset = (asset: Asset) => {
    setSaveLibrarySource({
      kind: "asset",
      assetID: asset.id,
      name: asset.name,
    });
  };

  const openSavePrompt = (nodeID: string) => {
    const record = records.current.find(
      (candidate) => candidate.node.id === nodeID,
    )?.node;
    if (!record?.current_asset_id || !record.media?.has_metadata) {
      setError("该节点没有可保存的生成信息");
      return;
    }
    setSavePromptSource({
      nodeID,
      assetID: record.current_asset_id,
      nodeKind: record.type,
    });
  };

  const openTextEditor = (nodeID: string) => {
    const request = ++editorRequest.current;
    const sourceElement =
      canvas.current?.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${nodeID}"] .text-node-card`,
      ) ??
      canvas.current?.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${nodeID}"]`,
      );
    const bounds = sourceElement?.getBoundingClientRect();
    const sourceRect = bounds
      ? {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        }
      : null;
    cancelConfigurationClick();
    setConfigurationNode(null);
    setViewer(null);
    void run(async () => {
      const nodeRecord = await Nodes.getNode(nodeID).catch((cause: unknown) => {
        if (request !== editorRequest.current || isMissingNode(cause)) {
          return null;
        }
        throw cause;
      });
      if (
        !nodeRecord ||
        request !== editorRequest.current ||
        nodeRecord.type !== "text"
      ) {
        return;
      }
      textBodies.current.set(nodeID, nodeRecord.text_body);
      bumpTextRevision(nodeID);
      setEditing({
        id: nodeID,
        body: nodeRecord.text_body,
        session: ++editorSession.current,
        sourceRect,
      });
    });
  };

  const closeTextEditor = () => {
    editorRequest.current += 1;
    const id = editing?.id;
    setEditing(null);
    if (id) flushText(id);
  };

  const deleteNodes = (ids: string[], selectedEdges: Edge[] = []) => {
    if (!ids.length && !selectedEdges.length) return;
    if (
      hasTaskLockedNode(ids, taskViewRef.current.lockedNodeIDs)
    ) {
      setError(taskLockedDeleteMessage);
      return;
    }
    cancelConfigurationClick();
    setConfigurationNode((current) =>
      current && ids.includes(current) ? null : current,
    );
    setExpandedVersionNodeID((current) =>
      current && ids.includes(current) ? null : current,
    );
    for (const id of ids) audioDrawerBottoms.current.delete(id);
    setEditing((current) =>
      current && ids.includes(current.id) ? null : current,
    );
    setViewer((current) => {
      if (!current?.nodeID) return current;
      return ids.includes(current.nodeID) ? null : current;
    });
    for (const id of ids) discardTextState(id);
    void run(async () => {
      const snapshot = await Projects.deleteCanvasSelection(
        projectID,
        ids,
        selectedEdges.map((edge) => ({
          source_node_id: edge.source,
          target_node_id: edge.target,
          role: "",
          slot_index: -1,
        })),
      );
      history.current.push(async () => {
        const result = await Projects.restoreCanvasNodes(projectID, snapshot);
        await load();
        const skipped = restoreSkipNotice(result);
        if (skipped) showNotice(skipped);
      });
      await load();
    });
  };

  const changeReference = (source: string, target: string, connect: boolean) =>
    run(async () => {
      const applyChange = connect ? Nodes.addNodeReference : Nodes.removeNodeReference;
      const revertChange = connect ? Nodes.removeNodeReference : Nodes.addNodeReference;
      await applyChange(source, target);
      history.current.push(async () => {
        await revertChange(source, target);
        await load();
      });
      await load();
    });

  const removeSelection = () => {
    const ids = nodesRef.current.filter((node) => node.selected).map((node) => node.id);
    const selectedEdges = edges.filter((edge) => edge.selected);
    deleteNodes(ids, selectedEdges);
  };

  const undo = () => {
    void run(async () => {
      const entry = history.current[history.current.length - 1];
      if (!entry) return;
      try {
        await entry();
      } catch (cause) {
        const message = errorMessage(cause);
        if (message.includes("素材已删除，无法撤销")) {
          if (history.current[history.current.length - 1] === entry) {
            history.current.pop();
          }
          showNotice("素材已删除，无法撤销");
          return;
        }
        throw cause;
      }
      if (history.current[history.current.length - 1] === entry) {
        history.current.pop();
      }
    });
  };

  const keyboardActions = useRef({ removeSelection, undo });
  keyboardActions.current = { removeSelection, undo };

  useEffect(() => {
    const isolateOverlayUndo = (event: KeyboardEvent) => {
      if (!shouldIsolateOverlayUndo(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", isolateOverlayUndo, true);
    return () =>
      window.removeEventListener("keydown", isolateOverlayUndo, true);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldIsolateOverlayUndo(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.defaultPrevented || hasBlockingOverlay()) return;
      const target = event.target;
      if (isTextEntryTarget(target)) return;
      const insideDock =
        target instanceof Element &&
        Boolean(target.closest(".node-configuration"));
      if (isUndoShortcut(event)) {
        if (insideDock) return;
        event.preventDefault();
        keyboardActions.current.undo();
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (insideDock) return;
      const hasSelection =
        nodesRef.current.some((node) => node.selected) ||
        edges.some((edge) => edge.selected);
      if (!hasSelection) return;
      event.preventDefault();
      keyboardActions.current.removeSelection();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [edges]);

  const resolveMediaDropTarget = (target: Element, kind: NodeKind) => {
    const nodeElement = target.closest<HTMLElement>(".react-flow__node");
    const targetID = nodeElement?.dataset.id;
    if (!targetID) return { nodeID: undefined, blocked: false };
    if (isTaskLocked(targetID)) {
      setError(taskLockedContentMessage);
      return { nodeID: undefined, blocked: true };
    }
    const targetRecord = records.current.find(
      (value) => value.node.id === targetID,
    );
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

  const applyDroppedAssetToCanvasNode = (
    nodeID: string,
    importSource: () => Promise<Asset>,
  ) => {
    void run(async () => {
      await importMediaAndBind(importSource, async (assetID) => {
        await Nodes.setNodeContent(nodeID, assetID);
      });
      await load(nodeID);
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
    void run(() =>
      createMedia(createPoint, importSource, mediaNodeOffset),
    );
  };

  const drop = (event: ReactDragEvent<HTMLDivElement>) => {
    const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
    if (!dropped) {
      if (hasDraggedFiles(event.dataTransfer)) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (
      hasBlockingOverlay() ||
      !claimDomFileDrop(event.nativeEvent, [dropped.name])
    ) {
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
      bindMediaDropTarget(
        event.target,
        kind,
        () => importBrowserFile(dropped.file),
        point,
      );
      return;
    }
    bindMediaDropTarget(
      event.target,
      dropped.mediaKind,
      () => Assets.importMediaFile(projectID, dropped.path),
      point,
    );
  };

  const pasteMedia = async (
    kind: NodeKind,
    importSource: () => Promise<Asset>,
  ) => {
    const selectedMedia = records.current.find(
      (record) =>
        record.node.type === kind &&
        nodesRef.current.some(
          (node) => node.id === record.node.id && node.selected,
        ),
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
        await pasteMedia(kind, () =>
          Assets.importMediaFile(projectID, path),
        );
      });
      return;
    }
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    event.preventDefault();
    if (
      hasBlockingOverlay() ||
      !claimDomFileDrop(undefined, [file.name])
    ) {
      return;
    }
    void run(() =>
      pasteMedia(kind, () => importBrowserFile(file)),
    );
  };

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
      target.closest(".react-flow__pane")
        ? { x: event.x, y: event.y }
        : undefined,
    );
  };

  useEffect(() => {
    return onFileDrop((drop) => desktopDropRef.current(drop));
  }, []);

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
        assignments.has(node.id)
          ? { ...node, zIndex: assignments.get(node.id)! }
          : node,
      ),
    );
    return assignments;
  };

  const menuCoordinates = (clientX: number, clientY: number) => {
    const bounds = canvas.current?.getBoundingClientRect();
    const width = bounds?.width ?? window.innerWidth;
    const height = bounds?.height ?? window.innerHeight;
    return {
      x: Math.max(12, Math.min(width - 206, clientX - (bounds?.left ?? 0))),
      y: Math.max(12, Math.min(height - 258, clientY - (bounds?.top ?? 0))),
    };
  };

  const openContextMenuFromKeyboard = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const requested =
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10");
    if (!requested) return false;
    event.preventDefault();
    event.stopPropagation();
    cancelConfigurationClick();
    const selectedNodes = nodesRef.current.filter((node) => node.selected);
    if (selectedNodes.length) {
      const node = selectedNodes[0]!;
      const bounds = canvas.current
        ?.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${node.id}"]`,
        )
        ?.getBoundingClientRect();
      const point = bounds
        ? { x: bounds.left + bounds.width / 2, y: bounds.top + 24 }
        : visibleCanvasCenter(canvas.current);
      setMenu({
        kind: "node",
        ...menuCoordinates(point.x, point.y),
        nodeID: node.id,
        selectedIDs: selectedNodes.map((value) => value.id),
        taskLocked: Boolean(node.data.taskLocked),
      });
      return true;
    }
    const selectedEdge = edges.find((edge) => edge.selected);
    if (selectedEdge) {
      const point = visibleCanvasCenter(canvas.current);
      setMenu({
        kind: "edge",
        ...menuCoordinates(point.x, point.y),
        source: selectedEdge.source,
        target: selectedEdge.target,
      });
      return true;
    }
    const point = visibleCanvasCenter(canvas.current);
    setMenu({
      kind: "pane",
      ...menuCoordinates(point.x, point.y),
      clientX: point.x,
      clientY: point.y,
    });
    return true;
  };

  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const failedDraftControllers = [
    ...draftControllers.current.values(),
  ].filter((controller) => controller.snapshot.failedSave);
  const configurationController = configurationNode
    ? draftControllerFor(configurationNode)
    : null;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
    : undefined;
  const configurationDisplayTask = configurationNode
    ? taskView.nodeDisplayTaskByNode.get(configurationNode)
    : undefined;
  const configurationFailureTask =
    configurationDisplayTask?.status === "failed"
      ? configurationDisplayTask
      : null;
  const configurationPendingTaskAction = configurationActiveTask
    ? pendingTaskActions[configurationActiveTask.id]
    : undefined;
  const versionSelectorContext = useMemo(
    () => ({
      expandedNodeID: expandedVersionNodeID,
      setExpandedNodeID: setExpandedVersion,
      onRequestSwitchVersion: requestSwitchVersion,
      onApplyVersionConfig: applyVersionConfig,
      onDeleteVersion: deleteGenerationVersion,
      onAudioDrawerResize: resizeAudioDrawer,
    }),
    [
      applyVersionConfig,
      deleteGenerationVersion,
      expandedVersionNodeID,
      requestSwitchVersion,
      resizeAudioDrawer,
      setExpandedVersion,
    ],
  );

  const retryFailedDrafts = async () => {
    const results = await Promise.allSettled(
      failedDraftControllers.map((controller) => controller.retry()),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected",
    );
    setError(failure ? errorMessage(failure.reason) : "");
  };

  const discardFailedDrafts = async () => {
    await Promise.allSettled(
      failedDraftControllers.map((controller) => controller.discard()),
    );
    setError("");
  };

  return (
    <VersionSelectorContext value={versionSelectorContext}>
      <TextDocumentContext value={textDocuments}>
      <EditingTextContext value={editing?.id ?? null}>
        <PlaybackSuspensionContext value={playbackSuspension}>
          <NodeResizeContext value={notifyNodeResize}>
                    <div
                      ref={canvas}
                      className="ticket-canvas"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (isTextEntryTarget(event.target)) return;
                        openContextMenuFromKeyboard(event);
                      }}
                      onPaste={paste}
                      onDragOver={(event) => {
                        if (hasDraggedFiles(event.dataTransfer)) {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "copy";
                        }
                      }}
                      onDrop={drop}
                    >
                      <ReactFlow<CanvasFlowNode, Edge>
                        nodes={nodes}
                        edges={edges}
                        nodeTypes={canvasNodeTypes}
                        defaultViewport={viewport}
                        onInit={(instance) => {
                          flow.current = instance;
                          scheduleAnchor();
                        }}
                        onNodesChange={(changes: NodeChange<CanvasFlowNode>[]) => {
                          replaceNodes((current) =>
                            applyNodeChanges(changes, current),
                          );
                        }}
                        onEdgesChange={(changes: EdgeChange[]) =>
                          setEdges((current) =>
                            applyEdgeChanges(changes, current),
                          )
                        }
                        onConnect={(connection: Connection) => {
                          if (connection.source && connection.target) {
                            void changeReference(
                              connection.source,
                              connection.target,
                              true,
                            );
                          }
                        }}
                        onNodeClick={(event, node) => {
                          cancelConfigurationClick();
                          if (isInteractiveNodeControl(event.target)) return;
                          if (expandedVersionNodeID) {
                            setExpandedVersionNodeID(null);
                          }
                          if (event.detail >= 2) {
                            if (node.type === "text") openTextEditor(node.id);
                            else openViewer(node.id);
                            return;
                          }
                          if (configurationNode === node.id) return;
                          setConfigurationNode(null);
                          configurationClick.current = setTimeout(
                            () => {
                              configurationClick.current = undefined;
                              setConfigurationNode(node.id);
                              scheduleAnchor();
                            },
                            240,
                          );
                        }}
                        onNodeDoubleClick={(event, node) => {
                          cancelConfigurationClick();
                          if (isInteractiveNodeControl(event.target)) return;
                          if (node.type === "text") {
                            openTextEditor(node.id);
                            return;
                          }
                          openViewer(node.id);
                        }}
                        onNodeContextMenu={(event, node) => {
                          event.preventDefault();
                          event.stopPropagation();
                          cancelConfigurationClick();
                          let selectedIDs = nodesRef.current
                            .filter((value) => value.selected)
                            .map((value) => value.id);
                          if (!selectedIDs.includes(node.id)) {
                            selectedIDs = [node.id];
                            replaceNodes((current) =>
                              current.map((value) => ({
                                ...value,
                                selected: value.id === node.id,
                              })),
                            );
                          }
                          const position = menuCoordinates(
                            event.clientX,
                            event.clientY,
                          );
                          setMenu({
                            kind: "node",
                            ...position,
                            nodeID: node.id,
                            selectedIDs,
                            taskLocked: Boolean(node.data.taskLocked),
                          });
                        }}
                        onEdgeContextMenu={(event, edge) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setMenu({
                            kind: "edge",
                            ...menuCoordinates(event.clientX, event.clientY),
                            source: edge.source,
                            target: edge.target,
                          });
                        }}
                        onPaneContextMenu={(event) => {
                          event.preventDefault();
                          setMenu({
                            kind: "pane",
                            ...menuCoordinates(event.clientX, event.clientY),
                            clientX: event.clientX,
                            clientY: event.clientY,
                          });
                        }}
                        onPaneClick={() => {
                          setMenu(null);
                          setConfigurationNode(null);
                          setExpandedVersionNodeID(null);
                        }}
                        onMove={(event, value) => {
                          onMove(event, value);
                          scheduleAnchor();
                        }}
                        onNodeDragStart={(_event, node) => {
                          cancelConfigurationClick();
                          if (anchorFrame.current !== null) {
                            cancelAnimationFrame(anchorFrame.current);
                            anchorFrame.current = null;
                          }
                          const snapshotNodes = nodesRef.current;
                          const promoted = promoteDraggedNodes(node.id);
                          dragSessions.current.set(node.id, {
                            before: snapshotNodes.map((value) => ({
                              id: value.id,
                              x: value.position.x,
                              y: value.position.y,
                              z_index: value.zIndex ?? 0,
                            })),
                            promoted,
                          });
                          setConfigurationAnchorPending(true);
                          setDragging(true);
                        }}
                        onNodeDragStop={(_event, node, moved) => {
                          const session = dragSessions.current.get(node.id);
                          dragSessions.current.delete(node.id);
                          if (dragSessions.current.size === 0) {
                            setDragging(false);
                            scheduleAnchor();
                          }
                          const ids = new Set(moved.map((value) => value.id));
                          const positions = moved.map((value) => ({
                            id: value.id,
                            x: value.position.x,
                            y: value.position.y,
                            z_index:
                              session?.promoted.get(value.id) ??
                              records.current.find(
                                (record) => record.node.id === value.id,
                              )?.z_index ??
                              value.zIndex ??
                              0,
                          }));
                          if (!positions.length) return;
                          const before = session?.before.filter((value) =>
                            ids.has(value.id),
                          ) ?? [];
                          const savedRevisions = new Map<string, number>();
                          for (const position of positions) {
                            const revision = ++positionSaveRevision.current;
                            pendingPositionSaves.current.set(position.id, {
                              position,
                              revision,
                            });
                            savedRevisions.set(position.id, revision);
                          }
                          void run(async () => {
                            await Projects.updateNodePositions(
                              projectID,
                              positions,
                            );
                            for (const position of positions) {
                              if (
                                pendingPositionSaves.current.get(position.id)
                                  ?.revision ===
                                savedRevisions.get(position.id)
                              ) {
                                pendingPositionSaves.current.delete(
                                  position.id,
                                );
                              }
                            }
                            history.current.push(async () => {
                              await Projects.updateNodePositions(
                                projectID,
                                before.map((value) => ({
                                  id: value.id,
                                  x: value.x,
                                  y: value.y,
                                  z_index: value.z_index,
                                })),
                              );
                              await load();
                            });
                            records.current = records.current.map((value) => {
                              const position = positions.find(
                                (candidate) => candidate.id === value.node.id,
                              );
                              return position
                                ? {
                                    ...value,
                                    x: position.x,
                                    y: position.y,
                                    z_index: position.z_index,
                                  }
                                : value;
                            });
                          });
                        }}
                        selectionOnDrag
                        panOnDrag={[0, 1]}
                        multiSelectionKeyCode={["Shift", "Control", "Meta"]}
                        deleteKeyCode={null}
                        minZoom={0.15}
                        maxZoom={2.5}
                        panOnScroll
                        zoomOnScroll
                        zoomOnDoubleClick={false}
                        proOptions={{ hideAttribution: true }}
                        className="flow-canvas"
                        data-testid="flow-canvas"
                      >
                        <Background
                          gap={24}
                          color="rgba(255, 255, 255, 0.06)"
                          bgColor="#08090C"
                        />
                        {children}
                      </ReactFlow>

                      <CanvasToolbar
                        onAdd={(kind) => add(kind)}
                        onImport={() => importLocal()}
                        onOpenLibrary={() => {
                          setMenu(null);
                          setLibraryOpen(true);
                        }}
                      />

                      {menu ? (
                        <CanvasContextMenu
                          menu={menu}
                          record={nodeMenuRecord}
                          onClose={() => setMenu(null)}
                          onAdd={(kind) =>
                            add(
                              kind,
                              menu.kind === "pane"
                                ? { x: menu.clientX, y: menu.clientY }
                                : undefined,
                            )
                          }
                          onImportLocal={() =>
                            importLocal(
                              menu.kind === "pane"
                                ? { x: menu.clientX, y: menu.clientY }
                                : undefined,
                            )
                          }
                          onFitView={() => {
                            void flow.current?.fitView({
                              padding: 0.2,
                              duration: 220,
                            });
                          }}
                          onPreview={openViewer}
                          onMetadata={(nodeID) => openViewer(nodeID, true)}
                          onSaveLibrary={openSaveLibrary}
                          onSavePrompt={openSavePrompt}
                          onReplace={chooseMedia}
                          onExport={exportMedia}
                          onEditText={openTextEditor}
                          onDeleteNodes={(ids) => deleteNodes(ids)}
                          onDisconnect={(source, target) => {
                            void changeReference(source, target, false);
                          }}
                        />
                      ) : null}

                      {viewer ? (
                        <MediaViewer
                          value={viewer}
                          close={() => setViewer(null)}
                          exportMedia={() => exportViewerMedia(viewer)}
                          onApplyConfigToDraft={
                            viewer.nodeID && viewer.versionID
                              ? (versionID) =>
                                  applyVersionConfig(
                                    viewer.nodeID!,
                                    versionID,
                                  )
                              : undefined
                          }
                        />
                      ) : null}
                      {configurationNode &&
                      selectedAnchor?.nodeID === configurationNode &&
                      configurationController ? (
                        <NodeConfiguration
                          key={configurationNode}
                          nodeID={configurationNode}
                          projectID={projectID}
                          anchor={selectedAnchor}
                          controller={configurationController}
                          suspended={dragging || configurationAnchorPending}
                          activeTask={configurationActiveTask}
                          failureTask={configurationFailureTask}
                          pendingTaskAction={configurationPendingTaskAction}
                          onTaskAction={onTaskAction}
                          enqueue={(work) => run(work, false)}
                          close={() => setConfigurationNode(null)}
                          closeCanvasLayer={closeCanvasLayer}
                        />
                      ) : null}
                      <LibraryModal
                        open={libraryOpen}
                        projectID={projectID}
                        selectedNode={selectedLibraryNode}
                        canvasNodes={libraryCanvasNodes}
                        onOpenChange={setLibraryOpen}
                        onDropAsset={dropLibraryAsset}
                        onDropLibraryItem={dropLibraryItem}
                        onDropPrompt={dropSavedPrompt}
                        onAddLibraryItem={addLibraryItemToCanvas}
                        onApplyPrompt={applyLibraryPrompt}
                        onPreview={openLibraryViewer}
                        onPreviewLibraryItem={openLibraryItemViewer}
                        onSaveAsset={openSaveAsset}
                      />
                      <SaveToLibraryDialog
                        open={Boolean(saveLibrarySource)}
                        projectID={projectID}
                        source={saveLibrarySource}
                        onOpenChange={(next) => {
                          if (!next) setSaveLibrarySource(null);
                        }}
                        onSaved={(item, destination) =>
                          showNotice(
                            destination
                              ? `已保存「${item.name}」到${destination}`
                              : `已保存「${item.name}」到资源库`,
                          )
                        }
                      />
                      <SavePromptDialog
                        open={Boolean(savePromptSource)}
                        projectID={projectID}
                        sourceNodeID={savePromptSource?.nodeID ?? ""}
                        sourceAssetID={savePromptSource?.assetID ?? ""}
                        nodeKind={savePromptSource?.nodeKind ?? ""}
                        onOpenChange={(next) => {
                          if (!next) setSavePromptSource(null);
                        }}
                        onSaved={(prompt, destination) =>
                          showNotice(
                            destination
                              ? `已保存提示词「${prompt.name}」到${destination}`
                              : `已保存提示词「${prompt.name}」到资源库`,
                          )
                        }
                      />
                      <AnimatePresence>
                        {editing ? (
                          <TextEditor
                            key={`${editing.id}-${editing.session}`}
                            nodeID={editing.id}
                            initialBody={editing.body}
                            sourceRect={editing.sourceRect}
                            readOnly={Boolean(
                              nodesRef.current.find(
                                (node) => node.id === editing.id,
                              )?.data.taskLocked,
                            )}
                            onChange={(body) => stageText(editing.id, body)}
                            onFlush={() => flushText(editing.id)}
                            onClose={closeTextEditor}
                          />
                        ) : null}
                      </AnimatePresence>
                      {notice && !error && !failedDraftControllers.length ? (
                        <div
                          className="canvas-notice"
                          role="status"
                          data-testid="canvas-notice"
                        >
                          {notice}
                        </div>
                      ) : null}
                      {error || failedDraftControllers.length ? (
                        <div
                          className="canvas-error"
                          role="alert"
                          data-save-version={draftVersion}
                          data-failed-assets={failedDraftControllers
                            .flatMap(
                              (controller) =>
                                controller.snapshot.failedSave?.draft
                                  .references ?? [],
                            )
                            .filter(
                              (slot) => slot.kind === "independent_asset",
                            )
                            .map((slot) => slot.asset_id)
                            .join(",")}
                        >
                          {error ? <span>{error}</span> : null}
                          {failedDraftControllers.map((controller) => (
                            <span key={controller.nodeID}>
                              {controller.snapshot.failedSave?.error}
                            </span>
                          ))}
                          {failedDraftControllers.length ? (
                            <span className="canvas-error-actions">
                              <button
                                type="button"
                                data-testid="retry-draft-save"
                                onClick={() => void retryFailedDrafts()}
                              >
                                重试保存
                              </button>
                              <button
                                type="button"
                                data-testid="discard-draft-save"
                                onClick={() => void discardFailedDrafts()}
                              >
                                放弃未保存修改
                              </button>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
          </NodeResizeContext>
        </PlaybackSuspensionContext>
      </EditingTextContext>
      </TextDocumentContext>
    </VersionSelectorContext>
  );
}

function isInteractiveNodeControl(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        "button,input,textarea,select,[role='slider'],[contenteditable='true'],.react-flow__handle,.react-flow__node .nodrag,.version-selector,.version-switch-dialog",
      ),
    )
  );
}

function visibleCanvasCenter(canvas: HTMLElement | null) {
  const bounds = canvas?.getBoundingClientRect();
  if (!bounds) {
    return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }
  return {
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
  };
}

function defaultNodePlacement(
  flow: FlowInstance,
  canvas: HTMLElement | null,
  count: number,
) {
  const canvasBounds = canvas?.getBoundingClientRect();
  const legacy = defaultNodePosition(count);
  if (canvasBounds) {
    const topLeft = flow.flowToScreenPosition(legacy);
    const bottomRight = flow.flowToScreenPosition({
      x: legacy.x + defaultNodeSize.width,
      y: legacy.y + defaultNodeSize.height,
    });
    if (
      topLeft.x >= canvasBounds.left + 16 &&
      topLeft.y >= canvasBounds.top + 16 &&
      bottomRight.x <= canvasBounds.right - 16 &&
      bottomRight.y <= canvasBounds.bottom - 16
    ) {
      return legacy;
    }
  }
  const screenCenter = visibleCanvasCenter(canvas);
  const placementOffsets =
    window.innerWidth >= 760 ? widePlacementOffsets : narrowPlacementOffsets;
  const slot =
    placementOffsets[count % placementOffsets.length]!;
  const zoom = flow.getZoom();
  const nodeScreenWidth = defaultNodeSize.width * zoom;
  const nodeScreenHeight = defaultNodeSize.height * zoom;
  let targetScreenX = screenCenter.x + slot.x - nodeScreenWidth / 2;
  let targetScreenY = screenCenter.y + slot.y - nodeScreenHeight / 2;
  if (canvasBounds) {
    const minScreenX = canvasBounds.left + 16;
    const maxScreenX = Math.max(
      minScreenX,
      canvasBounds.right - 16 - nodeScreenWidth,
    );
    const minScreenY = canvasBounds.top + 16;
    const maxScreenY = Math.max(
      minScreenY,
      canvasBounds.bottom - 16 - nodeScreenHeight,
    );
    targetScreenX = Math.min(Math.max(targetScreenX, minScreenX), maxScreenX);
    targetScreenY = Math.min(Math.max(targetScreenY, minScreenY), maxScreenY);
  }
  return flow.screenToFlowPosition({
    x: targetScreenX,
    y: targetScreenY,
  });
}

function defaultNodePosition(count: number) {
  return {
    x: 100 + (count % 3) * 280,
    y: 100 + Math.floor(count / 3) * 190,
  };
}

function isNodeKind(value: string): value is NodeKind {
  return value === "text" || value === "image" || value === "video" || value === "audio";
}

function versionApplyNotice(result: ApplyVersionConfigResult) {
  const skipped: string[] = [];
  if (result.skipped_removed_count > 0) {
    skipped.push(
      `${result.skipped_removed_count} 项已删除参考${versionSkipNames(
        result.skipped_removed_names,
      )}`,
    );
  }
  if (result.skipped_unwired_text_count > 0) {
    skipped.push(
      `${result.skipped_unwired_text_count} 项未连线文本输入${versionSkipNames(
        result.skipped_unwired_text_names,
      )}`,
    );
  }
  return skipped.length ? `已跳过 ${skipped.join("、")}` : "";
}

function versionSkipNames(names: string[]) {
  return names.length ? `（${names.join("、")}）` : "";
}

function restoreSkipNotice(result: RestoreNodesResult) {
  const skipped: string[] = [];
  if (result.skipped_node_count > 0) {
    skipped.push(`${result.skipped_node_count} 个节点`);
  }
  if (result.skipped_asset_count > 0) {
    skipped.push(`${result.skipped_asset_count} 个素材`);
  }
  if (result.skipped_version_count > 0) {
    skipped.push(`${result.skipped_version_count} 个版本`);
  }
  if (result.skipped_reference_count > 0) {
    skipped.push(`${result.skipped_reference_count} 条失效连线`);
  }
  return skipped.length ? `已恢复，跳过 ${skipped.join("、")}` : "";
}

function errorMessage(error: unknown) {
  return translateLibraryError(error, "媒体操作失败，请重试");
}

const blockingLayerSelector =
  ".ui-dialog, .ui-popover, .ui-select-popup, .text-editor-window";

function hasOpenLayer(target?: EventTarget | null) {
  if (
    target instanceof Element &&
    target.closest(blockingLayerSelector)
  ) {
    return true;
  }
  return Boolean(document.querySelector(blockingLayerSelector));
}
