import {
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ViewerMedia, ViewerVersionOpen } from "@/features/media/MediaViewer";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import type { CanvasMenu } from "./CanvasContextMenu";
import type { VersionSelectorContextValue } from "./contexts";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "./canvasVersionCoordinator";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type { CanvasNode, NodeVersion, TaskSummary } from "@/mygo";
import {
  configurationTaskActionFeedback,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import { projectViewerVersions } from "./canvasViewerProjection";

export interface UseCanvasVersionContextOptions {
  menu: CanvasMenu | null;
  records: RefObject<CanvasNode[]>;
  draftControllers: RefObject<Map<string, NodeDraftController>>;
  configurationNode: string | null;
  draftControllerFor: (nodeID: string) => NodeDraftController;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  expandedVersionNodeID: string | null;
  setExpandedVersion: (nodeID: string | null) => void;
  requestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  previewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  retryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  retryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  openViewer: (nodeID: string, metadataOpen?: boolean, versionOpen?: ViewerVersionOpen) => void;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  resizeAudioDrawer: (nodeID: string, bottom: number | null) => void;
}

export interface CanvasVersionContextState {
  versionSelectorContext: VersionSelectorContextValue;
  nodeMenuRecord: CanvasNode | undefined;
  configurationController: NodeDraftController | null;
  configurationActiveTask: TaskSummary | undefined;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  configurationTaskActionError: TaskActionFailure | undefined;
  configurationTaskActionErrorTask: TaskSummary | undefined;
  failedDraftControllers: NodeDraftController[];
}

export function useCanvasVersionContext(
  options: UseCanvasVersionContextOptions,
): CanvasVersionContextState {
  const {
    menu,
    records,
    draftControllers,
    configurationNode,
    draftControllerFor,
    taskView,
    pendingTaskActions,
    taskActionErrors,
    expandedVersionNodeID,
  } = options;

  const actionsRef = useRef(options);
  actionsRef.current = options;

  const expandedRef = useRef(expandedVersionNodeID);
  const expandedListenersRef = useRef(new Set<() => void>());
  useEffect(() => {
    if (expandedRef.current === expandedVersionNodeID) return;
    expandedRef.current = expandedVersionNodeID;
    for (const listener of Array.from(expandedListenersRef.current)) {
      listener();
    }
  }, [expandedVersionNodeID]);

  const nodeMenuRecord =
    menu?.kind === "node"
      ? records.current.find((record) => record.node.id === menu.nodeID)
      : undefined;
  const failedDraftControllers = [...draftControllers.current.values()].filter(
    (controller) => controller.snapshot.hasFailure,
  );
  const configurationController = configurationNode ? draftControllerFor(configurationNode) : null;
  const configurationActiveTask = configurationNode
    ? taskView.activeTaskByNode.get(configurationNode)
    : undefined;
  const configurationDisplayTask = configurationNode
    ? taskView.nodeDisplayTaskByNode.get(configurationNode)
    : undefined;
  const configurationFailureTask =
    configurationDisplayTask?.status === "failed" ? configurationDisplayTask : null;
  const configurationTaskFeedback = configurationTaskActionFeedback(
    configurationNode,
    taskView,
    pendingTaskActions,
    taskActionErrors,
  );
  const configurationTaskActionErrorTask = configurationTaskFeedback.error
    ? configurationTaskFeedback.task
    : undefined;
  const configurationPendingTaskAction = configurationTaskFeedback.pendingAction;
  const configurationTaskActionError = configurationTaskFeedback.error;

  // Context 值在画布生命周期内保持恒定引用，展开态由节点级 useSyncExternalStore 细粒度订阅
  const versionSelectorContext = useMemo<VersionSelectorContextValue>(
    () => ({
      subscribeExpanded: (listener) => {
        expandedListenersRef.current.add(listener);
        return () => {
          expandedListenersRef.current.delete(listener);
        };
      },
      getExpandedNodeID: () => expandedRef.current,
      setExpandedNodeID: (nodeID) => actionsRef.current.setExpandedVersion(nodeID),
      onRequestSwitchVersion: (nodeID, version, applyConfig, previewPlan) =>
        actionsRef.current.requestSwitchVersion(nodeID, version, applyConfig, previewPlan),
      onPreviewVersionConfig: (nodeID, versionID) =>
        actionsRef.current.previewVersionConfig(nodeID, versionID),
      onApplyVersionConfig: (nodeID, versionID) =>
        actionsRef.current.applyVersionConfig(nodeID, versionID),
      onDeleteVersion: (nodeID, versionID) =>
        actionsRef.current.deleteGenerationVersion(nodeID, versionID),
      onRetryVersionConfig: (nodeID, version, previewPlan) =>
        actionsRef.current.retryVersionConfig(nodeID, version, previewPlan),
      onRetryVersionCanvasReload: (nodeID) => actionsRef.current.retryVersionCanvasReload(nodeID),
      onOpenVersionViewer: (nodeID, versionID, versions, selectedVersionID, returnFocus) =>
        actionsRef.current.openViewer(nodeID, false, {
          versionID,
          versions,
          selectedVersionID,
          returnFocus,
        }),
      onVersionListChange: (nodeID, versions) => {
        actionsRef.current.setViewer((current) => projectViewerVersions(current, nodeID, versions));
      },
      onAudioDrawerResize: (nodeID, bottom) => actionsRef.current.resizeAudioDrawer(nodeID, bottom),
    }),
    [],
  );

  return {
    versionSelectorContext,
    nodeMenuRecord,
    configurationController,
    configurationActiveTask,
    configurationFailureTask,
    configurationPendingTaskAction,
    configurationTaskActionError,
    configurationTaskActionErrorTask,
    failedDraftControllers,
  };
}
