import type { OpenProviderManagerOptions } from "@/features/providers/ProviderManagerContext";
import type { WorkspaceSaveStatus } from "@/features/workspace/workspaceSaveCoordinator";
import type { ProjectTaskView, TaskAction, TaskActionFailure } from "@/lib/taskState";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  LoaderCircle,
  RotateCcw,
  Server,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { VolumeControl } from "@/features/media/VolumeControl";
import { Canvas } from "@/features/canvas/Canvas";
import { events, Projects, type Project, type TaskSummary, type Viewport } from "@/mygo";
import { ensureMediaOrigin } from "@/features/media/mediaOrigin";
import { useProviderManager } from "@/features/providers/ProviderManagerContext";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import type { CanvasNodeProjectionMap } from "@/features/canvas/canvasNodeProjection";
import { CanvasZoomControls } from "./CanvasZoomControls";
import { TaskListPopover } from "./TaskListPopover";
import { WorkspaceSaveCoordinator, syncWorkspaceProjectChange } from "./workspaceSaveCoordinator";
import { useWorkspaceTasks } from "./useWorkspaceTasks";
import { useWorkspaceSave } from "./useWorkspaceSave";
import type {
  WorkspaceTaskActionResult,
  WorkspaceTaskCoordinator,
} from "./workspaceTaskCoordinator";

export function Workspace({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}): React.JSX.Element {
  const { openProviderManager } = useProviderManager();
  const [taskListOpen, setTaskListOpen] = useState(false);
  const [nodeProjection, setNodeProjection] = useState<CanvasNodeProjectionMap>(() => new Map());
  const focusNodeRef = useRef<((nodeID: string) => void) | null>(null);
  const {
    saveCoordinator,
    name,
    viewport,
    status,
    saveError,
    leaving,
    registerCanvasFlush,
    registerViewportSync,
  } = useWorkspaceSave({ project, onBack });
  const {
    taskCoordinator,
    taskView,
    pendingTaskActions,
    taskActionErrors,
    taskListError,
    registerTaskNodeFocus,
    registerTaskDraftOpen,
    registerTaskGenerationRetry,
    requestTaskAction,
    focusTaskNode: focusTaskNodeInCanvas,
    openTaskDraft: openTaskDraftInCanvas,
    retryTaskGeneration: retryTaskGenerationInCanvas,
    openProvidersFromTask,
    dismissTaskActionError,
    dismissTask,
    clearFinishedTasks,
    abandonTask,
    abandonTaskAction,
    closeAbandonDialog,
    refreshAbandonTask,
    confirmAbandonTask,
  } = useWorkspaceTasks({
    projectID: project.id,
    setTaskListOpen,
    openProviderManager,
  });
  const focusCanvasNode = useCallback((nodeID: string) => {
    focusNodeRef.current?.(nodeID);
  }, []);
  const focusTaskNode = useCallback(
    (nodeID: string) => {
      focusTaskNodeInCanvas(nodeID);
      focusCanvasNode(nodeID);
    },
    [focusCanvasNode, focusTaskNodeInCanvas],
  );
  const openTaskDraft = useCallback(
    (nodeID: string) => {
      openTaskDraftInCanvas(nodeID);
      focusCanvasNode(nodeID);
    },
    [focusCanvasNode, openTaskDraftInCanvas],
  );
  const retryTaskGeneration = useCallback(
    (nodeID: string) => {
      retryTaskGenerationInCanvas(nodeID);
      focusCanvasNode(nodeID);
    },
    [focusCanvasNode, retryTaskGenerationInCanvas],
  );

  const registerNodeFocus = useCallback((fn: (nodeID: string) => void) => {
    focusNodeRef.current = fn;
  }, []);

  useWorkspaceSubscriptions(taskCoordinator, project, saveCoordinator);

  return (
    <WorkspaceView
      project={project}
      viewport={viewport}
      name={name}
      status={status}
      saveError={saveError}
      leaving={leaving}
      openProviderManager={openProviderManager}
      taskListOpen={taskListOpen}
      onTaskListOpenChange={(next) => {
        setTaskListOpen(next);
        if (next) taskCoordinator.refreshOnOpen();
      }}
      taskView={taskView}
      nodeProjection={nodeProjection}
      onNodeProjectionChange={setNodeProjection}
      onFocusCanvasNode={focusCanvasNode}
      pendingTaskActions={pendingTaskActions}
      taskActionErrors={taskActionErrors}
      taskListError={taskListError}
      requestTaskAction={requestTaskAction}
      dismissTaskActionError={dismissTaskActionError}
      dismissTask={dismissTask}
      clearFinishedTasks={clearFinishedTasks}
      focusTaskNode={focusTaskNode}
      openTaskDraft={openTaskDraft}
      retryTaskGeneration={retryTaskGeneration}
      openProvidersFromTask={openProvidersFromTask}
      saveCoordinator={saveCoordinator}
      registerCanvasFlush={registerCanvasFlush}
      registerNodeFocus={registerNodeFocus}
      registerTaskNodeFocus={registerTaskNodeFocus}
      registerTaskDraftOpen={registerTaskDraftOpen}
      registerTaskGenerationRetry={registerTaskGenerationRetry}
      registerViewportSync={registerViewportSync}
      abandonTask={abandonTask}
      abandonTaskAction={abandonTaskAction}
      closeAbandonDialog={closeAbandonDialog}
      refreshAbandonTask={refreshAbandonTask}
      confirmAbandonTask={confirmAbandonTask}
    />
  );
}

