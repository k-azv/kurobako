import type { DragPayload, DragState } from "@/features/library/libraryTypes";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback } from "react";
import {
  Library as LibraryService,
  type Asset,
  type AssetItem,
  type Folder,
  type LibrarySnapshot,
  type SavedPrompt,
} from "@/mygo";
import { translateLibraryError } from "@/lib/errorMessages";
import { useLibraryDrag, type LibraryDragCanvasNode } from "./useLibraryDrag";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
import type { UsageReport } from "./libraryTypes";
import { type ProjectAssetDropHandler } from "./libraryPanelTypes";

interface UseLibraryDragActionsOptions {
  setError: Dispatch<SetStateAction<string>>;
  refreshLibrary: () => Promise<void>;
  assetOperations: RefObject<ProjectAssetOperationGate>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: Dispatch<SetStateAction<UsageReport | null>>;
  responseVersion: RefObject<number>;
  onDropAsset: ProjectAssetDropHandler;
  openRef: RefObject<boolean>;
  open: boolean;
  snapshot: LibrarySnapshot;
  canvasNodes: LibraryDragCanvasNode[];
  onDropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onDropPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}

interface LibraryDragActionsResult {
  closeUsage: () => void;
  cancelDrag: () => void;
  drag: DragState | null;
  requestOpenChange: (next: boolean) => void;
  moveItem: (kind: "asset" | "prompt", id: string, folderID: string) => Promise<void>;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  moveFolder: (folder: Folder, parentID: string) => Promise<void>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  dropTargetFolderID: string | null;
}

export function useLibraryDragActions({
  setError,
  refreshLibrary,
  assetOperations,
  usageRef,
  setUsage,
  responseVersion,
  onDropAsset,
  openRef,
  open,
  snapshot,
  canvasNodes,
  onDropLibraryItem,
  onDropPrompt,
  onOpenChange,
}: UseLibraryDragActionsOptions): LibraryDragActionsResult {
  const moveFolder = useCallback(
    async (folder: Folder, parentID: string) => {
      await LibraryService.moveFolder(folder.id, parentID);
      setError("");
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const moveItem = useCallback(
    async (kind: "asset" | "prompt", id: string, folderID: string) => {
      if (kind === "asset") await LibraryService.moveAssetItem(id, folderID);
      else await LibraryService.moveSavedPrompt(id, folderID);
      setError("");
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const beginProjectAssetOperation = useCallback(
    (assetID: string, operation: "add" | "delete") =>
      assetOperations.current.begin(assetID, operation),
    [],
  );

  const closeUsage = useCallback((): void => {
    usageRef.current = null;
    setUsage(null);
  }, []);

  const dropProjectAsset = async (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ): Promise<void> => {
    const session = responseVersion.current;
    const release = beginProjectAssetOperation(asset.id, "add");
    if (!release) throw new Error("该素材正在处理中，请稍后再试");
    try {
      await onDropAsset(asset, nodeID, point, () => {
        if (session === responseVersion.current && openRef.current) requestOpenChange(false);
      });
      if (session === responseVersion.current) setError("");
    } catch (cause) {
      if (session === responseVersion.current && openRef.current) {
        setError(translateLibraryError(cause));
      }
    } finally {
      release();
    }
  };

  const { drag, dropTargetFolderID, beginDrag, cancelDrag } = useLibraryDrag({
    open,
    folders: snapshot.folders,
    canvasNodes,
    onDropProjectAsset: dropProjectAsset,
    onDropLibraryItem,
    onDropPrompt,
    onOrganizeFolder: moveFolder,
    onOrganizeItem: moveItem,
    onCanvasSuccess: (payload) => {
      if (payload.kind === "project-asset") return;
      setError("");
      onOpenChange(false);
    },
    onError: (cause) => setError(translateLibraryError(cause)),
    onOutsideDropWithoutPane: () => setError("请将条目拖到画布内"),
  });

  const requestOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        responseVersion.current += 1;
        cancelDrag();
      }
      onOpenChange(next);
    },
    [cancelDrag, onOpenChange],
  );
  return {
    closeUsage,
    cancelDrag,
    drag,
    requestOpenChange,
    moveItem,
    beginProjectAssetOperation,
    moveFolder,
    beginDrag,
    dropTargetFolderID,
  };
}
