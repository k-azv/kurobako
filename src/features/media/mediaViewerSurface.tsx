import type { UseMediaPlaybackResult } from "@/features/media/useMediaPlayback";
import type { RefObject } from "react";
import { useWavesurfer } from "@wavesurfer/react";
import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Pause, Play } from "@/components/ui/icons";
import { VolumeControl } from "./VolumeControl";
import { MediaScrubber, seekFromElementPointer } from "./MediaScrubber";
import { formatBytes, formatDuration } from "./mediaAssets";
import { type MediaPreview } from "@/mygo";
import { type ViewerMedia, type RenderMediaViewerInput } from "./MediaViewer";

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

export function viewerSpecs(kind: ViewerMedia["kind"], media: MediaPreview): string {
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

interface RenderMediaViewerVisualProps {
  value: ViewerMedia;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  playback: UseMediaPlaybackResult;
  originReady: boolean;
  element: HTMLMediaElement | null;
  media: MediaPreview;
}

function renderMediaViewerVisual({
  value,
  setMediaElement,
  playback,
  originReady,
  element,
  media,
}: RenderMediaViewerVisualProps) {
  return value.kind === "audio" ? (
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
  ) : null;
}

interface RenderMediaViewerStageProps {
  stage: RefObject<HTMLDivElement | null>;
  value: ViewerMedia;
  openStageMenuAtPoint: (event: ReactMouseEvent<HTMLDivElement>) => void;
  openStageMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  media: MediaPreview;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  context: RenderMediaViewerInput;
}

export function renderMediaViewerStage({
  stage,
  value,
  openStageMenuAtPoint,
  openStageMenuFromKeyboard,
  media,
  playback,
  setMediaElement,
  context,
}: RenderMediaViewerStageProps): React.JSX.Element {
  return (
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
      {renderMediaViewerVisual(context)}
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
  );
}