interface WorkspaceViewProps {
  project: Project;
  viewport: Viewport;
  name: string;
  status: WorkspaceSaveStatus;
  saveError: string;
  leaving: boolean;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  taskListOpen: boolean;
  onTaskListOpenChange: (open: boolean) => void;
  taskView: ProjectTaskView;
  nodeProjection: CanvasNodeProjectionMap;
  onNodeProjectionChange: (projection: CanvasNodeProjectionMap) => void;
  onFocusCanvasNode: (nodeID: string) => void;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskListError: string;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskDraft: (nodeID: string) => void;
  retryTaskGeneration: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  saveCoordinator: WorkspaceSaveCoordinator;
  registerCanvasFlush: (fn: () => Promise<void>) => void;
  registerNodeFocus: (fn: (nodeID: string) => void) => void;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  registerTaskDraftOpen: (fn: (nodeID: string) => void) => void;
  registerTaskGenerationRetry: (fn: (nodeID: string) => void) => void;
  registerViewportSync: (fn: (next: Viewport) => void) => void;
  abandonTask: TaskSummary | null;
  abandonTaskAction: TaskAction | undefined;
  closeAbandonDialog: () => void;
  refreshAbandonTask: (taskID: string) => Promise<WorkspaceTaskActionResult>;
  confirmAbandonTask: (taskID: string) => Promise<WorkspaceTaskActionResult>;
}

