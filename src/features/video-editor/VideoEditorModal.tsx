import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { api, type MediaPreview, type OverlayFontCatalog } from "@/api/client";
import { registerMediaConsumer, useManagedMediaSource } from "@/components/shared/managedMedia";
import {
  MediaEditorShell,
  MediaEditorTransport,
  MediaEditorUnsavedDialog,
  MediaEditorViewerHeader,
} from "@/components/shared/MediaEditorShell";
import { applyPlaybackVolume, usePlaybackVolume } from "@/components/shared/playbackVolume";
import type { DerivedMediaSubmission } from "@/components/shared/workspaceContracts";
import { AudioLines, Gauge, Scissors, Stamp, Type } from "@/components/ui/icons";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { isSubmitShortcut } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import {
  REGISTERED_VIDEO_EDITOR_TOOLS,
  type VideoEditorTool,
  type VideoEditorToolHandle,
  type VideoEditorToolProps,
} from "./videoEditorTools";
import { VideoMuxAudioTool } from "./VideoMuxAudioTool";
import { VideoOverlayTextTool } from "./VideoOverlayTextTool";
import { VideoSpeedTool } from "./VideoSpeedTool";
import { VideoTrimTool } from "./VideoTrimTool";
import { VideoWatermarkTool } from "./VideoWatermarkTool";
import {
  createWorkbenchChromeStore,
  updateWorkbenchChromeStore,
  useSessionAsyncResource,
  type VideoWorkbenchHost,
  type WorkbenchChromeState,
  type WorkbenchChromeStore,
  type WorkbenchSlots,
  type WorkbenchStageHandlers,
  type WorkbenchStageSize,
  type WorkbenchVideoHandlers,
} from "./videoWorkbenchHost";

export interface VideoEditorModalProps {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  media: MediaPreview;
  initialTool: VideoEditorTool;
  onClose: () => void;
  onSubmit: (submission: DerivedMediaSubmission) => Promise<void>;
}

type PendingUnsavedAction =
  | {
      readonly type: "close";
      readonly commitLabel: string;
      readonly canSubmit: boolean;
    }
  | {
      readonly type: "switch";
      readonly nextTool: VideoEditorTool;
      readonly commitLabel: string;
      readonly canSubmit: boolean;
    };

const ZERO_STAGE_SIZE: WorkbenchStageSize = { width: 0, height: 0 };
const PREWARM_DELAY_MS = 80;

function usesStandardGlobalVolume(tool: VideoEditorTool): boolean {
  return tool === "trim" || tool === "text" || tool === "watermark";
}

function renderToolIcon(tool: VideoEditorTool): React.JSX.Element {
  switch (tool) {
    case "trim":
      return <Scissors size={13} aria-hidden="true" />;
    case "text":
      return <Type size={13} aria-hidden="true" />;
    case "speed":
      return <Gauge size={13} aria-hidden="true" />;
    case "mux":
      return <AudioLines size={13} aria-hidden="true" />;
    case "watermark":
      return <Stamp size={13} aria-hidden="true" />;
  }
}

function renderActiveTool(tool: VideoEditorTool, props: VideoEditorToolProps): React.JSX.Element {
  switch (tool) {
    case "trim":
      return <VideoTrimTool key="trim" {...props} />;
    case "text":
      return <VideoOverlayTextTool key="text" {...props} />;
    case "speed":
      return <VideoSpeedTool key="speed" {...props} />;
    case "mux":
      return <VideoMuxAudioTool key="mux" {...props} />;
    case "watermark":
      return <VideoWatermarkTool key="watermark" {...props} />;
  }
}

function WorkbenchViewerHeader({
  store,
}: {
  readonly store: WorkbenchChromeStore;
}): React.JSX.Element {
  const viewerHeader = useStore(store, (state) => state.viewerHeader);
  return <MediaEditorViewerHeader {...viewerHeader} />;
}

function WorkbenchTransport({
  store,
}: {
  readonly store: WorkbenchChromeStore;
}): React.JSX.Element {
  const transport = useStore(store, (state) => state.transport);
  return <MediaEditorTransport {...transport} />;
}

