import {
  useEffect,
  useRef,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Edge, FinalConnectionState } from "@xyflow/react";
import { onFileDrop, type FileDrop } from "mygo-runtime";
import { api, type Asset, type AssetItem, type CanvasNode, type SavedPrompt } from "@/api/client";
import { enqueueEntityWrite, flushEntityWriter } from "@/api/useEntityWriter";
import type { NodeKind } from "@/components/nodeKinds";
import type { MediaExportController } from "@/components/shared/mediaExport";
import type {
  ApplyPromptOutcome,
  ConfigApplicationReceipt,
  SaveToLibrarySource,
  VersionApplyError,
  ViewerMedia,
  ViewerVersionOpen,
} from "@/components/shared/workspaceContracts";
import { mediaKindLabel } from "@/lib/catalogLabels";
import {
  formatCanvasReloadFailedMessage,
  isConfigPreviewConflict,
  type ConfigOverwritePreview,
} from "@/lib/configOverwrite";
import { isMissingNode, translateLibraryError } from "@/lib/errorMessages";
import { claimDesktopFileDrop, claimDomFileDrop, firstMediaPath } from "@/lib/fileDrop";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import {
  assetPreview,
  clipboardMediaFileName,
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaKindFromFile,
  mediaKindFromPath,
  uploadCanvasNodeMedia,
  uploadEmptyNodeMedia,
  uploadNodeMedia,
} from "@/lib/mediaAssets";
import { activeMessages } from "@/lib/i18n";
import { hasTaskLockedNode, type ProjectTaskView } from "@/lib/taskState";
import {
  hasBlockingOverlay,
  hasNonCollapsedTextSelection,
  isInsideCanvasSearch,
  isInsideConfigurationDock,
  isInsideNodeNameEditor,
  isTextEntryTarget,
} from "@/lib/uiTargets";
import {
  connectionAllowed,
  exceedsWireCreateDragThreshold,
  pointerClientPoint,
  resolveConnectionDrop,
  type ConnectionDragState,
} from "./CanvasConnection";
import type { CanvasMenu, SelectionMenuEdge } from "./CanvasContextMenu";
import { filterInteractiveSelectedEdges } from "./canvasConnectionVisibility";
import { decideCanvasBubbleShortcut } from "./canvasShortcuts";
import { canvasStore, type CanvasTextSaver } from "./canvasStore";
import { effectiveCanvasToolMode } from "./canvasToolMode";
import { previewSavedPromptConfig } from "./configOverwritePreview";
import { resolveCanvasNodeBounds, resolveNodeDisplaySize } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import {
  createCanvasNodeFromProjectAsset,
  defaultNodePlacement,
  isNodeKind,
  mediaNodeOffset,
  visibleCanvasCenter,
  type FlowInstance,
  type ProjectAssetCommit,
} from "./projectAssetPlacement";
import type { TextEditorSourceRect } from "./TextEditor";

export function taskLockedContentMessage(): string {
  return activeMessages().canvasTaskLockedModify();
}

export function errorMessage(error: unknown): string {
  return translateLibraryError(error, activeMessages().canvasMediaOperationFailed());
}

export type TextEditingSession = {
  id: string;
  body: string;
  session: number;
  sourceRect: TextEditorSourceRect | null;
};

export type LocalMediaSource =
  | { kind: "path"; path: string }
  | { kind: "file"; file: File; clipboard?: boolean };

async function replaceNodeMedia(nodeID: string, source: LocalMediaSource): Promise<void> {
  switch (source.kind) {
    case "path":
      await api.nodes.setNodeMediaFromFile(nodeID, source.path);
      return;
    case "file":
      await uploadNodeMedia(
        nodeID,
        source.file,
        source.clipboard ? clipboardMediaFileName(source.file) : undefined,
      );
      return;
  }
}

async function createNodeFromMedia(
  projectID: string,
  source: LocalMediaSource,
  positionX: number,
  positionY: number,
): Promise<string> {
  switch (source.kind) {
    case "path":
      return (
        await api.projects.createCanvasNodeFromMediaFile(
          projectID,
          source.path,
          positionX,
          positionY,
        )
      ).node.id;
    case "file":
      return (
        await uploadCanvasNodeMedia(
          projectID,
          source.file,
          positionX,
          positionY,
          source.clipboard ? clipboardMediaFileName(source.file) : undefined,
        )
      ).node.id;
  }
}

