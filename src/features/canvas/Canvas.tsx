import { useCallback, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import { type Viewport } from "@xyflow/react";
import { type SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import { type ProjectTaskView, type TaskAction } from "@/lib/taskState";
import { useCanvasViewState, useCanvasGraphState } from "./canvasViewState";
import { useCanvasGraphModel } from "./canvasGraphModel";
import { useCanvasNodeLayers } from "./canvasNodeLayers";
import { createCanvasAssetActions } from "./canvasAssetActions";
import { createCanvasNodeActions } from "./canvasNodeActions";
import { useCanvasInteractions } from "./canvasInteractions";
import { renderCanvas } from "./canvasSurface";

export type { SelectedNodeAnchor };

export interface CanvasProps {
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: ReactNode;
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
}: CanvasProps): ReactElement {
  const viewState = useCanvasViewState();
  const graphState = useCanvasGraphState({ ...viewState, onSelectionAnchorChange, taskView });
  const graphModel = useCanvasGraphModel({ ...viewState, ...graphState, taskView, projectID });
  const nodeLayers = useCanvasNodeLayers({
    ...viewState,
    ...graphState,
    ...graphModel,
    registerTaskNodeFocus,
    viewport,
  });
  const promptEditorFlush = useRef<(() => void) | null>(null);
  const { textEditorRef } = graphState;
  const { saveCoordinator } = graphModel;
  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlush.current = flush;
  }, []);
  useEffect(() => {
    registerFlush(async () => {
      // 编辑器先提交仍在输入中的内容，保存协调器才能读取最新值
      promptEditorFlush.current?.();
      textEditorRef.current?.flushPendingComposition();
      await saveCoordinator.flushPending();
    });
  }, [registerFlush, textEditorRef, saveCoordinator]);

  const assetActions = createCanvasAssetActions({
    ...viewState,
    ...graphState,
    ...graphModel,
    ...nodeLayers,
    projectID,
  });
  const nodeActions = createCanvasNodeActions({
    ...viewState,
    ...graphState,
    ...graphModel,
    ...nodeLayers,
    ...assetActions,
    projectID,
  });
  const interactions = useCanvasInteractions({
    ...viewState,
    ...graphState,
    ...graphModel,
    ...nodeLayers,
    ...assetActions,
    ...nodeActions,
    projectID,
    taskView,
    pendingTaskActions,
  });
  return renderCanvas({
    ...viewState,
    ...graphState,
    ...graphModel,
    ...nodeLayers,
    ...assetActions,
    ...nodeActions,
    ...interactions,
    registerPromptEditorFlush,
    viewport,
    onMove,
    children,
    projectID,
    onTaskAction,
  });
}
