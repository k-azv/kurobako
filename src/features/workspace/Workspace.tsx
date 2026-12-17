import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  LoaderCircle,
  RotateCcw,
  Settings,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Divider } from "@/components/ui/divider";
import { InputWell } from "@/components/ui/input-well";
import { Surface } from "@/components/ui/surface";
import { cn } from "@/lib/utils";
import { TaskAbandonDialog, type TaskActionResult } from "@/components/tasks/TaskAbandonDialog";
import {
  TextStopDecisionDialog,
  type StoppedTextDecision,
} from "@/components/tasks/TextStopDecisionDialog";
import {
  api,
  formatApiError,
  type CancelTaskResult,
  type Project,
  type TaskSummary,
  type Viewport,
} from "@/api/client";
import { EnsureQueryClientProvider, fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { activeMessages, useLocale } from "@/lib/i18n";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { VolumeControl } from "@/components/shared/VolumeControl";
import type {
  CanvasNodeProjectionMap,
  CanvasOverlaySlotProps,
  CanvasReadState,
} from "@/components/shared/workspaceContracts";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { CanvasViewControls } from "@/features/canvas/CanvasViewControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { LibraryModal } from "@/features/library/LibraryModal";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import { SaveToLibraryDialog } from "@/features/library/SaveToLibraryDialog";
import { MediaViewer } from "@/features/media/MediaViewer";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";
import {
  TASK_ACTION_LABELS,
  deriveProjectTaskView,
  isTerminalTaskStatus,
  taskActionNoticeForCancel,
  type ProjectTaskView,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";
import { TaskListPopover } from "./TaskListPopover";

declare global {
  interface Window {
    kurobakoFlushPending?: () => Promise<void>;
  }
}

type WorkspaceSaveStatus = "pending" | "saved" | "error";

const DEFAULT_SAVE_DEBOUNCE_MS = 420;
const EMPTY_TASKS: TaskSummary[] = [];

function renderWorkspaceOverlays(slot: CanvasOverlaySlotProps): React.JSX.Element {
  return (
    <>
      {slot.viewer ? (
        <MediaViewer
          value={slot.viewer}
          close={() => slot.setViewer(null)}
          exportMedia={slot.exportViewerMedia}
          exportState={slot.exportState}
          versionSwitchFlow={slot.versionSwitchFlow}
          onApplyVersionConfig={
            slot.viewer.nodeID && slot.viewer.versionID
              ? (versionID) => slot.applyVersionConfig(slot.viewer!.nodeID!, versionID)
              : undefined
          }
          versionApplyFeedback={slot.versionApplyFeedback}
        />
      ) : null}

      {slot.configurationNode && slot.selectedAnchor?.nodeID === slot.configurationNode ? (
        <NodeConfiguration
          nodeID={slot.configurationNode}
          projectID={slot.projectID}
          anchor={slot.selectedAnchor}
          suspended={slot.dragging || slot.configurationAnchorPending}
          activeTask={slot.configurationActiveTask}
          latestTask={slot.configurationLatestTask}
          failureTask={slot.configurationFailureTask}
          taskActionError={slot.configurationTaskActionError}
          taskActionErrorTask={slot.configurationTaskActionErrorTask}
          taskActionNotice={slot.configurationTaskActionNotice}
          onTaskActionErrorDismiss={slot.onDismissTaskActionError}
          pendingTaskAction={slot.configurationPendingTaskAction}
          onTaskAction={slot.onTaskAction}
          enqueue={slot.enqueueConfigWork}
          onUndo={async () => {
            await slot.undoProject();
          }}
          close={() => slot.setConfigurationNode(null)}
          closeCanvasLayer={slot.closeCanvasLayer}
          registerPromptEditorFlush={slot.registerPromptEditorFlush}
          onHighlightReferenceEdge={slot.onHighlightReferenceEdge}
        />
      ) : null}

      <LibraryModal
        open={slot.libraryOpen}
        projectID={slot.projectID}
        selectedNode={slot.selectedLibraryNode}
        canvasNodes={slot.libraryCanvasNodes}
        nodeProjection={slot.nodeProjection}
        onFocusNode={slot.onFocusNode}
        onOpenChange={slot.setLibraryOpen}
        onDropAsset={slot.dropLibraryAsset}
        onDropLibraryItem={slot.dropLibraryItem}
        onDropPrompt={slot.dropSavedPrompt}
        onAddLibraryItem={slot.addLibraryItemToCanvas}
        onAddProjectAsset={slot.addProjectAssetToCanvas}
        onApplyPrompt={slot.applyLibraryPrompt}
        onPreview={slot.openLibraryViewer}
        onPreviewLibraryItem={slot.openLibraryItemViewer}
        onSaveAsset={slot.openSaveAsset}
      />

      <SaveToLibraryDialog
        open={Boolean(slot.saveLibrarySource)}
        projectID={slot.projectID}
        source={slot.saveLibrarySource}
        onOpenChange={(next) => {
          if (!next) slot.setSaveLibrarySource(null);
        }}
        onSaved={(item, destination) =>
          slot.showNotice(
            destination
              ? activeMessages().workspaceSavedAssetToDestination(item.name, destination)
              : activeMessages().workspaceSavedAssetToLibrary(item.name),
          )
        }
      />

      <SavePromptDialog
        open={Boolean(slot.savePromptSource)}
        projectID={slot.projectID}
        sourceNodeID={slot.savePromptSource?.nodeID ?? ""}
        sourceAssetID={slot.savePromptSource?.assetID ?? ""}
        nodeKind={slot.savePromptSource?.nodeKind ?? ""}
        onOpenChange={(next) => {
          if (!next) slot.setSavePromptSource(null);
        }}
        onSaved={(prompt, destination) =>
          slot.showNotice(
            destination
              ? activeMessages().workspaceSavedPromptToDestination(prompt.name, destination)
              : activeMessages().workspaceSavedPromptToLibrary(prompt.name),
          )
        }
      />
    </>
  );
}

export function Workspace({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <WorkspaceContent project={project} onBack={onBack} />
    </EnsureQueryClientProvider>
  );
}

function WorkspaceContent({
  project,
  onBack,
}: {
  project: Project;
  onBack: () => void;
}): React.JSX.Element {
  const { messages } = useLocale();
  const { openSettings } = useSettingsModalActions();
  const [taskListOpen, setTaskListOpen] = useState(false);
  const [nodeProjection, setNodeProjection] = useState<CanvasNodeProjectionMap>(() => new Map());
  const [canvasReadState, setCanvasReadState] = useState<CanvasReadState>("loading");
  const workspaceRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<CanvasHandle | null>(null);

  const flushCanvas = useCallback(() => canvasRef.current?.flushPending() ?? Promise.resolve(), []);
  const focusCanvasNode = useCallback(
    (nodeID: string, options?: { openConfig?: boolean }): boolean =>
      canvasRef.current?.focusNode(nodeID, options) ?? false,
    [],
  );
  const focusLibraryNode = useCallback((nodeID: string) => {
    canvasRef.current?.focusNode(nodeID);
  }, []);

  const save = useWorkspaceProjectSave({ project, onBack, flushCanvas });
  const committedViewportRef = useRef(save.viewport);
  const liveViewportRef = useRef(save.viewport);
  if (committedViewportRef.current !== save.viewport) {
    committedViewportRef.current = save.viewport;
    liveViewportRef.current = save.viewport;
  }

  const tasks = useWorkspaceTasks({
    projectID: project.id,
    setTaskListOpen,
    openProviderManager: () => openSettings({ section: "providers" }),
    focusCanvasNode,
  });

  useEffect(() => {
    void ensureMediaOrigin().catch(() => {});
  }, []);

  const handleViewportMove = useCallback(
    (_event: MouseEvent | TouchEvent | null, next: Viewport) => {
      liveViewportRef.current = next;
      const element = workspaceRef.current;
      if (element) {
        element.dataset.viewportX = next.x.toFixed(4);
        element.dataset.viewportY = next.y.toFixed(4);
        element.dataset.viewportZoom = next.zoom.toFixed(4);
      }
      save.updateViewport(next);
    },
    [save.updateViewport],
  );

  const handleTaskListOpenChange = useCallback(
    (next: boolean) => {
      setTaskListOpen(next);
      if (next) tasks.refreshOnOpen();
    },
    [tasks.refreshOnOpen],
  );

  const displayedViewport = liveViewportRef.current;
  return (
    <main
      ref={workspaceRef}
      className="relative isolate h-screen w-screen overflow-hidden bg-canvas"
      data-testid="workspace"
      data-project-id={project.id}
      data-viewport-x={displayedViewport.x.toFixed(4)}
      data-viewport-y={displayedViewport.y.toFixed(4)}
      data-viewport-zoom={displayedViewport.zoom.toFixed(4)}
    >
      <div className="pointer-events-none absolute top-4 right-[18px] left-[18px] z-50 flex items-center justify-between gap-3 max-[760px]:inset-x-3 max-[480px]:flex-wrap max-[480px]:items-start max-[480px]:gap-1.5">
        <WorkspaceProjectPill
          leaving={save.leaving}
          name={save.name}
          status={save.status}
          saveError={save.saveError}
          onLeave={save.leaveToProjects}
          onNameChange={save.updateName}
          onNameBlur={save.commitName}
          onRetry={save.retrySave}
        />
        <WorkspaceHudRight
          taskListOpen={taskListOpen}
          onTaskListOpenChange={handleTaskListOpenChange}
          tasks={tasks}
          nodeProjection={nodeProjection}
          canvasReadState={canvasReadState}
        />
      </div>

      <button
        className="hud-pill ui-surface-hud absolute bottom-4 left-[18px] z-50 grid size-[38px] cursor-pointer place-items-center rounded-full border-0 bg-glass-hud p-0 text-ink-secondary transition-[background-color,color] duration-150 ease-optical hover:bg-well hover:text-ink-primary max-[760px]:left-3"
        data-testid="workspace-settings-button"
        type="button"
        aria-label={messages.settingsTitle()}
        title={messages.settingsTitle()}
        onClick={() => openSettings({ section: "general" })}
      >
        <Settings size={17} aria-hidden="true" />
      </button>

      <section className="absolute inset-0 overflow-hidden bg-canvas">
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
          taskActionNotices={tasks.taskActionNotices}
          onTaskAction={tasks.requestTaskAction}
          onDismissTaskActionError={tasks.dismissTaskActionError}
          onMove={handleViewportMove}
          renderOverlays={renderWorkspaceOverlays}
        >
          <CanvasViewControls onRegisterViewportSync={save.registerViewportSync} />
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

      <TextStopDecisionDialog
        open={tasks.stopDecision !== null}
        task={tasks.stopDecision?.task ?? null}
        frozenText={tasks.stopDecision?.frozenText ?? ""}
        onResolve={tasks.resolveStopDecision}
      />
    </main>
  );
}

interface WorkspaceHudRightProps {
  taskListOpen: boolean;
  onTaskListOpenChange: (open: boolean) => void;
  tasks: WorkspaceTasksResult;
  nodeProjection: CanvasNodeProjectionMap;
  canvasReadState: CanvasReadState;
}

function WorkspaceHudRight({
  taskListOpen,
  onTaskListOpenChange,
  tasks,
  nodeProjection,
  canvasReadState,
}: WorkspaceHudRightProps): React.JSX.Element {
  return (
    <div className="pointer-events-none flex flex-none items-center gap-2 max-[480px]:ml-auto">
      <VolumeControl variant="horizontal" testID="hud-volume" />
      <div className="hud-pill pointer-events-auto flex min-h-[38px] items-center">
        <TaskListPopover
          open={taskListOpen}
          onOpenChange={onTaskListOpenChange}
          view={tasks.taskView}
          pendingTaskActions={tasks.pendingTaskActions}
          taskActionErrors={tasks.taskActionErrors}
          taskActionNotices={tasks.taskActionNotices}
          taskListError={tasks.taskListError}
          onAction={tasks.requestTaskAction}
          onDismissActionError={tasks.dismissTaskActionError}
          onDismissTaskActionNotice={tasks.dismissTaskActionError}
          onDismiss={tasks.dismissTask}
          onClearFinished={tasks.clearFinishedTasks}
          onFocusNode={tasks.focusTaskNode}
          nodeProjection={nodeProjection}
          canvasReadState={canvasReadState}
          onEditConfig={tasks.openTaskConfig}
          onOpenProviders={tasks.openProvidersFromTask}
        />
      </div>
    </div>
  );
}

interface WorkspaceProjectPillProps {
  leaving: boolean;
  name: string;
  status: WorkspaceSaveStatus;
  saveError: string;
  onLeave: () => Promise<void>;
  onNameChange: (nextName: string) => void;
  onNameBlur: () => void;
  onRetry: () => Promise<void>;
}

function WorkspaceProjectPill({
  leaving,
  name,
  status,
  saveError,
  onLeave,
  onNameChange,
  onNameBlur,
  onRetry,
}: WorkspaceProjectPillProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <Surface
      variant="hud"
      radius="pill"
      className="hud-pill project-hud pointer-events-auto flex min-h-[38px] min-w-0 items-center gap-2 px-3.5 py-1.5 max-[480px]:flex-[1_1_100%] max-[480px]:rounded-lg"
      data-testid="project-hud"
    >
      <Button
        className="size-[26px]! flex-none p-0! text-ink-secondary! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary! disabled:cursor-wait disabled:opacity-55!"
        data-testid="back-to-projects"
        type="button"
        variant="icon"
        size="sm"
        onClick={() => void onLeave()}
        disabled={leaving}
        aria-label={messages.workspaceBackToProjects()}
        title={messages.workspaceBackToProjects()}
      >
        {leaving ? <LoaderCircle className="spin" size={16} /> : <ArrowLeft size={16} />}
      </Button>

      <InputWell
        radius="xs"
        size="sm"
        className="h-[27px] w-[min(32vw,260px)] min-w-[110px] border-transparent bg-transparent px-[7px] py-[3px] text-[13px] font-semibold text-ellipsis text-ink-primary hover:bg-interactive-rest focus:border-border-strong focus:bg-input max-[760px]:w-[min(38vw,180px)] max-[480px]:w-auto max-[480px]:min-w-0 max-[480px]:flex-[1_1_90px]"
        data-testid="project-name"
        aria-label={messages.workspaceProjectNameAriaLabel()}
        value={name}
        onChange={(event) => onNameChange(event.target.value)}
        onBlur={onNameBlur}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          }
        }}
        maxLength={120}
      />

      <Divider orientation="vertical" className="h-3.5" aria-hidden="true" />

      <span
        className={cn(
          "inline-flex min-w-[76px] items-center justify-end gap-[5px] font-mono text-[11px] font-semibold whitespace-nowrap text-ink-muted tabular-nums max-[760px]:min-w-0 max-[480px]:flex-wrap",
          status === "saved" && "text-status-done",
          status === "error" && "text-status-failed",
        )}
        data-testid="save-status"
        data-state={status}
        aria-live="polite"
      >
        {status === "pending" ? (
          <>
            <LoaderCircle className="spin" size={13} />
            {messages.workspaceSavePending()}
          </>
        ) : null}
        {status === "saved" ? (
          <>
            <Check size={13} />
            {messages.workspaceSaveSaved()}
          </>
        ) : null}
        {status === "error" ? (
          <>
            <CircleAlert size={13} />
            <span title={saveError}>{messages.workspaceSaveFailed()}</span>
            <button
              className="inline-flex h-[23px] cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-[7px] text-[11px] font-semibold whitespace-nowrap text-status-failed transition-colors hover:bg-status-failed-soft"
              data-testid="retry-save"
              type="button"
              onClick={() => void onRetry()}
            >
              <RotateCcw size={12} />
              {messages.sharedActionRetry()}
            </button>
          </>
        ) : null}
      </span>
    </Surface>
  );
}