interface WorkbenchStageSectionProps {
  readonly store: WorkbenchChromeStore;
  readonly stageFocusRef: RefObject<HTMLDivElement | null>;
  readonly setStageEl: (el: HTMLDivElement | null) => void;
  readonly setVideoEl: (el: HTMLVideoElement | null) => void;
  readonly setOverlaySlotEl: (el: HTMLDivElement | null) => void;
  readonly setAlertsSlotEl: (el: HTMLDivElement | null) => void;
  readonly setTimelineSlotEl: (el: HTMLDivElement | null) => void;
  readonly videoHandlersRef: RefObject<WorkbenchVideoHandlers>;
  readonly stageHandlersRef: RefObject<WorkbenchStageHandlers>;
  readonly onVideoLoadError: () => void;
}

function WorkbenchStageSection({
  store,
  stageFocusRef,
  setStageEl,
  setVideoEl,
  setOverlaySlotEl,
  setAlertsSlotEl,
  setTimelineSlotEl,
  videoHandlersRef,
  stageHandlersRef,
  onVideoLoadError,
}: WorkbenchStageSectionProps): React.JSX.Element {
  const stage = useStore(store, (state) => state.stage);

  const attachStageRef = useCallback(
    (node: HTMLDivElement | null) => {
      stageFocusRef.current = node;
      setStageEl(node);
    },
    [setStageEl, stageFocusRef],
  );

  return (
    <section className="media-editor-stage-col" aria-hidden={stage.stageAriaHidden || undefined}>
      <WorkbenchViewerHeader store={store} />

      <div
        ref={attachStageRef}
        tabIndex={-1}
        data-testid={stage.stageTestID}
        data-media-focus={stage.stageFocusMode}
        className={cn("media-editor-video-stage", stage.stageFlush && "is-flush")}
        onPointerDown={(event) => stageHandlersRef.current.onPointerDown?.(event)}
        onClick={(event) => stageHandlersRef.current.onClick?.(event)}
      >
        <video
          ref={setVideoEl}
          data-testid={stage.videoTestID}
          className={cn("media-editor-video", stage.videoOffscreen && "is-offscreen")}
          style={stage.videoStyle}
          aria-label={stage.videoAriaLabel}
          playsInline
          preload="metadata"
          onLoadedMetadata={(event) => videoHandlersRef.current.onLoadedMetadata?.(event)}
          onLoadedData={(event) => videoHandlersRef.current.onLoadedData?.(event)}
          onDurationChange={(event) => videoHandlersRef.current.onDurationChange?.(event)}
          onPlay={(event) => videoHandlersRef.current.onPlay?.(event)}
          onPause={(event) => videoHandlersRef.current.onPause?.(event)}
          onTimeUpdate={(event) => videoHandlersRef.current.onTimeUpdate?.(event)}
          onSeeked={(event) => videoHandlersRef.current.onSeeked?.(event)}
          onEnded={(event) => videoHandlersRef.current.onEnded?.(event)}
          onError={(event) => {
            onVideoLoadError();
            videoHandlersRef.current.onError?.(event);
          }}
        />
        <div ref={setOverlaySlotEl} className="contents" />
      </div>

      <div ref={setAlertsSlotEl} className="contents" />

      <WorkbenchTransport store={store} />

      <div ref={setTimelineSlotEl} className="contents" />
    </section>
  );
}

type VideoEditorSessionProps = Omit<VideoEditorModalProps, "open">;

