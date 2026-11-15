import { useWavesurfer } from "@wavesurfer/react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "./components/ui/dialog";
import { Download, Pause, Play, XIcon } from "./components/ui/icons";
import { VolumeControl } from "./components/ui/volume-control";
import {
  MediaScrubber,
  seekFromElementPointer,
} from "./components/canvas/MediaScrubber";
import { ensureMediaOrigin } from "./mediaOrigin";
import {
  formatBytes,
  formatDuration,
  mediaElementErrorMessage,
  mediaPlaybackErrorMessage,
} from "./mediaAssets";
import { registerMediaConsumer } from "./mediaConsumers";
import { useManagedMediaElement } from "./useManagedMediaElement";
import type { MediaPreview } from "./mygo";

export interface ViewerMedia {
  nodeID?: string;
  assetID: string;
  kind: "image" | "video" | "audio";
  media: MediaPreview;
}

export function MediaViewer({
  value,
  close,
  exportMedia,
}: {
  value: ViewerMedia;
  close: () => void;
  exportMedia: () => void;
}) {
  const { media } = value;
  const [element, setElement] = useState<HTMLMediaElement | null>(null);
  const player = useManagedMediaElement(
    media.media_url,
    value.kind !== "image",
    element,
  );
  const [paused, setPaused] = useState(true);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(media.duration_ms / 1000);
  const [originReady, setOriginReady] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => registerMediaConsumer(media.media_url), [media.media_url]);

  useEffect(() => {
    element?.pause();
    setPaused(true);
    setPosition(0);
    setDuration(media.duration_ms / 1000);
    setError("");
  }, [element, media.duration_ms, media.media_url]);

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

  const toggle = () => {
    if (!element) return;
    if (element.paused) {
      void element
        .play()
        .then(() => setError(""))
        .catch((cause) => {
          setPaused(true);
          setError(mediaPlaybackErrorMessage(cause, "媒体播放失败"));
        });
      return;
    }
    element.pause();
  };

  const seek = (next: number) => {
    if (element) element.currentTime = next;
    setPosition(next);
  };

  const handlers = {
    onPlay: () => {
      setPaused(false);
      setError("");
    },
    onPause: () => setPaused(true),
    onEnded: () => setPaused(true),
    onError: (event: SyntheticEvent<HTMLMediaElement>) => {
      setPaused(true);
      setError(
        mediaElementErrorMessage(event.currentTarget.error, "媒体播放失败"),
      );
    },
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) =>
      setPosition(event.currentTarget.currentTime),
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      const next = event.currentTarget.duration;
      if (Number.isFinite(next) && next > 0) setDuration(next);
      setError("");
    },
    onEmptied: () => {
      setPosition(0);
      setPaused(true);
    },
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="media-viewer"
        aria-label="媒体查看器"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      >
        <DialogTitle className="sr-only">
          {media.name || "媒体素材"}
        </DialogTitle>

        <div className={`media-viewer-stage is-${value.kind}`}>
          {value.kind === "image" ? (
            <img
              src={media.media_url}
              alt={media.name || "图片素材"}
              onError={() => setError("图片加载失败")}
            />
          ) : null}
          {value.kind === "video" ? (
            <video
              ref={setMediaElement}
              aria-label={media.name || "视频素材"}
              playsInline
              preload="metadata"
              {...handlers}
            />
          ) : null}
          {value.kind === "audio" ? (
            <div className="media-viewer-audio">
              <audio
                className="native-media-element"
                aria-hidden="true"
                ref={setMediaElement}
                preload="metadata"
                {...handlers}
              />
              <button
                className="media-viewer-play"
                type="button"
                aria-label={paused ? "播放音频" : "暂停音频"}
                data-testid="viewer-audio-play"
                onClick={toggle}
              >
                {paused ? (
                  <Play size={20} fill="currentColor" />
                ) : (
                  <Pause size={20} fill="currentColor" />
                )}
              </button>
              <div
                className="media-viewer-waveform nodrag"
                onPointerDown={(event) => {
                  event.preventDefault();
                  try {
                    event.currentTarget.setPointerCapture(event.pointerId);
                  } catch {
                    // Synthetic automation events do not own a pointer capture.
                  }
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    duration,
                    seek,
                  );
                }}
                onPointerMove={(event) => {
                  if (event.buttons !== 1) return;
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    duration,
                    seek,
                  );
                }}
                onPointerUp={(event) => {
                  seekFromElementPointer(
                    event,
                    event.currentTarget,
                    duration,
                    seek,
                  );
                }}
              >
                {originReady && element ? (
                  <ViewerWaveform element={element} media={media} />
                ) : (
                  <div className="waveform-placeholder" aria-hidden="true">
                    {Array.from({ length: 48 }, (unusedBar, index) => (
                      <span
                        key={index}
                        style={{ height: `${8 + ((index * 9) % 28)}px` }}
                      />
                    ))}
                  </div>
                )}
              </div>
              <div className="media-viewer-audio-controls">
                <MediaScrubber
                  testID="viewer-audio-scrubber"
                  label="音频进度"
                  value={position}
                  max={duration}
                  showTime
                  onSeek={seek}
                />
                <VolumeControl variant="vertical" testID="viewer-volume" />
              </div>
            </div>
          ) : null}
          {value.kind === "video" ? (
            <div className="media-viewer-video-controls">
              <button
                type="button"
                aria-label={paused ? "播放视频" : "暂停视频"}
                data-testid="viewer-video-play"
                onClick={toggle}
              >
                {paused ? (
                  <Play size={17} fill="currentColor" />
                ) : (
                  <Pause size={17} fill="currentColor" />
                )}
              </button>
              <MediaScrubber
                testID="viewer-video-scrubber"
                label="视频进度"
                value={position}
                max={duration}
                showTime
                onSeek={seek}
              />
              <VolumeControl variant="vertical" testID="viewer-volume" />
            </div>
          ) : null}
          {error ? (
            <p className="media-viewer-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <footer className="viewer-footer">
          <div className="viewer-meta-group">
            <div className="viewer-title">{media.name || "媒体素材"}</div>
            <div className="viewer-specs">
              {viewerSpecs(value.kind, media)}
            </div>
          </div>
          <div className="viewer-actions">
            <button
              type="button"
              aria-label="另存为"
              title="另存为"
              onClick={exportMedia}
            >
              <Download size={17} />
            </button>
            <button
              type="button"
              aria-label="关闭"
              title="关闭"
              onClick={close}
            >
              <XIcon size={18} />
            </button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function ViewerWaveform({
  element,
  media,
}: {
  element: HTMLMediaElement;
  media: MediaPreview;
}) {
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
    media.width > 0 && media.height > 0
      ? `${media.width}×${media.height}`
      : "",
    kind === "video" ? fps : "",
    kind !== "image" && media.duration_ms > 0
      ? formatDuration(media.duration_ms)
      : "",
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

function cssColorToken(name: string) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
}
