import type { ReactElement, ReactNode } from "react";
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
import { useCanvasOnboardingFocus } from "./useCanvasOnboardingFocus";
import { useCanvasTaskRegistration, useTaskRetryRequestHandled } from "./useCanvasTaskRegistration";
import { useCanvasNodeNaming } from "./useCanvasNodeNaming";
import { useCanvasRuntimeRegistrations } from "./useCanvasRuntimeRegistrations";
import type { CanvasNodeProjectionMap } from "./canvasNodeProjection";
import { useCanvasNodeProjection } from "./useCanvasNodeProjection";
import { useMediaExport } from "@/features/media/useMediaExport";
import { projectViewerMedia } from "./canvasViewerProjection";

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
  onNodeProjectionChange: (projection: CanvasNodeProjectionMap) => void;
  onFocusNode: (nodeID: string) => void;
  registerFlush: (fn: () => Promise<void>) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  registerTaskDraftOpen: (fn: (nodeID: string) => void) => void;
  registerTaskGenerationRetry: (fn: (nodeID: string) => void) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: ReactNode;
}

function useCanvasTaskSetup(
  viewState: ReturnType<typeof useCanvasViewState>,
  registerTaskDraftOpen: CanvasProps["registerTaskDraftOpen"],
  registerTaskGenerationRetry: CanvasProps["registerTaskGenerationRetry"],
) {
  const { setConfigurationNode, setGenerationRetryRequest } = viewState;
  useCanvasTaskRegistration({
    setConfigurationNode,
    setGenerationRetryRequest,
    registerTaskDraftOpen,
    registerTaskGenerationRetry,
  });
  return useTaskRetryRequestHandled(setGenerationRetryRequest);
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
  onNodeProjectionChange,
  onFocusNode,
  registerFlush,
  registerTaskNodeFocus,
  registerTaskDraftOpen,
  registerTaskGenerationRetry,
  onSelectionAnchorChange,
  children,
}: CanvasProps): ReactElement {
  const viewState = useCanvasViewState();
  const nodeProjection = useCanvasNodeProjection(viewState.nodes, onNodeProjectionChange);
  const handleRetryRequestHandled = useCanvasTaskSetup(
    viewState,
    registerTaskDraftOpen,
    registerTaskGenerationRetry,
  );
  const graphState = useCanvasGraphState({ ...viewState, onSelectionAnchorChange, taskView });
  const graphModel = useCanvasGraphModel({ ...viewState, ...graphState, taskView, projectID });
  const mediaExport = useMediaExport();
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
  const registerPromptEditorFlush = useCanvasRuntimeRegistrations({
    registerFlush,
    textEditorRef: graphState.textEditorRef,
    saveCoordinator: graphModel.saveCoordinator,
  });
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
    exportCoordinator: mediaExport.coordinator,
  });
  const onboarding = useCanvasOnboardingFocus(
    graphModel.syncCoordinator,
    viewState.nodes,
    viewState.canvas,
  );
  const nodeNaming = useCanvasNodeNaming({
    canvas: viewState.canvas,
    records: graphState.records,
    nodes: viewState.nodes,
    reloadCanvas: (changedNodeID) => graphModel.syncCoordinator.reload(changedNodeID),
    run: nodeLayers.run,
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
    viewer: projectViewerMedia(viewState.viewer, viewState.nodes),
    projectID,
    onTaskAction,
    onDismissTaskActionError,
    generationRetryRequest: viewState.generationRetryRequest,
    onRetryRequestHandled: handleRetryRequestHandled,
    nodeProjection,
    onFocusNode,
    draftOverwriteOverlay: draftOverwriteUi.overlay,
    exportState: mediaExport.state,
    canvasReadState: onboarding.readState,
    onOnboardingNodeCreated: onboarding.setFocusNodeID,
    nodeNameContext: nodeNaming.context,
    renameNodeFromMenu: nodeNaming.renameNodeFromMenu,
  });
}
