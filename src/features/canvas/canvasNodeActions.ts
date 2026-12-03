import type { Dispatch, RefObject, SetStateAction } from "react";
import { type Edge, type FinalConnectionState } from "@xyflow/react";
import { type ViewerMedia, type ViewerVersionOpen } from "@/features/media/MediaViewer";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { CanvasUndoHistory, restoreSkipNotice } from "./canvasUndoHistory";
import { type CanvasMenu } from "./CanvasContextMenu";
import { type SelectionMenuEdge } from "./canvasSelectionMenu";
import { type SaveToLibrarySource } from "@/features/library/SaveToLibraryDialog";
import { isMissingNode } from "@/lib/errorMessages";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { type TextEditorSourceRect } from "./TextEditor";
import {
  connectionAllowed,
  pointerClientPoint,
  resolveConnectionDrop,
  type ConnectionDragState,
} from "./canvasConnection";
import {
  Assets,
  MediaFiles,
  Nodes,
  Projects,
  type Asset,
  type AssetItem,
  type CanvasNode,
} from "@/mygo";
import {
  assetPreview,
  clipboardMediaFileName,
  isMediaKind,
  uploadBrowserMedia,
} from "@/features/media/mediaAssets";
import { hasTaskLockedNode, type ProjectTaskView } from "@/lib/taskState";
import { taskLockedDeleteMessage, errorMessage } from "./canvasActionErrors";

interface CreateCanvasGraphActionsOptions {
  taskViewRef: RefObject<ProjectTaskView>;
  setError: Dispatch<SetStateAction<string>>;
  cancelConfigurationClick: () => void;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  saveCoordinator: CanvasSaveCoordinator;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  projectID: string;
  undoHistory: CanvasUndoHistory;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  edgesRef: RefObject<Edge[]>;
  connectionDrag: RefObject<ConnectionDragState | null>;
  canvas: RefObject<HTMLDivElement | null>;
}

function createCanvasGraphActions({
  taskViewRef,
  setError,
  cancelConfigurationClick,
  audioDrawerBottoms,
  closeMatchingNodeUI,
  saveCoordinator,
  run,
  projectID,
  undoHistory,
  syncCoordinator,
  showNotice,
  edgesRef,
  connectionDrag,
  canvas,
}: CreateCanvasGraphActionsOptions) {
  const deleteNodes = (ids: string[], selectedEdges: readonly SelectionMenuEdge[] = []) => {
    if (!ids.length && !selectedEdges.length) return;
    if (hasTaskLockedNode(ids, taskViewRef.current.lockedNodeIDs)) {
      setError(taskLockedDeleteMessage);
      return;
    }
    cancelConfigurationClick();
    for (const id of ids) audioDrawerBottoms.current.delete(id);
    closeMatchingNodeUI((candidate) => ids.includes(candidate));
    for (const id of ids) saveCoordinator.discardTextState(id);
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
      undoHistory.push(async () => {
        const result = await Projects.restoreCanvasNodes(projectID, snapshot);
        await syncCoordinator.reload();
        const skipped = restoreSkipNotice(result);
        if (skipped) showNotice(skipped);
      });
      await syncCoordinator.reload();
    });
  };

  const changeReference = (source: string, target: string, connect: boolean) => {
    if (connect && !connectionAllowed({ source, target }, edgesRef.current)) {
      return Promise.resolve();
    }
    return run(async () => {
      const applyChange = connect ? Nodes.addNodeReference : Nodes.removeNodeReference;
      const revertChange = connect ? Nodes.removeNodeReference : Nodes.addNodeReference;
      await applyChange(source, target);
      undoHistory.push(async () => {
        await revertChange(source, target);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload();
    });
  };

  const finishConnection = (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    const drag = connectionDrag.current;
    connectionDrag.current = null;
    if (!drag || drag.cancelled) return;
    const root = canvas.current?.querySelector<HTMLElement>(".react-flow");
    if (!root) return;
    const point = pointerClientPoint(event, state.pointer, root);
    if (!point) return;
    const drop = resolveConnectionDrop({
      root,
      clientX: point.clientX,
      clientY: point.clientY,
      start: drag,
      edges: edgesRef.current,
    });
    if (drop.kind === "target") {
      void changeReference(drop.connection.source, drop.connection.target, true);
    }
  };
  return { deleteNodes, changeReference, finishConnection };
}

interface CreateCanvasEditorActionsOptions {
  editorRequest: RefObject<number>;
  canvas: RefObject<HTMLDivElement | null>;
  cancelConfigurationClick: () => void;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  saveCoordinator: CanvasSaveCoordinator;
  bumpTextRevision: (nodeID: string) => void;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  editorSession: RefObject<number>;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
}

function createCanvasEditorActions({
  editorRequest,
  canvas,
  cancelConfigurationClick,
  setConfigurationNode,
  setViewer,
  run,
  saveCoordinator,
  bumpTextRevision,
  setEditing,
  editorSession,
  editing,
}: CreateCanvasEditorActionsOptions) {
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
      if (!nodeRecord || request !== editorRequest.current || nodeRecord.type !== "text") {
        return;
      }
      saveCoordinator.setTextBodySnapshot(nodeID, nodeRecord.text_body);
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
    if (id) saveCoordinator.flushText(id);
  };
  return { openTextEditor, closeTextEditor };
}

