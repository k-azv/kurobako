import { useCallback, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import { type Viewport } from "@xyflow/react";
import { type SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import { type ProjectTaskView, type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { useCanvasViewState, useCanvasGraphState } from "./canvasViewState";
import { useCanvasGraphModel } from "./canvasGraphModel";
import { useCanvasNodeLayers } from "./canvasNodeLayers";
import { createCanvasAssetActions } from "./canvasAssetActions";
import { createCanvasNodeActions } from "./canvasNodeActions";
import { useCanvasInteractions } from "./canvasInteractions";
import { renderCanvas } from "./canvasSurface";
import { useDraftOverwriteUi } from "./useDraftOverwriteUi";

export type { SelectedNodeAnchor };

export interface CanvasProps {
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  registerTaskDraftOpen: (fn: (nodeID: string) => void) => void;
  registerTaskGenerationRetry: (fn: (nodeID: string) => void) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: ReactNode;
}

export function Canvas({
  projectID,
  viewport,
  taskView,
  pendingTaskActions,
  taskActionErrors,
  onTaskAction,
  onDismissTaskActionError,
  onMove,
  registerFlush,
  registerTaskNodeFocus,
  registerTaskDraftOpen,
  registerTaskGenerationRetry,
  onSelectionAnchorChange,
  children,
}: CanvasProps): ReactElement {
  const viewState = useCanvasViewState();
  // 每次失败任务重试递增请求号，配置舱只消费与本节点匹配的最新请求
  const retryRequestSequence = useRef(0);
  const { setConfigurationNode, setGenerationRetryRequest } = viewState;
  useEffect(() => {
    registerTaskDraftOpen((nodeID) => {
      setConfigurationNode(nodeID);
    });
  }, [registerTaskDraftOpen, setConfigurationNode]);
  useEffect(() => {
    registerTaskGenerationRetry((nodeID) => {
      retryRequestSequence.current += 1;
      setConfigurationNode(nodeID);
      setGenerationRetryRequest({
        nodeID,
        requestID: retryRequestSequence.current,
      });
    });
  }, [registerTaskGenerationRetry, setConfigurationNode, setGenerationRetryRequest]);
  const handleRetryRequestHandled = useCallback(
    (requestID: number) => {
      setGenerationRetryRequest((current) => (current?.requestID === requestID ? null : current));
    },
    [setGenerationRetryRequest],
  );
  const graphState = useCanvasGraphState({ ...viewState, onSelectionAnchorChange, taskView });
  const graphModel = useCanvasGraphModel({ ...viewState, ...graphState, taskView, projectID });
  const draftOverwriteUi = useDraftOverwriteUi({
    draftControllerFor: graphModel.draftControllerFor,
    reloadCanvas: (changedNodeID) => graphModel.syncCoordinator.reload(changedNodeID),
    showNotice: graphModel.showNotice,
    setError: viewState.setError,
  });
  const nodeLayers = useCanvasNodeLayers({
    ...viewState,
    ...graphState,
    ...graphModel,
    confirmDraftOverwrite: draftOverwriteUi.confirmDraftOverwrite,
    onDraftApplied: draftOverwriteUi.onDraftApplied,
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
    confirmDraftOverwrite: draftOverwriteUi.confirmDraftOverwrite,
    onDraftApplied: draftOverwriteUi.onDraftApplied,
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
    taskActionErrors,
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
    onDismissTaskActionError,
    generationRetryRequest: viewState.generationRetryRequest,
    onRetryRequestHandled: handleRetryRequestHandled,
    draftOverwriteOverlay: draftOverwriteUi.overlay,
  });
}