async function fillEmptyNodeWithMedia(nodeID: string, source: LocalMediaSource): Promise<void> {
  switch (source.kind) {
    case "path":
      await api.nodes.fillEmptyNodeFromMediaFile(nodeID, source.path);
      return;
    case "file":
      await uploadEmptyNodeMedia(
        nodeID,
        source.file,
        source.clipboard ? clipboardMediaFileName(source.file) : undefined,
      );
      return;
  }
}

export interface CreateCanvasAssetActionsInput {
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  flow: RefObject<FlowInstance | null>;
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  projectID: string;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  showNotice: (text: string) => void;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  confirmConfigOverwrite: (preview: ConfigOverwritePreview) => Promise<boolean>;
  onConfigApplied: (receipt: ConfigApplicationReceipt) => void;
  onVersionApplyError?: (error: VersionApplyError) => void;
  onClearVersionApplyError?: (nodeID: string) => void;
  allocateCommitSeq?: () => number;
}

export interface CanvasAssetActionsResult {
  replaceMedia: (nodeID: string, source: LocalMediaSource) => Promise<void>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  fillEmptyMedia: (nodeID: string, source: LocalMediaSource) => Promise<void>;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => Promise<string | null>;
  dropLibraryAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => Promise<void>;
  dropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  dropSavedPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<ApplyPromptOutcome>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => Promise<ApplyPromptOutcome>;
}

