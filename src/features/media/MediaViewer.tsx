import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { useWavesurfer } from "@wavesurfer/react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Download,
  Info,
  LoaderCircle,
  Pause,
  Play,
  XIcon,
} from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import type { MediaPreview, NodeVersion } from "@/api/client";
import { EnsureQueryClientProvider } from "@/api/queries";
import { registerMediaConsumer, useManagedMediaElement } from "@/components/shared/managedMedia";
import type { MediaExportSnapshot } from "@/components/shared/mediaExport";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import { MediaScrubber, seekFromElementPointer } from "@/components/shared/MediaScrubber";
import {
  useMediaPlayback,
  type UseMediaPlaybackResult,
} from "@/components/shared/useMediaPlayback";
import { VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import { VolumeControl } from "@/components/shared/VolumeControl";
import type {
  VersionApplyOutcome,
  ViewerMedia,
  ViewerVersionSwitchFlow,
} from "@/components/shared/workspaceContracts";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { isConnectedFocusable } from "@/lib/focus";
import { formatBytes, formatDuration, type MediaKind } from "@/lib/mediaAssets";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";
import { MetadataPanel, useMediaViewerMetadata } from "./mediaViewerMetadata";

export type { ViewerMedia };

export interface ViewerStageMenuState {
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

export interface MediaViewerStageMenuProps {
  menu: ViewerStageMenuState;
  metadataAvailable: boolean;
  metadataOpen: boolean;
  exportBusy: boolean;
  onClose: () => void;
  onExport: () => void;
  onToggleMetadata: () => void;
}

export function MediaViewerStageMenu({
  menu,
  metadataAvailable,
  metadataOpen,
  exportBusy,
  onClose,
  onExport,
  onToggleMetadata,
}: MediaViewerStageMenuProps): ReactElement {
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
  });
  const runAction = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      align="start"
      side="bottom"
      sideOffset={6}
      finalFocus={focusReturn.finalFocus}
      testID="viewer-stage-menu"
      ariaLabel="媒体查看器菜单"
    >
      <MenuItem
        testID="viewer-stage-export"
        icon={<Download size={15} />}
        disabled={exportBusy}
        onClick={() => runAction(onExport)}
      >
        {exportBusy ? "正在保存…" : "另存为"}
      </MenuItem>
      {metadataAvailable ? (
        <MenuItem
          testID="viewer-stage-metadata"
          icon={<Info size={15} />}
          onClick={() => runAction(onToggleMetadata)}
        >
          {metadataOpen ? "隐藏生成信息" : "显示生成信息"}
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}

interface MediaViewerProps {
  value: ViewerMedia;
  close: () => void;
  exportMedia: (value: ViewerMedia) => void;
  exportState: MediaExportSnapshot;
  onApplyConfigToDraft?: (versionID: string) => Promise<VersionApplyOutcome>;
  versionSwitchFlow?: ViewerVersionSwitchFlow;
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
  onApplyConfigToDraft,
  versionSwitchFlow,
}: MediaViewerProps): React.JSX.Element {
  const versionState = useViewerVersionState(value);
  const [pendingSelection, setPendingSelection] = useState<NodeVersion | null>(null);
  const selectionAnchor = useRef<HTMLDivElement>(null);
  const restoreViewerFocus = useViewerFocusReturn(value);
  const { media } = versionState.effectiveValue;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: "媒体播放失败",
  });
  const metadataState = useMediaViewerMetadata(versionState.effectiveValue, onApplyConfigToDraft);
  const canApplyConfig = Boolean(
    versionState.effectiveValue.nodeID &&
    versionState.effectiveValue.versionID &&
    onApplyConfigToDraft,
  );
  const showMetadataPanel = Boolean(
    metadataState.metadataOpen &&
    (metadataState.metadata || metadataState.metadataError || canApplyConfig),
  );
  const metadataAvailable = Boolean(metadataState.metadata || metadataState.metadataError);
  const exportBusy = exportState.status === "choosing" || exportState.status === "writing";
  const exportCurrent = () => exportMedia(versionState.effectiveValue);
  const toggleMetadata = () => metadataState.setMetadataOpen((current) => !current);
  const closePendingSelection = () => {
    setPendingSelection(null);
    requestAnimationFrame(() => {
      const target =
        selectionAnchor.current?.querySelector<HTMLElement>("[data-testid=viewer-use-version]") ??
        document.querySelector<HTMLElement>("[data-testid=media-viewer-stage]");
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

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        className="media-viewer"
        aria-label="媒体查看器"
        finalFocus={restoreViewerFocus}
        onKeyDown={(event) => handleViewerKeyDown(event, dismiss, navigateVersion)}
      >
        <DialogTitle className="sr-only">{media.name || "媒体素材"}</DialogTitle>
        <MediaViewerStage
          kind={value.kind}
          onMenuChange={setStageMenu}
          media={media}
          playback={playback}
          setMediaElement={setElement}
          element={element}
          tools={
            value.kind === "audio" ? null : (
              <div className="viewer-stage-tools">
                <button
                  type="button"
                  aria-label="另存为"
                  title={exportBusy ? "正在保存" : "另存为"}
                  aria-busy={exportBusy}
                  disabled={exportBusy}
                  onClick={exportCurrent}
                >
                  {exportBusy ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : (
                    <Download size={14} />
                  )}
                </button>
                {metadataAvailable ? (
                  <button
                    type="button"
                    aria-label="生成信息"
                    title="生成信息"
                    aria-pressed={metadataState.metadataOpen}
                    data-testid="viewer-metadata-toggle"
                    onClick={toggleMetadata}
                  >
                    <Info size={14} />
                  </button>
                ) : null}
              </div>
            )
          }
        />
        <MediaExportFeedback state={exportState} placement="viewer" />
        {showMetadataPanel ? (
          <MetadataPanel
            metadata={metadataState.metadata}
            previews={metadataState.metadataPreviews}
            error={metadataState.metadataError}
            kind={value.kind}
            canApplyConfig={canApplyConfig}
            applyingConfig={metadataState.applyingConfig}
            applyDisabled={Boolean(value.taskLocked)}
            applyFeedback={metadataState.applyFeedback}
            applyFailed={metadataState.applyFailed}
            onApplyConfig={() => void metadataState.applyConfig()}
          />
        ) : null}
        <ViewerFooter
          kind={value.kind}
          media={media}
          versions={versionState.versions}
          previewVersion={versionState.previewVersion}
          previousVersion={versionState.previousVersion}
          nextVersion={versionState.nextVersion}
          selectedVersionID={versionState.selectedVersionID}
          canSelectVersion={Boolean(versionSwitchFlow)}
          showSelectVersion={
            Boolean(versionSwitchFlow) &&
            !value.taskLocked &&
            versionState.previewVersion?.id !== versionState.selectedVersionID
          }
          metadataAvailable={metadataAvailable}
          metadataOpen={metadataState.metadataOpen}
          exportBusy={exportBusy}
          selectionAnchor={selectionAnchor}
          onNavigate={navigateVersion}
          onSelectVersion={() => {
            if (versionState.previewVersion) setPendingSelection(versionState.previewVersion);
          }}
          onToggleMetadata={toggleMetadata}
          onExport={exportCurrent}
          onClose={close}
        />
        {stageMenu ? (
          <MediaViewerStageMenu
            menu={stageMenu}
            metadataAvailable={metadataAvailable}
            metadataOpen={showMetadataPanel}
            exportBusy={exportBusy}
            onClose={() => setStageMenu(null)}
            onExport={exportCurrent}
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

function useViewerVersionState(value: ViewerMedia) {
  const versions = useMemo(
    () =>
      [...(value.versions ?? [])]
        .filter((version) => Boolean(version.media?.media_url))
        .sort((left, right) => left.version_number - right.version_number),
    [value.versions],
  );
  const initialVersionID =
    versions.find((version) => version.id === value.versionID)?.id ?? versions[0]?.id ?? "";
  const [previewVersionID, setPreviewVersionID] = useState(initialVersionID);
  const [selectedVersionID, setSelectedVersionID] = useState(
    value.selectedVersionID ?? value.versionID ?? "",
  );

  useEffect(() => {
    setPreviewVersionID((current) =>
      versions.some((version) => version.id === current) ? current : (versions[0]?.id ?? ""),
    );
  }, [versions]);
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
  canSelectVersion: boolean;
  showSelectVersion: boolean;
  metadataAvailable: boolean;
  metadataOpen: boolean;
  exportBusy: boolean;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  onNavigate: (step: -1 | 1) => void;
  onSelectVersion: () => void;
  onToggleMetadata: () => void;
  onExport: () => void;
  onClose: () => void;
}

function ViewerFooter({
  kind,
  media,
  versions,
  previewVersion,
  previousVersion,
  nextVersion,
  selectedVersionID,
  canSelectVersion,
  showSelectVersion,
  metadataAvailable,
  metadataOpen,
  exportBusy,
  selectionAnchor,
  onNavigate,
  onSelectVersion,
  onToggleMetadata,
  onExport,
  onClose,
}: ViewerFooterProps) {
  return (
    <footer className="viewer-footer">
      <div className="viewer-meta-group">
        <div className="viewer-title">{media.name || "媒体素材"}</div>
        <div className="viewer-specs">{viewerSpecs(kind, media)}</div>
        {versions.length ? (
          <div className="viewer-version-navigation" role="group" aria-label="生成版本浏览">
            <button
              type="button"
              className="viewer-version-step"
              data-testid="viewer-version-previous"
              aria-label="上一版"
              title="上一版"
              disabled={!previousVersion}
              onClick={() => onNavigate(-1)}
            >
              <ArrowLeft size={14} />
            </button>
            <span
              className="viewer-version-status"
              data-testid="viewer-version-status"
              role="status"
              aria-live="polite"
            >
              <b>{previewVersion ? `V${previewVersion.version_number}` : "历史版本"}</b>
              <span> / 共 {versions.length} 版</span>
              {previewVersion?.id === selectedVersionID ? (
                <em data-testid="viewer-version-selected">当前选用</em>
              ) : null}
            </span>
            <button
              type="button"
              className="viewer-version-step"
              data-testid="viewer-version-next"
              aria-label="下一版"
              title="下一版"
              disabled={!nextVersion}
              onClick={() => onNavigate(1)}
            >
              <ArrowRight size={14} />
            </button>
          </div>
        ) : null}
      </div>
      <div className="viewer-footer-actions">
        {previewVersion && canSelectVersion ? (
          <div ref={selectionAnchor} className="viewer-selection-anchor">
            {showSelectVersion ? (
              <button
                type="button"
                className="viewer-use-version"
                data-testid="viewer-use-version"
                onClick={onSelectVersion}
              >
                <Check size={14} />
                <span>选用此版本</span>
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="viewer-actions">
          {kind === "audio" && metadataAvailable ? (
            <button
              type="button"
              aria-label="生成信息"
              title="生成信息"
              aria-pressed={metadataOpen}
              data-testid="viewer-metadata-toggle"
              onClick={onToggleMetadata}
            >
              <Info size={17} />
            </button>
          ) : null}
          {kind === "audio" ? (
            <button
              type="button"
              aria-label="另存为"
              title={exportBusy ? "正在保存" : "另存为"}
              aria-busy={exportBusy}
              disabled={exportBusy}
              onClick={onExport}
            >
              {exportBusy ? <LoaderCircle className="spin" size={17} /> : <Download size={17} />}
            </button>
          ) : null}
          <button type="button" aria-label="关闭" title="关闭" onClick={onClose}>
            <XIcon size={18} />
          </button>
        </div>
      </div>
    </footer>
  );
}

interface MediaViewerStageProps {
  kind: MediaKind;
  onMenuChange: (menu: ViewerStageMenuState | null) => void;
  media: MediaPreview;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  element: HTMLMediaElement | null;
  tools?: ReactNode;
}

function MediaViewerStage({
  kind,
  onMenuChange,
  media,
  playback,
  setMediaElement,
  element,
  tools,
}: MediaViewerStageProps): React.JSX.Element {
  const stage = useRef<HTMLDivElement>(null);
  const origin = useAudioWaveformOrigin(kind);

  const openStageMenuAtPoint = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      onMenuChange(null);
      return;
    }
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    stage.current?.focus({ preventScroll: true });
    onMenuChange({
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: stage.current,
    });
  };

  const openStageMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = stage.current?.getBoundingClientRect();
    onMenuChange({
      anchor: bounds ? menuRectAnchor(bounds) : menuPointAnchor(0, 0),
      returnFocus: stage.current,
    });
  };

  return (
    <div
      ref={stage}
      className={`media-viewer-stage is-${kind}`}
      role="group"
      aria-label="媒体查看器舞台"
      aria-keyshortcuts="Shift+F10"
      data-testid="media-viewer-stage"
      tabIndex={0}
      onContextMenu={openStageMenuAtPoint}
      onKeyDown={openStageMenuFromKeyboard}
    >
      {kind === "image" ? (
        <img
          src={media.media_url}
          alt={media.name || "图片素材"}
          decoding="async"
          onError={() => playback.setError("图片加载失败")}
        />
      ) : null}
      {kind === "video" ? (
        <video
          ref={setMediaElement}
          aria-label={media.name || "视频素材"}
          playsInline
          preload="metadata"
          {...playback.handlers}
        />
      ) : null}
      {kind === "audio" ? (
        <ViewerAudio
          media={media}
          playback={playback}
          setMediaElement={setMediaElement}
          origin={origin}
          element={element}
        />
      ) : null}
      {tools}
      {kind === "video" ? (
        <div className="media-viewer-video-controls">
          <button
            type="button"
            aria-label={playback.paused ? "播放视频" : "暂停视频"}
            data-testid="viewer-video-play"
            onClick={playback.toggle}
          >
            {playback.paused ? (
              <Play size={17} fill="currentColor" />
            ) : (
              <Pause size={17} fill="currentColor" />
            )}
          </button>
          <MediaScrubber
            testID="viewer-video-scrubber"
            label="视频进度"
            value={playback.position}
            max={playback.duration}
            showTime
            onSeek={playback.seek}
          />
          <VolumeControl variant="vertical" testID="viewer-volume" />
        </div>
      ) : null}
      {playback.error ? (
        <p className="media-viewer-error" role="alert">
          {playback.error}
        </p>
      ) : null}
    </div>
  );
}

interface ViewerAudioProps {
  setMediaElement: (next: HTMLMediaElement | null) => void;
  playback: UseMediaPlaybackResult;
  origin: AudioWaveformOriginState;
  element: HTMLMediaElement | null;
  media: MediaPreview;
}

function ViewerAudio({ setMediaElement, playback, origin, element, media }: ViewerAudioProps) {
  let waveformContent: ReactElement;
  if (origin.ready && element) {
    waveformContent = <ViewerWaveform element={element} media={media} />;
  } else if (origin.error) {
    waveformContent = (
      <div className="waveform-error" role="alert" data-testid="viewer-waveform-error">
        <span>{`波形初始化失败：${origin.error}`}</span>
        <button
          type="button"
          data-testid="viewer-waveform-retry"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            origin.retry();
          }}
        >
          点击重试
        </button>
      </div>
    );
  } else {
    waveformContent = (
      <div className="waveform-placeholder" aria-hidden="true">
        {Array.from({ length: 48 }, (_unused, index) => (
          <span key={index} style={{ height: `${8 + ((index * 9) % 28)}px` }} />
        ))}
      </div>
    );
  }

  return (
    <div className="media-viewer-audio">
      <audio
        className="native-media-element"
        aria-hidden="true"
        ref={setMediaElement}
        preload="metadata"
        {...playback.handlers}
      />
      <button
        className="media-viewer-play"
        type="button"
        aria-label={playback.paused ? "播放音频" : "暂停音频"}
        data-testid="viewer-audio-play"
        onClick={playback.toggle}
      >
        {playback.paused ? (
          <Play size={20} fill="currentColor" />
        ) : (
          <Pause size={20} fill="currentColor" />
        )}
      </button>
      <div
        className="media-viewer-waveform nodrag"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // 合成事件没有可捕获的指针句柄
          }
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerMove={(event) => {
          if (event.buttons !== 1) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerUp={(event) => {
          if (event.button !== 0) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
      >
        {waveformContent}
      </div>
      <div className="media-viewer-audio-controls">
        <MediaScrubber
          testID="viewer-audio-scrubber"
          label="音频进度"
          value={playback.position}
          max={playback.duration}
          showTime
          onSeek={playback.seek}
        />
        <VolumeControl variant="vertical" testID="viewer-volume" />
      </div>
    </div>
  );
}

function ViewerWaveform({ element, media }: { element: HTMLMediaElement; media: MediaPreview }) {
  const container = useRef<HTMLDivElement>(null);
  const { wavesurfer, isReady } = useWavesurfer({
    container,
    media: element,
    url: media.media_url,
    height: 76,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });

  useLayoutEffect(() => {
    if (!wavesurfer) return;
    const waveColor = cssColorToken("--wave-unplayed");
    const progressColor = cssColorToken("--wave-played");
    if (waveColor || progressColor) {
      wavesurfer.setOptions({
        ...(waveColor ? { waveColor } : {}),
        ...(progressColor ? { progressColor } : {}),
      });
    }
  }, [wavesurfer]);

  return (
    <div
      ref={container}
      className="media-viewer-waveform-track"
      data-testid="viewer-audio-waveform"
      data-ready={isReady}
    />
  );
}

function viewerSpecs(kind: MediaKind, media: MediaPreview): string {
  const fps = formatFrameRate(media.fps);
  return [
    media.width > 0 && media.height > 0 ? `${media.width}×${media.height}` : "",
    kind === "video" ? fps : "",
    kind !== "image" && media.duration_ms > 0 ? formatDuration(media.duration_ms) : "",
    formatBytes(media.size_bytes),
  ]
    .filter(Boolean)
    .join(" · ");
}

function formatFrameRate(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return "";
  const rounded = Math.round(fps * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2)} fps`;
}

function cssColorToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function isMediaViewerStageControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        ".media-viewer-video-controls, .media-viewer-audio-controls, .media-viewer-play, .media-viewer-waveform, .viewer-stage-tools",
      ),
    )
  );
}

interface AudioWaveformOriginState {
  readonly ready: boolean;
  readonly error: string;
  readonly retry: () => void;
}

function useAudioWaveformOrigin(kind: MediaKind): AudioWaveformOriginState {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (kind !== "audio") {
      setReady(false);
      setError("");
      return;
    }
    let active = true;
    setReady(false);
    setError("");
    void ensureMediaOrigin()
      .then(() => {
        if (active) {
          setReady(true);
          setError("");
        }
      })
      .catch((cause) => {
        if (active) {
          setReady(false);
          setError(cause instanceof Error && cause.message ? cause.message : "波形初始化失败");
        }
      });
    return () => {
      active = false;
    };
  }, [kind, retryToken]);

  const retry = useCallback(() => {
    setRetryToken((current) => current + 1);
  }, []);

  return { ready, error, retry };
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
      "button,input,textarea,select,[role='slider'],[contenteditable='true'],.volume-control,.media-viewer-audio-controls",
    )
  ) {
    return false;
  }
  return Boolean(target.closest(".media-viewer-stage"));
}
