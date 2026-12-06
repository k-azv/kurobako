import type { WorkspaceSaveStatus } from "@/features/workspace/workspaceSaveCoordinator";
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
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { events, Projects, type Project, type Viewport } from "@/mygo";
import { ensureMediaOrigin } from "@/features/media/mediaOrigin";
import { useProviderManagerActions } from "@/features/providers/ProviderManagerContext";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import type { CanvasNodeProjectionMap } from "@/features/canvas/canvasNodeProjection";
import type { CanvasReadState } from "@/features/canvas/canvasSyncCoordinator";
import { CanvasZoomControls } from "./CanvasZoomControls";
import { TaskListPopover } from "./TaskListPopover";
import { WorkspaceSaveCoordinator, syncWorkspaceProjectChange } from "./workspaceSaveCoordinator";
import { useWorkspaceTasks, type WorkspaceTasksResult } from "./useWorkspaceTasks";
import { useWorkspaceSave } from "./useWorkspaceSave";
import type { WorkspaceTaskCoordinator } from "./workspaceTaskCoordinator";

export function Workspace({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}): React.JSX.Element {
  const { openProviderManager } = useProviderManagerActions();
  const [taskListOpen, setTaskListOpen] = useState(false);
  const [nodeProjection, setNodeProjection] = useState<CanvasNodeProjectionMap>(() => new Map());
  const [canvasReadState, setCanvasReadState] = useState<CanvasReadState>("loading");
  const workspaceRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<CanvasHandle | null>(null);

  const flushCanvas = useCallback(() => canvasRef.current?.flushPending() ?? Promise.resolve(), []);
  const focusCanvasNode = useCallback(
    (nodeID: string, options?: { openDraft?: boolean }): boolean =>
      canvasRef.current?.focusNode(nodeID, options) ?? false,
    [],
  );
  const focusLibraryNode = useCallback((nodeID: string) => {
    canvasRef.current?.focusNode(nodeID);
  }, []);

  const { saveCoordinator, name, viewport, status, saveError, leaving, registerViewportSync } =
    useWorkspaceSave({ project, onBack, flushCanvas });
  const committedViewportRef = useRef(viewport);
  const liveViewportRef = useRef(viewport);
  if (committedViewportRef.current !== viewport) {
    committedViewportRef.current = viewport;
    liveViewportRef.current = viewport;
  }
  const tasks = useWorkspaceTasks({
    projectID: project.id,
    setTaskListOpen,
    openProviderManager,
    focusCanvasNode,
  });

  const handleViewportMove = useCallback(
    (_event: MouseEvent | TouchEvent | null, next: Viewport) => {
      liveViewportRef.current = next;
      const element = workspaceRef.current;
      if (element) {
        element.dataset.viewportX = next.x.toFixed(4);
        element.dataset.viewportY = next.y.toFixed(4);
        element.dataset.viewportZoom = next.zoom.toFixed(4);
      }
      saveCoordinator.updateViewport(next);
    },
    [saveCoordinator],
  );
  const handleTaskListOpenChange = useCallback(
    (next: boolean) => {
      setTaskListOpen(next);
      if (next) tasks.taskCoordinator.refreshOnOpen();
    },
    [tasks.taskCoordinator],
  );

  useWorkspaceSubscriptions(tasks.taskCoordinator, project, saveCoordinator);

  const displayedViewport = liveViewportRef.current;
  return (
    <main
      ref={workspaceRef}
      className="workspace"
      data-testid="workspace"
      data-project-id={project.id}
      data-viewport-x={displayedViewport.x.toFixed(4)}
      data-viewport-y={displayedViewport.y.toFixed(4)}
      data-viewport-zoom={displayedViewport.zoom.toFixed(4)}
    >
      <div className="workspace-hud">
        <WorkspaceProjectPill
          saveCoordinator={saveCoordinator}
          leaving={leaving}
          name={name}
          status={status}
          saveError={saveError}
        />
        <WorkspaceHudRight
          openProviderManager={openProviderManager}
          taskListOpen={taskListOpen}
          onTaskListOpenChange={handleTaskListOpenChange}
          tasks={tasks}
          nodeProjection={nodeProjection}
          canvasReadState={canvasReadState}
        />
      </div>

      <section className="canvas-frame">
        <Canvas
          ref={canvasRef}
          projectID={project.id}
          viewport={project.viewport}
          taskView={tasks.taskView}
          onNodeProjectionChange={setNodeProjection}
          onCanvasReadStateChange={setCanvasReadState}
          onFocusNode={focusLibraryNode}
          pendingTaskActions={tasks.pendingTaskActions}
          taskActionErrors={tasks.taskActionErrors}
          onTaskAction={tasks.requestTaskAction}
          onDismissTaskActionError={tasks.dismissTaskActionError}
          onMove={handleViewportMove}
        >
          <CanvasZoomControls onRegisterViewportSync={registerViewportSync} />
        </Canvas>
      </section>

      <TaskAbandonDialog
        open={tasks.abandonTask !== null}
        task={tasks.abandonTask}
        pendingAction={tasks.abandonTaskAction}
        onClose={tasks.closeAbandonDialog}
        onRefresh={tasks.refreshAbandonTask}
        onConfirm={tasks.confirmAbandonTask}
      />
    </main>
  );
}

interface WorkspaceHudRightProps {
  openProviderManager: () => void;
  taskListOpen: boolean;
  onTaskListOpenChange: (open: boolean) => void;
  tasks: WorkspaceTasksResult;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
}

function WorkspaceHudRight({
  openProviderManager,
  taskListOpen,
  onTaskListOpenChange,
  tasks,
  nodeProjection,
  canvasReadState,
}: WorkspaceHudRightProps): React.JSX.Element {
  return (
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
      <div className="hud-pill task-hud">
        <TaskListPopover
          open={taskListOpen}
          onOpenChange={onTaskListOpenChange}
          view={tasks.taskView}
          pendingTaskActions={tasks.pendingTaskActions}
          taskActionErrors={tasks.taskActionErrors}
          taskListError={tasks.taskListError}
          onAction={tasks.requestTaskAction}
          onDismissActionError={tasks.dismissTaskActionError}
          onDismiss={tasks.dismissTask}
          onClearFinished={tasks.clearFinishedTasks}
          onFocusNode={tasks.focusTaskNode}
          nodeProjection={nodeProjection}
          canvasReadState={canvasReadState}
          onEditDraft={tasks.openTaskDraft}
          onOpenProviders={tasks.openProvidersFromTask}
        />
      </div>
    </div>
  );
}

interface WorkspaceProjectPillProps {
  saveCoordinator: WorkspaceSaveCoordinator;
  leaving: boolean;
  name: string;
  status: WorkspaceSaveStatus;
  saveError: string;
}

function WorkspaceProjectPill({
  saveCoordinator,
  leaving,
  name,
  status,
  saveError,
}: WorkspaceProjectPillProps): React.JSX.Element {
  return (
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
