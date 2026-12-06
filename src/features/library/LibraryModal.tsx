import { useRef, useState, type ReactElement, type RefObject } from "react";
import { type Asset, type AssetItem, type SavedPrompt } from "@/mygo";
import type { ProjectAssetCommit } from "@/features/canvas/projectAssetPlacement";
import { type LibraryDragCanvasNode } from "./useLibraryDrag";
import { type SelectedNodeInfo, type ProjectAssetDropHandler } from "./libraryPanelTypes";
import type { ApplyPromptOutcome } from "./libraryTypes";
import type { CanvasNodeProjectionMap } from "@/features/canvas/canvasNodeProjection";
import { ProjectAssetOperationGate } from "./projectAssetOperations";
import {
  useLibraryQueries,
  useLibrarySubscriptions,
  useLibraryFiltering,
} from "./libraryPanelData";
import { useLibraryDragActions } from "./libraryPanelDrag";
import { useLibraryState } from "./libraryPanelState";
import { createLibraryActions } from "./libraryPanelActions";
import { createLibraryPanelActions } from "./libraryPanelKeyboard";
import { renderLibrary } from "./libraryPanelView";

export interface LibraryModalProps {
  open: boolean;
  projectID: string;
  selectedNode?: SelectedNodeInfo;
  canvasNodes?: LibraryDragCanvasNode[];
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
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
  ) => Promise<ApplyPromptOutcome>;
  onAddLibraryItem?: (item: AssetItem) => Promise<void>;
  onAddProjectAsset?: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  onApplyPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<ApplyPromptOutcome>;
  onPreview: (asset: Asset) => void;
  onPreviewLibraryItem: (item: AssetItem) => void;
  onSaveAsset: (asset: Asset) => void;
}

/** Explorer-style modal for browsing project/global libraries and dragging items to canvas */
export function LibraryModal(props: LibraryModalProps): ReactElement | null {
  // 保存在途素材删除/添加锁，避免弹窗关闭后丢失互斥保护
  const assetOperations = useRef(new ProjectAssetOperationGate());
  const [rendered, setRendered] = useState(props.open);
  if (props.open && !rendered) {
    setRendered(true);
  }
  if (!rendered) return null;
  return (
    <LibraryModalBody
      {...props}
      assetOperations={assetOperations}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setRendered(false);
      }}
    />
  );
}

interface LibraryModalBodyProps extends LibraryModalProps {
  assetOperations: RefObject<ProjectAssetOperationGate>;
  onOpenChangeComplete: (open: boolean) => void;
}

function LibraryModalBody({
  open,
  projectID,
  selectedNode,
  canvasNodes = [],
  nodeProjection,
  onFocusNode,
  onOpenChange,
  onOpenChangeComplete,
  assetOperations,
  onDropAsset,
  onDropLibraryItem,
  onDropPrompt,
  onAddLibraryItem,
  onAddProjectAsset,
  onApplyPrompt,
  onPreview,
  onPreviewLibraryItem,
  onSaveAsset,
}: LibraryModalBodyProps): ReactElement {
  const state = useLibraryState(open, assetOperations);
  const queries = useLibraryQueries({ ...state, projectID });
  const drag = useLibraryDragActions({
    refreshLibrary: queries.refreshLibrary,
    ...state,
    open,
    onDropAsset,
    canvasNodes,
    onDropLibraryItem,
    onDropPrompt,
    onOpenChange,
  });
  useLibrarySubscriptions({ ...state, ...queries, ...drag, open });
  const listing = useLibraryFiltering(state);
  const actions = createLibraryActions({
    ...state,
    ...queries,
    ...drag,
    ...listing,
    projectID,
    onAddLibraryItem,
    onAddProjectAsset,
    onApplyPrompt,
  });
  const panelActions = createLibraryPanelActions({
    ...state,
    ...drag,
    ...listing,
    ...actions,
    onPreviewLibraryItem,
    onPreview,
    onSaveAsset,
  });
  return renderLibrary({
    ...state,
    ...drag,
    ...listing,
    ...actions,
    ...panelActions,
    onPreviewLibraryItem,
    selectedNode,
    nodeProjection,
    onFocusNode,
    open,
    onOpenChangeComplete,
    onAddLibraryItem,
  });
}
