import { Pause, Play } from "@/components/ui/icons";
import type { MediaPreview, TaskSummary } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { MediaScrubber } from "@/components/shared/MediaScrubber";
import { EmptyMediaNode, NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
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
        <EmptyMediaNode kind="video" />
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
  return <VideoPlayer id={id} media={data.media} data={data} />;
}

function VideoPlayer({
  id,
  media,
  data,
}: {
  id: string;
  media: MediaPreview;
  data: {
    name: string;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}) {
  const { messages } = useLocale();
  const playback = usePlaybackLifecycle<HTMLVideoElement>({
    nodeID: id,
    media,
    failureMessage: messages.nodeCardVideoPlaybackFailed(),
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
      <div
        ref={playback.surface}
        className="relative overflow-hidden bg-sunken [&_video]:block [&_video]:h-auto [&_video]:w-full [&_video]:object-cover"
      >
        <video
          ref={playback.mediaRef}
          preload="metadata"
          playsInline
          draggable={false}
          style={{ aspectRatio: ratio }}
          {...playback.handlers}
        />
        <button
          className="video-inline-play nodrag absolute top-1/2 left-1/2 z-[5] grid size-[38px] -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border-0 bg-media-overlay text-ink-primary ring-1 ring-inset ring-interactive-strong transition-[background,scale] duration-[180ms] ease-optical hover:scale-[1.06] hover:bg-glass-panel"
          type="button"
          data-media-focus="outer"
          data-media-playback-control="true"
          aria-label={
            playback.paused ? messages.nodeCardPlayVideo() : messages.nodeCardPauseVideo()
          }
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
            className="video-inline-scrubber nodrag absolute bottom-2 left-1/2 z-[5] w-[142px] -translate-x-1/2 rounded-pill bg-media-overlay px-2 py-[5px]"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <MediaScrubber
              testID={`video-scrubber-${id}`}
              label={messages.nodeCardVideoProgress()}
              value={playback.position}
              max={playback.duration}
              onSeek={playback.seek}
            />
          </div>
        )}
        {playback.error ? (
          <span
            className="absolute inset-x-2 bottom-2 z-[7] rounded-xs bg-panel px-[7px] py-1 text-[11px] text-status-failed ring-1 ring-inset ring-status-failed-border"
            role="alert"
          >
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