interface CreateCanvasLibraryDialogsOptions {
  cancelConfigurationClick: () => void;
  records: RefObject<CanvasNode[]>;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  isTaskLocked: (nodeID: string) => boolean;
  saveCoordinator: CanvasSaveCoordinator;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
}

function createCanvasViewerActions({
  cancelConfigurationClick,
  records,
  setConfigurationNode,
  setEditing,
  setViewer,
  isTaskLocked,
}: Pick<
  CreateCanvasLibraryDialogsOptions,
  | "cancelConfigurationClick"
  | "records"
  | "setConfigurationNode"
  | "setEditing"
  | "setViewer"
  | "isTaskLocked"
>) {
  const openViewer = (nodeID: string, metadataOpen = false, versionOpen?: ViewerVersionOpen) => {
    cancelConfigurationClick();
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
    if (!isMediaKind(item.kind) || !item.blob_id || !item.media) {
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
  return { openViewer, openLibraryViewer, openLibraryItemViewer };
}

function createCanvasLibraryDialogs({
  cancelConfigurationClick,
  records,
  setConfigurationNode,
  setEditing,
  setViewer,
  isTaskLocked,
  saveCoordinator,
  setSaveLibrarySource,
  setError,
  setSavePromptSource,
}: CreateCanvasLibraryDialogsOptions) {
  const { openViewer, openLibraryViewer, openLibraryItemViewer } = createCanvasViewerActions({
    cancelConfigurationClick,
    records,
    setConfigurationNode,
    setEditing,
    setViewer,
    isTaskLocked,
  });

  const openSaveLibrary = (nodeID: string) => {
    void (async () => {
      try {
        const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
        if (!record) throw new Error("节点已删除");
        if (record.type === "text") {
          await saveCoordinator.flushTextAndWait(nodeID);
          const latest = await Nodes.getNode(nodeID);
          setSaveLibrarySource({
            kind: "text",
            nodeID,
            name: latest.name || latest.text_body.trim().slice(0, 24) || "剧本文本",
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
          name: record.name || record.media.name || `${record.type} 素材`,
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
    const record = records.current.find((candidate) => candidate.node.id === nodeID)?.node;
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
  return {
    openViewer,
    openSaveLibrary,
    openSavePrompt,
    openLibraryViewer,
    openLibraryItemViewer,
    openSaveAsset,
  };
}

interface CreateCanvasMediaFileActionsOptions {
  projectID: string;
  rejectTaskLockedContentChange: (nodeID: string) => boolean;
  canvas: RefObject<HTMLDivElement | null>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  records: RefObject<CanvasNode[]>;
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<string>;
}

function createCanvasMediaFileActions({
  projectID,
  rejectTaskLockedContentChange,
  canvas,
  run,
  records,
  replaceMedia,
  setMenu,
  createMedia,
}: CreateCanvasMediaFileActionsOptions) {
  const importBrowserFile = (file: File, clipboard = false) =>
    uploadBrowserMedia(projectID, file, clipboard ? clipboardMediaFileName(file) : undefined);

  const chooseMedia = (nodeID: string) => {
    if (rejectTaskLockedContentChange(nodeID)) {
      return;
    }
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      let path: string;
      try {
        path =
          record?.node.type === "image"
            ? await MediaFiles.chooseImage()
            : await MediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return;
      await replaceMedia(nodeID, () => Assets.importMediaFile(projectID, path));
    });
  };

  const importLocal = (screenPoint?: { x: number; y: number }): Promise<string | null> => {
    setMenu(null);
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    return run(async () => {
      let path: string;
      try {
        path = await MediaFiles.chooseMedia();
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!path) return null;
      return createMedia(screenPoint, () => Assets.importMediaFile(projectID, path));
    }).catch(() => null);
  };

  const exportAsset = async (
    assetID: string,
    suggestedName: string,
    focusTrigger: HTMLElement | null,
    focusFallback: HTMLElement | null,
  ) => {
    let target: string;
    try {
      target = await MediaFiles.chooseExportPath(suggestedName || "media.bin");
    } finally {
      restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
    }
    if (!target) return;
    await Assets.exportAssetToFile(assetID, target);
  };

  const exportMedia = (nodeID: string) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = canvas.current;
    void run(async () => {
      const record = records.current.find((value) => value.node.id === nodeID);
      const preview = record?.node.media;
      if (!record || !preview || !record.node.current_asset_id) {
        throw new Error("媒体内容尚未就绪");
      }
      await exportAsset(record.node.current_asset_id, preview.name, focusTrigger, focusFallback);
    });
  };

  const exportViewerMedia = (value: ViewerMedia) => {
    const focusTrigger = activeFocusElement();
    const focusFallback = document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]");
    void run(async () => {
      let target: string;
      try {
        target = await MediaFiles.chooseExportPath(value.media.name || "media.bin");
      } finally {
        restoreFocusAfterNativeCommand(focusTrigger, focusFallback);
      }
      if (!target) return;
      if (value.source === "library-item" && value.blobID) {
        await Assets.exportBlobToFile(value.blobID, target);
        return;
      }
      if (!value.assetID) throw new Error("媒体内容尚未就绪");
      await Assets.exportAssetToFile(value.assetID, target);
    });
  };
  return { importBrowserFile, importLocal, chooseMedia, exportMedia, exportViewerMedia };
}

interface CreateCanvasNodeActionsInput {
  projectID: string;
  rejectTaskLockedContentChange: (nodeID: string) => boolean;
  canvas: RefObject<HTMLDivElement | null>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  records: RefObject<CanvasNode[]>;
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<string>;
  cancelConfigurationClick: () => void;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<
    SetStateAction<{
      id: string;
      body: string;
      session: number;
      sourceRect: TextEditorSourceRect | null;
    } | null>
  >;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  isTaskLocked: (nodeID: string) => boolean;
  saveCoordinator: CanvasSaveCoordinator;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
  editorRequest: RefObject<number>;
  bumpTextRevision: (nodeID: string) => void;
  editorSession: RefObject<number>;
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  taskViewRef: RefObject<ProjectTaskView>;
  audioDrawerBottoms: RefObject<Map<string, number>>;
  closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  undoHistory: CanvasUndoHistory;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  edgesRef: RefObject<Edge[]>;
  connectionDrag: RefObject<ConnectionDragState | null>;
}

interface CanvasNodeActionsResult {
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  importBrowserFile: (file: File, clipboard?: boolean) => Promise<Asset>;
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
  const { importBrowserFile, importLocal, chooseMedia, exportMedia, exportViewerMedia } =
    createCanvasMediaFileActions(context);

  const libraryDialogs = createCanvasLibraryDialogs(context);

  const { openTextEditor, closeTextEditor } = createCanvasEditorActions(context);

  const { deleteNodes, changeReference, finishConnection } = createCanvasGraphActions(context);
  return {
    deleteNodes,
    importBrowserFile,
    changeReference,
    finishConnection,
    openTextEditor,
    importLocal,
    chooseMedia,
    exportMedia,
    exportViewerMedia,
    ...libraryDialogs,
    closeTextEditor,
  };
}
