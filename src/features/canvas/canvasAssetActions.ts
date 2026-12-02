import type { Dispatch, RefObject, SetStateAction } from "react";
import { CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { CanvasUndoHistory } from "./canvasUndoHistory";
import { type CanvasMenu } from "./CanvasContextMenu";
import { createCanvasNodeFromProjectAsset, type ProjectAssetCommit } from "./projectAssetPlacement";
import type { NodeKind } from "@/components/nodeKinds";
import {
  Assets,
  Nodes,
  Projects,
  type Asset,
  type AssetItem,
  type CanvasNode,
  type SavedPrompt,
} from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { type FlowInstance } from "./canvasViewState";
import { taskLockedContentMessage, errorMessage } from "./canvasActionErrors";
import {
  mediaNodeOffset,
  visibleCanvasCenter,
  isNodeKind,
  defaultNodePlacement,
} from "./canvasPlacement";

interface CreateCanvasPromptActionsOptions {
  isTaskLocked: (nodeID: string) => boolean;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  syncCoordinator: CanvasSyncCoordinator;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  flow: RefObject<FlowInstance | null>;
  projectID: string;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  undoHistory: CanvasUndoHistory;
  canvas: RefObject<HTMLDivElement | null>;
}

function createCanvasPromptActions({
  isTaskLocked,
  draftControllerFor,
  syncCoordinator,
  setError,
  records,
  run,
  flow,
  projectID,
  draftControllers,
  undoHistory,
  canvas,
}: CreateCanvasPromptActionsOptions) {
  const applyPromptToNode = async (nodeID: string, promptID: string) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    await draftControllerFor(nodeID).applyServerDraft((expectedRevision) =>
      Nodes.applySavedPrompt(nodeID, expectedRevision, promptID),
    );
    await syncCoordinator.reload(nodeID);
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
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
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
        await Projects.deleteCanvasNodes(projectID, [createdID]).catch(() => {});
        await syncCoordinator.reload().catch(() => {});
        throw cause;
      }
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [createdID]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload(createdID);
    });
  };

  const applyLibraryPrompt = async (prompt: SavedPrompt, nodeID: string | undefined) => {
    if (nodeID) {
      await run(() => applyPromptToNode(nodeID, prompt.id));
      return;
    }
    const center = visibleCanvasCenter(canvas.current);
    await dropSavedPrompt(prompt, undefined, center);
  };
  return { dropSavedPrompt, applyLibraryPrompt };
}

interface CreateCanvasLibraryAssetActionsOptions {
  flow: RefObject<FlowInstance | null>;
  projectID: string;
  syncCoordinator: CanvasSyncCoordinator;
  undoHistory: CanvasUndoHistory;
  showNotice: (text: string) => void;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  canvas: RefObject<HTMLDivElement | null>;
}

function createCanvasLibraryAssetActions({
  flow,
  projectID,
  syncCoordinator,
  undoHistory,
  showNotice,
  isTaskLocked,
  setError,
  records,
  run,
  canvas,
}: CreateCanvasLibraryAssetActionsOptions) {
  const placeProjectAsset = async (
    asset: Asset,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    const placed = await createCanvasNodeFromProjectAsset(asset, point, mediaNodeOffset, {
      screenToFlowPosition: (screenPoint) => flow.current!.screenToFlowPosition(screenPoint),
      createCanvasNode: (kind, flowX, flowY) =>
        Projects.createCanvasNode(projectID, kind, flowX, flowY),
      bindNodeContent: (nodeID, assetID) => Nodes.setNodeContent(nodeID, assetID),
      deleteNodes: (nodeIDs) => Projects.deleteCanvasNodes(projectID, nodeIDs),
      reloadCanvas: (nodeID) => syncCoordinator.reload(nodeID),
      pushUndo: (entry) => undoHistory.push(entry),
      onCommitted: (nodeID) => onCommitted?.(nodeID),
    });
    if (placed.refreshError) {
      showNotice(`素材已添加到画布，但画布刷新失败：${errorMessage(placed.refreshError)}`);
    }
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
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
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
        await syncCoordinator.reload(nodeID);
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
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [created.node.id]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload(created.node.id);
    });
  };

  const addLibraryItemToCanvas = async (item: AssetItem) => {
    const center = visibleCanvasCenter(canvas.current);
    await dropLibraryItem(item, undefined, center);
  };

  const addProjectAssetToCanvas = async (asset: Asset, onCommitted?: ProjectAssetCommit) => {
    const center = visibleCanvasCenter(canvas.current);
    await run(() => placeProjectAsset(asset, center, onCommitted), false);
  };
  return { placeProjectAsset, dropLibraryItem, addLibraryItemToCanvas, addProjectAssetToCanvas };
}