function WorkspaceView({
  project,
  viewport,
  name,
  status,
  saveError,
  leaving,
  openProviderManager,
  taskListOpen,
  onTaskListOpenChange,
  taskView,
  nodeProjection,
  onNodeProjectionChange,
  onFocusCanvasNode,
  pendingTaskActions,
  taskActionErrors,
  taskListError,
  requestTaskAction,
  dismissTaskActionError,
  dismissTask,
  clearFinishedTasks,
  focusTaskNode,
  openTaskDraft,
  retryTaskGeneration,
  openProvidersFromTask,
  saveCoordinator,
  registerCanvasFlush,
  registerNodeFocus,
  registerTaskNodeFocus,
  registerTaskDraftOpen,
  registerTaskGenerationRetry,
  registerViewportSync,
  abandonTask,
  abandonTaskAction,
  closeAbandonDialog,
  refreshAbandonTask,
  confirmAbandonTask,
}: WorkspaceViewProps): React.JSX.Element {
  return (
    <main
      className="workspace"
      data-testid="workspace"
      data-project-id={project.id}
      data-viewport-x={viewport.x.toFixed(4)}
      data-viewport-y={viewport.y.toFixed(4)}
      data-viewport-zoom={viewport.zoom.toFixed(4)}
    >
      {renderWorkspaceHUD({
        saveCoordinator,
        leaving,
        name,
        status,
        saveError,
        openProviderManager,
        taskListOpen,
        onTaskListOpenChange,
        taskView,
        nodeProjection,
        pendingTaskActions,
        taskActionErrors,
        taskListError,
        requestTaskAction,
        dismissTaskActionError,
        dismissTask,
        clearFinishedTasks,
        focusTaskNode,
        openTaskDraft,
        retryTaskGeneration,
        openProvidersFromTask,
      })}

      <section className="canvas-frame">
        <Canvas
          projectID={project.id}
          viewport={project.viewport}
          taskView={taskView}
          onNodeProjectionChange={onNodeProjectionChange}
          onFocusNode={onFocusCanvasNode}
          pendingTaskActions={pendingTaskActions}
          taskActionErrors={taskActionErrors}
          onTaskAction={requestTaskAction}
          onDismissTaskActionError={dismissTaskActionError}
          onMove={(_event, next) => saveCoordinator.updateViewport(next)}
          registerFlush={registerCanvasFlush}
          registerTaskNodeFocus={registerTaskNodeFocus}
          registerTaskDraftOpen={registerTaskDraftOpen}
          registerTaskGenerationRetry={registerTaskGenerationRetry}
        >
          <CanvasZoomControls
            zoom={viewport.zoom}
            onRegisterViewportSync={registerViewportSync}
            onRegisterNodeFocus={registerNodeFocus}
          />
        </Canvas>
      </section>

      <TaskAbandonDialog
        open={abandonTask !== null}
        task={abandonTask}
        pendingAction={abandonTaskAction}
        onClose={closeAbandonDialog}
        onRefresh={refreshAbandonTask}
        onConfirm={confirmAbandonTask}
      />
    </main>
  );
}

interface RenderWorkspaceHUDProps {
  saveCoordinator: WorkspaceSaveCoordinator;
  leaving: boolean;
  name: string;
  status: WorkspaceSaveStatus;
  saveError: string;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  taskListOpen: boolean;
  onTaskListOpenChange: (open: boolean) => void;
  taskView: ProjectTaskView;
  nodeProjection: CanvasNodeProjectionMap;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskListError: string;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskDraft: (nodeID: string) => void;
  retryTaskGeneration: (nodeID: string) => void;
  openProvidersFromTask: () => void;
}