function VideoEditorSession({
  projectID,
  sourceNodeID,
  sourceAssetID,
  media,
  initialTool,
  onClose,
  onSubmit,
}: VideoEditorSessionProps): React.JSX.Element {
  const { messages } = useLocale();
  const globalVolume = usePlaybackVolume();
  const sourceURL = media.media_url;

  const [activeTool, setActiveTool] = useState<VideoEditorTool>(initialTool);
  const [toolHandle, setToolHandle] = useState<VideoEditorToolHandle | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingUnsavedAction | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<WorkbenchStageSize>(ZERO_STAGE_SIZE);
  const [slots, setSlots] = useState<WorkbenchSlots | null>(null);
  const [videoLoadFailed, setVideoLoadFailed] = useState(false);

  const chromeStore = useMemo(() => createWorkbenchChromeStore(), []);

  const stageFocusRef = useRef<HTMLDivElement | null>(null);
  const overlaySlotRef = useRef<HTMLDivElement | null>(null);
  const alertsSlotRef = useRef<HTMLDivElement | null>(null);
  const timelineSlotRef = useRef<HTMLDivElement | null>(null);
  const inspectorSlotRef = useRef<HTMLDivElement | null>(null);
  const pickerSlotRef = useRef<HTMLDivElement | null>(null);

  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const stageElRef = useRef<HTMLDivElement | null>(null);
  const toolHandleRef = useRef<VideoEditorToolHandle | null>(null);
  const videoHandlersRef = useRef<WorkbenchVideoHandlers>({});
  const stageHandlersRef = useRef<WorkbenchStageHandlers>({});
  const submittingRef = useRef(false);
  const pendingActionRef = useRef<PendingUnsavedAction | null>(null);
  const prevInitialToolRef = useRef<VideoEditorTool>(initialTool);

  videoElRef.current = videoEl;
  stageElRef.current = stageEl;
  submittingRef.current = submitting;
  pendingActionRef.current = pendingAction;

  // Trigger: global volume slider changes while Speed (reverse/mute) or Mux (replace mute / per-track gain) is active.
  // Failure if switched to useManagedMediaElement: global volume updates unconditionally overwrite video.volume/muted,
  // unmuting reverse legs and replaced original audio tracks.
  // Guarded by tests/videoEditorPlaybackTools.test.tsx and tests/videoEditorMediaPickerTools.test.tsx.
  useManagedMediaSource(sourceURL, true, videoEl);
  useEffect(() => (sourceURL ? registerMediaConsumer(sourceURL) : undefined), [sourceURL]);

  useEffect(() => {
    if (!videoEl || !usesStandardGlobalVolume(activeTool)) return;
    applyPlaybackVolume(videoEl, globalVolume);
  }, [activeTool, globalVolume, videoEl]);

  const probeFetcher = useMemo(
    () =>
      projectID && sourceAssetID ? () => api.tasks.probeVideoAudio(projectID, sourceAssetID) : null,
    [projectID, sourceAssetID],
  );
  const fontFetcher = useMemo(
    () => async (): Promise<OverlayFontCatalog> => {
      const catalog = await api.tasks.listOverlayFonts();
      return {
        default_family: catalog?.default_family ?? "",
        fonts: Array.isArray(catalog?.fonts) ? catalog.fonts : [],
      };
    },
    [],
  );

  const videoProbeResource = useSessionAsyncResource(probeFetcher);
  const fontCatalogResource = useSessionAsyncResource(fontFetcher);
  const { ensure: ensureVideoProbe, prewarm: prewarmVideoProbe } = videoProbeResource;
  const { ensure: ensureFontCatalog, prewarm: prewarmFontCatalog } = fontCatalogResource;

  // Pre-warm ffprobe and fontconfig catalog once idle after first paint; prewarm() no-ops unless status === "idle".
  useEffect(() => {
    const timer = window.setTimeout(() => {
      prewarmVideoProbe();
      prewarmFontCatalog();
    }, PREWARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [prewarmFontCatalog, prewarmVideoProbe]);

  const syncSlots = useCallback(() => {
    const stageOverlay = overlaySlotRef.current;
    const alerts = alertsSlotRef.current;
    const timeline = timelineSlotRef.current;
    const inspector = inspectorSlotRef.current;
    const picker = pickerSlotRef.current;
    if (!stageOverlay || !alerts || !timeline || !inspector || !picker) {
      setSlots((current) => (current === null ? current : null));
      return;
    }
    setSlots((current) =>
      current &&
      current.stageOverlay === stageOverlay &&
      current.alerts === alerts &&
      current.timeline === timeline &&
      current.inspector === inspector &&
      current.picker === picker
        ? current
        : { stageOverlay, alerts, timeline, inspector, picker },
    );
  }, []);

  const setOverlaySlotEl = useCallback(
    (node: HTMLDivElement | null) => {
      overlaySlotRef.current = node;
      syncSlots();
    },
    [syncSlots],
  );
  const setAlertsSlotEl = useCallback(
    (node: HTMLDivElement | null) => {
      alertsSlotRef.current = node;
      syncSlots();
    },
    [syncSlots],
  );
  const setTimelineSlotEl = useCallback(
    (node: HTMLDivElement | null) => {
      timelineSlotRef.current = node;
      syncSlots();
    },
    [syncSlots],
  );
  const setInspectorSlotEl = useCallback(
    (node: HTMLDivElement | null) => {
      inspectorSlotRef.current = node;
      syncSlots();
    },
    [syncSlots],
  );
  const setPickerSlotEl = useCallback(
    (node: HTMLDivElement | null) => {
      pickerSlotRef.current = node;
      syncSlots();
    },
    [syncSlots],
  );

  const remeasureStageSize = useCallback(() => {
    const node = stageElRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    setStageSize((current) =>
      current.width === rect.width && current.height === rect.height
        ? current
        : { width: rect.width, height: rect.height },
    );
  }, []);

  useEffect(() => {
    if (!stageEl) return undefined;
    remeasureStageSize();
    window.addEventListener("resize", remeasureStageSize);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", remeasureStageSize);
    }
    const observer = new ResizeObserver(() => remeasureStageSize());
    observer.observe(stageEl);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", remeasureStageSize);
    };
  }, [remeasureStageSize, stageEl]);

  const syncChrome = useCallback(
    (chrome: WorkbenchChromeState) => {
      updateWorkbenchChromeStore(chromeStore, chrome);
    },
    [chromeStore],
  );

  const syncHandlers = useCallback(
    (videoHandlers: WorkbenchVideoHandlers, stageHandlers: WorkbenchStageHandlers) => {
      videoHandlersRef.current = videoHandlers;
      stageHandlersRef.current = stageHandlers;
    },
    [],
  );

  const handleVideoLoadError = useCallback(() => {
    setVideoLoadFailed(true);
  }, []);

  const handleToolHandleChange = useCallback((handle: VideoEditorToolHandle | null) => {
    toolHandleRef.current = handle;
    setToolHandle(handle);
  }, []);

  const handleSubmittingChange = useCallback((nextSubmitting: boolean) => {
    submittingRef.current = nextSubmitting;
    setSubmitting(nextSubmitting);
  }, []);

  const transitionToTool = useCallback(
    (nextTool: VideoEditorTool) => {
      const el = videoElRef.current;
      if (el) {
        if (!el.paused) {
          el.pause();
        }
        if (el.playbackRate !== 1) {
          el.playbackRate = 1;
        }
      }
      handleToolHandleChange(null);
      videoHandlersRef.current = {};
      stageHandlersRef.current = {};
      setActiveTool(nextTool);
    },
    [handleToolHandleChange],
  );

  useEffect(() => {
    if (prevInitialToolRef.current === initialTool) return;
    prevInitialToolRef.current = initialTool;
    setSubmitting(false);
    setPendingAction(null);
    transitionToTool(initialTool);
  }, [initialTool, transitionToTool]);

  const handleRequestClose = useCallback(() => {
    if (submittingRef.current) return;
    const handle = toolHandleRef.current;
    if (handle?.isDirty) {
      setPendingAction({
        type: "close",
        commitLabel: handle.commitLabel,
        canSubmit: handle.canSubmit,
      });
      return;
    }
    onClose();
  }, [onClose]);

  const handleSelectTool = useCallback(
    (nextTool: VideoEditorTool) => {
      if (submittingRef.current || nextTool === activeTool) {
        return;
      }
      const handle = toolHandleRef.current;
      if (handle?.isDirty) {
        setPendingAction({
          type: "switch",
          nextTool,
          commitLabel: handle.commitLabel,
          canSubmit: handle.canSubmit,
        });
        return;
      }
      transitionToTool(nextTool);
    },
    [activeTool, transitionToTool],
  );

  const handleDialogKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingKeyEvent(event.nativeEvent, null)) return;
    if (isSubmitShortcut(event.nativeEvent)) {
      const handle = toolHandleRef.current;
      if (!handle?.canSubmit || submittingRef.current || pendingActionRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      void handle.submit();
      return;
    }
    toolHandleRef.current?.onKeyDown?.(event);
  }, []);

  const handleShellRequestClose = useCallback(() => {
    if (toolHandleRef.current?.onEscape?.()) return;
    handleRequestClose();
  }, [handleRequestClose]);

  const handleDiscardPending = useCallback(() => {
    const action = pendingActionRef.current;
    setPendingAction(null);
    if (!action) return;
    if (action.type === "switch") {
      transitionToTool(action.nextTool);
      return;
    }
    onClose();
  }, [onClose, transitionToTool]);

  const handleCommitPending = useCallback(() => {
    setPendingAction(null);
    const handle = toolHandleRef.current;
    if (!handle?.canSubmit) return;
    void handle.submit();
  }, []);

  const host = useMemo<VideoWorkbenchHost | null>(() => {
    if (!slots) return null;
    return {
      videoEl,
      stageEl,
      stageSize,
      remeasureStageSize,
      slots,
      syncChrome,
      syncHandlers,
      videoLoadFailed,
      videoProbe: videoProbeResource.state,
      ensureVideoProbe,
      fontCatalog: fontCatalogResource.state,
      ensureFontCatalog,
    };
  }, [
    ensureFontCatalog,
    ensureVideoProbe,
    fontCatalogResource.state,
    remeasureStageSize,
    slots,
    stageEl,
    stageSize,
    syncChrome,
    syncHandlers,
    videoEl,
    videoLoadFailed,
    videoProbeResource.state,
  ]);

  const modeBar = (
    <Tabs
      value={activeTool}
      onValueChange={(nextValue) => {
        const nextTool = REGISTERED_VIDEO_EDITOR_TOOLS.find((tool) => tool.id === nextValue);
        if (nextTool) handleSelectTool(nextTool.id);
      }}
    >
      <TabsList
        className="media-editor-mode-bar"
        aria-label={messages.videoEditorToolNavAriaLabel()}
      >
        {REGISTERED_VIDEO_EDITOR_TOOLS.map((tool) => {
          const selected = tool.id === activeTool;
          return (
            <TabsTab
              key={tool.id}
              value={tool.id}
              data-testid={tool.testID}
              className={cn("media-editor-mode-tab", selected && "is-active")}
              disabled={submitting}
            >
              {renderToolIcon(tool.id)}
              <span>{tool.label()}</span>
            </TabsTab>
          );
        })}
      </TabsList>
    </Tabs>
  );

  return (
    <>
      <MediaEditorShell
        open
        title={messages.videoEditorTitle()}
        sourceName={media.name}
        closeLabel={messages.sharedActionClose()}
        busy={submitting}
        hasUnsavedChanges={Boolean(toolHandle?.isDirty)}
        testID="video-editor-modal"
        headerCenter={modeBar}
        initialFocus={stageFocusRef}
        onRequestClose={handleShellRequestClose}
        onKeyDown={handleDialogKeyDown}
      >
        <WorkbenchStageSection
          store={chromeStore}
          stageFocusRef={stageFocusRef}
          setStageEl={setStageEl}
          setVideoEl={setVideoEl}
          setOverlaySlotEl={setOverlaySlotEl}
          setAlertsSlotEl={setAlertsSlotEl}
          setTimelineSlotEl={setTimelineSlotEl}
          videoHandlersRef={videoHandlersRef}
          stageHandlersRef={stageHandlersRef}
          onVideoLoadError={handleVideoLoadError}
        />
        <div ref={setInspectorSlotEl} className="contents" />
        <div ref={setPickerSlotEl} className="contents" />

        {host
          ? renderActiveTool(activeTool, {
              projectID,
              sourceNodeID,
              sourceAssetID,
              media,
              host,
              onRequestClose: handleRequestClose,
              onSubmit,
              onSubmittingChange: handleSubmittingChange,
              onToolHandleChange: handleToolHandleChange,
            })
          : null}
      </MediaEditorShell>

      <MediaEditorUnsavedDialog
        open={pendingAction !== null}
        description={
          pendingAction?.type === "switch"
            ? messages.videoEditorUnsavedSwitchDescription()
            : messages.videoEditorUnsavedExitDescription()
        }
        discardLabel={
          pendingAction?.type === "switch"
            ? messages.videoEditorUnsavedDiscardAndSwitch()
            : undefined
        }
        commitLabel={pendingAction?.commitLabel ?? ""}
        commitDisabled={!pendingAction?.canSubmit}
        busy={submitting}
        testIDPrefix="video-editor-unsaved"
        onDiscard={handleDiscardPending}
        onKeepEditing={() => setPendingAction(null)}
        onCommit={handleCommitPending}
      />
    </>
  );
}

export function VideoEditorModal({
  open,
  projectID,
  sourceNodeID,
  sourceAssetID,
  media,
  initialTool,
  onClose,
  onSubmit,
}: VideoEditorModalProps): React.JSX.Element | null {
  if (!open) return null;
  const mediaSessionKey = `${projectID}:${sourceNodeID}:${sourceAssetID}:${media.media_url}:${media.duration_ms}`;
  return (
    <VideoEditorSession
      key={mediaSessionKey}
      projectID={projectID}
      sourceNodeID={sourceNodeID}
      sourceAssetID={sourceAssetID}
      media={media}
      initialTool={initialTool}
      onClose={onClose}
      onSubmit={onSubmit}
    />
  );
}