interface CreateCanvasMediaActionsOptions {
  isTaskLocked: (nodeID: string) => boolean;
  undoHistory: CanvasUndoHistory;
  syncCoordinator: CanvasSyncCoordinator;
  flow: RefObject<FlowInstance | null>;
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  projectID: string;
  setError: Dispatch<SetStateAction<string>>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  showNotice: (text: string) => void;
  placeProjectAsset: (
    asset: Asset,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => Promise<void>;
}

function createCanvasMediaActions({
  isTaskLocked,
  undoHistory,
  syncCoordinator,
  flow,
  canvas,
  records,
  projectID,
  setError,
  run,
  showNotice,
  placeProjectAsset,
}: CreateCanvasMediaActionsOptions) {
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
      undoHistory.push(async () => {
        await Nodes.setNodeContent(nodeID, before.current_asset_id);
        await syncCoordinator.reload();
      });
    }
    await syncCoordinator.reload(nodeID);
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
        : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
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
    undoHistory.push(async () => {
      await Projects.deleteCanvasNodes(projectID, [createdID]);
      await syncCoordinator.reload();
    });
    await syncCoordinator.reload(createdID);
  };

  const dropLibraryAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => {
    if (nodeID && isTaskLocked(nodeID)) {
      setError(taskLockedContentMessage);
      throw new Error(taskLockedContentMessage);
    }
    if (!isNodeKind(asset.kind)) {
      throw new Error("该素材不能放入画布");
    }
    if (nodeID) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== asset.kind) {
        throw new Error("请拖入兼容类型的节点");
      }
      if (record.node.current_asset_id) {
        throw new Error("请拖入兼容类型的空节点");
      }
      await run(async () => {
        await Nodes.setNodeContent(nodeID, asset.id);
        onCommitted?.(nodeID);
        try {
          await syncCoordinator.reload(nodeID);
        } catch (cause) {
          showNotice(`素材已绑定，但画布刷新失败：${errorMessage(cause)}`);
        }
      }, false);
      return;
    }

    await run(() => placeProjectAsset(asset, point, onCommitted), false);
  };
  return { replaceMedia, createMedia, importMediaAndBind, dropLibraryAsset };
}

interface CreateCanvasAssetActionsInput {
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  flow: RefObject<FlowInstance | null>;
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  projectID: string;
  undoHistory: CanvasUndoHistory;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
}

interface CanvasAssetActionsResult {
  replaceMedia: (nodeID: string, importSource: () => Promise<Asset>) => Promise<void>;
  createMedia: (
    screenPoint: { x: number; y: number } | undefined,
    importSource: () => Promise<Asset>,
    offset?: { x: number; y: number },
  ) => Promise<void>;
  importMediaAndBind: (
    importSource: () => Promise<Asset>,
    bind: (assetID: string) => Promise<void>,
    rollback?: () => Promise<void>,
  ) => Promise<Asset>;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => void;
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
  ) => Promise<void>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<void>;
}

export function createCanvasAssetActions(
  context: CreateCanvasAssetActionsInput,
): CanvasAssetActionsResult {
  const { setMenu, run, flow, canvas, records, projectID, undoHistory, syncCoordinator } = context;

  const add = (kind: NodeKind, screenPoint?: { x: number; y: number }) => {
    setMenu(null);
    void run(async () => {
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
      const value = await Projects.createCanvasNode(projectID, kind, position.x, position.y);
      undoHistory.push(async () => {
        await Projects.deleteCanvasNodes(projectID, [value.node.id]);
        await syncCoordinator.reload();
      });
      await syncCoordinator.reload();
    });
  };

  const { placeProjectAsset, dropLibraryItem, addLibraryItemToCanvas, addProjectAssetToCanvas } =
    createCanvasLibraryAssetActions(context);

  const { replaceMedia, createMedia, importMediaAndBind, dropLibraryAsset } =
    createCanvasMediaActions({ ...context, placeProjectAsset });

  const { dropSavedPrompt, applyLibraryPrompt } = createCanvasPromptActions(context);
  return {
    replaceMedia,
    createMedia,
    importMediaAndBind,
    add,
    dropLibraryAsset,
    dropLibraryItem,
    dropSavedPrompt,
    addLibraryItemToCanvas,
    addProjectAssetToCanvas,
    applyLibraryPrompt,
  };
}