export function createCanvasAssetActions(
  context: CreateCanvasAssetActionsInput,
): CanvasAssetActionsResult {
  const {
    setMenu,
    run,
    flow,
    canvas,
    records,
    projectID,
    reloadCanvas,
    showNotice,
    isTaskLocked,
    setError,
    confirmConfigOverwrite,
    onConfigApplied,
    onVersionApplyError,
    onClearVersionApplyError,
    allocateCommitSeq,
  } = context;
  let localCommitSeq = 0;

  const existingPlacementBoxes = (liveFlow: FlowInstance | null) => {
    const flowNodesByID = new Map(canvasStore.getState().nodes.map((node) => [node.id, node]));
    return records.current
      .map((record) =>
        resolveCanvasNodeBounds(
          record.node.id,
          liveFlow,
          flowNodesByID.get(record.node.id),
          record,
        ),
      )
      .filter((box): box is NonNullable<typeof box> => box !== null);
  };

  const add = (kind: NodeKind, screenPoint?: { x: number; y: number }): Promise<string | null> => {
    setMenu(null);
    return run(async () => {
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(
            flow.current!,
            canvas.current,
            existingPlacementBoxes(flow.current),
            resolveNodeDisplaySize({ kind }),
          );
      const value = await api.projects.createCanvasNode(projectID, kind, position.x, position.y);
      try {
        await reloadCanvas();
      } catch (cause) {
        showNotice(activeMessages().canvasCreateNodeReloadFailed(errorMessage(cause)));
      }
      return value.node.id;
    }).catch(() => null);
  };

  const placeProjectAsset = async (
    asset: Asset,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    const placed = await createCanvasNodeFromProjectAsset(asset, point, mediaNodeOffset, {
      screenToFlowPosition: (screenPoint) => flow.current!.screenToFlowPosition(screenPoint),
      createCanvasNodeFromAsset: (assetID, flowX, flowY) =>
        api.projects.createCanvasNodeFromAsset(projectID, assetID, flowX, flowY),
      reloadCanvas,
      onCommitted: (nodeID) => onCommitted?.(nodeID),
    });
    if (placed.refreshError) {
      showNotice(activeMessages().canvasAddAssetReloadFailed(errorMessage(placed.refreshError)));
    }
  };

  const dropLibraryItem = async (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage());
      throw new Error(taskLockedContentMessage());
    }
    if (!isNodeKind(item.kind)) {
      throw new Error(activeMessages().canvasItemCannotPlace());
    }
    if (nodeID) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== item.kind) {
        throw new Error(activeMessages().canvasDropCompatibleNode());
      }
      if (record.node.current_asset_id) {
        throw new Error(activeMessages().canvasDropEmptyNodeOrCanvas());
      }
      await run(async () => {
        if (item.kind === "text") {
          await api.nodes.fillEmptyTextNodeFromLibraryItem(nodeID, item.id);
        } else {
          if (!item.blob_id) throw new Error(activeMessages().canvasMediaItemMissingFile());
          await api.nodes.fillEmptyNodeFromLibraryItem(nodeID, item.id);
        }
        try {
          await reloadCanvas(nodeID);
        } catch (cause) {
          showNotice(activeMessages().canvasBindAssetReloadFailed(errorMessage(cause)));
        }
      });
      return;
    }

    await run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created =
        item.kind === "text"
          ? await api.projects.createCanvasNodeFromLibraryTextItem(
              projectID,
              item.id,
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            )
          : await api.projects.createCanvasNodeFromLibraryItem(
              projectID,
              item.id,
              position.x + mediaNodeOffset.x,
              position.y + mediaNodeOffset.y,
            );
      try {
        await reloadCanvas(created.node.id);
      } catch (cause) {
        showNotice(activeMessages().canvasAddLibraryItemReloadFailed(errorMessage(cause)));
      }
    });
  };

  const addLibraryItemToCanvas = async (item: AssetItem) => {
    await dropLibraryItem(item, undefined, visibleCanvasCenter(canvas.current));
  };

  const addProjectAssetToCanvas = async (asset: Asset, onCommitted?: ProjectAssetCommit) => {
    const center = visibleCanvasCenter(canvas.current);
    await run(() => placeProjectAsset(asset, center, onCommitted), false);
  };

  const replaceMedia = async (nodeID: string, source: LocalMediaSource) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage());
    }
    await replaceNodeMedia(nodeID, source);
    await reloadCanvas(nodeID);
  };

  const createMedia = async (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset = { x: 0, y: 0 },
  ): Promise<string> => {
    const inferredKind =
      source.kind === "path" ? mediaKindFromPath(source.path) : mediaKindFromFile(source.file);
    const position = screenPoint
      ? flow.current!.screenToFlowPosition(screenPoint)
      : defaultNodePlacement(
          flow.current!,
          canvas.current,
          existingPlacementBoxes(flow.current),
          resolveNodeDisplaySize({ kind: inferredKind ?? "image" }),
        );
    const createdID = await createNodeFromMedia(
      projectID,
      source,
      position.x + offset.x,
      position.y + offset.y,
    );
    try {
      await reloadCanvas(createdID);
    } catch (cause) {
      showNotice(activeMessages().canvasAddMediaReloadFailed(errorMessage(cause)));
    }
    return createdID;
  };

  const fillEmptyMedia = async (nodeID: string, source: LocalMediaSource) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage());
    }
    await fillEmptyNodeWithMedia(nodeID, source);
    await reloadCanvas(nodeID);
  };

  const dropLibraryAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage());
      throw new Error(taskLockedContentMessage());
    }
    if (!isNodeKind(asset.kind)) {
      throw new Error(activeMessages().canvasAssetCannotPlace());
    }
    if (nodeID) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== asset.kind) {
        throw new Error(activeMessages().canvasDropCompatibleNode());
      }
      if (record.node.current_asset_id) {
        throw new Error(activeMessages().canvasDropCompatibleEmptyNode());
      }
      await run(async () => {
        await api.nodes.fillEmptyNodeFromAsset(nodeID, asset.id);
        onCommitted?.(nodeID);
        try {
          await reloadCanvas(nodeID);
        } catch (cause) {
          showNotice(activeMessages().canvasBindAssetReloadFailed(errorMessage(cause)));
        }
      }, false);
      return;
    }
    await run(() => placeProjectAsset(asset, point, onCommitted), false);
  };

  const applyPromptToNode = async (
    nodeID: string,
    prompt: SavedPrompt,
  ): Promise<ApplyPromptOutcome> => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage());
    }
    while (true) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record) throw new Error(activeMessages().canvasTargetNodeMissing());
      const plan = await previewSavedPromptConfig(nodeID, prompt.id);
      if (plan.preview) {
        const confirmed = await confirmConfigOverwrite(plan.preview);
        if (!confirmed) return "cancelled";
      }
      try {
        const applied = await enqueueEntityWrite(nodeID, () =>
          api.nodes.applySavedPrompt(
            nodeID,
            plan.basis.revision,
            plan.basis.wire_signature,
            prompt.id,
          ),
        );
        const undoCommandID = applied.undo_command_id || undefined;
        const commitSeq = allocateCommitSeq?.() ?? ++localCommitSeq;
        const receipt: ConfigApplicationReceipt = {
          kind: "apply-saved-prompt",
          nodeID,
          promptName: prompt.name,
          commitSeq,
          ...(undoCommandID ? { undoCommandID } : {}),
        };
        try {
          await reloadCanvas(nodeID);
        } catch (cause) {
          if (!onVersionApplyError) throw cause;
          onVersionApplyError({
            kind: "reload-failed",
            nodeID,
            message: formatCanvasReloadFailedMessage(errorMessage(cause)),
            pendingReceipt: receipt,
          });
          return "applied";
        }
        onClearVersionApplyError?.(nodeID);
        onConfigApplied(receipt);
        return "applied";
      } catch (cause) {
        if (isConfigPreviewConflict(cause)) continue;
        throw cause;
      }
    }
  };

  const dropSavedPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ): Promise<ApplyPromptOutcome> => {
    if (nodeID) {
      if (isTaskLocked(nodeID)) {
        setError(taskLockedContentMessage());
        throw new Error(taskLockedContentMessage());
      }
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== prompt.node_kind) {
        throw new Error(activeMessages().canvasDropCompatibleNode());
      }
      return run(() => applyPromptToNode(nodeID, prompt));
    }
    return run(async () => {
      const position = flow.current!.screenToFlowPosition(point);
      const created = await api.projects.createCanvasNodeFromSavedPrompt(
        projectID,
        prompt.id,
        position.x + mediaNodeOffset.x,
        position.y + mediaNodeOffset.y,
      );
      try {
        await reloadCanvas(created.node.id);
      } catch (cause) {
        showNotice(activeMessages().canvasAddPromptNodeReloadFailed(errorMessage(cause)));
      }
      return "applied" as const;
    });
  };

  const applyLibraryPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ): Promise<ApplyPromptOutcome> => {
    if (nodeID) return run(() => applyPromptToNode(nodeID, prompt));
    return dropSavedPrompt(prompt, undefined, visibleCanvasCenter(canvas.current));
  };

  return {
    replaceMedia,
    createMedia,
    fillEmptyMedia,
    add,
    dropLibraryAsset,
    dropLibraryItem,
    dropSavedPrompt,
    addLibraryItemToCanvas,
    addProjectAssetToCanvas,
    applyLibraryPrompt,
  };
}

