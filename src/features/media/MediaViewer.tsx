import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Check,
  CircleAlert,
  Crop,
  Download,
  Info,
  LayoutGrid,
  LoaderCircle,
  Paintbrush,
  PencilLine,
  Rotate3d,
  Scissors,
  SlidersHorizontal,
  SquareArrowUpRight,
  XIcon,
} from "@/components/ui/icons";
import type { MediaPreview, NodeVersion, TaskSummary } from "@/api/client";
import { EnsureQueryClientProvider } from "@/api/queries";
import { canFadeAudioSource, type AudioFadeTarget } from "@/components/shared/audioFade";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import type { MediaExportSnapshot } from "@/components/shared/mediaExport";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import { useMediaPlayback } from "@/components/shared/useMediaPlayback";
import { VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import type { VersionBranchOutcome } from "@/components/shared/versionBranchFeedback";
import {
  canExtractVideoFrameSource,
  normalizeFrameTimestampMs,
  type PendingVideoFrameReload,
  type VideoExtractFrameMode,
  type ViewerVideoFrameExtractOutcome,
  type ViewerVideoFrameExtractRequest,
} from "@/components/shared/videoFrameExtract";
import { canMuxVideoSource, type VideoMuxTarget } from "@/components/shared/videoMux";
import { canTrimVideoSource, type VideoTrimTarget } from "@/components/shared/videoTrim";
import { ViewerBranchFeedback, ViewerStatusBanner } from "@/components/shared/ViewerStatusBanner";
import {
  canEditDerivedImageSource,
  type DerivedImageEditMode,
  type DerivedImageEditTarget,
  type VersionApplyOutcome,
  type ViewerMedia,
  type ViewerVersionApplyFeedback,
  type ViewerVersionSwitchFlow,
} from "@/components/shared/workspaceContracts";
import { translateLibraryError } from "@/lib/errorMessages";
import { isConnectedFocusable } from "@/lib/focus";
import {
  formatByteSize,
  formatDimensions,
  formatDuration,
  formatFrameRate,
} from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import type { MediaKind } from "@/lib/mediaAssets";
import type { TaskActionController } from "@/lib/taskState";
import { isSameBatchDirectSwitch } from "@/lib/versionBatch";
import { cn } from "@/lib/utils";
import {
  MediaViewerGrid,
  buildViewerBatchGridItems,
  type ViewerGridScope,
} from "./MediaViewerGrid";
import {
  resolveViewerBatchTask,
  useViewerNodeVersions,
  useViewerPlaybackArbitrator,
} from "./useViewerBatchState";
import { MediaViewerStage, type ViewerStageMenuState } from "./MediaViewerStage";
import { isDerivationSourceInfoMode } from "./mediaViewerDerivation";
import { MetadataPanel, useMediaViewerMetadata } from "./mediaViewerMetadata";
import { useViewerVersionBranch } from "./useViewerVersionBranch";
import { useViewerVideoFrameExtract } from "./useViewerVideoFrameExtract";
import {
  ViewerExtractFrameFeedback,
  ViewerExtractFrameOrbMenu,
} from "./ViewerExtractFrameControls";
import { MediaViewerStageMenu } from "./MediaViewerStageMenu";

export type { ViewerMedia, ViewerStageMenuState };
export { MediaViewerStageMenu };

interface MediaViewerProps {
  value: ViewerMedia;
  close: () => void;
  exportMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  tasksByID?: ReadonlyMap<string, TaskSummary>;
  latestTask?: TaskSummary;
  taskControl?: TaskActionController;
  nodeAvailable?: boolean;
  onEditImage?: (target: DerivedImageEditTarget) => void;
  onTrimVideo?: (target: VideoTrimTarget) => void;
  onFadeAudio?: (target: AudioFadeTarget) => void;
  onMuxAudio?: (target: VideoMuxTarget) => void;
  pendingVideoFrameReload?: PendingVideoFrameReload | null;
  onExtractVideoFrame?: (
    request: ViewerVideoFrameExtractRequest,
  ) => Promise<ViewerVideoFrameExtractOutcome>;
  onRetryVideoFrameReload?: () => Promise<void>;
  onApplyVersionConfig?: (versionID: string) => Promise<VersionApplyOutcome>;
  onBranchVersion?: (version: NodeVersion) => Promise<VersionBranchOutcome>;
  versionSwitchFlow?: ViewerVersionSwitchFlow;
  versionApplyFeedback?: ViewerVersionApplyFeedback;
}

export function MediaViewer(props: MediaViewerProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <MediaViewerContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function MediaViewerContent({
  value,
  close,
  exportMedia,
  exportState,
  tasksByID,
  latestTask,
  taskControl,
  nodeAvailable = true,
  onEditImage,
  onTrimVideo,
  onFadeAudio,
  onMuxAudio,
  pendingVideoFrameReload = null,
  onExtractVideoFrame,
  onRetryVideoFrameReload,
  onApplyVersionConfig,
  onBranchVersion,
  versionSwitchFlow,
  versionApplyFeedback,
}: MediaViewerProps): React.JSX.Element {
  const { messages } = useLocale();
  const rawVersions = useViewerNodeVersions(value, latestTask, tasksByID);
  const versionState = useViewerVersionState(value, rawVersions);
  const branchState = useViewerVersionBranch(
    value.nodeID,
    versionState.previewVersion,
    onBranchVersion,
  );
  const arbitrator = useViewerPlaybackArbitrator();
  const [viewMode, setViewMode] = useState<"single" | "grid">("single");
  const [gridScope, setGridScope] = useState<ViewerGridScope>("batch");
  const [pendingSelection, setPendingSelection] = useState<NodeVersion | null>(null);
  const [switchingVersionID, setSwitchingVersionID] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState("");
  const switchInFlightRef = useRef(false);
  const selectionAnchor = useRef<HTMLDivElement>(null);
  const restoreViewerFocus = useViewerFocusReturn(value);
  const { media } = versionState.effectiveValue;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);
  const [extractMenuOpen, setExtractMenuOpen] = useState(false);
  const [viewerHovered, setViewerHovered] = useState(false);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);
  useEffect(
    () => arbitrator.registerPause("single", () => element?.pause()),
    [arbitrator, element],
  );
  useEffect(() => {
    setSwitchError("");
  }, [versionState.previewVersion?.id]);

  const resolvedBatchTask = useMemo(
    () =>
      resolveViewerBatchTask(
        value.nodeID,
        versionState.previewVersion,
        versionState.effectiveValue.assetID,
        latestTask,
        tasksByID,
      ),
    [
      latestTask,
      tasksByID,
      value.nodeID,
      versionState.effectiveValue.assetID,
      versionState.previewVersion,
    ],
  );
  const batchItems = useMemo(
    () => buildViewerBatchGridItems(versionState.versions, resolvedBatchTask),
    [resolvedBatchTask, versionState.versions],
  );
  const hasBatchScope = Boolean(resolvedBatchTask && batchItems.length > 0);
  const isMultiCandidateBatch = Boolean(resolvedBatchTask && resolvedBatchTask.requested_count > 1);
  const canShowGridToggle = Boolean(
    value.nodeID && (versionState.versions.length >= 2 || hasBatchScope),
  );
  useEffect(() => {
    if (!canShowGridToggle && viewMode === "grid") {
      arbitrator.pauseAll();
      setViewMode("single");
    }
  }, [arbitrator, canShowGridToggle, viewMode]);

  const playback = useMediaPlayback({
    mode: { kind: "coordinated", id: "single", arbitrator },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: messages.viewerMediaPlaybackFailed(),
  });
  const isCanvasVideoNode = value.kind === "video" && Boolean(value.nodeID);
  const activeVideoFrameReload = isCanvasVideoNode ? pendingVideoFrameReload : null;
  const extractState = useViewerVideoFrameExtract({
    nodeID: value.nodeID,
    assetID: versionState.effectiveValue.assetID,
    media,
    pendingReload: activeVideoFrameReload,
    onExtract: onExtractVideoFrame,
  });
  const canExtractFrame =
    viewMode === "single" &&
    Boolean(onExtractVideoFrame) &&
    canExtractVideoFrameSource({
      kind: value.kind,
      nodeID: value.nodeID,
      assetID: versionState.effectiveValue.assetID,
      mediaURL: media.media_url,
    });
  const canTrimVideo =
    viewMode === "single" &&
    Boolean(onTrimVideo) &&
    canTrimVideoSource({
      kind: value.kind,
      nodeID: value.nodeID,
      assetID: versionState.effectiveValue.assetID,
      mediaURL: media.media_url,
    });
  const canFadeAudio =
    viewMode === "single" &&
    Boolean(onFadeAudio) &&
    canFadeAudioSource({
      kind: value.kind,
      nodeID: value.nodeID,
      assetID: versionState.effectiveValue.assetID,
      mediaURL: media.media_url,
    });
  const canMuxAudio =
    viewMode === "single" &&
    Boolean(onMuxAudio) &&
    canMuxVideoSource({
      kind: value.kind,
      nodeID: value.nodeID,
      assetID: versionState.effectiveValue.assetID,
      mediaURL: media.media_url,
    });
  useEffect(() => {
    if ((!canExtractFrame || extractState.disabled) && extractMenuOpen) {
      setExtractMenuOpen(false);
    }
  }, [canExtractFrame, extractMenuOpen, extractState.disabled]);
  const playbackTimeMs = normalizeFrameTimestampMs(playback.position * 1000);
  const triggerExtractFrame = (mode: VideoExtractFrameMode) => {
    if (!canExtractFrame || extractState.disabled) return;
    let timestampMS = 0;
    if (mode === "current" && element instanceof HTMLMediaElement) {
      // Only pause and snapshot currentTime at the instant "Current Frame" is chosen so browsing menus never interrupts playback.
      if (!element.paused) element.pause();
      timestampMS = normalizeFrameTimestampMs(element.currentTime * 1000);
    }
    void extractState.extractFrame(mode, timestampMS);
  };
  const metadataState = useMediaViewerMetadata(
    versionState.effectiveValue,
    onApplyVersionConfig,
    versionApplyFeedback,
  );
  const isSourceInfo = isDerivationSourceInfoMode(
    media,
    metadataState.metadata,
    metadataState.derivation,
  );
  const canApplyConfig = Boolean(
    !isSourceInfo &&
    versionState.effectiveValue.nodeID &&
    versionState.effectiveValue.versionID &&
    onApplyVersionConfig,
  );
  const canEditImage =
    viewMode === "single" &&
    Boolean(onEditImage) &&
    canEditDerivedImageSource({
      kind: value.kind,
      nodeID: value.nodeID,
      assetID: versionState.effectiveValue.assetID,
      mediaURL: media.media_url,
    });
  const showBranchVersion = Boolean(
    value.nodeID &&
    (versionState.versions.length >= 2 || isMultiCandidateBatch) &&
    versionState.previewVersion?.media?.media_url &&
    onBranchVersion,
  );
  const hasMetadataPanel = Boolean(
    metadataState.metadata ||
    metadataState.derivation ||
    metadataState.metadataError ||
    canApplyConfig,
  );
  const showMetadataPanel = Boolean(metadataState.metadataOpen && hasMetadataPanel);
  const metadataAvailable = Boolean(
    metadataState.metadata || metadataState.derivation || metadataState.metadataError,
  );
  const infoLabel = isSourceInfo
    ? messages.viewerSourceInfoLabel()
    : messages.viewerMetadataLabel();
  let infoMenuLabel: string;
  if (isSourceInfo) {
    infoMenuLabel = showMetadataPanel
      ? messages.viewerActionHideSourceInfo()
      : messages.viewerActionShowSourceInfo();
  } else {
    infoMenuLabel = showMetadataPanel
      ? messages.viewerActionHideMetadata()
      : messages.viewerActionShowMetadata();
  }
  const exportBusy = exportState.status === "choosing" || exportState.status === "writing";
  const chromeVisible =
    viewMode === "grid" ||
    value.kind === "audio" ||
    viewerHovered ||
    showMetadataPanel ||
    exportBusy ||
    extractMenuOpen ||
    extractState.extracting ||
    Boolean(stageMenu);
  const selectedVersion =
    versionState.versions.find((candidate) => candidate.id === versionState.selectedVersionID) ??
    null;
  const exportCurrent = () => exportMedia(versionState.effectiveValue);
  const editCurrentImage = (mode: DerivedImageEditMode) => {
    if (!canEditImage || !value.nodeID || !versionState.effectiveValue.assetID || !onEditImage) {
      return;
    }
    onEditImage({
      mode,
      sourceNodeID: value.nodeID,
      sourceAssetID: versionState.effectiveValue.assetID,
      media,
    });
  };
  const trimCurrentVideo = () => {
    if (!canTrimVideo || !value.nodeID || !versionState.effectiveValue.assetID || !onTrimVideo) {
      return;
    }
    onTrimVideo({
      sourceNodeID: value.nodeID,
      sourceAssetID: versionState.effectiveValue.assetID,
      media,
    });
  };
  const fadeCurrentAudio = () => {
    if (!canFadeAudio || !value.nodeID || !versionState.effectiveValue.assetID || !onFadeAudio) {
      return;
    }
    onFadeAudio({
      sourceNodeID: value.nodeID,
      sourceAssetID: versionState.effectiveValue.assetID,
      media,
    });
  };
  const muxCurrentVideo = () => {
    if (!canMuxAudio || !value.nodeID || !versionState.effectiveValue.assetID || !onMuxAudio) {
      return;
    }
    onMuxAudio({
      sourceNodeID: value.nodeID,
      sourceAssetID: versionState.effectiveValue.assetID,
      media,
    });
  };
  const toggleMetadata = () => metadataState.setMetadataOpen((current) => !current);
  const toggleGridView = () => {
    if (!canShowGridToggle) return;
    arbitrator.pauseAll();
    setStageMenu(null);
    setExtractMenuOpen(false);
    setViewMode((current) => {
      if (current === "single") {
        setGridScope(hasBatchScope ? "batch" : "all");
        return "grid";
      }
      return "single";
    });
  };
  const openSingleFromGrid = (version: NodeVersion) => {
    arbitrator.pauseAll();
    versionState.setPreviewVersionID(version.id);
    setViewMode("single");
  };
  const requestSelectVersion = (target: NodeVersion) => {
    if (!versionSwitchFlow || !value.nodeID || value.taskLocked) return;
    if (target.id === versionState.selectedVersionID || switchInFlightRef.current) return;
    setSwitchError("");
    if (isSameBatchDirectSwitch(selectedVersion, target)) {
      switchInFlightRef.current = true;
      setSwitchingVersionID(target.id);
      void versionSwitchFlow
        .onRequestSwitchVersion(value.nodeID, target, false)
        .then((result) => {
          if (!result.apply || result.apply.status === "applied") {
            versionState.setSelectedVersionID(target.id);
          } else {
            setSwitchError(result.apply.message || activeMessages().sharedVersionSwitchFailed());
          }
        })
        .catch((cause) => {
          setSwitchError(
            translateLibraryError(cause, activeMessages().sharedVersionSwitchFailed()),
          );
        })
        .finally(() => {
          switchInFlightRef.current = false;
          setSwitchingVersionID(null);
        });
      return;
    }
    setPendingSelection(target);
  };
  const closePendingSelection = () => {
    setPendingSelection(null);
    requestAnimationFrame(() => {
      const target =
        selectionAnchor.current?.querySelector<HTMLElement>("[data-testid=viewer-use-version]") ??
        document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]") ??
        document.querySelector<HTMLElement>("[data-testid=media-viewer-grid]");
      target?.focus({ preventScroll: true });
    });
  };
  const navigateVersion = (step: -1 | 1) => {
    if (pendingSelection) return;
    const target = step < 0 ? versionState.previousVersion : versionState.nextVersion;
    if (target) versionState.setPreviewVersionID(target.id);
  };
  const dismiss = () => {
    if (showMetadataPanel) {
      metadataState.setMetadataOpen(false);
      return;
    }
    close();
  };

  const stopControlContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setStageMenu(null);
  };
  const viewerName = media.name || messages.viewerMediaFallbackName();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        size="stage"
        className={cn(
          "media-viewer relative flex flex-col overflow-hidden rounded-xl border border-rim-resting bg-canvas text-ink-primary shadow-floating-composer",
          value.kind !== "audio" && "min-[761px]:h-[min(82vh,680px)]",
        )}
        data-testid="media-viewer"
        data-chrome-visible={chromeVisible ? "true" : "false"}
        data-metadata-open={showMetadataPanel ? "true" : "false"}
        data-persistent-controls={metadataAvailable ? "2" : "1"}
        aria-label={messages.viewerDialogAriaLabel()}
        finalFocus={restoreViewerFocus}
        onPointerEnter={() => setViewerHovered(true)}
        onPointerLeave={() => setViewerHovered(false)}
        onKeyDown={(event) => handleViewerKeyDown(event, dismiss, navigateVersion)}
      >
        <DialogTitle className="sr-only">{viewerName}</DialogTitle>
        <div
          className="viewer-stage-chrome absolute top-2.5 right-3 z-[12] flex items-center gap-2"
          data-viewer-control="true"
          onContextMenu={stopControlContextMenu}
        >
          {metadataAvailable ? (
            <TooltipHint label={infoLabel} delay={300} side="bottom" sideOffset={6}>
              <button
                className="viewer-stage-orb"
                data-media-focus="outer"
                type="button"
                aria-label={infoLabel}
                aria-pressed={metadataState.metadataOpen}
                data-testid="viewer-metadata-toggle"
                onContextMenu={stopControlContextMenu}
                onClick={toggleMetadata}
              >
                <Info size={14} />
              </button>
            </TooltipHint>
          ) : null}
          <TooltipHint
            label={messages.sharedActionClose()}
            delay={300}
            side="bottom"
            sideOffset={6}
          >
            <button
              className="viewer-stage-orb"
              data-media-focus="outer"
              type="button"
              aria-label={messages.sharedActionClose()}
              onContextMenu={stopControlContextMenu}
              onClick={close}
            >
              <XIcon size={15} aria-hidden="true" />
            </button>
          </TooltipHint>
        </div>
        <div className="viewer-body flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              className="viewer-stage-tools absolute top-2.5 z-[12] flex items-center gap-2"
              data-testid="viewer-stage-tools"
              data-viewer-control="true"
              onContextMenu={stopControlContextMenu}
            >
              {canShowGridToggle ? (
                <TooltipHint
                  label={messages.viewerGridView()}
                  delay={300}
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    className="viewer-stage-orb"
                    data-media-focus="outer"
                    type="button"
                    aria-label={messages.viewerGridView()}
                    aria-pressed={viewMode === "grid"}
                    data-testid="viewer-grid-toggle"
                    onContextMenu={stopControlContextMenu}
                    onClick={toggleGridView}
                  >
                    <LayoutGrid size={14} aria-hidden="true" />
                  </button>
                </TooltipHint>
              ) : null}
              {canEditImage ? (
                <>
                  <TooltipHint
                    label={messages.canvasMenuCrop()}
                    delay={300}
                    side="bottom"
                    sideOffset={6}
                  >
                    <button
                      className="viewer-stage-orb"
                      data-media-focus="outer"
                      type="button"
                      aria-label={messages.canvasMenuCrop()}
                      data-testid="viewer-crop-button"
                      onContextMenu={stopControlContextMenu}
                      onClick={() => editCurrentImage("crop")}
                    >
                      <Crop size={14} aria-hidden="true" />
                    </button>
                  </TooltipHint>
                  <TooltipHint
                    label={messages.canvasMenuAnnotate()}
                    delay={300}
                    side="bottom"
                    sideOffset={6}
                  >
                    <button
                      className="viewer-stage-orb"
                      data-media-focus="outer"
                      type="button"
                      aria-label={messages.canvasMenuAnnotate()}
                      data-testid="viewer-annotate-button"
                      onContextMenu={stopControlContextMenu}
                      onClick={() => editCurrentImage("annotate")}
                    >
                      <PencilLine size={14} aria-hidden="true" />
                    </button>
                  </TooltipHint>
                  <TooltipHint
                    label={messages.canvasMenuInpaint()}
                    delay={300}
                    side="bottom"
                    sideOffset={6}
                  >
                    <button
                      className="viewer-stage-orb"
                      data-media-focus="outer"
                      type="button"
                      aria-label={messages.canvasMenuInpaint()}
                      data-testid="viewer-inpaint-button"
                      onContextMenu={stopControlContextMenu}
                      onClick={() => editCurrentImage("inpaint")}
                    >
                      <Paintbrush size={14} aria-hidden="true" />
                    </button>
                  </TooltipHint>
                  <TooltipHint
                    label={messages.canvasMenuAngle()}
                    delay={300}
                    side="bottom"
                    sideOffset={6}
                  >
                    <button
                      className="viewer-stage-orb"
                      data-media-focus="outer"
                      type="button"
                      aria-label={messages.canvasMenuAngle()}
                      data-testid="viewer-angle-button"
                      onContextMenu={stopControlContextMenu}
                      onClick={() => editCurrentImage("angle")}
                    >
                      <Rotate3d size={14} aria-hidden="true" />
                    </button>
                  </TooltipHint>
                </>
              ) : null}
              {canExtractFrame ? (
                <ViewerExtractFrameOrbMenu
                  open={extractMenuOpen}
                  onOpenChange={setExtractMenuOpen}
                  extracting={extractState.extracting}
                  disabled={extractState.disabled}
                  currentTimeMs={playbackTimeMs}
                  onContextMenu={stopControlContextMenu}
                  onSelect={triggerExtractFrame}
                />
              ) : null}
              {canTrimVideo ? (
                <TooltipHint
                  label={messages.canvasMenuTrimVideo()}
                  delay={300}
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    className="viewer-stage-orb"
                    data-media-focus="outer"
                    type="button"
                    aria-label={messages.canvasMenuTrimVideo()}
                    data-testid="viewer-trim-video-button"
                    onContextMenu={stopControlContextMenu}
                    onClick={trimCurrentVideo}
                  >
                    <Scissors size={14} aria-hidden="true" />
                  </button>
                </TooltipHint>
              ) : null}
              {canFadeAudio ? (
                <TooltipHint
                  label={messages.canvasMenuAudioFade()}
                  delay={300}
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    className="viewer-stage-orb"
                    data-media-focus="outer"
                    type="button"
                    aria-label={messages.canvasMenuAudioFade()}
                    data-testid="viewer-audio-fade-button"
                    onContextMenu={stopControlContextMenu}
                    onClick={fadeCurrentAudio}
                  >
                    <SlidersHorizontal size={14} aria-hidden="true" />
                  </button>
                </TooltipHint>
              ) : null}
              {canMuxAudio ? (
                <TooltipHint
                  label={messages.canvasMenuMuxAudio()}
                  delay={300}
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    className="viewer-stage-orb"
                    data-media-focus="outer"
                    type="button"
                    aria-label={messages.canvasMenuMuxAudio()}
                    data-testid="viewer-mux-audio-button"
                    onContextMenu={stopControlContextMenu}
                    onClick={muxCurrentVideo}
                  >
                    <AudioLines size={14} aria-hidden="true" />
                  </button>
                </TooltipHint>
              ) : null}
              <TooltipHint
                label={exportBusy ? messages.viewerActionSaving() : messages.viewerActionSaveAs()}
                delay={300}
                side="bottom"
                sideOffset={6}
              >
                <button
                  className="viewer-stage-orb"
                  data-media-focus="outer"
                  type="button"
                  aria-label={messages.viewerActionSaveAs()}
                  aria-busy={exportBusy}
                  disabled={exportBusy}
                  onContextMenu={stopControlContextMenu}
                  onClick={exportCurrent}
                >
                  {exportBusy ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : (
                    <Download size={14} />
                  )}
                </button>
              </TooltipHint>
            </div>
            {viewMode === "grid" ? (
              <MediaViewerGrid
                kind={value.kind}
                scope={gridScope}
                hasBatchScope={hasBatchScope}
                batchTask={resolvedBatchTask}
                batchItems={batchItems}
                allVersions={versionState.versions}
                previewVersionID={versionState.previewVersion?.id ?? ""}
                selectedVersionID={versionState.selectedVersionID}
                taskLocked={Boolean(value.taskLocked)}
                nodeAvailable={nodeAvailable}
                taskControl={taskControl}
                canSelectVersion={Boolean(versionSwitchFlow)}
                canBranchVersion={Boolean(value.nodeID && onBranchVersion)}
                switchingVersionID={switchingVersionID}
                branchingVersionID={branchState.branchingVersionID}
                arbitrator={arbitrator}
                onScopeChange={setGridScope}
                onSelectVersion={(version) => versionState.setPreviewVersionID(version.id)}
                onOpenSingle={openSingleFromGrid}
                onUseVersion={(version) => {
                  versionState.setPreviewVersionID(version.id);
                  requestSelectVersion(version);
                }}
                onBranchVersion={(version) => {
                  versionState.setPreviewVersionID(version.id);
                  void branchState.branchVersion(version);
                }}
              />
            ) : (
              <MediaViewerStage
                kind={value.kind}
                onMenuChange={setStageMenu}
                media={media}
                playback={playback}
                setMediaElement={setElement}
                element={element}
              />
            )}
            <MediaExportFeedback state={exportState} placement="viewer" />
            {switchError ? (
              <ViewerStatusBanner
                placement="viewer"
                tone="error"
                icon={<CircleAlert size={14} />}
                state="failed"
                testID="viewer-switch-error"
                className="mb-2"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">{switchError}</span>
              </ViewerStatusBanner>
            ) : null}
            {branchState.feedback ? <ViewerBranchFeedback feedback={branchState.feedback} /> : null}
            {isCanvasVideoNode ? (
              <ViewerExtractFrameFeedback
                feedback={extractState.feedback}
                pendingReload={activeVideoFrameReload}
                onRetryReload={onRetryVideoFrameReload}
              />
            ) : null}
          </div>
          <div
            className="viewer-inspector-slot"
            data-metadata-open={showMetadataPanel ? "true" : "false"}
          >
            {hasMetadataPanel ? (
              <MetadataPanel
                open={showMetadataPanel}
                metadata={metadataState.metadata}
                derivation={metadataState.derivation}
                mediaFlags={media}
                previews={metadataState.metadataPreviews}
                error={metadataState.metadataError}
                kind={value.kind}
                applyControl={
                  canApplyConfig
                    ? {
                        applying: metadataState.applyingConfig,
                        disabled: Boolean(value.taskLocked),
                        feedback: metadataState.applyFeedback,
                        failed: metadataState.applyFailed,
                        onApply: () => void metadataState.applyConfig(),
                        activeReceipt: metadataState.activeReceipt,
                        undoingReceipt: metadataState.undoingReceipt,
                        onUndoReceipt: () => void metadataState.undoReceipt(),
                        reloadError: metadataState.reloadError,
                        reloadingError: metadataState.reloadingError,
                        undoingReloadError: metadataState.undoingReloadError,
                        onRetryReload: () => void metadataState.retryReload(),
                        onUndoReloadError: () => void metadataState.undoReloadError(),
                      }
                    : undefined
                }
              />
            ) : null}
          </div>
        </div>
        <ViewerFooter
          kind={value.kind}
          media={media}
          versions={versionState.versions}
          previewVersion={versionState.previewVersion}
          previousVersion={versionState.previousVersion}
          nextVersion={versionState.nextVersion}
          selectedVersionID={versionState.selectedVersionID}
          showBranchVersion={showBranchVersion}
          branching={branchState.branching}
          onBranchVersion={() => void branchState.branchCurrentVersion()}
          canSelectVersion={Boolean(versionSwitchFlow)}
          showSelectVersion={
            Boolean(versionSwitchFlow) &&
            !value.taskLocked &&
            versionState.previewVersion?.id !== versionState.selectedVersionID
          }
          selectionAnchor={selectionAnchor}
          onNavigate={navigateVersion}
          onSelectVersion={() => {
            if (versionState.previewVersion) requestSelectVersion(versionState.previewVersion);
          }}
        />
        {stageMenu ? (
          <MediaViewerStageMenu
            menu={stageMenu}
            metadataAvailable={metadataAvailable}
            infoMenuLabel={infoMenuLabel}
            exportBusy={exportBusy}
            onClose={() => setStageMenu(null)}
            onExport={exportCurrent}
            onEditImage={canEditImage ? editCurrentImage : undefined}
            onTrimVideo={canTrimVideo ? trimCurrentVideo : undefined}
            onFadeAudio={canFadeAudio ? fadeCurrentAudio : undefined}
            onMuxAudio={canMuxAudio ? muxCurrentVideo : undefined}
            extractFrame={
              canExtractFrame
                ? {
                    currentTimeMs: playbackTimeMs,
                    disabled: extractState.disabled,
                    onSelect: triggerExtractFrame,
                  }
                : undefined
            }
            onToggleMetadata={toggleMetadata}
          />
        ) : null}
        {pendingSelection && versionSwitchFlow && value.nodeID ? (
          <VersionSwitchDialog
            anchorRef={selectionAnchor}
            version={pendingSelection}
            onClose={closePendingSelection}
            onPreviewApply={() =>
              versionSwitchFlow.onPreviewVersionConfig(value.nodeID!, pendingSelection.id)
            }
            onConfirm={(applyConfig, previewPlan) =>
              versionSwitchFlow.onRequestSwitchVersion(
                value.nodeID!,
                pendingSelection,
                applyConfig,
                previewPlan,
              )
            }
            onRetryApply={(target, previewPlan) =>
              versionSwitchFlow.onRetryVersionConfig(value.nodeID!, target, previewPlan)
            }
            onRetryCanvasReload={() => versionSwitchFlow.onRetryVersionCanvasReload(value.nodeID!)}
            onSelectionCommitted={(version) => versionState.setSelectedVersionID(version.id)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function useViewerVersionState(value: ViewerMedia, rawVersions: readonly NodeVersion[]) {
  const versions = useMemo(
    () =>
      [...rawVersions]
        .filter((version) => Boolean(version.media?.media_url))
        .sort((left, right) => left.version_number - right.version_number),
    [rawVersions],
  );
  const initialVersionID =
    (value.versionID
      ? versions.find((version) => version.id === value.versionID)?.id
      : undefined) ??
    (value.selectedVersionID
      ? versions.find((version) => version.id === value.selectedVersionID)?.id
      : undefined) ??
    "";
  const [previewVersionID, setPreviewVersionID] = useState(initialVersionID);
  const [selectedVersionID, setSelectedVersionID] = useState(
    value.selectedVersionID ?? value.versionID ?? "",
  );

  useEffect(() => {
    setPreviewVersionID((current) => {
      if (current && versions.some((version) => version.id === current)) return current;
      if (value.versionID && versions.some((version) => version.id === value.versionID)) {
        return value.versionID;
      }
      if (
        value.selectedVersionID &&
        versions.some((version) => version.id === value.selectedVersionID)
      ) {
        return value.selectedVersionID;
      }
      // 节点刚被外部素材替换（selectedVersionID 为空且未指定 versionID）时必须继续展示 value.media，禁止回退到 versions[0]
      if (!value.versionID && !value.selectedVersionID) {
        return "";
      }
      return versions[0]?.id ?? "";
    });
  }, [value.selectedVersionID, value.versionID, versions]);
  useEffect(() => {
    setSelectedVersionID(value.selectedVersionID ?? value.versionID ?? "");
  }, [value.selectedVersionID, value.versionID]);

  const previewVersion = versions.find((version) => version.id === previewVersionID) ?? null;
  const previewIndex = previewVersion
    ? versions.findIndex((version) => version.id === previewVersion.id)
    : -1;
  const effectiveValue: ViewerMedia = previewVersion
    ? {
        ...value,
        assetID: previewVersion.output_asset_id,
        media: previewVersion.media!,
        versionID: previewVersion.id,
        selectedVersionID,
      }
    : { ...value, selectedVersionID };
  return {
    versions,
    previewVersion,
    previousVersion: previewIndex > 0 ? (versions[previewIndex - 1] ?? null) : null,
    nextVersion:
      previewIndex >= 0 && previewIndex < versions.length - 1
        ? (versions[previewIndex + 1] ?? null)
        : null,
    selectedVersionID,
    setSelectedVersionID,
    setPreviewVersionID,
    effectiveValue,
  };
}

function useViewerFocusReturn(value: ViewerMedia): () => boolean {
  return useCallback(() => {
    const trigger = value.versionTrigger ?? null;
    if (isConnectedFocusable(trigger)) {
      trigger.focus({ preventScroll: true });
      return true;
    }
    const versionTarget = Array.from(
      document.querySelectorAll<HTMLElement>("[data-version-id]"),
    ).find((candidate) => candidate.dataset.versionId === value.versionID);
    const target =
      versionTarget?.querySelector<HTMLElement>(
        ".version-thumbnail-select, .audio-version-track",
      ) ?? versionTarget;
    if (target && isConnectedFocusable(target)) {
      target.focus({ preventScroll: true });
      return true;
    }
    const canvas = document.querySelector<HTMLElement>(".ticket-canvas");
    if (isConnectedFocusable(canvas)) {
      canvas.focus({ preventScroll: true });
      return true;
    }
    return false;
  }, [value.versionID, value.versionTrigger]);
}

interface ViewerFooterProps {
  kind: ViewerMedia["kind"];
  media: MediaPreview;
  versions: NodeVersion[];
  previewVersion: NodeVersion | null;
  previousVersion: NodeVersion | null;
  nextVersion: NodeVersion | null;
  selectedVersionID: string;
  showBranchVersion: boolean;
  branching: boolean;
  onBranchVersion: () => void;
  canSelectVersion: boolean;
  showSelectVersion: boolean;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  onNavigate: (step: -1 | 1) => void;
  onSelectVersion: () => void;
}

function ViewerFooter({
  kind,
  media,
  versions,
  previewVersion,
  previousVersion,
  nextVersion,
  selectedVersionID,
  showBranchVersion,
  branching,
  onBranchVersion,
  canSelectVersion,
  showSelectVersion,
  selectionAnchor,
  onNavigate,
  onSelectVersion,
}: ViewerFooterProps) {
  const { messages } = useLocale();
  const viewerName = media.name || messages.viewerMediaFallbackName();
  let selectionWrapClass = "flex flex-none";
  if (showSelectVersion && showBranchVersion) selectionWrapClass = "ml-2 flex flex-none";
  else if (showSelectVersion && versions.length) selectionWrapClass = "ml-3 flex flex-none";
  const stepButtonClass =
    "grid size-6 flex-none cursor-pointer place-items-center rounded-xs border border-transparent bg-interactive-rest p-0 text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:not-disabled:border-border-subtle hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary active:not-disabled:scale-[0.94] disabled:cursor-default disabled:opacity-35";

  return (
    <footer
      className="flex min-h-[46px] flex-none items-center justify-between gap-3 border-t border-border-subtle bg-base px-4 py-2 select-text"
      data-testid="viewer-footer"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
        <span
          className="max-w-[min(340px,42vw)] truncate text-[12.5px] leading-[1.35] font-semibold tracking-[-0.005em] text-ink-primary select-text"
          title={viewerName}
        >
          {viewerName}
        </span>
        <span className="text-ink-muted/60 select-none" aria-hidden="true">
          ·
        </span>
        <div
          className="cursor-text font-mono text-[11px] leading-[1.35] text-ink-secondary tabular-nums select-text [overflow-wrap:anywhere]"
          data-testid="viewer-specs"
        >
          {viewerSpecs(kind, media)}
        </div>
      </div>
      {versions.length || showBranchVersion || (previewVersion && canSelectVersion) ? (
        <div className="flex flex-none items-center">
          {versions.length ? (
            <div
              className="flex items-center gap-1.5"
              role="group"
              aria-label={messages.viewerVersionNavAriaLabel()}
            >
              <TooltipHint label={messages.viewerVersionPrevious()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-previous"
                  aria-label={messages.viewerVersionPrevious()}
                  disabled={!previousVersion}
                  onClick={() => onNavigate(-1)}
                >
                  <ArrowLeft size={13} />
                </button>
              </TooltipHint>
              <span
                className="inline-flex min-w-[92px] items-baseline justify-center gap-px font-mono text-[11px] whitespace-nowrap text-ink-secondary tabular-nums"
                data-testid="viewer-version-status"
                role="status"
                aria-live="polite"
              >
                <b className="font-semibold text-ink-primary">
                  {previewVersion
                    ? messages.sharedVersionBadge(previewVersion.version_number)
                    : messages.viewerVersionHistoryFallback()}
                </b>
                <span>{messages.viewerVersionTotal(versions.length)}</span>
                {previewVersion?.id === selectedVersionID ? (
                  <Chip
                    size="xs"
                    variant="status"
                    className="ml-1.5 h-auto bg-interactive-active px-1.5 py-px font-sans text-[11px] leading-tight text-ink-primary ring-0"
                    data-testid="viewer-version-selected"
                  >
                    {messages.viewerVersionSelectedBadge()}
                  </Chip>
                ) : null}
              </span>
              <TooltipHint label={messages.viewerVersionNext()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-next"
                  aria-label={messages.viewerVersionNext()}
                  disabled={!nextVersion}
                  onClick={() => onNavigate(1)}
                >
                  <ArrowRight size={13} />
                </button>
              </TooltipHint>
            </div>
          ) : null}
          {showBranchVersion ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={cn(
                "h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold",
                versions.length && "ml-3",
              )}
              data-media-focus="outer"
              data-testid="viewer-branch-version"
              aria-busy={branching || undefined}
              disabled={branching}
              onClick={onBranchVersion}
            >
              {branching ? (
                <LoaderCircle className="spin" size={13} />
              ) : (
                <SquareArrowUpRight size={13} />
              )}
              <span>{messages.nodeCardBranchVersion()}</span>
            </Button>
          ) : null}
          {previewVersion && canSelectVersion ? (
            <div ref={selectionAnchor} className={selectionWrapClass}>
              {showSelectVersion ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold"
                  data-testid="viewer-use-version"
                  onClick={onSelectVersion}
                >
                  <Check size={13} />
                  <span>{messages.viewerUseThisVersion()}</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </footer>
  );
}

function viewerSpecs(kind: MediaKind, media: MediaPreview): string {
  return [
    formatDimensions(media.width, media.height),
    kind === "video" ? formatFrameRate(media.fps) : "",
    kind !== "image" && media.duration_ms > 0 ? formatDuration(media.duration_ms) : "",
    formatByteSize(media.size_bytes),
  ]
    .filter(Boolean)
    .join(" · ");
}

function handleViewerKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  dismiss: () => void,
  navigateVersion: (step: -1 | 1) => void,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    return;
  }
  if (
    (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
    shouldNavigateViewerVersion(event.target, event.currentTarget)
  ) {
    event.preventDefault();
    event.stopPropagation();
    navigateVersion(event.key === "ArrowLeft" ? -1 : 1);
  }
}

function shouldNavigateViewerVersion(target: EventTarget | null, root: HTMLElement): boolean {
  if (target === root) return true;
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.volume-control,[data-testid=media-viewer-audio-controls]",
    )
  ) {
    return false;
  }
  return Boolean(target.closest("[data-testid=media-viewer-stage]"));
}
