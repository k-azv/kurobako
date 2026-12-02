import type { OpenProviderManagerOptions } from "@/features/providers/ProviderManagerContext";
import type { WorkspaceSaveStatus } from "@/features/workspace/workspaceSaveCoordinator";
import type { ProjectTaskView, TaskAction } from "@/lib/taskState";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { events, Generation, Projects, type Project, type Viewport } from "@/mygo";
import { ensureMediaOrigin } from "@/features/media/mediaOrigin";
import { useProviderManager } from "@/features/providers/ProviderManagerContext";
import { translateTaskActionError } from "@/lib/errorMessages";
import { executeTaskAction } from "@/lib/taskState";
import { CanvasZoomControls } from "./CanvasZoomControls";
import { TaskListPopover } from "./TaskListPopover";
import { WorkspaceSaveCoordinator, syncWorkspaceProjectChange } from "./workspaceSaveCoordinator";
import { WorkspaceTaskCoordinator } from "./workspaceTaskCoordinator";

declare global {
  interface Window {
    kurobakoFlushPending?: () => Promise<void>;
  }
}

export function Workspace({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}): React.JSX.Element {
  const { openProviderManager } = useProviderManager();
  const [taskListOpen, setTaskListOpen] = useState(false);

  const canvasFlush = useRef<() => Promise<void>>(async () => {});
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const applyViewportRef = useRef<((next: Viewport) => void) | null>(null);
  const focusNodeRef = useRef<((nodeID: string) => void) | null>(null);
  const canvasTaskFocus = useRef<((nodeID: string) => void) | null>(null);

  const saveCoordinator = useMemo(
    () =>
      new WorkspaceSaveCoordinator({
        projectID: project.id,
        initialName: project.name,
        initialViewport: project.viewport,
        renameProject: Projects.renameProject,
        updateViewport: Projects.updateViewport,
        flushCanvas: () => canvasFlush.current(),
        onBack: () => onBackRef.current(),
        onExternalViewport: (next) => applyViewportRef.current?.(next),
        formatError: errorMessage,
      }),
    [project.id],
  );
  const taskCoordinator = useMemo(
    () =>
      new WorkspaceTaskCoordinator({
        projectID: project.id,
        listTasks: (id) => Generation.listProjectTasks(id),
        executeTaskAction: (action, taskID) => executeTaskAction(action, taskID),
        formatError: translateTaskActionError,
      }),
    [project.id],
  );
  const { name, viewport, status, saveError, leaving } = useSyncExternalStore(
    saveCoordinator.subscribe,
    saveCoordinator.getSnapshot,
  );
  const { taskView, pendingTaskActions, taskActionError } = useSyncExternalStore(
    taskCoordinator.subscribe,
    taskCoordinator.getSnapshot,
  );

  const focusTaskNode = useCallback((nodeID: string) => {
    setTaskListOpen(false);
    canvasTaskFocus.current?.(nodeID);
    focusNodeRef.current?.(nodeID);
  }, []);

  const registerNodeFocus = useCallback((fn: (nodeID: string) => void) => {
    focusNodeRef.current = fn;
  }, []);

  const registerTaskNodeFocus = useCallback((fn: (nodeID: string) => void) => {
    canvasTaskFocus.current = fn;
  }, []);

  useWorkspaceSubscriptions(taskCoordinator, project, saveCoordinator);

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
        setTaskListOpen,
        taskCoordinator,
        taskView,
        pendingTaskActions,
        taskActionError,
        focusTaskNode,
      })}

      {renderWorkspaceCanvas({
        project,
        taskView,
        pendingTaskActions,
        taskCoordinator,
        saveCoordinator,
        canvasFlush,
        registerTaskNodeFocus,
        viewport,
        applyViewportRef,
        registerNodeFocus,
      })}
    </main>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "保存失败，请重试";
}

interface RenderWorkspaceCanvasProps {
  project: Project;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskCoordinator: WorkspaceTaskCoordinator;
  saveCoordinator: WorkspaceSaveCoordinator;
  canvasFlush: RefObject<() => Promise<void>>;
  registerTaskNodeFocus: (fn: (nodeID: string) => void) => void;
  viewport: Viewport;
  applyViewportRef: RefObject<((next: Viewport) => void) | null>;
  registerNodeFocus: (fn: (nodeID: string) => void) => void;
}

function renderWorkspaceCanvas({
  project,
  taskView,
  pendingTaskActions,
  taskCoordinator,
  saveCoordinator,
  canvasFlush,
  registerTaskNodeFocus,
  viewport,
  applyViewportRef,
  registerNodeFocus,
}: RenderWorkspaceCanvasProps) {
  return (
    <section className="canvas-frame">
      <Canvas
        projectID={project.id}
        viewport={project.viewport}
        taskView={taskView}
        pendingTaskActions={pendingTaskActions}
        onTaskAction={(action, taskID) => taskCoordinator.runTaskAction(action, taskID)}
        onMove={(_event, next) => saveCoordinator.updateViewport(next)}
        registerFlush={(fn) => {
          canvasFlush.current = fn;
        }}
        registerTaskNodeFocus={registerTaskNodeFocus}
      >
        <CanvasZoomControls
          zoom={viewport.zoom}
          onRegisterViewportSync={(fn) => {
            applyViewportRef.current = fn;
          }}
          onRegisterNodeFocus={registerNodeFocus}
        />
      </Canvas>
    </section>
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
  setTaskListOpen: Dispatch<SetStateAction<boolean>>;
  taskCoordinator: WorkspaceTaskCoordinator;
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionError: string;
  focusTaskNode: (nodeID: string) => void;
}

function renderWorkspaceHUD({
  saveCoordinator,
  leaving,
  name,
  status,
  saveError,
  openProviderManager,
  taskListOpen,
  setTaskListOpen,
  taskCoordinator,
  taskView,
  pendingTaskActions,
  taskActionError,
  focusTaskNode,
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
                onClick={() => void saveCoordinator.flushNow()}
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
        <div className="hud-pill task-hud">
          <TaskListPopover
            open={taskListOpen}
            onOpenChange={(next) => {
              setTaskListOpen(next);
              if (next) {
                taskCoordinator.refreshOnOpen();
              }
            }}
            view={taskView}
            pendingTaskActions={pendingTaskActions}
            error={taskActionError}
            onAction={(action, taskID) => {
              void taskCoordinator.runTaskAction(action, taskID);
            }}
            onDismiss={(taskID) => taskCoordinator.dismissTask(taskID)}
            onClearFinished={() => taskCoordinator.clearFinishedTasks()}
            onFocusNode={focusTaskNode}
          />
        </div>
      </div>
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

  useEffect(() => {
    window.kurobakoFlushPending = () => saveCoordinator.flushForQuit();
    return () => {
      delete window.kurobakoFlushPending;
      saveCoordinator.dispose();
    };
  }, [saveCoordinator]);
}
