import {
  useEffect,
  useRef,
  useState,
} from "react";
import { Pause, Play } from "../ui/icons";
import { useWavesurfer } from "@wavesurfer/react";
import type { MediaPreview } from "../../mygo";
import { MediaScrubber, formatTime, seekFromElementPointer } from "./MediaScrubber";
import { NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "./usePlaybackLifecycle";
import { ensureMediaOrigin } from "../../mediaOrigin";
import { EmptyMediaNode } from "./EmptyMediaNode";

export function AudioNode({
  id,
  data,
}: {
  id: string;
  data: { media?: MediaPreview | null; revision?: number };
}) {
  if (!data.media) {
    return (
      <NodeFrame nodeID={id} variant="audio">
        <EmptyMediaNode kind="音频" />
      </NodeFrame>
    );
  }
  return <AudioPlayer id={id} data={{ ...data, media: data.media }} />;
}

function AudioPlayer({
  id,
  data,
}: {
  id: string;
  data: { media: MediaPreview; revision?: number };
}) {
  const { media } = data;
  const [element, setElement] = useState<HTMLAudioElement | null>(null);
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: id,
    media,
    failureMessage: "音频播放失败",
    onElement: setElement,
  });

  return (
    <NodeFrame
      nodeID={id}
      variant="audio"
      mainCardClassName={playback.paused ? "" : "is-expanded"}
    >
      <div ref={playback.surface} className="audio-node-shell">
        <audio
          className="native-media-element"
          aria-hidden="true"
          ref={playback.mediaRef}
          preload="metadata"
          {...playback.handlers}
        />
        <div className="audio-main-row">
          <button
            className="audio-play-circle nodrag"
            type="button"
            aria-label={playback.paused ? "播放音频" : "暂停音频"}
            data-testid={`audio-play-${id}`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              playback.toggle();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {playback.paused ? (
              <Play size={15} fill="currentColor" />
            ) : (
              <Pause size={15} fill="currentColor" />
            )}
          </button>
          <span className="audio-node-meta">
            <strong>{media.name || "音频内容"}</strong>
            <small>
              {formatTime(playback.position)} / {formatTime(playback.duration)}
            </small>
          </span>
          <div
            className="audio-waveform nodrag"
            data-testid={`audio-waveform-${id}`}
          >
            {playback.visible && element ? (
              <AudioWaveform
                id={id}
                element={element}
                media={media}
                duration={playback.duration}
                active={!playback.paused || playback.position > 0}
                onSeek={playback.seek}
              />
            ) : (
              <WaveformPlaceholder />
            )}
          </div>
        </div>
        <div className="audio-scrubber-row">
          <MediaScrubber
            testID={`audio-scrubber-${id}`}
            label="音频进度"
            value={playback.position}
            max={playback.duration}
            className="audio-progress"
            onSeek={playback.seek}
          />
        </div>
        {playback.error ? (
          <span className="media-inline-error" role="alert">
            {playback.error}
          </span>
        ) : null}
      </div>
    </NodeFrame>
  );
}

function AudioWaveform({
  id,
  element,
  media,
  duration,
  active,
  onSeek,
}: {
  id: string;
  element: HTMLAudioElement;
  media: MediaPreview;
  duration: number;
  active: boolean;
  onSeek: (value: number) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [originReady, setOriginReady] = useState(false);

  useEffect(() => {
    let active = true;
    void ensureMediaOrigin()
      .then(() => {
        if (active) setOriginReady(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div
      ref={container}
      className="audio-waveform-canvas"
      onPointerDown={(event) => {
        event.stopPropagation();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic automation events do not own a pointer capture.
        }
        seekFromElementPointer(event, container.current, duration, onSeek);
      }}
      onPointerMove={(event) => {
        if (event.buttons !== 1) return;
        event.stopPropagation();
        seekFromElementPointer(event, container.current, duration, onSeek);
      }}
      onPointerUp={(event) => {
        event.stopPropagation();
        seekFromElementPointer(event, container.current, duration, onSeek);
      }}
      onPointerCancel={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {originReady ? (
        <WaveformTrack
          element={element}
          media={media}
          active={active}
          testID={`waveform-${id}`}
        />
      ) : null}
    </div>
  );
}

function WaveformTrack({
  element,
  media,
  active,
  testID,
}: {
  element: HTMLAudioElement;
  media: MediaPreview;
  active: boolean;
  testID: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const { isReady, wavesurfer } = useWavesurfer({
    container,
    media: element,
    url: media.media_url,
    height: 22,
    waveColor: "#F4F6FA",
    progressColor: "#F4F6FA",
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });

  useEffect(() => {
    wavesurfer?.setOptions({
      waveColor: active ? "rgba(255, 255, 255, 0.34)" : "#F4F6FA",
      progressColor: "#F4F6FA",
    });
  }, [active, isReady, wavesurfer]);

  return <div ref={container} className="waveform-render" data-testid={testID} data-ready={isReady} />;
}

function WaveformPlaceholder() {
  return (
    <div className="waveform-placeholder" aria-hidden="true">
      {Array.from({ length: 12 }, (_, index) => (
        <span key={index} style={{ height: `${7 + ((index * 7) % 15)}px` }} />
      ))}
    </div>
  );
}

