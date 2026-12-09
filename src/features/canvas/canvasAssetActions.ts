import type { Dispatch, RefObject, SetStateAction } from "react";
import { api, type Asset, type AssetItem, type CanvasNode, type SavedPrompt } from "@/api/client";
import { enqueueEntityWrite, flushAllEntityWriters } from "@/api/useEntityWriter";
import { CanvasSyncCoordinator } from "./canvasSyncCoordinator";
import { type CanvasMenu } from "./CanvasContextMenu";
import { createCanvasNodeFromProjectAsset, type ProjectAssetCommit } from "./projectAssetPlacement";
import type { NodeKind } from "@/components/nodeKinds";
import type { DraftApplicationReceipt } from "@/features/configuration/DraftOverwriteDialog";
import {
  isDraftPreviewConflict,
  type DraftOverwritePreview,
} from "@/features/configuration/draftOverwrite";
import type { ApplyPromptOutcome } from "@/features/library/libraryTypes";
import { type FlowInstance } from "./canvasViewState";
import { taskLockedContentMessage, errorMessage } from "./canvasActionErrors";
import {
  clipboardMediaFileName,
  uploadCanvasNodeMedia,
  uploadEmptyNodeMedia,
  uploadNodeMedia,
} from "@/features/media/mediaAssets";
import {
  assertDraftPreviewCurrent,
  loadSavedPromptDraftPreviewPlan,
  prepareStableDraft,
} from "./draftOverwritePreview";
import {
  mediaNodeOffset,
  visibleCanvasCenter,
  isNodeKind,
  defaultNodePlacement,
} from "./canvasPlacement";

export type LocalMediaSource =
  | { kind: "path"; path: string }
  | { kind: "file"; file: File; clipboard?: boolean };

interface CreateCanvasPromptActionsOptions {
  isTaskLocked: (nodeID: string) => boolean;
  syncCoordinator: CanvasSyncCoordinator;
  setError: Dispatch<SetStateAction<string>>;
  records: RefObject<CanvasNode[]>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  flow: RefObject<FlowInstance | null>;
  projectID: string;
  canvas: RefObject<HTMLDivElement | null>;
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (receipt: DraftApplicationReceipt) => void;
  showNotice: (text: string) => void;
}

function createCanvasPromptActions({
  isTaskLocked,
  syncCoordinator,
  setError,
  records,
  run,
  flow,
  projectID,
  canvas,
  confirmDraftOverwrite,
  onDraftApplied,
  showNotice,
}: CreateCanvasPromptActionsOptions) {
  const applyPromptToNode = async (
    nodeID: string,
    prompt: SavedPrompt,
  ): Promise<ApplyPromptOutcome> => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    while (true) {
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record) throw new Error("目标节点已不存在");
      const draft = await prepareStableDraft(
        nodeID,
        () => flushAllEntityWriters(),
        api.nodes.getNodeDraft,
      );
      const plan = await loadSavedPromptDraftPreviewPlan({
        nodeKind: record.node.type,
        draft,
        prompt,
      });
      if (plan.preview) {
        const confirmed = await confirmDraftOverwrite(plan.preview);
        if (!confirmed) return "cancelled";
      }
      try {
        await enqueueEntityWrite(nodeID, async () => {
          await assertDraftPreviewCurrent(nodeID, plan.basis, api.nodes.getNodeDraft);
          await api.nodes.applySavedPrompt(nodeID, plan.basis.revision, prompt.id);
        });
        onDraftApplied({
          nodeID,
          label: `已应用提示词「${prompt.name}」到草稿`,
        });
        await syncCoordinator.reload(nodeID);
        return "applied";
      } catch (cause) {
        if (isDraftPreviewConflict(cause)) {
          continue;
        }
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
        setError(taskLockedContentMessage);
        throw new Error(taskLockedContentMessage);
      }
      const record = records.current.find((candidate) => candidate.node.id === nodeID);
      if (!record || record.node.type !== prompt.node_kind) {
        throw new Error("请拖入兼容类型的节点");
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
        await syncCoordinator.reload(created.node.id);
      } catch (cause) {
        showNotice(`提示词节点已添加到画布，但画布刷新失败：${errorMessage(cause)}`);
      }
      return "applied" as const;
    });
  };

  const applyLibraryPrompt = async (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ): Promise<ApplyPromptOutcome> => {
    if (nodeID) {
      return run(() => applyPromptToNode(nodeID, prompt));
    }
    const center = visibleCanvasCenter(canvas.current);
    return dropSavedPrompt(prompt, undefined, center);
  };
  return { dropSavedPrompt, applyLibraryPrompt };
}

