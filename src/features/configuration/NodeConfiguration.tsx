import { type ReactElement } from "react";
import type { NodeKind } from "@/components/nodeKinds";
import { type TaskSummary } from "@/mygo";
import type { NodeDraftController } from "./nodeDraftController";
import { type TaskAction } from "@/lib/taskState";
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
  pendingTaskAction?: TaskAction;
  onTaskAction?: (action: TaskAction, taskID: string) => Promise<void> | void;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush?: (flush: (() => void) | null) => void;
}

export function NodeConfiguration({
  nodeID,
  projectID,
  anchor,
  controller,
  suspended,
  activeTask,
  failureTask,
  pendingTaskAction,
  onTaskAction,
  enqueue,
  close,
  closeCanvasLayer,
  registerPromptEditorFlush,
}: NodeConfigurationProps): ReactElement {
  const lifecycle = useDraftPanelLifecycle({
    controller,
    enqueue,
    close,
    closeCanvasLayer,
    suspended,
  });
  const panelState = useDraftPanelState({ ...lifecycle, anchor, activeTask });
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
    failureTask,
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
        activeTask,
        pendingTaskAction,
        onTaskAction,
        controller,
        projectID,
      })}
    </ConfigurationOptionsProvider>
  );
}
