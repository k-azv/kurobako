import { useWavesurfer } from "@wavesurfer/react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  CircleSlash2,
  Download,
  FileText,
  Info,
  LoaderCircle,
  Pause,
  Play,
  XIcon,
} from "@/components/ui/icons";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { VolumeControl } from "./VolumeControl";
import { MediaScrubber, seekFromElementPointer } from "./MediaScrubber";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { ensureMediaOrigin } from "./mediaOrigin";
import { formatBytes, formatDuration, mediaKindLabel, roleLabel } from "./mediaAssets";
import { registerMediaConsumer, useManagedMediaElement } from "./managedMedia";
import { isMediaViewerStageControlTarget } from "./mediaViewerStage";
import { MediaViewerStageMenu, type ViewerStageMenuState } from "./MediaViewerStageMenu";
import { useMediaPlayback } from "./useMediaPlayback";
import { Assets, type AssetMetadata, type MediaPreview } from "@/mygo";

export interface ViewerMedia {
  nodeID?: string;
  source?: "project-asset" | "library-item";
  assetID?: string;
  blobID?: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
  metadataOpen?: boolean;
  versionID?: string;
  taskLocked?: boolean;
}

export function MediaViewer({
  value,
  close,
  exportMedia,
  onApplyConfigToDraft,
}: {
  value: ViewerMedia;
  close: () => void;
  exportMedia: () => void;
  onApplyConfigToDraft?: (versionID: string) => Promise<string>;
}) {
  const { media } = value;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  const player = useManagedMediaElement(media.media_url, value.kind !== "image", element);
  const [originReady, setOriginReady] = useState(false);
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [metadataOpen, setMetadataOpen] = useState(Boolean(value.metadataOpen));
  const [metadataPreviews, setMetadataPreviews] = useState<Record<string, MediaPreview>>({});
  const [metadataError, setMetadataError] = useState("");
  const [applyingConfig, setApplyingConfig] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState("");
  const [applyFailed, setApplyFailed] = useState(false);
  const [stageMenu, setStageMenu] = useState<ViewerStageMenuState | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const metadataRequest = useRef(0);

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  const playback = useMediaPlayback({
    mode: { kind: "standalone" },
    target: element,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage: "媒体播放失败",
  });

  useEffect(() => {
    const request = ++metadataRequest.current;
    setMetadataOpen(Boolean(value.metadataOpen));
    setApplyingConfig(false);
    setApplyFeedback("");
    setApplyFailed(false);
    setMetadata(null);
    setMetadataPreviews({});
    setMetadataError("");
    if (value.source === "library-item" || !value.assetID) return;
    void (async () => {
      try {
        const next = await Assets.getAssetMetadata(value.assetID!);
        if (request !== metadataRequest.current) return;
        setMetadata(next);
        if (!next) return;
        const assetIDs = next.inputs
          .filter(
            (input) => !input.removed && input.kind !== "text" && Boolean(input.input_asset_id),
          )
          .map((input) => input.input_asset_id);
        if (!assetIDs.length) return;
        const previews = await Assets.getMediaPreviews(assetIDs);
        if (request === metadataRequest.current) {
          setMetadataPreviews(previews);
        }
      } catch (cause) {
        if (request === metadataRequest.current) {
          setMetadataError(metadataMessage(cause));
        }
      }
    })();
  }, [value.assetID, value.metadataOpen, value.source, value.versionID]);

  const applyConfig = async () => {
    if (!value.versionID || !onApplyConfigToDraft || applyingConfig) return;
    setApplyingConfig(true);
    setApplyFeedback("");
    setApplyFailed(false);
    try {
      const feedback = await onApplyConfigToDraft(value.versionID);
      setApplyFeedback(feedback || "已应用到草稿");
    } catch (cause) {
      setApplyFailed(true);
      setApplyFeedback(cause instanceof Error ? cause.message : "应用配置失败");
    } finally {
      setApplyingConfig(false);
    }
  };

  useEffect(() => {
    if (value.kind !== "audio") return;
    let active = true;
    void ensureMediaOrigin()
      .then(() => {
        if (active) setOriginReady(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [value.kind]);

  const setMediaElement = useCallback(
    (next: HTMLMediaElement | null) => {
      player.current = next;
      setElement(next);
    },
    [player],
  );

  const canApplyConfig = Boolean(value.nodeID && value.versionID && onApplyConfigToDraft);
  const showMetadataPanel = Boolean(metadataOpen && (metadata || metadataError || canApplyConfig));
  const metadataAvailable = Boolean(metadata || metadataError);

  const openStageMenuAtPoint = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      setStageMenu(null);
      return;
    }
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    stage.current?.focus({ preventScroll: true });
    setStageMenu({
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
    setStageMenu({
      anchor: bounds ? menuRectAnchor(bounds) : menuPointAnchor(0, 0),
      returnFocus: stage.current,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        if (showMetadataPanel) {
          setMetadataOpen(false);
          return;
        }
        close();
      }}
    >
      <DialogContent
        className="media-viewer"
        aria-label="媒体查看器"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (showMetadataPanel) {
              setMetadataOpen(false);
              return;
            }
            close();
          }
        }}
      >
        <DialogTitle className="sr-only">{media.name || "媒体素材"}</DialogTitle>

        <div
          ref={stage}
          className={`media-viewer-stage is-${value.kind}`}
          role="group"
          aria-label="媒体查看器舞台"
          aria-keyshortcuts="Shift+F10"
          data-testid="media-viewer-stage"
          tabIndex={0}
          onContextMenu={openStageMenuAtPoint}
          onKeyDown={openStageMenuFromKeyboard}
        >
          {value.kind === "image" ? (
            <img
              src={media.media_url}
              alt={media.name || "图片素材"}
              onError={() => playback.setError("图片加载失败")}
            />
          ) : null}
          {value.kind === "video" ? (
            <video
              ref={setMediaElement}
              aria-label={media.name || "视频素材"}
              playsInline
              preload="metadata"
              {...playback.handlers}
            />
          ) : null}
          {value.kind === "audio" ? (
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
                    // Synthetic automation events do not own a pointer capture.
                  }
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    playback.duration,
                    playback.seek,
                  );
                }}
                onPointerMove={(event) => {
                  if (event.buttons !== 1) return;
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    playback.duration,
                    playback.seek,
                  );
                }}
                onPointerUp={(event) => {
                  if (event.button !== 0) return;
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    playback.duration,
                    playback.seek,
                  );
                }}
              >
                {originReady && element ? (
                  <ViewerWaveform element={element} media={media} />
                ) : (
                  <div className="waveform-placeholder" aria-hidden="true">
                    {Array.from({ length: 48 }, (unusedBar, index) => (
                      <span key={index} style={{ height: `${8 + ((index * 9) % 28)}px` }} />
                    ))}
                  </div>
                )}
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
          ) : null}
          {value.kind === "video" ? (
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

        {showMetadataPanel ? (
          <MetadataPanel
            metadata={metadata}
            previews={metadataPreviews}
            error={metadataError}
            canApplyConfig={canApplyConfig}
            applyingConfig={applyingConfig}
            applyDisabled={Boolean(value.taskLocked)}
            applyFeedback={applyFeedback}
            applyFailed={applyFailed}
            onApplyConfig={() => void applyConfig()}
          />
        ) : null}

        <footer className="viewer-footer">
          <div className="viewer-meta-group">
            <div className="viewer-title">{media.name || "媒体素材"}</div>
            <div className="viewer-specs">{viewerSpecs(value.kind, media)}</div>
          </div>
          <div className="viewer-actions">
            {metadata || metadataError ? (
              <button
                type="button"
                aria-label="生成信息"
                title="生成信息"
                aria-pressed={metadataOpen}
                data-testid="viewer-metadata-toggle"
                onClick={() => setMetadataOpen((current) => !current)}
              >
                <Info size={17} />
              </button>
            ) : null}
            <button type="button" aria-label="另存为" title="另存为" onClick={exportMedia}>
              <Download size={17} />
            </button>
            <button type="button" aria-label="关闭" title="关闭" onClick={close}>
              <XIcon size={18} />
            </button>
          </div>
        </footer>

        {stageMenu ? (
          <MediaViewerStageMenu
            menu={stageMenu}
            metadataAvailable={metadataAvailable}
            metadataOpen={showMetadataPanel}
            onClose={() => setStageMenu(null)}
            onExport={exportMedia}
            onToggleMetadata={() => setMetadataOpen((current) => !current)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function MetadataPanel({
  metadata,
  previews,
  error,
  canApplyConfig,
  applyingConfig,
  applyDisabled,
  applyFeedback,
  applyFailed,
  onApplyConfig,
}: {
  metadata: AssetMetadata | null;
  previews: Record<string, MediaPreview>;
  error: string;
  canApplyConfig: boolean;
  applyingConfig: boolean;
  applyDisabled: boolean;
  applyFeedback: string;
  applyFailed: boolean;
  onApplyConfig: () => void;
}) {
  return (
    <section
      className="viewer-metadata-panel"
      data-testid="viewer-metadata-panel"
      aria-label="生成信息"
    >
      {canApplyConfig ? (
        <div className="viewer-metadata-apply">
          <button
            type="button"
            data-testid="viewer-apply-config"
            disabled={applyDisabled || applyingConfig}
            onClick={onApplyConfig}
          >
            {applyingConfig ? <LoaderCircle className="spin" size={12} /> : null}
            <span>应用配置到草稿</span>
          </button>
          {applyFeedback ? (
            <p
              className={`viewer-apply-feedback${applyFailed ? " is-error" : ""}`}
              role={applyFailed ? "alert" : "status"}
              data-testid="viewer-apply-feedback"
            >
              {applyFeedback}
            </p>
          ) : null}
        </div>
      ) : null}
      {metadata ? (
        <>
          <div className="viewer-metadata-facts">
            <MetadataFact label="模型" value={metadata.model_id} />
            <MetadataFact label="服务商" value={metadata.provider_id || "未记录"} />
            <MetadataFact label="输入模式" value={metadata.input_mode} />
          </div>
          <div className="viewer-metadata-section">
            <span>提示词</span>
            <p className="viewer-metadata-prompt">{metadata.prompt || "未记录提示词"}</p>
          </div>
          <div className="viewer-metadata-section">
            <span>参数</span>
            <pre className="viewer-metadata-params">{prettyParams(metadata.params_json)}</pre>
          </div>
          <div className="viewer-metadata-section">
            <span>直接输入</span>
            {metadata.inputs.length ? (
              <div className="viewer-metadata-inputs">
                {metadata.inputs.map((input) =>
                  input.removed ? (
                    <div
                      key={input.slot_index}
                      className="viewer-metadata-input is-removed"
                      data-testid={`metadata-input-removed-${input.slot_index}`}
                    >
                      <span className="viewer-metadata-input-visual">
                        <CircleSlash2 size={16} />
                      </span>
                      <span className="viewer-metadata-input-copy">
                        <strong>{input.name || "未命名输入"}</strong>
                        <small>
                          {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位{" "}
                          {input.slot_index + 1}
                        </small>
                      </span>
                      <em>已移除（不可用）</em>
                    </div>
                  ) : (
                    <div
                      key={input.slot_index}
                      className="viewer-metadata-input"
                      data-testid={`metadata-input-${input.slot_index}`}
                    >
                      <span className="viewer-metadata-input-visual">
                        {input.kind === "text" ? (
                          <FileText size={16} />
                        ) : (
                          <MediaAssetVisual
                            kind={input.kind}
                            media={previews[input.input_asset_id]}
                            name={input.name}
                          />
                        )}
                      </span>
                      <span className="viewer-metadata-input-copy">
                        <strong>{input.name || "未命名输入"}</strong>
                        <small>
                          {mediaKindLabel(input.kind)} · {roleLabel(input.role)} · 槽位{" "}
                          {input.slot_index + 1}
                        </small>
                      </span>
                    </div>
                  ),
                )}
              </div>
            ) : (
              <p className="viewer-metadata-empty">未记录直接输入</p>
            )}
          </div>
        </>
      ) : null}
      {error ? (
        <p className="viewer-metadata-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function MetadataFact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value || "未记录"}</strong>
    </div>
  );
}

function ViewerWaveform({ element, media }: { element: HTMLMediaElement; media: MediaPreview }) {
  const container = useRef<HTMLDivElement>(null);
  const waveColor = cssColorToken("--wave-unplayed");
  const progressColor = cssColorToken("--wave-played");
  const { isReady } = useWavesurfer({
    container,
    media: element,
    url: media.media_url,
    height: 76,
    waveColor,
    progressColor,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });
  return (
    <div
      ref={container}
      className="media-viewer-waveform-track"
      data-testid="viewer-audio-waveform"
      data-ready={isReady}
    />
  );
}

function viewerSpecs(kind: ViewerMedia["kind"], media: MediaPreview) {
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

function formatFrameRate(fps: number) {
  if (!Number.isFinite(fps) || fps <= 0) return "";
  const rounded = Math.round(fps * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2)} fps`;
}

function prettyParams(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
}

function metadataMessage(error: unknown) {
  return error instanceof Error ? error.message : "生成信息读取失败";
}

function cssColorToken(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
