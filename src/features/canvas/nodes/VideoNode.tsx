import { Pause, Play } from "@/components/ui/icons";
import type { MediaPreview, TaskSummary } from "@/mygo";
import { MediaScrubber } from "@/features/media/MediaScrubber";
import { NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { EmptyMediaNode } from "./EmptyMediaNode";
import { VersionSelector } from "./VersionSelector";

export function VideoNode({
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
        variant="video"
        taskLocked={data.taskLocked}
        displayTask={data.displayTask}
      >
        <EmptyMediaNode kind="视频" />
        <VersionSelector
          nodeID={id}
          kind="video"
          versionCount={data.versionCount}
          selectedVersionID={data.selectedVersionID}
          taskLocked={Boolean(data.taskLocked)}
        />
      </NodeFrame>
    );
  }
  return <VideoPlayer id={id} data={{ ...data, media: data.media }} />;
}

function VideoPlayer({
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
  const playback = usePlaybackLifecycle<HTMLVideoElement>({
    nodeID: id,
    media,
    failureMessage: "视频播放失败",
  });
  const ratio = media.width > 0 && media.height > 0 ? media.width / media.height : 16 / 9;

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="video"
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      <div ref={playback.surface} className="video-surface">
        <video
          ref={playback.mediaRef}
          preload="metadata"
          playsInline
          draggable={false}
          style={{ aspectRatio: ratio }}
          {...playback.handlers}
        />
        <button
          className="video-inline-play nodrag"
          type="button"
          aria-label={playback.paused ? "播放视频" : "暂停视频"}
          data-testid={`video-play-${id}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            playback.toggle();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {playback.paused ? (
            <Play size={17} fill="currentColor" />
          ) : (
            <Pause size={17} fill="currentColor" />
          )}
        </button>
        {playback.paused ? null : (
          <div
            className="video-inline-scrubber nodrag"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <MediaScrubber
              testID={`video-scrubber-${id}`}
              label="视频进度"
              value={playback.position}
              max={playback.duration}
              onSeek={playback.seek}
            />
          </div>
        )}
        {playback.error ? (
          <span className="media-inline-error" role="alert">
            {playback.error}
          </span>
        ) : null}
      </div>
      <VersionSelector
        nodeID={id}
        kind="video"
        versionCount={data.versionCount}
        selectedVersionID={data.selectedVersionID}
        taskLocked={Boolean(data.taskLocked)}
      />
    </NodeFrame>
  );
}
