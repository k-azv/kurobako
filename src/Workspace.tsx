import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Panel,
  useReactFlow,
  type Viewport as FlowViewport,
} from "@xyflow/react";
import {
  AudioLines,
  ArrowLeft,
  Check,
  ChevronDown,
  CircleAlert,
  FileText,
  Film,
  ImageIcon,
  ListTodo,
  LoaderCircle,
  Minus,
  Plus,
  RotateCcw,
  Scan,
  Server,
  XIcon,
} from "./components/ui/icons";
import { Button } from "./components/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "./components/ui/collapsible";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "./components/ui/popover";
import { VolumeControl } from "./components/ui/volume-control";
import { Canvas } from "./Canvas";
import {
  events,
  Generation,
  Projects,
  type Project,
  type TaskSummary,
  type Viewport,
} from "./mygo";
import { ensureMediaOrigin } from "./mediaOrigin";
import { ProviderManagerDialog } from "./components/providers/ProviderManagerDialog";
import { translateTaskActionError } from "./errorMessages";
import {
  TASK_ACTION_LABELS,
  deriveProjectTaskView,
  executeTaskAction,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskAllowedActions,
  taskProgressPercent,
  taskStatusLabel,
  type ProjectTaskView,
  type TaskAction,
} from "./taskState";

type SaveStatus = "pending" | "saved" | "error";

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
}) {
  const [name, setName] = useState(project.name);
  const [viewport, setViewport] = useState<Viewport>(project.viewport);
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [saveError, setSaveError] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [dismissedTaskIDs, setDismissedTaskIDs] = useState<Set<string>>(
    () => new Set(),
  );
  const [taskListOpen, setTaskListOpen] = useState(false);
  const [taskActionError, setTaskActionError] = useState("");
  const [pendingTaskActions, setPendingTaskActions] = useState<
    Record<string, TaskAction>
  >({});

  const canvasFlush = useRef<() => Promise<void>>(async () => {});
  const nameRef = useRef(project.name);
  const viewportRef = useRef(project.viewport);
  const persisted = useRef({
    name: project.name,
    viewport: project.viewport,
  });
  const revision = useRef(0);
  const savedRevision = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSave = useRef<Promise<boolean> | null>(null);
  const rerun = useRef(false);
  const applyViewportRef = useRef<((next: Viewport) => void) | null>(null);
  const focusNodeRef = useRef<((nodeID: string) => void) | null>(null);
  const canvasTaskFocus = useRef<((nodeID: string) => void) | null>(null);
  const taskLoadSequence = useRef(0);
  const taskLoadOwnsError = useRef(false);
  const taskActionInFlight = useRef(new Map<string, TaskAction>());

  const saveSnapshot = useCallback(async () => {
    const currentRevision = revision.current;
    const nextName = nameRef.current;
    const nextViewport = viewportRef.current;
    setStatus("pending");

    try {
      if (nextName !== persisted.current.name) {
        const renamed = await Projects.renameProject(project.id, nextName);
        persisted.current.name = renamed.name;
        if (nameRef.current === nextName) {
          nameRef.current = renamed.name;
          setName(renamed.name);
        }
      }
      if (!sameViewport(nextViewport, persisted.current.viewport)) {
        const updated = await Projects.updateViewport(project.id, nextViewport);
        persisted.current.viewport = updated.viewport;
      }
      if (
        nameRef.current !== persisted.current.name ||
        !sameViewport(viewportRef.current, persisted.current.viewport)
      ) {
        rerun.current = true;
      }
      savedRevision.current = currentRevision;
      setSaveError("");
      setStatus(
        revision.current === currentRevision && !rerun.current
          ? "saved"
          : "pending",
      );
      return true;
    } catch (cause) {
      setSaveError(errorMessage(cause));
      setStatus("error");
      return false;
    }
  }, [project.id]);

  const flushNow = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    while (true) {
      if (activeSave.current) {
        rerun.current = true;
      }
      const save = activeSave.current ?? saveSnapshot();
      activeSave.current = save;
      const saved = await save;
      if (activeSave.current === save) {
        activeSave.current = null;
      }
      if (!saved) {
        return false;
      }
      if (!rerun.current && revision.current === savedRevision.current) {
        return true;
      }
      rerun.current = false;
    }
  }, [saveSnapshot]);

  const markDirty = useCallback(() => {
    revision.current += 1;
    setStatus("pending");
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
    }
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void flushNow();
    }, 420);
  }, [flushNow]);

  const loadTasks = useCallback(async () => {
    const sequence = ++taskLoadSequence.current;
    try {
      const latest = await Generation.listProjectTasks(project.id);
      if (sequence === taskLoadSequence.current) {
        setTasks(latest);
        if (taskLoadOwnsError.current) {
          taskLoadOwnsError.current = false;
          setTaskActionError("");
        }
      }
    } catch (cause) {
      if (sequence === taskLoadSequence.current) {
        taskLoadOwnsError.current = true;
        setTaskActionError(translateTaskActionError(cause));
      }
    }
  }, [project.id]);

  const taskView = useMemo(
    () => deriveProjectTaskView(tasks, dismissedTaskIDs),
    [dismissedTaskIDs, tasks],
  );

  const runTaskAction = useCallback(
    async (action: TaskAction, taskID: string) => {
      if (taskActionInFlight.current.has(taskID)) {
        return;
      }
      taskActionInFlight.current.set(taskID, action);
      taskLoadOwnsError.current = false;
      setPendingTaskActions(
        Object.fromEntries(taskActionInFlight.current.entries()),
      );
      setTaskActionError("");
      try {
        const updated = await executeTaskAction(action, taskID);
        setTasks((current) =>
          current.some((task) => task.id === updated.id)
            ? current.map((task) =>
                task.id === updated.id ? updated : task,
              )
            : [updated, ...current],
        );
      } catch (cause) {
        setTaskActionError(translateTaskActionError(cause));
      } finally {
        taskActionInFlight.current.delete(taskID);
        setPendingTaskActions(
          Object.fromEntries(taskActionInFlight.current.entries()),
        );
        void loadTasks();
      }
    },
    [loadTasks],
  );

  const dismissTask = useCallback((taskID: string) => {
    setDismissedTaskIDs((current) => {
      if (current.has(taskID)) {
        return current;
      }
      const next = new Set(current);
      next.add(taskID);
      return next;
    });
  }, []);

  const clearFinishedTasks = useCallback(() => {
    setDismissedTaskIDs((current) => {
      const next = new Set(current);
      for (const taskID of taskView.clearableTerminalIDs) {
        next.add(taskID);
      }
      return next;
    });
  }, [taskView.clearableTerminalIDs]);

  const focusTaskNode = useCallback((nodeID: string) => {
    setTaskListOpen(false);
    canvasTaskFocus.current?.(nodeID);
    focusNodeRef.current?.(nodeID);
  }, []);

  const registerNodeFocus = useCallback(
    (fn: (nodeID: string) => void) => {
      focusNodeRef.current = fn;
    },
    [],
  );

  const registerTaskNodeFocus = useCallback(
    (fn: (nodeID: string) => void) => {
      canvasTaskFocus.current = fn;
    },
    [],
  );

  useEffect(() => {
    const unsubscribe = events.resourceChanged.on((change) => {
      if (
        change.resource === "task" ||
        change.resource === "node" ||
        change.resource === "project"
      ) {
        void loadTasks();
      }
    });
    void loadTasks();
    return () => {
      unsubscribe();
      taskLoadSequence.current += 1;
    };
  }, [loadTasks]);

  useEffect(() => {
    void ensureMediaOrigin().catch(() => {});
  }, []);

  useEffect(() => {
    return events.resourceChanged.on((change) => {
      if (change.resource !== "project" || change.id !== project.id) {
        return;
      }
      if (
        activeSave.current ||
        saveTimer.current ||
        revision.current !== savedRevision.current
      ) {
        return;
      }
      void Projects.getProject(project.id).then((latest) => {
        if (
          activeSave.current ||
          saveTimer.current ||
          revision.current !== savedRevision.current
        ) {
          return;
        }
        if (latest.name !== persisted.current.name) {
          persisted.current.name = latest.name;
          nameRef.current = latest.name;
          setName(latest.name);
        }
        if (!sameViewport(latest.viewport, persisted.current.viewport)) {
          persisted.current.viewport = latest.viewport;
          viewportRef.current = latest.viewport;
          setViewport(latest.viewport);
          applyViewportRef.current?.(latest.viewport);
        }
      });
    });
  }, [project.id]);

  useEffect(() => {
    window.kurobakoFlushPending = async () => {
      try {
        await canvasFlush.current();
        const saved = await flushNow();
        if (!saved) {
          throw new Error("项目仍有未保存的变更");
        }
      } catch (cause) {
        setSaveError(errorMessage(cause));
        setStatus("error");
        throw cause;
      }
    };
    return () => {
      delete window.kurobakoFlushPending;
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
    };
  }, [flushNow]);

  const commitName = () => {
    if (nameRef.current !== persisted.current.name) {
      void flushNow();
    }
  };

  const move = (_event: MouseEvent | TouchEvent | null, next: FlowViewport) => {
    if (sameViewport(next, viewportRef.current)) {
      return;
    }
    const value = { x: next.x, y: next.y, zoom: next.zoom };
    viewportRef.current = value;
    setViewport(value);
    markDirty();
  };

  const back = async () => {
    setLeaving(true);
    try {
      await canvasFlush.current();
      const saved = await flushNow();
      if (saved) {
        onBack();
      }
    } catch (cause) {
      setSaveError(errorMessage(cause));
      setStatus("error");
    } finally {
      setLeaving(false);
    }
  };

  return (
    <main
      className="workspace"
      data-testid="workspace"
      data-project-id={project.id}
      data-viewport-x={viewport.x.toFixed(4)}
      data-viewport-y={viewport.y.toFixed(4)}
      data-viewport-zoom={viewport.zoom.toFixed(4)}
    >
      <div className="workspace-hud">
        <div className="hud-pill project-hud">
          <button
            className="hud-icon-button"
            data-testid="back-to-projects"
            type="button"
            onClick={() => void back()}
            disabled={leaving}
            aria-label="返回项目列表"
            title="返回项目列表"
          >
            {leaving ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <ArrowLeft size={16} />
            )}
          </button>

          <input
            className="project-name-input"
            data-testid="project-name"
            aria-label="项目名称"
            value={name}
            onChange={(event) => {
              const next = event.target.value;
              setName(next);
              nameRef.current = next;
              if (status !== "error") {
                markDirty();
              }
            }}
            onBlur={commitName}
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
                  onClick={() => void flushNow()}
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
            onClick={() => setProvidersOpen(true)}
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
                  taskLoadOwnsError.current = false;
                  setTaskActionError("");
                  void loadTasks();
                }
              }}
              view={taskView}
              pendingTaskActions={pendingTaskActions}
              error={taskActionError}
              onAction={(action, taskID) =>
                void runTaskAction(action, taskID)
              }
              onDismiss={dismissTask}
              onClearFinished={clearFinishedTasks}
              onFocusNode={focusTaskNode}
            />
          </div>
        </div>
      </div>

      <section className="canvas-frame">
        <Canvas
          projectID={project.id}
          viewport={project.viewport}
          taskView={taskView}
          pendingTaskActions={pendingTaskActions}
          onTaskAction={runTaskAction}
          onMove={move}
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
      <ProviderManagerDialog
        open={providersOpen}
        onOpenChange={setProvidersOpen}
      />
    </main>
  );
}

