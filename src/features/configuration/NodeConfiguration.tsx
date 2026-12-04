import { useContext, type ReactElement } from "react";
import type { NodeKind } from "@/components/nodeKinds";
import { type TaskSummary } from "@/mygo";
import { NodeNameContext } from "@/features/canvas/contexts";
import type { NodeDraftController } from "./nodeDraftController";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { useDraftPanelLifecycle, useDraftPanelState } from "./configurationPanelState";
import { useDraftPanelEditing } from "./configurationDraftEditing";
import { useDraftPanelReferenceActions } from "./configurationReferenceActions";
import { createDraftPanelActions } from "./configurationModelActions";
import { ConfigurationOptionsProvider } from "./configurationOptions";
import { renderNodeConfiguration } from "./configurationPanelView";

export interface SelectedNodeAnchor {
  nodeID: string;
  type: NodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
  drawerBottom?: number;
}

interface NodeConfigurationProps {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  controller: NodeDraftController;
  suspended: boolean;
  activeTask?: TaskSummary;
  failureTask: TaskSummary | null;
  taskActionError?: TaskActionFailure;
  taskActionErrorTask?: TaskSummary;
  onTaskActionErrorDismiss?: (taskID: string) => void;
  pendingTaskAction?: TaskAction;
  onTaskAction?: (action: TaskAction, taskID: string) => Promise<void> | void;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush?: (flush: (() => void) | null) => void;
}

function ignoreTaskActionErrorDismiss() {}

export function NodeConfiguration({
  nodeID,
  projectID,
  anchor,
  controller,
  suspended,
  activeTask,
  failureTask,
  taskActionError,
  taskActionErrorTask,
  onTaskActionErrorDismiss = ignoreTaskActionErrorDismiss,
  pendingTaskAction,
  onTaskAction,
  enqueue,
  close,
  closeCanvasLayer,
  registerPromptEditorFlush,
}: NodeConfigurationProps): ReactElement {
  const nodeNames = useContext(NodeNameContext);
  const lifecycle = useDraftPanelLifecycle({
    controller,
    enqueue,
    close,
    closeCanvasLayer,
    suspended,
  });
  const panelState = useDraftPanelState({ ...lifecycle, anchor, activeTask });
  const targetNodeName = nodeNames.nameFor(nodeID) ?? panelState.node?.name ?? "";
  const editing = useDraftPanelEditing({
    ...lifecycle,
    ...panelState,
    controller,
    nodeID,
    suspended,
    registerPromptEditorFlush,
  });
  const references = useDraftPanelReferenceActions({
    ...lifecycle,
    ...panelState,
    ...editing,
    anchor,
    controller,
    nodeID,
    projectID,
  });
  const actions = createDraftPanelActions({
    ...lifecycle,
    ...panelState,
    ...editing,
    ...references,
    enqueue,
    controller,
    nodeID,
    activeTask,
  });
  return (
    <ConfigurationOptionsProvider>
      {renderNodeConfiguration({
        ...lifecycle,
        ...panelState,
        ...editing,
        ...references,
        ...actions,
        anchorCenterX: anchor.centerX,
        suspended,
        nodeID,
        targetNodeName,
        activeTask,
        failureTask,
        taskActionError,
        taskActionErrorTask,
        onTaskActionErrorDismiss,
        pendingTaskAction,
        onTaskAction,
        controller,
        projectID,
      })}
    </ConfigurationOptionsProvider>
  );
}
