import { useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";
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

export function useCanvasVersionContext({
  menu,
  records,
  draftControllers,
  configurationNode,
  draftControllerFor,
  taskView,
  pendingTaskActions,
  taskActionErrors,
  expandedVersionNodeID,
  setExpandedVersion,
  requestSwitchVersion,
  previewVersionConfig,
  applyVersionConfig,
  deleteGenerationVersion,
  retryVersionConfig,
  retryVersionCanvasReload,
  openViewer,
  setViewer,
  resizeAudioDrawer,
}: UseCanvasVersionContextOptions): CanvasVersionContextState {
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
  const versionSelectorContext = useMemo(
    () => ({
      expandedNodeID: expandedVersionNodeID,
      setExpandedNodeID: setExpandedVersion,
      onRequestSwitchVersion: requestSwitchVersion,
      onPreviewVersionConfig: previewVersionConfig,
      onApplyVersionConfig: applyVersionConfig,
      onDeleteVersion: deleteGenerationVersion,
      onRetryVersionConfig: retryVersionConfig,
      onRetryVersionCanvasReload: retryVersionCanvasReload,
      onOpenVersionViewer: (
        nodeID: string,
        versionID: string,
        versions: NodeVersion[],
        selectedVersionID: string,
        returnFocus: HTMLElement | null,
      ) => openViewer(nodeID, false, { versionID, versions, selectedVersionID, returnFocus }),
      onVersionListChange: (nodeID: string, versions: NodeVersion[]) => {
        setViewer((current) => projectViewerVersions(current, nodeID, versions));
      },
      onAudioDrawerResize: resizeAudioDrawer,
    }),
    [
      applyVersionConfig,
      deleteGenerationVersion,
      expandedVersionNodeID,
      openViewer,
      previewVersionConfig,
      requestSwitchVersion,
      retryVersionCanvasReload,
      retryVersionConfig,
      resizeAudioDrawer,
      setViewer,
      setExpandedVersion,
    ],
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
