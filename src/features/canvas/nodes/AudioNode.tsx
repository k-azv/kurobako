import { Pause, Play } from "@/components/ui/icons";
import type { MediaPreview, TaskSummary } from "@/mygo";
import { MediaScrubber, formatPlaybackTime } from "@/features/media/MediaScrubber";
import { NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { EmptyMediaNode } from "./EmptyMediaNode";
import { VersionSelector } from "./VersionSelector";

const audioWaveHeights = [7, 14, 18, 11, 15] as const;

export function AudioNode({
  id,
  data,
}: {
  id: string;
  data: {
    media?: MediaPreview | null;
    name: string;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}): React.JSX.Element {
  if (!data.media) {
    return (
      <NodeFrame
        nodeID={id}
        name={data.name}
        variant="audio"
        taskLocked={data.taskLocked}
        displayTask={data.displayTask}
        afterCard={
          <VersionSelector
            nodeID={id}
            kind="audio"
            versionCount={data.versionCount}
            selectedVersionID={data.selectedVersionID}
            taskLocked={Boolean(data.taskLocked)}
            placement="audio"
          />
        }
      >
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
  data: {
    media: MediaPreview;
    name: string;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}) {
  const { media } = data;
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: id,
    media,
    failureMessage: "音频播放失败",
  });

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="audio"
      mainCardClassName={playback.paused ? "" : "is-expanded"}
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
      afterCard={
        <VersionSelector
          nodeID={id}
          kind="audio"
          versionCount={data.versionCount}
          selectedVersionID={data.selectedVersionID}
          taskLocked={Boolean(data.taskLocked)}
          placement="audio"
        />
      }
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
            <small>{formatPlaybackTime(playback.duration)}</small>
          </span>
          <div
            className={`audio-wave${playback.paused ? "" : " playing"}`}
            data-testid={`audio-waveform-${id}`}
            aria-hidden="true"
          >
            {audioWaveHeights.map((height, index) => (
              <span key={`${height}-${index}`} style={{ height }} />
            ))}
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
          <span className="audio-elapsed">{formatPlaybackTime(playback.position)}</span>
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