interface CanvasNodeConnectionVisibility {
  isEdgeInteractive: (edge: Edge) => boolean;
  endDrag: (token?: number) => void;
  revealCreatedEdges: (sourceIDs: Iterable<string>, targetID: string) => void;
}

interface WireCreateSingleDropInput {
  readonly sourceNodeID: string;
  readonly root: HTMLElement;
  readonly dropClient: { readonly x: number; readonly y: number };
  readonly dragToken: number;
}

export interface CreateCanvasNodeActionsInput {
  projectID: string;
  rejectTaskLockedContentChange: (nodeID: string) => boolean;
  canvas: RefObject<HTMLDivElement | null>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  records: RefObject<CanvasNode[]>;
  replaceMedia: (nodeID: string, source: LocalMediaSource) => Promise<void>;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<SetStateAction<TextEditingSession | null>>;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  isTaskLocked: (nodeID: string) => boolean;
  textSaver: CanvasTextSaver;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
  editorRequest: RefObject<number>;
  bumpTextRevision: (nodeID: string) => void;
  editorSession: RefObject<number>;
  editing: TextEditingSession | null;
  taskViewRef: RefObject<ProjectTaskView>;
  audioDrawerHeights: RefObject<Map<string, number>>;
  closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  edgesRef: RefObject<Edge[]>;
  connectionVisibility: CanvasNodeConnectionVisibility;
  connectionDrag: RefObject<ConnectionDragState | null>;
  onOpenWireCreateFromSingle?: (input: WireCreateSingleDropInput) => boolean;
  exportCoordinator: MediaExportController;
  fileDialogOpen?: RefObject<boolean>;
  flushPendingLayouts?: () => Promise<void>;
}

export interface CanvasNodeActionsResult {
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  changeReference: (source: string, target: string, connect: boolean) => Promise<void>;
  finishConnection: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean, versionOpen?: ViewerVersionOpen) => void;
  importLocal: (screenPoint?: { x: number; y: number }) => Promise<string | null>;
  openSaveLibrary: (nodeID: string) => void;
  openSavePrompt: (nodeID: string) => void;
  chooseMedia: (nodeID: string) => void;
  exportMedia: (nodeID: string) => void;
  exportViewerMedia: (value: ViewerMedia) => void;
  openLibraryViewer: (asset: Asset) => void;
  openLibraryItemViewer: (item: AssetItem) => void;
  openSaveAsset: (asset: Asset) => void;
  closeTextEditor: () => void;
}