function sameViewport(first: Viewport, second: Viewport): boolean {
  return (
    Math.abs(first.x - second.x) < 0.001 &&
    Math.abs(first.y - second.y) < 0.001 &&
    Math.abs(first.zoom - second.zoom) < 0.0001
  );
}

function copyViewport(viewport: Viewport): Viewport {
  return { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
}

function formatSaveError(error: unknown): string {
  return formatApiError(error, "general", activeMessages().workspaceSaveFailedRetry());
}

interface WorkspaceSaveUI {
  name: string;
  viewport: Viewport;
  status: WorkspaceSaveStatus;
  saveError: unknown;
  leaving: boolean;
}

interface UseWorkspaceProjectSaveOptions {
  project: Project;
  onBack: () => void;
  flushCanvas: () => Promise<void>;
}

function useWorkspaceProjectSave({ project, onBack, flushCanvas }: UseWorkspaceProjectSaveOptions) {
  const queryClient = useQueryClient();
  const flushCanvasRef = useRef(flushCanvas);
  const onBackRef = useRef(onBack);
  const applyViewportRef = useRef<((next: Viewport) => void) | null>(null);
  flushCanvasRef.current = flushCanvas;
  onBackRef.current = onBack;

  const initialViewport = copyViewport(project.viewport);
  const stateRef = useRef({
    projectID: project.id,
    name: project.name,
    viewport: initialViewport,
    persistedName: project.name,
    persistedViewport: copyViewport(initialViewport),
    status: "saved" as WorkspaceSaveStatus,
    saveError: null as unknown,
    leaving: false,
    revision: 0,
    savedRevision: 0,
    saveTimer: null as ReturnType<typeof setTimeout> | null,
    activeSave: null as Promise<boolean> | null,
    hasSkippedExternalUpdate: false,
    // 返回或退出保存失败后，普通名称/视口落盘成功也不能解除完整路径失败状态
    fullSaveFailed: false,
  });

  const [ui, setUI] = useState<WorkspaceSaveUI>({
    name: project.name,
    viewport: initialViewport,
    status: "saved",
    saveError: null,
    leaving: false,
  });

  const publishUI = useCallback(() => {
    const live = stateRef.current;
    setUI((current) => {
      if (
        current.name === live.name &&
        sameViewport(current.viewport, live.viewport) &&
        current.status === live.status &&
        current.saveError === live.saveError &&
        current.leaving === live.leaving
      ) {
        return current;
      }
      return {
        name: live.name,
        viewport: live.viewport,
        status: live.status,
        saveError: live.saveError,
        leaving: live.leaving,
      };
    });
  }, []);

  const reportSaveError = useCallback(
    (cause: unknown) => {
      stateRef.current.saveError = cause;
      stateRef.current.status = "error";
      publishUI();
    },
    [publishUI],
  );

  // 记住挂载/切换时由最新 project prop 写入的缓存对象，防止重入项目时被旧缓存覆写
  const seededProjectRef = useRef<Project | undefined>(project);

  const applyExternalProject = useCallback(
    (latest: Project) => {
      const live = stateRef.current;
      seededProjectRef.current = latest;
      live.hasSkippedExternalUpdate = false;
      const viewportChanged = !sameViewport(latest.viewport, live.persistedViewport);
      if (latest.name !== live.persistedName) {
        live.persistedName = latest.name;
        live.name = latest.name;
      }
      live.persistedViewport = copyViewport(latest.viewport);
      live.viewport = copyViewport(latest.viewport);
      publishUI();
      if (viewportChanged) {
        applyViewportRef.current?.(latest.viewport);
      }
    },
    [publishUI],
  );

  const reconcileSkippedExternalProject = useCallback(() => {
    const live = stateRef.current;
    if (
      !live.hasSkippedExternalUpdate ||
      live.activeSave ||
      live.saveTimer ||
      live.revision !== live.savedRevision ||
      live.status === "error" ||
      live.fullSaveFailed
    ) {
      return;
    }
    const latest = queryClient.getQueryData<Project>(queryKeys.projects.detail(live.projectID));
    if (!latest || latest === seededProjectRef.current) {
      live.hasSkippedExternalUpdate = false;
      return;
    }
    applyExternalProject(latest);
  }, [applyExternalProject, queryClient]);

  const saveSnapshot = useCallback(
    async (targetRevision: number): Promise<boolean> => {
      const live = stateRef.current;
      const nextName = live.name;
      const nextViewport = copyViewport(live.viewport);
      const needsRename = nextName !== live.persistedName;
      const needsViewport = !sameViewport(nextViewport, live.persistedViewport);
      if ((needsRename || needsViewport) && !live.fullSaveFailed) {
        live.status = "pending";
        publishUI();
      }
      try {
        if (needsRename || needsViewport) {
          await enqueueEntityWrite(`project-save:${live.projectID}`, async () => {
            if (needsRename) {
              const renamed = await api.projects.renameProject(live.projectID, nextName);
              live.persistedName = renamed.name;
              if (live.name === nextName) {
                live.name = renamed.name;
                publishUI();
              }
              queryClient.setQueryData<Project>(
                queryKeys.projects.detail(live.projectID),
                (cached) => (cached ? { ...cached, name: renamed.name } : cached),
              );
            }
            if (needsViewport) {
              const updated = await api.projects.updateViewport(live.projectID, nextViewport);
              live.persistedViewport = copyViewport(updated.viewport);
              queryClient.setQueryData<Project>(
                queryKeys.projects.detail(live.projectID),
                (cached) =>
                  cached ? { ...cached, viewport: copyViewport(updated.viewport) } : cached,
              );
            }
          });
        }
        live.savedRevision = targetRevision;
        if (live.fullSaveFailed) {
          publishUI();
          return true;
        }
        live.saveError = "";
        live.status = live.revision === targetRevision ? "saved" : "pending";
        publishUI();
        return true;
      } catch (cause) {
        reportSaveError(cause);
        return false;
      }
    },
    [publishUI, queryClient, reportSaveError],
  );

  // 由单个共享 loop Promise 持有整个排空周期，并发 flush 只复用该 Promise，仅当 revision 前进时追加下一轮
  const flushNow = useCallback((): Promise<boolean> => {
    const live = stateRef.current;
    if (live.saveTimer) {
      clearTimeout(live.saveTimer);
      live.saveTimer = null;
    }
    if (live.activeSave) {
      return live.activeSave;
    }
    let loop: Promise<boolean> | null = null;
    loop = (async (): Promise<boolean> => {
      try {
        while (true) {
          const targetRevision = live.revision;
          const saved = await saveSnapshot(targetRevision);
          if (!saved) return false;
          if (live.revision === targetRevision) return true;
        }
      } finally {
        if (live.activeSave === loop) {
          live.activeSave = null;
        }
        reconcileSkippedExternalProject();
      }
    })();
    live.activeSave = loop;
    return loop;
  }, [reconcileSkippedExternalProject, saveSnapshot]);

  const scheduleSave = useCallback(() => {
    const live = stateRef.current;
    if (live.saveTimer) clearTimeout(live.saveTimer);
    live.saveTimer = setTimeout(() => {
      live.saveTimer = null;
      void flushNow();
    }, DEFAULT_SAVE_DEBOUNCE_MS);
  }, [flushNow]);

  const updateName = useCallback(
    (nextName: string) => {
      const live = stateRef.current;
      live.name = nextName;
      live.revision += 1;
      if (live.status === "error") {
        publishUI();
        return;
      }
      if (!live.fullSaveFailed) {
        live.status = "pending";
      }
      publishUI();
      scheduleSave();
    },
    [publishUI, scheduleSave],
  );

  const commitName = useCallback(() => {
    const live = stateRef.current;
    if (live.name !== live.persistedName || live.revision !== live.savedRevision) {
      void flushNow();
    }
  }, [flushNow]);

  const updateViewport = useCallback(
    (next: Viewport) => {
      const live = stateRef.current;
      if (sameViewport(next, live.viewport)) return;
      live.viewport = copyViewport(next);
      live.revision += 1;
      // 平移/缩放期间仅首次切为 pending 时通知 React，避免每帧重渲染
      if (!live.fullSaveFailed && live.status !== "pending") {
        live.status = "pending";
        publishUI();
      }
      scheduleSave();
    },
    [publishUI, scheduleSave],
  );

  const flushBeforeLeaving = useCallback(async (): Promise<boolean> => {
    const live = stateRef.current;
    try {
      await flushCanvasRef.current();
    } catch (cause) {
      live.fullSaveFailed = true;
      throw cause;
    }
    const saved = await flushNow();
    if (!saved) {
      live.fullSaveFailed = true;
    } else if (live.fullSaveFailed) {
      live.fullSaveFailed = false;
      live.saveError = "";
      live.status = "saved";
      publishUI();
      reconcileSkippedExternalProject();
    }
    return saved;
  }, [flushNow, publishUI, reconcileSkippedExternalProject]);

  const retrySave = useCallback(async (): Promise<void> => {
    if (!stateRef.current.fullSaveFailed) {
      await flushNow();
      return;
    }
    try {
      await flushBeforeLeaving();
    } catch (cause) {
      reportSaveError(cause);
    }
  }, [flushBeforeLeaving, flushNow, reportSaveError]);

  const flushForQuit = useCallback(async (): Promise<void> => {
    let saved = false;
    try {
      saved = await flushBeforeLeaving();
    } catch (cause) {
      reportSaveError(cause);
      throw cause;
    }
    if (!saved) throw new Error(activeMessages().workspaceUnsavedProject());
  }, [flushBeforeLeaving, reportSaveError]);

  const leaveToProjects = useCallback(async (): Promise<void> => {
    const live = stateRef.current;
    live.leaving = true;
    publishUI();
    try {
      const saved = await flushBeforeLeaving();
      if (saved) onBackRef.current();
    } catch (cause) {
      reportSaveError(cause);
    } finally {
      live.leaving = false;
      publishUI();
    }
  }, [flushBeforeLeaving, publishUI, reportSaveError]);

  // 以 initialData + staleTime: Infinity 承接外部 project/viewport-updated 事件触发的失效重读，不增加初始挂载 IPC
  const projectQuery = useQuery({
    queryKey: queryKeys.projects.detail(project.id),
    queryFn: () => api.projects.getProject(project.id),
    initialData: project,
    initialDataUpdatedAt: () => Date.now(),
    staleTime: Infinity,
    refetchOnMount: false,
  });

  useEffect(() => {
    seededProjectRef.current = project;
    queryClient.setQueryData<Project>(queryKeys.projects.detail(project.id), project);
  }, [project, queryClient]);

  useEffect(() => {
    const latest = projectQuery.data;
    const live = stateRef.current;
    if (!latest || latest === seededProjectRef.current) {
      return;
    }
    if (
      live.activeSave ||
      live.saveTimer ||
      live.revision !== live.savedRevision ||
      live.status === "error" ||
      live.fullSaveFailed
    ) {
      live.hasSkippedExternalUpdate = true;
      return;
    }
    applyExternalProject(latest);
  }, [applyExternalProject, projectQuery.data, projectQuery.dataUpdatedAt]);

  useEffect(() => {
    window.kurobakoFlushPending = () => flushForQuit();
    return () => {
      delete window.kurobakoFlushPending;
      if (stateRef.current.saveTimer) {
        clearTimeout(stateRef.current.saveTimer);
        stateRef.current.saveTimer = null;
      }
    };
  }, [flushForQuit]);

  const registerViewportSync = useCallback((fn: (next: Viewport) => void) => {
    applyViewportRef.current = fn;
  }, []);

  return {
    name: ui.name,
    viewport: ui.viewport,
    status: ui.status,
    saveError: formatSaveError(ui.saveError),
    leaving: ui.leaving,
    updateName,
    commitName,
    updateViewport,
    retrySave,
    leaveToProjects,
    registerViewportSync,
  };
}

type ExecutableTaskAction = Exclude<TaskAction, "stop" | "open_settings">;

type GenerationTaskActionResult =
  | { kind: "task"; task: TaskSummary }
  | { kind: "cancel"; result: CancelTaskResult };

async function runGenerationTaskAction(
  action: ExecutableTaskAction,
  taskID: string,
): Promise<GenerationTaskActionResult> {
  switch (action) {
    case "withdraw":
      return { kind: "task", task: await api.generation.withdrawTask(taskID) };
    case "cancel":
      return { kind: "cancel", result: await api.generation.cancelTask(taskID) };
    case "refresh":
      return { kind: "task", task: await api.generation.refreshTask(taskID) };
    case "abandon":
      return { kind: "task", task: await api.generation.abandonTask(taskID) };
  }
}

interface UseWorkspaceTasksOptions {
  projectID: string;
  setTaskListOpen: Dispatch<SetStateAction<boolean>>;
  openProviderManager: () => void;
  focusCanvasNode: (nodeID: string, options?: { openConfig?: boolean }) => boolean;
}

interface TextStopDecisionState {
  taskID: string;
  task: TaskSummary;
  frozenText: string;
}

interface WorkspaceTasksResult {
  taskView: ProjectTaskView;
  pendingTaskActions: Readonly<Record<string, TaskAction>>;
  taskActionErrors: Readonly<Record<string, TaskActionFailure>>;
  taskActionNotices: Readonly<Record<string, TaskActionNotice>>;
  taskListError: string;
  refreshOnOpen: () => void;
  requestTaskAction: (action: TaskAction, taskID: string) => void;
  focusTaskNode: (nodeID: string) => void;
  openTaskConfig: (nodeID: string) => void;
  openProvidersFromTask: () => void;
  dismissTaskActionError: (taskID: string) => void;
  dismissTask: (taskID: string) => void;
  clearFinishedTasks: () => void;
  abandonTask: TaskSummary | null;
  abandonTaskAction: TaskAction | undefined;
  closeAbandonDialog: () => void;
  refreshAbandonTask: (taskID: string) => Promise<TaskActionResult>;
  confirmAbandonTask: (taskID: string) => Promise<TaskActionResult>;
  stopDecision: TextStopDecisionState | null;
  resolveStopDecision: (decision: StoppedTextDecision) => Promise<TaskActionResult>;
}

function useWorkspaceTasks({
  projectID,
  setTaskListOpen,
  openProviderManager,
  focusCanvasNode,
}: UseWorkspaceTasksOptions): WorkspaceTasksResult {
  const queryClient = useQueryClient();
  const tasksQuery = useQuery({
    queryKey: queryKeys.tasks.project(projectID),
    queryFn: () =>
      fetchWithTopicFreshness("tasks", () => api.generation.listProjectTasks(projectID)),
  });
  const tasks = tasksQuery.data ?? EMPTY_TASKS;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const [dismissedTaskIDs, setDismissedTaskIDs] = useState<Set<string>>(() => new Set());
  const [pendingTaskActions, setPendingTaskActions] = useState<Record<string, TaskAction>>({});
  const [taskActionErrors, setTaskActionErrors] = useState<Record<string, TaskActionFailure>>({});
  const [taskActionNotices, setTaskActionNotices] = useState<Record<string, TaskActionNotice>>({});
  const [abandonTaskID, setAbandonTaskID] = useState<string | null>(null);
  const [stopDecision, setStopDecision] = useState<TextStopDecisionState | null>(null);
  const stopDecisionRef = useRef(stopDecision);
  stopDecisionRef.current = stopDecision;
  const inFlightRef = useRef(new Map<string, TaskAction>());

  const taskView = useMemo(
    () => deriveProjectTaskView(tasks, dismissedTaskIDs),
    [dismissedTaskIDs, tasks],
  );
  const taskViewRef = useRef(taskView);
  taskViewRef.current = taskView;

  const runningTextTaskKey = useMemo(
    () =>
      tasks
        .filter((task) => task.node_kind === "text" && task.status === "running")
        .map((task) => task.id)
        .sort()
        .join("|"),
    [tasks],
  );

  useEffect(() => {
    if (!runningTextTaskKey) return;
    let active = true;
    for (const taskID of runningTextTaskKey.split("|")) {
      void api.generation.attachTextTaskStream(taskID).then(
        (snapshot) => {
          if (!active || !snapshot.attached || snapshot.phase !== "awaiting_decision") return;
          const task = tasksRef.current.find((item) => item.id === taskID);
          if (!task) return;
          const frozenText = snapshot.frozen_text ?? snapshot.text ?? "";
          setStopDecision((current) => current ?? { taskID, task, frozenText });
        },
        () => {},
      );
    }
    return () => {
      active = false;
    };
  }, [projectID, runningTextTaskKey]);

  const abandonTask = useMemo(
    () =>
      [...taskView.pinnedTasks, ...taskView.recentCompletedTasks].find(
        (value) => value.id === abandonTaskID,
      ) ?? null,
    [abandonTaskID, taskView.pinnedTasks, taskView.recentCompletedTasks],
  );

  useEffect(() => {
    if (abandonTaskID && !abandonTask) setAbandonTaskID(null);
  }, [abandonTask, abandonTaskID]);

  const setActionError = useCallback((taskID: string, failure: TaskActionFailure | undefined) => {
    setTaskActionErrors((current) => {
      if (!failure && !(taskID in current)) return current;
      const next = { ...current };
      if (failure) next[taskID] = failure;
      else delete next[taskID];
      return next;
    });
  }, []);

  const applyTaskResult = useCallback(
    (updated: TaskSummary): TaskSummary => {
      let effective = updated;
      queryClient.setQueryData<TaskSummary[]>(queryKeys.tasks.project(projectID), (current) => {
        const list = current ?? [];
        const cached = list.find((item) => item.id === updated.id);
        // 缓存已处于终态时拒绝被迟到的手动动作响应（如 archiving）倒退覆写
        if (cached && isTerminalTaskStatus(cached.status)) {
          effective = cached;
          return current;
        }
        return cached
          ? list.map((item) => (item.id === updated.id ? updated : item))
          : [updated, ...list];
      });
      return effective;
    },
    [projectID, queryClient],
  );

  const setActionNotice = useCallback((taskID: string, notice: TaskActionNotice | undefined) => {
    setTaskActionNotices((current) => {
      if (!notice && !(taskID in current)) return current;
      const next = { ...current };
      if (notice) next[taskID] = notice;
      else delete next[taskID];
      return next;
    });
  }, []);

  const executeAction = useCallback(
    async (executable: ExecutableTaskAction, taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID)) return {};
      const existing = tasksRef.current.find((value) => value.id === taskID);
      if (existing && !existing.allowed_actions.includes(executable)) {
        const message = activeMessages().workspaceTaskActionStateStale(
          TASK_ACTION_LABELS[executable],
        );
        setActionError(taskID, { action: executable, message });
        return { error: message };
      }

      inFlightRef.current.set(taskID, executable);
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
      setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
      try {
        const outcome = await runGenerationTaskAction(executable, taskID);
        const updated = outcome.kind === "cancel" ? outcome.result.task : outcome.task;
        if (outcome.kind === "cancel") {
          setActionNotice(taskID, taskActionNoticeForCancel(outcome.result.outcome));
        }
        return { task: applyTaskResult(updated) };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setActionError(taskID, { action: executable, message });
        setActionNotice(taskID, undefined);
        return { error: message };
      } finally {
        inFlightRef.current.delete(taskID);
        setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient, setActionError, setActionNotice],
  );

  const executeStopAction = useCallback(
    async (taskID: string): Promise<TaskActionResult> => {
      if (inFlightRef.current.has(taskID)) return {};
      const existing = tasksRef.current.find((value) => value.id === taskID);
      if (existing && !existing.allowed_actions.includes("stop")) {
        const message = activeMessages().workspaceTaskActionStateStale(TASK_ACTION_LABELS.stop);
        setActionError(taskID, { action: "stop", message });
        return { error: message };
      }
      inFlightRef.current.set(taskID, "stop");
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
      setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
      try {
        const result = await api.generation.stopTextTask(taskID);
        const effectiveTask = applyTaskResult(result.task);
        if (result.outcome === "awaiting_decision") {
          setStopDecision({
            taskID,
            task: result.task,
            frozenText: result.frozen_text ?? "",
          });
        } else {
          setStopDecision((current) => (current?.taskID === taskID ? null : current));
        }
        return { task: effectiveTask };
      } catch (cause) {
        const message = formatApiError(cause, "task");
        setActionError(taskID, { action: "stop", message });
        return { error: message };
      } finally {
        inFlightRef.current.delete(taskID);
        setPendingTaskActions(Object.fromEntries(inFlightRef.current.entries()));
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient, setActionError, setActionNotice],
  );

  const resolveStopDecision = useCallback(
    async (decision: StoppedTextDecision): Promise<TaskActionResult> => {
      const current = stopDecisionRef.current;
      if (!current) return {};
      const taskID = current.taskID;
      try {
        const updated = await api.generation.resolveStoppedTextTask(taskID, decision);
        const effectiveTask = applyTaskResult(updated);
        setStopDecision((existing) => (existing?.taskID === taskID ? null : existing));
        return { task: effectiveTask };
      } catch (cause) {
        return { error: formatApiError(cause, "task") };
      } finally {
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.project(projectID) });
      }
    },
    [applyTaskResult, projectID, queryClient],
  );

  const refetchTasks = tasksQuery.refetch;
  const refreshOnOpen = useCallback(() => {
    void refetchTasks();
  }, [refetchTasks]);

  const focusTaskNode = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID)) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );

  const openTaskConfig = useCallback(
    (nodeID: string) => {
      if (!focusCanvasNode(nodeID, { openConfig: true })) return;
      setTaskListOpen(false);
    },
    [focusCanvasNode, setTaskListOpen],
  );

  const openProvidersFromTask = useCallback(() => {
    setTaskListOpen(false);
    openProviderManager();
  }, [openProviderManager, setTaskListOpen]);

  const requestTaskAction = useCallback(
    (action: TaskAction, taskID: string) => {
      switch (action) {
        case "open_settings":
          openProvidersFromTask();
          return;
        case "abandon":
          setAbandonTaskID(taskID);
          return;
        case "stop":
          void executeStopAction(taskID);
          return;
        case "withdraw":
        case "cancel":
        case "refresh":
          void executeAction(action, taskID);
          return;
      }
    },
    [executeAction, executeStopAction, openProvidersFromTask],
  );

  const dismissTaskActionError = useCallback(
    (taskID: string) => {
      setActionError(taskID, undefined);
      setActionNotice(taskID, undefined);
    },
    [setActionError, setActionNotice],
  );

  const dismissTask = useCallback((taskID: string) => {
    setDismissedTaskIDs((current) => {
      if (current.has(taskID)) return current;
      const next = new Set(current);
      next.add(taskID);
      return next;
    });
  }, []);

  const clearFinishedTasks = useCallback(() => {
    const clearable = taskViewRef.current.clearableCompletedIDs;
    setDismissedTaskIDs((current) => {
      let changed = false;
      const next = new Set(current);
      for (const taskID of clearable) {
        if (next.has(taskID)) continue;
        next.add(taskID);
        changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  const closeAbandonDialog = useCallback(() => setAbandonTaskID(null), []);
  const refreshAbandonTask = useCallback(
    (targetTaskID: string) => executeAction("refresh", targetTaskID),
    [executeAction],
  );
  const confirmAbandonTask = useCallback(
    (targetTaskID: string) => executeAction("abandon", targetTaskID),
    [executeAction],
  );

  return {
    taskView,
    pendingTaskActions,
    taskActionErrors,
    taskActionNotices,
    taskListError: tasksQuery.isError ? formatApiError(tasksQuery.error, "task") : "",
    refreshOnOpen,
    requestTaskAction,
    focusTaskNode,
    openTaskConfig,
    openProvidersFromTask,
    dismissTaskActionError,
    dismissTask,
    clearFinishedTasks,
    abandonTask,
    abandonTaskAction: abandonTask ? pendingTaskActions[abandonTask.id] : undefined,
    closeAbandonDialog,
    refreshAbandonTask,
    confirmAbandonTask,
    stopDecision,
    resolveStopDecision,
  };
}
