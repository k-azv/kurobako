import { type ReactElement } from "react";
import { type Asset, type AssetItem, type SavedPrompt } from "@/mygo";
import type { ProjectAssetCommit } from "@/features/canvas/projectAssetPlacement";
import { type LibraryDragCanvasNode } from "./useLibraryDrag";
import { type SelectedNodeInfo, type ProjectAssetDropHandler } from "./libraryPanelTypes";
import { useLibraryData } from "./libraryPanelData";
import { useLibraryState } from "./libraryPanelState";
import { createLibraryActions } from "./libraryPanelActions";
import { createLibraryPanelActions } from "./libraryPanelKeyboard";
import { renderLibrary } from "./libraryPanelView";

export interface LibraryModalProps {
  open: boolean;
  projectID: string;
  selectedNode?: SelectedNodeInfo;
  canvasNodes?: LibraryDragCanvasNode[];
  onOpenChange: (open: boolean) => void;
  onDropAsset: ProjectAssetDropHandler;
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
  onAddLibraryItem?: (item: AssetItem) => Promise<void>;
  onAddProjectAsset?: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<void>;
  onPreview: (asset: Asset) => void;
  onPreviewLibraryItem: (item: AssetItem) => void;
  onSaveAsset: (asset: Asset) => void;
}

/** Explorer-style modal for browsing project/global libraries and dragging items to canvas */
export function LibraryModal({
  open,
  projectID,
  selectedNode,
  canvasNodes = [],
  onOpenChange,
  onDropAsset,
  onDropLibraryItem,
  onDropPrompt,
  onAddLibraryItem,
  onAddProjectAsset,
  onApplyPrompt,
  onPreview,
  onPreviewLibraryItem,
  onSaveAsset,
}: LibraryModalProps): ReactElement {
  const state = useLibraryState({ open });
  const data = useLibraryData({
    ...state,
    projectID,
    onDropAsset,
    open,
    canvasNodes,
    onDropLibraryItem,
    onDropPrompt,
    onOpenChange,
  });
  const actions = createLibraryActions({
    ...state,
    ...data,
    projectID,
    onAddLibraryItem,
    onAddProjectAsset,
    onApplyPrompt,
  });
  const panelActions = createLibraryPanelActions({
    ...state,
    ...data,
    ...actions,
    onPreviewLibraryItem,
    onPreview,
    onSaveAsset,
  });
  return renderLibrary({
    ...state,
    ...data,
    ...actions,
    ...panelActions,
    onPreviewLibraryItem,
    selectedNode,
    open,
    onAddLibraryItem,
  });
}
