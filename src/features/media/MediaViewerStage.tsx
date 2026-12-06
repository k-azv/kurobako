import type { UseMediaPlaybackResult } from "@/features/media/useMediaPlayback";
import { useWavesurfer } from "@wavesurfer/react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Pause, Play } from "@/components/ui/icons";
import { VolumeControl } from "./VolumeControl";
import { MediaScrubber, seekFromElementPointer } from "./MediaScrubber";
import { formatBytes, formatDuration } from "./mediaAssets";
import { type MediaPreview } from "@/mygo";
import type { MediaKind } from "./mediaAssets";

import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";

import type { ViewerStageMenuState } from "./MediaViewerStageMenu";
import { ensureMediaOrigin } from "./mediaOrigin";

function ViewerWaveform({ element, media }: { element: HTMLMediaElement; media: MediaPreview }) {
  const container = useRef<HTMLDivElement>(null);
  const { waveColor, progressColor } = useMemo(
    () => ({
      waveColor: cssColorToken("--wave-unplayed"),
      progressColor: cssColorToken("--wave-played"),
    }),
    [],
  );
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

export function viewerSpecs(kind: MediaKind, media: MediaPreview): string {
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

function cssColorToken(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

interface ViewerAudioProps {
  setMediaElement: (next: HTMLMediaElement | null) => void;
  playback: UseMediaPlaybackResult;
  originReady: boolean;
  element: HTMLMediaElement | null;
  media: MediaPreview;
}

function ViewerAudio({ setMediaElement, playback, originReady, element, media }: ViewerAudioProps) {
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
            // Synthetic automation events do not own a pointer capture.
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
  );
}

/**
 * Stage tools and player controls handle secondary clicks without opening the stage menu.
 * A secondary click on the waveform also leaves the playback position unchanged.
 */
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

interface MediaViewerStageProps {
  kind: MediaKind;
  onMenuChange: (menu: ViewerStageMenuState | null) => void;
  media: MediaPreview;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  element: HTMLMediaElement | null;
  tools?: ReactNode;
}

export function MediaViewerStage({
  kind,
  onMenuChange,
  media,
  playback,
  setMediaElement,
  element,
  tools,
}: MediaViewerStageProps): React.JSX.Element {
  const stage = useRef<HTMLDivElement>(null);
  const originReady = useAudioWaveformOrigin(kind);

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
          originReady={originReady}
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

function useAudioWaveformOrigin(kind: MediaKind): boolean {
  const [originReady, setOriginReady] = useState(false);

  useEffect(() => {
    if (kind !== "audio") return;
    let active = true;
    void ensureMediaOrigin()
      .then(() => {
        if (active) setOriginReady(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [kind]);

  return originReady;
}
