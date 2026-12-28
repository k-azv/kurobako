import { useCallback, useEffect, useRef, useState } from "react";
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
import { TooltipHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import { TextStopDecisionDialog } from "@/components/tasks/TextStopDecisionDialog";
import { api, formatApiError, type Project, type TaskStatus, type Viewport } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { activeMessages, useLocale } from "@/lib/i18n";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { VolumeControl } from "@/components/shared/VolumeControl";
import type {
  CanvasNodeProjectionMap,
  CanvasNoticeOptions,
  CanvasNoticeTarget,
  CanvasOverlaySlotProps,
  CanvasReadState,
  LocalMediaReloadError,
} from "@/components/shared/workspaceContracts";
import { AudioFadeModal } from "@/features/audio-editor/AudioFadeModal";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { CanvasViewControls } from "@/features/canvas/CanvasViewControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ImageAnnotateModal } from "@/features/image-editor/ImageAnnotateModal";
import { ImageAngleModal } from "@/features/image-editor/ImageAngleModal";
import { ImageCropModal } from "@/features/image-editor/ImageCropModal";
import { ImageInpaintModal } from "@/features/image-editor/ImageInpaintModal";
import { DesignSheetEditorDialog } from "@/features/library/DesignSheetEditor";
import { LibraryModal } from "@/features/library/LibraryModal";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import { SaveToLibraryDialog } from "@/features/library/SaveToLibraryDialog";
import { MediaViewer } from "@/features/media/MediaViewer";
import { VideoSpeedModal } from "@/features/video-editor/VideoSpeedModal";
import { VideoMuxAudioModal } from "@/features/video-editor/VideoMuxAudioModal";
import { VideoOverlayTextModal } from "@/features/video-editor/VideoOverlayTextModal";
import { VideoOverlayWatermarkModal } from "@/features/video-editor/VideoOverlayWatermarkModal";
import { VideoTrimModal } from "@/features/video-editor/VideoTrimModal";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";
import { TaskListPopover } from "./TaskListPopover";
import { useWorkspaceTasks, type WorkspaceTasksResult } from "./useWorkspaceTasks";

declare global {
  interface Window {
    kurobakoFlushPending?: () => Promise<void>;
  }
}

type WorkspaceSaveStatus = "pending" | "saved" | "error";

const DEFAULT_SAVE_DEBOUNCE_MS = 420;
function renderWorkspaceOverlays(
  slot: CanvasOverlaySlotProps,
  canvasReadState: CanvasReadState,
): React.JSX.Element {
  const imageEditTarget = slot.imageEditTarget;
  return (
    <>
      {slot.viewer ? (
        <MediaViewer
          value={slot.viewer}
          close={() => slot.setViewer(null)}
          exportMedia={slot.exportViewerMedia}
          exportState={slot.exportState}
          onEditImage={slot.openImageEditFromViewer}
          onTrimVideo={(target) => slot.openDerivedMediaFromViewer("video_trim", target)}
          onSpeedVideo={(target) => slot.openDerivedMediaFromViewer("video_speed", target)}
          onFadeAudio={(target) => slot.openDerivedMediaFromViewer("audio_fade", target)}
          onMuxAudio={(target) => slot.openDerivedMediaFromViewer("video_mux_audio", target)}
          onOverlayText={(target) => slot.openDerivedMediaFromViewer("video_overlay_text", target)}
          onWatermarkVideo={(target) =>
            slot.openDerivedMediaFromViewer("video_overlay_watermark", target)
          }
          tasksByID={slot.viewerTasksByID}
          latestUnit={slot.viewerLatestTask}
          taskControl={slot.taskControl}
          nodeAvailable={
            !slot.viewer.nodeID ||
            canvasReadState !== "ready" ||
            slot.nodeProjection.has(slot.viewer.nodeID)
          }
          versionSwitchFlow={slot.versionSwitchFlow}
          onApplyVersionConfig={
            slot.viewer.nodeID
              ? (versionID) => slot.applyVersionConfig(slot.viewer!.nodeID!, versionID)
              : undefined
          }
          onBranchVersion={
            slot.viewer.nodeID
              ? (version) =>
                  slot.branchVersionToNode(slot.viewer!.nodeID!, version, { source: "viewer" })
              : undefined
          }
          pendingVideoFrameReload={slot.pendingViewerVideoFrameReload}
          onExtractVideoFrame={
            slot.viewer.nodeID ? (request) => slot.extractVideoFrameFromViewer(request) : undefined
          }
          onRetryVideoFrameReload={slot.retryViewerVideoFrameReload}
          versionApplyFeedback={slot.versionApplyFeedback}
        />
      ) : null}

      {imageEditTarget?.mode === "crop" ? (
        <ImageCropModal
          open
          sourceURL={imageEditTarget.media.media_url}
          sourceMimeType={imageEditTarget.media.mime_type}
          sourceName={imageEditTarget.media.name}
          onClose={slot.closeImageEdit}
          onCommit={(payload) =>
            slot.commitImageEdit({
              mode: "crop",
              sourceNodeID: imageEditTarget.sourceNodeID,
              sourceAssetID: imageEditTarget.sourceAssetID,
              media: imageEditTarget.media,
              payload,
            })
          }
        />
      ) : null}

      {imageEditTarget?.mode === "annotate" ? (
        <ImageAnnotateModal
          open
          sourceURL={imageEditTarget.media.media_url}
          sourceMimeType={imageEditTarget.media.mime_type}
          sourceName={imageEditTarget.media.name}
          onClose={slot.closeImageEdit}
          onCommit={(payload) =>
            slot.commitImageEdit({
              mode: "annotate",
              sourceNodeID: imageEditTarget.sourceNodeID,
              sourceAssetID: imageEditTarget.sourceAssetID,
              media: imageEditTarget.media,
              payload,
            })
          }
        />
      ) : null}

      {imageEditTarget?.mode === "inpaint" ? (
        <ImageInpaintModal
          open
          sourceNodeID={imageEditTarget.sourceNodeID}
          sourceAssetID={imageEditTarget.sourceAssetID}
          sourceHasMetadata={imageEditTarget.media.has_metadata}
          sourceURL={imageEditTarget.media.media_url}
          sourceName={imageEditTarget.media.name}
          onClose={slot.closeImageEdit}
          onCommit={(payload) =>
            slot.commitImageEdit({
              mode: "inpaint",
              sourceNodeID: imageEditTarget.sourceNodeID,
              sourceAssetID: imageEditTarget.sourceAssetID,
              media: imageEditTarget.media,
              payload,
            })
          }
        />
      ) : null}

      {imageEditTarget?.mode === "angle" ? (
        <ImageAngleModal
          open
          sourceNodeID={imageEditTarget.sourceNodeID}
          sourceAssetID={imageEditTarget.sourceAssetID}
          sourceHasMetadata={imageEditTarget.media.has_metadata}
          sourceURL={imageEditTarget.media.media_url}
          sourceName={imageEditTarget.media.name}
          onClose={slot.closeImageEdit}
          onCommit={(payload) =>
            slot.commitImageEdit({
              mode: "angle",
              sourceNodeID: imageEditTarget.sourceNodeID,
              sourceAssetID: imageEditTarget.sourceAssetID,
              media: imageEditTarget.media,
              payload,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "video_trim" ? (
        <VideoTrimModal
          open
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          durationMs={slot.derivedMediaTool.target.media.duration_ms}
          onClose={slot.closeDerivedMedia}
          onSubmit={(startMs, endMs) =>
            slot.commitDerivedMedia({
              kind: "video_trim",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              startMs,
              endMs,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "video_speed" ? (
        <VideoSpeedModal
          open
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          durationMs={
            slot.derivedMediaTool.target.media.video_duration_ms ||
            slot.derivedMediaTool.target.media.duration_ms
          }
          onClose={slot.closeDerivedMedia}
          onSubmit={(params) =>
            slot.commitDerivedMedia({
              kind: "video_speed",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              ...params,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "audio_fade" ? (
        <AudioFadeModal
          open
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          durationMs={slot.derivedMediaTool.target.media.duration_ms}
          onClose={slot.closeDerivedMedia}
          onSubmit={(fadeInMs, fadeOutMs) =>
            slot.commitDerivedMedia({
              kind: "audio_fade",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              fadeInMs,
              fadeOutMs,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "video_mux_audio" ? (
        <VideoMuxAudioModal
          open
          projectID={slot.projectID}
          sourceAssetID={slot.derivedMediaTool.target.sourceAssetID}
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          videoDurationMs={slot.derivedMediaTool.target.media.duration_ms}
          onClose={slot.closeDerivedMedia}
          onSubmit={(input) =>
            slot.commitDerivedMedia({
              kind: "video_mux_audio",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              ...input,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "video_overlay_text" ? (
        <VideoOverlayTextModal
          open
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          durationMs={slot.derivedMediaTool.target.media.duration_ms}
          videoWidth={slot.derivedMediaTool.target.media.width}
          videoHeight={slot.derivedMediaTool.target.media.height}
          onClose={slot.closeDerivedMedia}
          onSubmit={(items) =>
            slot.commitDerivedMedia({
              kind: "video_overlay_text",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              items,
            })
          }
        />
      ) : null}

      {slot.derivedMediaTool?.kind === "video_overlay_watermark" ? (
        <VideoOverlayWatermarkModal
          open
          projectID={slot.projectID}
          sourceAssetID={slot.derivedMediaTool.target.sourceAssetID}
          sourceURL={slot.derivedMediaTool.target.media.media_url}
          sourceName={slot.derivedMediaTool.target.media.name}
          videoDurationMs={slot.derivedMediaTool.target.media.duration_ms}
          sourceWidth={slot.derivedMediaTool.target.media.width}
          sourceHeight={slot.derivedMediaTool.target.media.height}
          onClose={slot.closeDerivedMedia}
          onSubmit={(input) =>
            slot.commitDerivedMedia({
              kind: "video_overlay_watermark",
              sourceNodeID: slot.derivedMediaTool!.target.sourceNodeID,
              sourceAssetID: slot.derivedMediaTool!.target.sourceAssetID,
              ...input,
            })
          }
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
          taskControl={slot.taskControl}
          onTaskAction={slot.onTaskAction}
          enqueue={slot.enqueueConfigWork}
          flushPendingCanvasLayouts={slot.flushPendingCanvasLayouts}
          onUndo={async () => {
            await slot.undoProject().catch(() => {});
          }}
          onRedo={async () => {
            await slot.redoProject().catch(() => {});
          }}
          close={() => slot.setConfigurationNode(null)}
          closeCanvasLayer={slot.closeCanvasLayer}
          registerPromptEditorFlush={slot.registerPromptEditorFlush}
          onHighlightReferenceEdge={slot.onHighlightReferenceEdge}
          onPromptMentionNodeLinked={slot.onPromptMentionNodeLinked}
          onSaveDesignSheet={slot.setSaveDesignSheetSource}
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
        onDropDesignSheet={slot.dropDesignSheet}
        onAttachDesignSheet={slot.attachDesignSheet}
        onAddLibraryItem={slot.addLibraryItemToCanvas}
        onAddProjectAsset={slot.addProjectAssetToCanvas}
        onApplyPrompt={slot.applyLibraryPrompt}
        onPreview={slot.openLibraryViewer}
        onPreviewLibraryItem={slot.openLibraryItemViewer}
        onSaveAsset={slot.openSaveAsset}
      />

      <DesignSheetEditorDialog
        open={Boolean(slot.saveDesignSheetSource)}
        projectID={slot.projectID}
        source={slot.saveDesignSheetSource}
        onOpenChange={(next) => {
          if (!next) slot.setSaveDesignSheetSource(null);
        }}
        onSaved={(sheet, destination) =>
          slot.showNotice(
            destination
              ? activeMessages().workspaceSavedDesignSheetToDestination(sheet.name, destination)
              : activeMessages().workspaceSavedDesignSheetToLibrary(sheet.name),
          )
        }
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
    (nodeID: string, options?: { openConfig?: boolean; allowRecordFallback?: boolean }): boolean =>
      canvasRef.current?.focusNode(nodeID, options) ?? false,
    [],
  );
  const reloadCanvas = useCallback(
    () =>
      canvasRef.current?.reloadCanvas() ??
      Promise.resolve({ accepted: false, projection: new Map() }),
    [],
  );
  const showCanvasNotice = useCallback(
    (text: string, target?: CanvasNoticeTarget, options?: CanvasNoticeOptions) => {
      canvasRef.current?.showNotice(text, target, options);
    },
    [],
  );
  const setLocalMediaReloadError = useCallback((error: LocalMediaReloadError | null) => {
    canvasRef.current?.setLocalMediaReloadError(error);
  }, []);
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
    nodeProjection,
    reloadCanvas,
    showCanvasNotice,
    setLocalMediaReloadError,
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

  const handleDerivedTaskSubmitted = useCallback(
    (task: { id: string; status: TaskStatus }) => {
      tasks.seedDerivedStatus(task.id, task.status);
    },
    [tasks.seedDerivedStatus],
  );

  const renderOverlays = useCallback(
    (slot: CanvasOverlaySlotProps) => renderWorkspaceOverlays(slot, canvasReadState),
    [canvasReadState],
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
      <div className="workspace-top-hud pointer-events-none absolute top-4 right-[18px] left-[18px] z-50 flex items-center justify-between gap-3 max-[960px]:gap-2 max-[760px]:inset-x-3 max-[480px]:flex-wrap max-[480px]:items-start max-[480px]:gap-1.5">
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
        className="hud-pill ui-surface-hud absolute bottom-4 left-[18px] z-50 grid size-[38px] cursor-pointer place-items-center rounded-full bg-glass-hud p-0 text-ink-secondary transition-[background-color,color,transform] duration-150 ease-optical hover:bg-well hover:text-ink-primary active:scale-[0.95] max-[760px]:left-3"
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
          tasksReady={tasks.tasksReady}
          onDerivedTaskSubmitted={handleDerivedTaskSubmitted}
          onNodeProjectionChange={setNodeProjection}
          onCanvasReadStateChange={setCanvasReadState}
          onFocusNode={focusLibraryNode}
          pendingTaskActions={tasks.pendingUnitActions}
          taskActionErrors={tasks.unitActionErrors}
          taskActionNotices={tasks.unitActionNotices}
          taskControl={tasks.taskControl}
          onTaskAction={tasks.requestUnitAction}
          onDismissTaskActionError={tasks.dismissUnitActionError}
          onMove={handleViewportMove}
          renderOverlays={renderOverlays}
        >
          <CanvasViewControls onRegisterViewportSync={save.registerViewportSync} />
        </Canvas>
      </section>

      <TaskAbandonDialog
        open={tasks.abandonTarget !== null}
        target={tasks.abandonTarget}
        unit={tasks.abandonUnit}
        member={tasks.abandonMember}
        pendingAction={tasks.abandonPendingAction}
        onClose={tasks.closeAbandonDialog}
        onRefresh={tasks.refreshAbandonTarget}
        onConfirm={tasks.confirmAbandonTarget}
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
          taskControl={tasks.taskControl}
          derivedOutputState={tasks.derivedOutputState}
          taskListError={tasks.taskListError}
          isRetryingTaskList={tasks.isRetryingTaskList}
          onRetryTaskList={tasks.retryTaskList}
          onDismiss={tasks.dismissUnit}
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
      className="hud-pill project-hud pointer-events-auto flex min-h-[38px] max-w-full min-w-0 items-center gap-2 px-3.5 py-1.5 max-[960px]:gap-1.5 max-[480px]:flex-[1_1_100%] max-[480px]:rounded-lg"
      data-testid="project-hud"
    >
      <TooltipHint label={messages.workspaceBackToProjects()} side="bottom" sideOffset={10}>
        <Button
          className="size-[26px]! flex-none p-0! text-ink-secondary! enabled:hover:bg-interactive-hover! enabled:hover:text-ink-primary! disabled:cursor-wait disabled:opacity-55!"
          data-testid="back-to-projects"
          type="button"
          variant="icon"
          size="sm"
          onClick={() => void onLeave()}
          disabled={leaving}
          aria-label={messages.workspaceBackToProjects()}
        >
          {leaving ? <LoaderCircle className="spin" size={16} /> : <ArrowLeft size={16} />}
        </Button>
      </TooltipHint>

      <div className="project-name-sizer grid max-w-[min(32vw,260px)] min-w-0 items-center transition-[min-width] duration-150 ease-optical focus-within:min-w-[min(180px,30vw)] max-[960px]:max-w-[min(30vw,190px)] max-[960px]:focus-within:min-w-[min(150px,28vw)] max-[760px]:max-w-[min(34vw,150px)] max-[480px]:max-w-none max-[480px]:flex-[1_1_90px] max-[480px]:focus-within:min-w-0">
        <span
          aria-hidden="true"
          className="invisible col-start-1 row-start-1 min-w-[64px] truncate border border-transparent px-[7px] py-[3px] text-[13px] font-semibold whitespace-pre"
        >
          {name || " "}
        </span>
        <InputWell
          radius="xs"
          size="sm"
          className="col-start-1 row-start-1 h-[27px] w-full min-w-[64px] border-transparent bg-transparent px-[7px] py-[3px] text-[13px] font-semibold text-ellipsis text-ink-primary hover:bg-interactive-rest focus:border-border-strong focus:bg-input"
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
      </div>

      <Divider orientation="vertical" className="h-3.5 bg-border-strong" aria-hidden="true" />

      <span
        className={cn(
          "inline-flex flex-none items-center justify-end gap-[5px] font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums max-[480px]:flex-wrap",
          status === "pending" && "text-ink-primary/85",
          status === "saved" && "text-status-done",
          status === "error" &&
            "rounded-xs border border-status-failed-border bg-status-failed-soft/70 px-2 py-0.5 text-status-failed",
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
              className="inline-flex h-[20px] cursor-pointer items-center gap-1 rounded-xs border-0 bg-status-failed-soft px-1.5 text-[11px] font-semibold whitespace-nowrap text-status-failed transition-[background-color,color,transform] duration-150 ease-optical hover:bg-status-failed-soft-strong active:scale-[0.97]"
              data-testid="retry-save"
              type="button"
              onClick={() => void onRetry()}
            >
              <RotateCcw size={11} />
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