interface CreateCanvasLibraryAssetActionsOptions {
  flow: RefObject<FlowInstance | null>;
  projectID: string;
  syncCoordinator: CanvasSyncCoordinator;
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
      createCanvasNodeFromAsset: (assetID, flowX, flowY) =>
        api.projects.createCanvasNodeFromAsset(projectID, assetID, flowX, flowY),
      reloadCanvas: (nodeID) => syncCoordinator.reload(nodeID),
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
          await api.nodes.fillEmptyTextNodeFromLibraryItem(nodeID, item.id);
        } else {
          if (!item.blob_id) throw new Error("媒体条目缺少可用文件");
          await api.nodes.fillEmptyNodeFromLibraryItem(nodeID, item.id);
        }
        await syncCoordinator.reload(nodeID);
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

function createCanvasMediaActions({
  isTaskLocked,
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
  const replaceMedia = async (nodeID: string, source: LocalMediaSource) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    await replaceNodeMedia(nodeID, source);
    await syncCoordinator.reload(nodeID);
  };
  const createMedia = async (
    screenPoint: { x: number; y: number } | undefined,
    source: LocalMediaSource,
    offset = { x: 0, y: 0 },
  ): Promise<string> => {
    const position = screenPoint
      ? flow.current!.screenToFlowPosition(screenPoint)
      : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
    const createdID = await createNodeFromMedia(
      projectID,
      source,
      position.x + offset.x,
      position.y + offset.y,
    );
    await syncCoordinator.reload(createdID);
    return createdID;
  };
  const fillEmptyMedia = async (nodeID: string, source: LocalMediaSource) => {
    if (isTaskLocked(nodeID)) {
      throw new Error(taskLockedContentMessage);
    }
    await fillEmptyNodeWithMedia(nodeID, source);
    await syncCoordinator.reload(nodeID);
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
        await api.nodes.fillEmptyNodeFromAsset(nodeID, asset.id);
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
  return { replaceMedia, createMedia, fillEmptyMedia, dropLibraryAsset };
}

interface CreateCanvasAssetActionsInput {
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  flow: RefObject<FlowInstance | null>;
  canvas: RefObject<HTMLDivElement | null>;
  records: RefObject<CanvasNode[]>;
  projectID: string;
  syncCoordinator: CanvasSyncCoordinator;
  showNotice: (text: string) => void;
  isTaskLocked: (nodeID: string) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  confirmDraftOverwrite: (preview: DraftOverwritePreview) => Promise<boolean>;
  onDraftApplied: (receipt: DraftApplicationReceipt) => void;
}

interface CanvasAssetActionsResult {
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
  const { setMenu, run, flow, canvas, records, projectID, syncCoordinator } = context;

  const add = (kind: NodeKind, screenPoint?: { x: number; y: number }): Promise<string | null> => {
    setMenu(null);
    return run(async () => {
      const position = screenPoint
        ? flow.current!.screenToFlowPosition(screenPoint)
        : defaultNodePlacement(flow.current!, canvas.current, records.current.length);
      const value = await api.projects.createCanvasNode(projectID, kind, position.x, position.y);
      await syncCoordinator.reload();
      return value.node.id;
    }).catch(() => null);
  };

  const { placeProjectAsset, dropLibraryItem, addLibraryItemToCanvas, addProjectAssetToCanvas } =
    createCanvasLibraryAssetActions(context);

  const { replaceMedia, createMedia, fillEmptyMedia, dropLibraryAsset } = createCanvasMediaActions({
    ...context,
    placeProjectAsset,
  });

  const { dropSavedPrompt, applyLibraryPrompt } = createCanvasPromptActions(context);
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