export function createCanvasNodeActions(
  context: CreateCanvasNodeActionsInput,
): CanvasNodeActionsResult {
  const {
    projectID,
    rejectTaskLockedContentChange,
    canvas,
    run,
    records,
    replaceMedia,
    setMenu,
    createMedia,
    setConfigurationNode,
    setEditing,
    setViewer,
    isTaskLocked,
    textSaver,
    setSaveLibrarySource,
    setError,
    setSavePromptSource,
    editorRequest,
    bumpTextRevision,
    editorSession,
    editing,
    taskViewRef,
    audioDrawerHeights,
    closeMatchingNodeUI,
    reloadCanvas,
    edgesRef,
    connectionVisibility,
    connectionDrag,
    onOpenWireCreateFromSingle,
    exportCoordinator,
    fileDialogOpen,
    flushPendingLayouts,
  } = context;
  const { isEdgeInteractive, endDrag, revealCreatedEdges } = connectionVisibility;

  const chooseMedia = (nodeID: string) => {
    if (rejectTaskLockedContentChange(nodeID) || fileDialogOpen?.current) return;
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    const record = records.current.find((value) => value.node.id === nodeID);
    const openDialog =
      record?.node.type === "image" ? api.mediaFiles.chooseImage : api.mediaFiles.chooseMedia;
    if (fileDialogOpen) fileDialogOpen.current = true;
    // 文件选择对话不经 SerialQueue 排队，避免等待前置同步或打开期间阻塞画布落盘
    void (async () => {
      let path: string;
      try {
        path = await openDialog();
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      } finally {
        if (fileDialogOpen) fileDialogOpen.current = false;
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return;
      await run(() => replaceMedia(nodeID, { kind: "path", path }));
    })();
  };

  const importLocal = async (screenPoint?: { x: number; y: number }): Promise<string | null> => {
    setMenu(null);
    if (fileDialogOpen?.current) return null;
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    if (fileDialogOpen) fileDialogOpen.current = true;
    let path: string;
    try {
      path = await api.mediaFiles.chooseMedia();
    } catch (cause) {
      setError(errorMessage(cause));
      return null;
    } finally {
      if (fileDialogOpen) fileDialogOpen.current = false;
      restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
    }
    if (!path) return null;
    return run(() => createMedia(screenPoint, { kind: "path", path })).catch(() => null);
  };

  const exportMedia = (nodeID: string) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    const record = records.current.find((value) => value.node.id === nodeID);
    if (!record?.node.media || !record.node.current_asset_id) {
      exportCoordinator.fail(activeMessages().sharedMediaExportNotReady());
      return;
    }
    void exportCoordinator.start({
      source: { kind: "asset", id: record.node.current_asset_id },
      suggestedName: record.node.media.name || "media.bin",
      restoreFocus: () => restoreFocusAfterNativeCommand(focusTrigger, focusFallback),
    });
  };

  const exportViewerMedia = (value: ViewerMedia) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]");
    const libraryItem = value.source === "library-item" && Boolean(value.blobID);
    void exportCoordinator.start({
      source: libraryItem
        ? { kind: "blob", id: value.blobID ?? "" }
        : { kind: "asset", id: value.assetID ?? "" },
      suggestedName: value.media.name || "media.bin",
      restoreFocus: () => restoreFocusAfterNativeCommand(focusTrigger, focusFallback),
    });
  };

  const openViewer = (nodeID: string, metadataOpen = false, versionOpen?: ViewerVersionOpen) => {
    const record = records.current.find((value) => value.node.id === nodeID)?.node;
    if (
      !record ||
      (record.type !== "image" && record.type !== "video" && record.type !== "audio")
    ) {
      return;
    }
    const version =
      versionOpen?.versions.find((candidate) => candidate.id === versionOpen.versionID) ??
      undefined;
    const media = versionOpen ? version?.media : record.media;
    if (!media) return;
    setConfigurationNode(null);
    setEditing(null);
    setViewer({
      nodeID,
      source: "project-asset",
      assetID: version?.output_asset_id ?? record.current_asset_id,
      kind: record.type,
      media,
      metadataOpen,
      versionID: version?.id ?? (record.selected_version_id || undefined),
      selectedVersionID:
        versionOpen?.selectedVersionID ?? (record.selected_version_id || undefined),
      versions: versionOpen?.versions,
      versionTrigger: versionOpen?.returnFocus,
      taskLocked: isTaskLocked(nodeID),
    });
  };

  const openLibraryViewer = (asset: Asset) => {
    if (!isMediaKind(asset.kind)) return;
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
    if (!isMediaKind(item.kind) || !item.blob_id || !item.media) return;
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
        const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
        if (!record) throw new Error(activeMessages().canvasNodeDeleted());
        if (record.type === "text") {
          await textSaver.flushTextAndWait(nodeID);
          const latest = await api.nodes.getNode(nodeID);
          setSaveLibrarySource({
            kind: "text",
            nodeID,
            name:
              latest.name ||
              latest.text_body.trim().slice(0, 24) ||
              activeMessages().canvasFallbackScriptTextName(),
            body: latest.text_body,
          });
          return;
        }
        if (!record.current_asset_id || !record.media) {
          throw new Error(activeMessages().sharedMediaExportNotReady());
        }
        setSaveLibrarySource({
          kind: "asset",
          assetID: record.current_asset_id,
          name:
            record.name ||
            record.media.name ||
            activeMessages().canvasFallbackMediaAssetName(mediaKindLabel(record.type)),
        });
      } catch (cause) {
        setError(errorMessage(cause));
      }
    })();
  };

  const openSaveAsset = (asset: Asset) => {
    setSaveLibrarySource({ kind: "asset", assetID: asset.id, name: asset.name });
  };

  const openSavePrompt = (nodeID: string) => {
    const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
    if (!record?.current_asset_id || !record.media?.has_metadata) {
      setError(activeMessages().canvasNoGenerationInfoToSave());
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
      ) ?? canvas.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"]`);
    const bounds = sourceElement?.getBoundingClientRect();
    const sourceRect = bounds
      ? {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        }
      : null;
    setConfigurationNode(null);
    setViewer(null);
    void run(async () => {
      const nodeRecord = await api.nodes.getNode(nodeID).catch((cause: unknown) => {
        if (request !== editorRequest.current || isMissingNode(cause)) return null;
        throw cause;
      });
      if (!nodeRecord || request !== editorRequest.current || nodeRecord.type !== "text") {
        return;
      }
      const initialBody = textSaver.setTextBodySnapshot(nodeID, nodeRecord.text_body);
      bumpTextRevision(nodeID);
      setEditing({
        id: nodeID,
        body: initialBody,
        session: ++editorSession.current,
        sourceRect,
      });
    });
  };

  const closeTextEditor = () => {
    editorRequest.current += 1;
    const id = editing?.id;
    setEditing(null);
    if (id) textSaver.flushText(id);
  };

  const deleteNodes = (ids: string[], selectedEdges: readonly SelectionMenuEdge[] = []) => {
    const liveEdgesByID = new Map(edgesRef.current.map((edge) => [edge.id, edge]));
    const interactiveSelectedEdges = selectedEdges.filter((edge) => {
      const liveEdge = liveEdgesByID.get(edge.id);
      return liveEdge === undefined || isEdgeInteractive(liveEdge);
    });
    if (!ids.length && !interactiveSelectedEdges.length) return;
    if (hasTaskLockedNode(ids, taskViewRef.current.lockedNodeIDs)) {
      setError(activeMessages().canvasTaskLockedDelete());
      return;
    }
    void (async () => {
      if (flushPendingLayouts) {
        try {
          await flushPendingLayouts();
        } catch {
          return;
        }
      }
      void run(async () => {
        const deletedNodeIDs = new Set(ids);
        const survivingTargets = new Set<string>();
        for (const edge of interactiveSelectedEdges) {
          if (!deletedNodeIDs.has(edge.target)) survivingTargets.add(edge.target);
        }
        for (const edge of edgesRef.current) {
          if (deletedNodeIDs.has(edge.source) && !deletedNodeIDs.has(edge.target)) {
            survivingTargets.add(edge.target);
          }
        }
        await Promise.all(
          Array.from(survivingTargets).map((targetID) => flushEntityWriter(targetID)),
        );
        await api.projects.deleteCanvasSelection(
          projectID,
          ids,
          interactiveSelectedEdges.map((edge) => ({
            source_node_id: edge.source,
            target_node_id: edge.target,
            role: "",
            slot_index: -1,
          })),
        );
        for (const id of ids) audioDrawerHeights.current.delete(id);
        closeMatchingNodeUI((candidate) => ids.includes(candidate));
        for (const id of ids) textSaver.discardTextState(id);
        await reloadCanvas();
      });
    })();
  };

  const changeReference = (source: string, target: string, connect: boolean) => {
    if (connect && !connectionAllowed({ source, target }, edgesRef.current)) {
      return Promise.resolve();
    }
    return run(async () => {
      if (connect && !connectionAllowed({ source, target }, canvasStore.getState().edges)) {
        return;
      }
      await flushEntityWriter(target);
      const applyChange = connect ? api.nodes.addNodeReference : api.nodes.removeNodeReference;
      await enqueueEntityWrite(target, () => applyChange(source, target));
      await reloadCanvas();
      if (connect) revealCreatedEdges([source], target);
    });
  };

  const finishConnection = (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    const drag = connectionDrag.current;
    connectionDrag.current = null;
    if (!drag) return;
    if (drag.cancelled || effectiveCanvasToolMode(canvasStore.getState()) !== "select") {
      endDrag(drag.dragToken);
      return;
    }
    const root = canvas.current?.querySelector<HTMLElement>(".react-flow");
    const point = root ? pointerClientPoint(event, state.pointer, root) : null;
    if (!root || !point) {
      endDrag(drag.dragToken);
      return;
    }
    const drop = resolveConnectionDrop({
      root,
      clientX: point.clientX,
      clientY: point.clientY,
      start: drag,
      edges: edgesRef.current,
    });
    if (drop.kind === "target") {
      endDrag(drag.dragToken);
      void changeReference(drop.connection.source, drop.connection.target, true);
      return;
    }
    const dropClient = { x: point.clientX, y: point.clientY };
    if (
      drop.kind === "blank" &&
      drag.handleType === "source" &&
      exceedsWireCreateDragThreshold(drag.startClient, dropClient) &&
      onOpenWireCreateFromSingle?.({
        sourceNodeID: drag.nodeID,
        root,
        dropClient,
        dragToken: drag.dragToken,
      })
    ) {
      return;
    }
    endDrag(drag.dragToken);
  };

  return {
    deleteNodes,
    changeReference,
    finishConnection,
    openTextEditor,
    closeTextEditor,
    openViewer,
    openLibraryViewer,
    openLibraryItemViewer,
    openSaveLibrary,
    openSaveAsset,
    openSavePrompt,
    importLocal,
    chooseMedia,
    exportMedia,
    exportViewerMedia,
  };
}