function renderWorkspaceHUD({
  saveCoordinator,
  leaving,
  name,
  status,
  saveError,
  openProviderManager,
  taskListOpen,
  onTaskListOpenChange,
  taskView,
  nodeProjection,
  pendingTaskActions,
  taskActionErrors,
  taskListError,
  requestTaskAction,
  dismissTaskActionError,
  dismissTask,
  clearFinishedTasks,
  focusTaskNode,
  openTaskDraft,
  retryTaskGeneration,
  openProvidersFromTask,
}: RenderWorkspaceHUDProps) {
  return (
    <div className="workspace-hud">
      <div className="hud-pill project-hud">
        <button
          className="hud-icon-button"
          data-testid="back-to-projects"
          type="button"
          onClick={() => void saveCoordinator.leaveToProjects()}
          disabled={leaving}
          aria-label="返回项目列表"
          title="返回项目列表"
        >
          {leaving ? <LoaderCircle className="spin" size={16} /> : <ArrowLeft size={16} />}
        </button>

        <input
          className="project-name-input"
          data-testid="project-name"
          aria-label="项目名称"
          value={name}
          onChange={(event) => saveCoordinator.updateName(event.target.value)}
          onBlur={() => saveCoordinator.commitName()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          maxLength={120}
        />

        <span className="hud-divider" aria-hidden="true" />

        <span
          className="save-status"
          data-testid="save-status"
          data-state={status}
          aria-live="polite"
        >
          {status === "pending" ? (
            <>
              <LoaderCircle className="spin" size={13} />
              待保存
            </>
          ) : null}
          {status === "saved" ? (
            <>
              <Check size={13} />
              已保存
            </>
          ) : null}
          {status === "error" ? (
            <>
              <CircleAlert size={13} />
              <span title={saveError}>保存失败</span>
              <Button
                className="save-retry"
                data-testid="retry-save"
                variant="ghost"
                size="sm"
                onClick={() => void saveCoordinator.retrySave()}
              >
                <RotateCcw size={12} />
                重试
              </Button>
            </>
          ) : null}
        </span>
      </div>

      <div className="workspace-hud-right">
        <button
          className="workspace-provider-trigger"
          data-testid="hud-providers-button"
          type="button"
          onClick={() => openProviderManager()}
        >
          <Server size={13} />
          服务商
        </button>
        <VolumeControl variant="horizontal" testID="hud-volume" />
        {renderTaskHUD({
          taskListOpen,
          onTaskListOpenChange,
          taskView,
          nodeProjection,
          pendingTaskActions,
          taskActionErrors,
          taskListError,
          requestTaskAction,
          dismissTaskActionError,
          dismissTask,
          clearFinishedTasks,
          focusTaskNode,
          openTaskDraft,
          retryTaskGeneration,
          openProvidersFromTask,
        })}
      </div>
    </div>
  );
}

interface RenderTaskHUDProps {
  taskListOpen: boolean;
  onTaskListOpenChange: (open: boolean) => void;
  taskView: ProjectTaskView;
  nodeProjection: CanvasNodeProjectionMap;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskListError: string;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskDraft: (nodeID: string) => void;
  retryTaskGeneration: (nodeID: string) => void;
  openProvidersFromTask: () => void;
}

function renderTaskHUD({
  taskListOpen,
  onTaskListOpenChange,
  taskView,
  nodeProjection,
  pendingTaskActions,
  taskActionErrors,
  taskListError,
  requestTaskAction,
  dismissTaskActionError,
  dismissTask,
  clearFinishedTasks,
  focusTaskNode,
  openTaskDraft,
  retryTaskGeneration,
  openProvidersFromTask,
}: RenderTaskHUDProps): React.JSX.Element {
  return (
    <div className="hud-pill task-hud">
      <TaskListPopover
        open={taskListOpen}
        onOpenChange={onTaskListOpenChange}
        view={taskView}
        pendingTaskActions={pendingTaskActions}
        taskActionErrors={taskActionErrors}
        taskListError={taskListError}
        onAction={requestTaskAction}
        onDismissActionError={dismissTaskActionError}
        onDismiss={dismissTask}
        onClearFinished={clearFinishedTasks}
        onFocusNode={focusTaskNode}
        nodeProjection={nodeProjection}
        onEditDraft={openTaskDraft}
        onRetryGeneration={retryTaskGeneration}
        onOpenProviders={openProvidersFromTask}
      />
    </div>
  );
}

function useWorkspaceSubscriptions(
  taskCoordinator: WorkspaceTaskCoordinator,
  project: Project,
  saveCoordinator: WorkspaceSaveCoordinator,
) {
  useEffect(() => {
    const unsubscribe = events.resourceChanged.on((change) =>
      taskCoordinator.handleResourceChange(change),
    );
    void taskCoordinator.loadTasks();
    return () => {
      unsubscribe();
      taskCoordinator.dispose();
    };
  }, [taskCoordinator]);

  useEffect(() => {
    void ensureMediaOrigin().catch(() => {});
  }, []);

  useEffect(() => {
    return events.resourceChanged.on((change) => {
      void syncWorkspaceProjectChange(change, project.id, saveCoordinator, Projects.getProject);
    });
  }, [project.id, saveCoordinator]);
}
