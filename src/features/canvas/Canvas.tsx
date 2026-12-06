import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { type Viewport } from "@xyflow/react";
import { type SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import { type ProjectTaskView, type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { focusConnectedElement } from "@/lib/focus";
import { useCanvasViewState, useCanvasGraphState } from "./canvasViewState";
import { useCanvasGraphModel } from "./canvasGraphModel";
import { useCanvasNodeLayers } from "./canvasNodeLayers";
import { createCanvasAssetActions } from "./canvasAssetActions";
import { createCanvasNodeActions } from "./canvasNodeActions";
import { useCanvasInteractions } from "./canvasInteractions";
import { renderCanvas } from "./canvasSurface";
import { useDraftOverwriteUi } from "./useDraftOverwriteUi";
import { useCanvasOnboardingFocus } from "./useCanvasOnboardingFocus";
import { useCanvasNodeNaming } from "./useCanvasNodeNaming";
import type { CanvasReadState } from "./canvasSyncCoordinator";
import type { CanvasNodeProjectionMap } from "./canvasNodeProjection";
import { useCanvasNodeProjection } from "./useCanvasNodeProjection";
import { useMediaExport } from "@/features/media/useMediaExport";
import { projectViewerMedia } from "./canvasViewerProjection";

export type { SelectedNodeAnchor };

export interface CanvasHandle {
  focusNode: (nodeID: string, options?: { openDraft?: boolean }) => boolean;
  flushPending: () => Promise<void>;
}

export interface CanvasProps {
  ref?: Ref<CanvasHandle>;
  projectID: string;
  viewport: Viewport;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  onNodeProjectionChange: (projection: CanvasNodeProjectionMap) => void;
  onCanvasReadStateChange: (state: CanvasReadState) => void;
  onFocusNode: (nodeID: string) => void;
  onSelectionAnchorChange?: (anchor: SelectedNodeAnchor | null) => void;
  children: ReactNode;
}

function useCanvasImperativeHandle({
  ref,
  flow,
  canvas,
  setConfigurationNode,
  openConfigurationNode,
  replaceNodes,
  textEditorRef,
  saveCoordinator,
  promptEditorFlushRef,
}: {
  ref: Ref<CanvasHandle> | undefined;
  flow: ReturnType<typeof useCanvasViewState>["flow"];
  canvas: ReturnType<typeof useCanvasViewState>["canvas"];
  setConfigurationNode: ReturnType<typeof useCanvasViewState>["setConfigurationNode"];
  openConfigurationNode: (nodeID: string) => void;
  replaceNodes: ReturnType<typeof useCanvasGraphModel>["replaceNodes"];
  textEditorRef: ReturnType<typeof useCanvasGraphState>["textEditorRef"];
  saveCoordinator: ReturnType<typeof useCanvasGraphModel>["saveCoordinator"];
  promptEditorFlushRef: React.RefObject<(() => void) | null>;
}) {
  useImperativeHandle(
    ref,
    () => ({
      focusNode: (nodeID, options) => {
        const instance = flow.current;
        const node = instance?.getNode(nodeID);
        if (!instance || !node) return false;
        const width = node.measured?.width ?? node.width ?? 224;
        const height = node.measured?.height ?? node.height ?? 126;
        if (options?.openDraft) {
          openConfigurationNode(nodeID);
        } else {
          setConfigurationNode((current) => (current === nodeID ? current : null));
        }
        replaceNodes((current) =>
          current.map((value) => {
            const selected = value.id === nodeID;
            return value.selected === selected ? value : { ...value, selected };
          }),
        );
        void instance.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
          zoom: instance.getZoom(),
          duration: 260,
        });
        // 选中态提交后再聚焦，确保主卡已按目标节点更新
        requestAnimationFrame(() => {
          const cards = canvas.current?.querySelectorAll<HTMLElement>("[data-canvas-main-card]");
          const card = cards
            ? [...cards].find((element) => element.dataset.canvasMainCard === nodeID)
            : null;
          focusConnectedElement(card ?? null);
        });
        return true;
      },
      flushPending: async () => {
        // 编辑器先提交仍在输入中的内容，保存协调器才能读取最新值
        promptEditorFlushRef.current?.();
        textEditorRef.current?.flushPendingComposition();
        await saveCoordinator.flushPending();
      },
    }),
    [
      canvas,
      flow,
      openConfigurationNode,
      promptEditorFlushRef,
      replaceNodes,
      saveCoordinator,
      setConfigurationNode,
      textEditorRef,
    ],
  );
}

export const Canvas = memo(function Canvas(props: CanvasProps): ReactElement {
  const {
    ref,
    projectID,
    viewport,
    taskView,
    pendingTaskActions,
    taskActionErrors,
    onTaskAction,
    onDismissTaskActionError,
    onMove,
    onNodeProjectionChange,
    onCanvasReadStateChange,
    onFocusNode,
    onSelectionAnchorChange,
    children,
  } = props;
  const viewState = useCanvasViewState();
  const nodeProjection = useCanvasNodeProjection(viewState.nodes, onNodeProjectionChange);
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
    viewport,
  });
  const promptEditorFlushRef = useRef<(() => void) | null>(null);
  const registerPromptEditorFlush = useCallback((flush: (() => void) | null) => {
    promptEditorFlushRef.current = flush;
  }, []);

  useCanvasImperativeHandle({
    ref,
    flow: viewState.flow,
    canvas: viewState.canvas,
    setConfigurationNode: viewState.setConfigurationNode,
    openConfigurationNode: nodeLayers.openConfigurationNode,
    replaceNodes: graphModel.replaceNodes,
    textEditorRef: graphState.textEditorRef,
    saveCoordinator: graphModel.saveCoordinator,
    promptEditorFlushRef,
  });

  const shared = { ...viewState, ...graphState, ...graphModel, ...nodeLayers };
  const assetActions = createCanvasAssetActions({
    ...shared,
    projectID,
    confirmDraftOverwrite: draftOverwriteUi.confirmDraftOverwrite,
    onDraftApplied: draftOverwriteUi.onDraftApplied,
  });
  const nodeActions = createCanvasNodeActions({
    ...shared,
    ...assetActions,
    projectID,
    exportCoordinator: mediaExport.coordinator,
  });
  const onboarding = useCanvasOnboardingFocus(
    graphModel.syncCoordinator,
    viewState.nodes,
    viewState.canvas,
  );
  useEffect(() => {
    onCanvasReadStateChange(onboarding.readState);
  }, [onCanvasReadStateChange, onboarding.readState]);
  const nodeNaming = useCanvasNodeNaming({
    canvas: viewState.canvas,
    records: graphState.records,
    nodes: viewState.nodes,
    reloadCanvas: (changedNodeID) => graphModel.syncCoordinator.reload(changedNodeID),
    run: nodeLayers.run,
  });
  const interactions = useCanvasInteractions({
    ...shared,
    ...assetActions,
    ...nodeActions,
    projectID,
    taskView,
    pendingTaskActions,
    taskActionErrors,
  });
  return renderCanvas({
    ...shared,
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
    nodeProjection,
    onFocusNode,
    draftOverwriteOverlay: draftOverwriteUi.overlay,
    exportState: mediaExport.state,
    canvasReadState: onboarding.readState,
    onOnboardingNodeCreated: onboarding.setFocusNodeID,
    nodeNameContext: nodeNaming.context,
    renameNodeFromMenu: nodeNaming.renameNodeFromMenu,
  });
});