export interface UseCanvasInteractionsInput {
  nodesRef: RefObject<CanvasFlowNode[]>;
  edges: Edge[];
  isEdgeInteractive: (edge: Edge) => boolean;
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  copySelection: () => Promise<boolean>;
  duplicateSelection: () => Promise<boolean>;
  isGestureActive: () => boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  fillEmptyMedia: (nodeID: string, source: LocalMediaSource) => Promise<void>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  canvas: RefObject<HTMLDivElement | null>;
  desktopDropRef: RefObject<(drop: FileDrop) => void>;
  nextZIndex: RefObject<number>;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
}

export function useCanvasInteractions(options: UseCanvasInteractionsInput): {
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
} {
  const {
    nodesRef,
    edges,
    isEdgeInteractive,
    deleteNodes,
    copySelection,
    duplicateSelection,
    isGestureActive,
    undo,
    redo,
    isTaskLocked,
    setError,
    records,
    run,
    fillEmptyMedia,
    createMedia,
    canvas,
    desktopDropRef,
    nextZIndex,
    replaceNodes,
  } = options;

  const removeSelection = () => {
    const ids = nodesRef.current.filter((node) => node.selected).map((node) => node.id);
    const selectedEdges = filterInteractiveSelectedEdges(edges, isEdgeInteractive);
    deleteNodes(ids, selectedEdges);
  };
  const runCopy = () => {
    void copySelection().catch(() => {});
  };
  const runDuplicate = () => {
    void duplicateSelection().catch(() => {});
  };
  const runUndo = () => {
    void undo().catch(() => {});
  };
  const runRedo = () => {
    void redo().catch(() => {});
  };
  const keyboardActions = useRef({ removeSelection, runCopy, runDuplicate, runUndo, runRedo });
  keyboardActions.current = { removeSelection, runCopy, runDuplicate, runUndo, runRedo };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const decision = decideCanvasBubbleShortcut({
        keyEvent: event,
        hasBlockingOverlay: () => hasBlockingOverlay(),
        insideBlockingOverlayTextEntry: () =>
          isTextEntryTarget(event.target) && hasBlockingOverlay(event.target),
        isTextEntryTarget: () => isTextEntryTarget(event.target),
        insideConfigurationDock: () => isInsideConfigurationDock(event.target),
        insideSearchBar: () => isInsideCanvasSearch(event.target),
        insideNodeNameEditor: () => isInsideNodeNameEditor(event.target),
        isGestureActive,
        hasNonCollapsedTextSelection,
        hasNodeSelection: () => nodesRef.current.some((node) => node.selected),
        hasSelection: () =>
          nodesRef.current.some((node) => node.selected) ||
          filterInteractiveSelectedEdges(edges, isEdgeInteractive).length > 0,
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
              keyboardActions.current.runUndo();
              return;
            case "redo":
              event.preventDefault();
              keyboardActions.current.runRedo();
              return;
            case "copy_selection":
              event.preventDefault();
              keyboardActions.current.runCopy();
              return;
            case "duplicate_selection":
              event.preventDefault();
              keyboardActions.current.runDuplicate();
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
  }, [edges, isEdgeInteractive, isGestureActive, nodesRef]);

  const resolveMediaDropTarget = (target: Element, kind: NodeKind) => {
    const nodeElement = target.closest<HTMLElement>(".react-flow__node");
    const targetID = nodeElement?.dataset.id;
    if (!targetID) return { nodeID: undefined, blocked: false };
    if (isTaskLocked(targetID)) {
      setError(taskLockedContentMessage());
      return { nodeID: undefined, blocked: true };
    }
    const targetRecord = records.current.find((value) => value.node.id === targetID);
    if (!targetRecord || targetRecord.node.type !== kind) {
      setError(activeMessages().canvasDropCompatibleNode());
      return { nodeID: undefined, blocked: true };
    }
    if (targetRecord.node.current_asset_id) {
      setError(activeMessages().canvasDropCompatibleEmptyNode());
      return { nodeID: undefined, blocked: true };
    }
    return { nodeID: targetID, blocked: false };
  };

  const bindMediaDropTarget = (
    target: Element,
    kind: NodeKind,
    source: LocalMediaSource,
    createPoint: { x: number; y: number } | undefined,
  ) => {
    const { nodeID, blocked } = resolveMediaDropTarget(target, kind);
    if (blocked) return;
    if (nodeID) {
      void run(() => fillEmptyMedia(nodeID, source));
      return;
    }
    if (!createPoint) return;
    void run(() => createMedia(createPoint, source, mediaNodeOffset));
  };

  const drop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest(".canvas-minimap")) {
      if (hasDraggedFiles(event.dataTransfer)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      }
      return;
    }
    const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
    if (!dropped) {
      if (hasDraggedFiles(event.dataTransfer)) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (hasBlockingOverlay() || !claimDomFileDrop(event.nativeEvent, [dropped.name])) return;
    if (!(event.target instanceof Element)) return;
    const point = { x: event.clientX, y: event.clientY };
    if (dropped.kind === "file") {
      const kind = mediaKindFromFile(dropped.file);
      if (!kind) {
        setError(activeMessages().canvasUnrecognizedMediaType());
        return;
      }
      bindMediaDropTarget(event.target, kind, { kind: "file", file: dropped.file }, point);
      return;
    }
    bindMediaDropTarget(
      event.target,
      dropped.mediaKind,
      { kind: "path", path: dropped.path },
      point,
    );
  };

  desktopDropRef.current = (event) => {
    if (hasBlockingOverlay()) return;
    const target = document.elementFromPoint(event.x, event.y);
    if (
      !(target instanceof Element) ||
      !canvas.current?.contains(target) ||
      target.closest(".node-configuration, .canvas-minimap")
    ) {
      return;
    }
    const path = firstMediaPath(event.paths);
    if (!path) return;
    const kind = mediaKindFromPath(path);
    if (!kind) {
      setError(activeMessages().canvasUnrecognizedMediaType());
      return;
    }
    if (!claimDesktopFileDrop(event)) return;
    bindMediaDropTarget(
      target,
      kind,
      { kind: "path", path },
      target.closest(".react-flow__pane") ? { x: event.x, y: event.y } : undefined,
    );
  };

  useEffect(() => onFileDrop((fileDrop) => desktopDropRef.current(fileDrop)), [desktopDropRef]);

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

  return { drop, promoteDraggedNodes };
}