function TaskListPopover({
  open,
  onOpenChange,
  view,
  pendingTaskActions,
  error,
  onAction,
  onDismiss,
  onClearFinished,
  onFocusNode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  error: string;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onClearFinished: () => void;
  onFocusNode: (nodeID: string) => void;
}) {
  const hasVisibleTerminal =
    view.pinnedTasks.some((task) => isTerminalTaskStatus(task.status)) ||
    view.recentCompletedTasks.length > 0;
  const empty =
    view.pinnedTasks.length === 0 &&
    view.recentCompletedTasks.length === 0;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        className="task-trigger"
        data-testid="task-list-trigger"
        type="button"
        aria-label="任务列表"
      >
        <ListTodo size={15} />
        <span>任务列表</span>
        {view.nonTerminalCount > 0 ? (
          <span
            className="task-summary task-summary--active"
            data-testid="task-summary-active"
            aria-label={`${view.nonTerminalCount} 个未结束任务`}
            title={`${view.nonTerminalCount} 个未结束任务`}
          >
            <LoaderCircle className="spin" size={12} />
            <span className="task-summary-count">
              {view.nonTerminalCount}
            </span>
          </span>
        ) : null}
        {view.unhandledFailedCount > 0 ? (
          <span
            className="task-summary task-summary--failed"
            data-testid="task-summary-failed"
            aria-label={`${view.unhandledFailedCount} 个失败任务`}
            title={`${view.unhandledFailedCount} 个失败任务`}
          >
            <CircleAlert size={12} />
            <span className="task-summary-count">
              {view.unhandledFailedCount}
            </span>
          </span>
        ) : null}
        {view.nonTerminalCount === 0 &&
        view.unhandledFailedCount === 0 ? (
          <span
            className="task-summary task-summary--idle"
            data-testid="task-summary-idle"
            aria-label="任务已就绪"
            title="任务已就绪"
          >
            <Check size={12} />
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent
        className="task-list-popover"
        data-testid="task-list-popover"
        align="end"
        sideOffset={10}
      >
        <header className="task-list-header">
          <PopoverTitle>任务列表</PopoverTitle>
          {hasVisibleTerminal ? (
            <button
              className="task-clear-all"
              data-testid="task-clear-all-finished"
              type="button"
              onClick={onClearFinished}
            >
              清除已结束任务
            </button>
          ) : null}
        </header>

        {error ? (
          <p className="task-list-error" role="alert">
            <CircleAlert size={13} />
            <span>{error}</span>
          </p>
        ) : null}

        <div className="task-list-body">
          {empty ? (
            <div className="task-list-empty" data-testid="task-list-empty">
              <span className="task-empty-icon">
                <ListTodo size={20} />
              </span>
              <p>暂无任务记录</p>
            </div>
          ) : (
            <>
              {view.pinnedTasks.length > 0 ? (
                <section
                  className="task-list-section"
                  data-testid="task-list-pinned"
                >
                  {view.pinnedTasks.map((task) => (
                    <TaskItem
                      key={task.id}
                      task={task}
                      pendingAction={pendingTaskActions[task.id]}
                      onAction={onAction}
                      onDismiss={onDismiss}
                      onFocusNode={onFocusNode}
                    />
                  ))}
                </section>
              ) : null}

              {view.recentCompletedTasks.length > 0 ? (
                <Collapsible defaultOpen className="task-recent">
                  <CollapsibleTrigger
                    className="task-recent-toggle"
                    data-testid="task-recent-toggle"
                    type="button"
                  >
                    <span className="task-recent-label">
                      最近完成
                      <span className="task-recent-count">
                        {view.recentCompletedTasks.length}
                      </span>
                    </span>
                    <ChevronDown
                      className="task-recent-chevron"
                      size={13}
                    />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <section
                      className="task-list-section task-list-section--recent"
                      data-testid="task-list-recent"
                    >
                      {view.recentCompletedTasks.map((task) => (
                        <TaskItem
                          key={task.id}
                          task={task}
                          pendingAction={pendingTaskActions[task.id]}
                          onAction={onAction}
                          onDismiss={onDismiss}
                          onFocusNode={onFocusNode}
                        />
                      ))}
                    </section>
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function TaskItem({
  task,
  pendingAction,
  onAction,
  onDismiss,
  onFocusNode,
}: {
  task: TaskSummary;
  pendingAction: TaskAction | undefined;
  onAction: (action: TaskAction, taskID: string) => void;
  onDismiss: (taskID: string) => void;
  onFocusNode: (nodeID: string) => void;
}) {
  const actions = taskAllowedActions(task);
  const percent = taskProgressPercent(task);
  const showProgress = isActiveTaskStatus(task.status);
  const showError =
    (task.status === "failed" || task.status === "uncertain") &&
    Boolean(task.error_message);
  const terminal = isTerminalTaskStatus(task.status);

  return (
    <article
      className="task-item"
      data-testid={`task-item-${task.id}`}
      data-node-id={task.node_id}
      data-task-status={task.status}
      onClick={() => onFocusNode(task.node_id)}
    >
      <button
        className="task-item-main"
        type="button"
        aria-label={`定位到${nodeKindTaskTitle(task.node_kind)}`}
        onClick={(event) => {
          event.stopPropagation();
          onFocusNode(task.node_id);
        }}
      >
        <span className="task-item-heading">
          <span className="task-kind-icon" aria-hidden="true">
            <TaskKindIcon nodeKind={task.node_kind} />
          </span>
          <span className="task-item-identity">
            <span className="task-item-title">
              {nodeKindTaskTitle(task.node_kind)}
            </span>
            <span className="task-item-model" title={task.model_id}>
              {task.model_id}
            </span>
          </span>
          <span className="task-item-status">
            {taskStatusLabel(task)}
          </span>
        </span>

        {showProgress ? (
          <span
            className="task-progress"
            role="progressbar"
            aria-label="任务进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            data-indeterminate={percent === undefined}
          >
            <span
              className="task-progress-fill"
              style={
                percent === undefined ? undefined : { width: `${percent}%` }
              }
            />
          </span>
        ) : null}

        {showError ? (
          <span className="task-item-error" title={task.error_message}>
            {task.error_message}
          </span>
        ) : null}
      </button>

      {actions.length > 0 ? (
        <div className="task-item-actions">
          {actions.map((action) => (
            <button
              key={action}
              className="task-action"
              data-testid={`task-action-${action}-${task.id}`}
              type="button"
              disabled={pendingAction !== undefined}
              onClick={(event) => {
                event.stopPropagation();
                onAction(action, task.id);
              }}
            >
              {pendingAction === action ? (
                <LoaderCircle className="spin" size={11} />
              ) : null}
              {TASK_ACTION_LABELS[action]}
            </button>
          ))}
        </div>
      ) : null}

      {terminal ? (
        <button
          className="task-item-dismiss"
          data-testid={`task-dismiss-${task.id}`}
          type="button"
          aria-label="清除任务记录"
          title="清除任务记录"
          onClick={(event) => {
            event.stopPropagation();
            onDismiss(task.id);
          }}
        >
          <XIcon size={12} />
        </button>
      ) : null}
    </article>
  );
}

function TaskKindIcon({ nodeKind }: { nodeKind: string }) {
  switch (nodeKind) {
    case "text":
      return <FileText size={14} />;
    case "image":
      return <ImageIcon size={14} />;
    case "video":
      return <Film size={14} />;
    case "audio":
      return <AudioLines size={14} />;
    default:
      return <ListTodo size={14} />;
  }
}

function CanvasZoomControls({
  zoom,
  onRegisterViewportSync,
  onRegisterNodeFocus,
}: {
  zoom: number;
  onRegisterViewportSync: (fn: (next: Viewport) => void) => void;
  onRegisterNodeFocus: (fn: (nodeID: string) => void) => void;
}) {
  const {
    fitView,
    getNode,
    getZoom,
    setCenter,
    setNodes,
    setViewport,
    zoomIn,
    zoomOut,
    zoomTo,
  } = useReactFlow();

  useEffect(() => {
    onRegisterViewportSync((next) => {
      void setViewport(next);
    });
  }, [onRegisterViewportSync, setViewport]);

  useEffect(() => {
    onRegisterNodeFocus((nodeID) => {
      const node = getNode(nodeID);
      if (!node) {
        return;
      }
      const width = node.measured?.width ?? node.width ?? 224;
      const height = node.measured?.height ?? node.height ?? 126;
      void setCenter(
        node.position.x + width / 2,
        node.position.y + height / 2,
        { zoom: getZoom(), duration: 260 },
      );
      setNodes((current) =>
        current.map((value) => {
          const selected = value.id === nodeID;
          return value.selected === selected
            ? value
            : { ...value, selected };
        }),
      );
    });
  }, [
    getNode,
    getZoom,
    onRegisterNodeFocus,
    setCenter,
    setNodes,
  ]);

  return (
    <Panel
      position="bottom-left"
      className="canvas-zoom-controls"
      data-testid="canvas-zoom-controls"
    >
      <button
        type="button"
        data-testid="zoom-out"
        onClick={() => void zoomOut({ duration: 160 })}
        aria-label="缩小"
        title="缩小"
      >
        <Minus size={15} />
      </button>
      <button
        className="zoom-level"
        type="button"
        data-testid="zoom-level"
        onClick={() => void zoomTo(1, { duration: 160 })}
        aria-label="重置为 100%"
        title="重置为 100%"
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        data-testid="zoom-in"
        onClick={() => void zoomIn({ duration: 160 })}
        aria-label="放大"
        title="放大"
      >
        <Plus size={15} />
      </button>
      <span className="zoom-divider" aria-hidden="true" />
      <button
        type="button"
        data-testid="zoom-fit"
        onClick={() => void fitView({ padding: 0.2, duration: 220 })}
        aria-label="适应画布"
        title="适应画布"
      >
        <Scan size={15} />
      </button>
    </Panel>
  );
}

function sameViewport(
  first: Viewport | FlowViewport,
  second: Viewport | FlowViewport,
) {
  return (
    Math.abs(first.x - second.x) < 0.001 &&
    Math.abs(first.y - second.y) < 0.001 &&
    Math.abs(first.zoom - second.zoom) < 0.0001
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "保存失败，请重试";
}
