import { useCallback, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { Pause, Play } from "@/components/ui/icons";
import type { MediaPreview, NodeVersionPreview } from "@/api/client";
import type { TaskUnit } from "@/lib/taskState";
import { PlaybackSuspensionContext, VersionSelectorContext } from "@/features/canvas/contexts";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { MediaScrubber } from "@/components/shared/MediaScrubber";
import { EmptyMediaNode, NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { VersionSelector } from "./VersionSelector";

export function VideoNode({
  id,
  data,
  selected = false,
}: {
  id: string;
  data: {
    media?: MediaPreview | null;
    name: string;
    layoutWidth?: number;
    layoutHeight?: number;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    versionPreviews?: NodeVersionPreview[];
    taskLocked?: boolean;
    displayTask?: TaskUnit | null;
  };
  selected?: boolean;
}): React.JSX.Element {
  if (!data.media) {
    return (
      <NodeFrame
        nodeID={id}
        name={data.name}
        variant="video"
        layoutWidth={data.layoutWidth}
        layoutHeight={data.layoutHeight}
        media={null}
        selected={selected}
        resizable
        taskLocked={data.taskLocked}
        displayTask={data.displayTask}
      >
        <EmptyMediaNode kind="video" />
        <VersionSelector
          nodeID={id}
          kind="video"
          versionCount={data.versionCount}
          selectedVersionID={data.selectedVersionID}
          versionPreviews={data.versionPreviews}
          taskLocked={Boolean(data.taskLocked)}
        />
      </NodeFrame>
    );
  }
  return <VideoPlayer id={id} media={data.media} data={data} selected={selected} />;
}

function VideoPlayer({
  id,
  media,
  data,
  selected,
}: {
  id: string;
  media: MediaPreview;
  data: {
    name: string;
    layoutWidth?: number;
    layoutHeight?: number;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    versionPreviews?: NodeVersionPreview[];
    taskLocked?: boolean;
    displayTask?: TaskUnit | null;
  };
  selected: boolean;
}) {
  const { messages } = useLocale();
  const versionCtx = useContext(VersionSelectorContext);
  const { registerVideoPosition } = useContext(PlaybackSuspensionContext);
  const playButtonRef = useRef<HTMLButtonElement>(null);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const handleVideoElement = useCallback((element: HTMLVideoElement | null) => {
    videoElementRef.current = element;
  }, []);
  const playback = usePlaybackLifecycle<HTMLVideoElement>({
    nodeID: id,
    media,
    failureMessage: messages.nodeCardVideoPlaybackFailed(),
    onElement: handleVideoElement,
  });
  const ratio = media.width > 0 && media.height > 0 ? media.width / media.height : 16 / 9;

  useEffect(() => {
    const readMs = (): number => {
      const element = videoElementRef.current;
      if (!element || !Number.isFinite(element.currentTime) || element.currentTime <= 0) {
        return 0;
      }
      return Math.round(element.currentTime * 1000);
    };
    return registerVideoPosition(id, {
      readMs,
      pauseAndReadMs: () => {
        videoElementRef.current?.pause();
        return readMs();
      },
    });
  }, [id, registerVideoPosition]);

  const collapseVersionsForPlayback = useCallback(() => {
    const active = document.activeElement;
    const card = playButtonRef.current?.closest(".video-node-card");
    if (active && card?.contains(active) && active.closest("[data-version-selector]")) {
      playButtonRef.current?.focus({ preventScroll: true });
    }
    if (versionCtx.expandedStore.getState().expandedNodeID === id) {
      versionCtx.setExpandedNodeID(null);
    }
  }, [id, versionCtx]);

  useLayoutEffect(() => {
    if (!playback.paused && versionCtx.expandedStore.getState().expandedNodeID === id) {
      versionCtx.setExpandedNodeID(null);
    }
  }, [id, playback.paused, versionCtx]);

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="video"
      layoutWidth={data.layoutWidth}
      layoutHeight={data.layoutHeight}
      media={media}
      selected={selected}
      resizable
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      <div
        ref={playback.surface}
        className="group/video relative overflow-hidden bg-sunken [&_video]:block [&_video]:h-auto [&_video]:w-full [&_video]:object-cover"
      >
        <video
          ref={playback.mediaRef}
          poster={media.thumbnail_url || undefined}
          preload="metadata"
          playsInline
          draggable={false}
          style={{ aspectRatio: ratio }}
          {...playback.handlers}
          onPlay={() => {
            collapseVersionsForPlayback();
            playback.handlers.onPlay();
          }}
        />
        <button
          ref={playButtonRef}
          className={cn(
            "video-inline-play nodrag absolute top-1/2 left-1/2 z-[5] grid size-[38px] -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border-0 bg-media-overlay text-ink-primary ring-1 ring-inset ring-interactive-strong transition-[background-color,scale,opacity] duration-[150ms] ease-optical hover:scale-[1.05] hover:bg-glass-panel active:scale-[0.96] motion-reduce:transition-none",
            !playback.paused && "opacity-0 group-hover/video:opacity-100 focus:opacity-100",
          )}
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
          {playback.paused ? <Play size={17} variant="fill" /> : <Pause size={17} variant="fill" />}
        </button>
        {playback.paused ? null : (
          <div
            className="video-inline-scrubber nodrag absolute inset-x-0 bottom-0 z-[5] bg-linear-to-t from-canvas/70 to-transparent px-2.5 pb-[7px]"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <MediaScrubber
              variant="edge"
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
            className={cn(
              "video-inline-error absolute inset-x-2 z-[7] rounded-xs bg-panel px-[7px] py-1 text-[11px] leading-[1.35] text-status-failed ring-1 ring-inset ring-status-failed-border [overflow-wrap:anywhere]",
              data.displayTask ? "bottom-[46px]" : "top-2",
            )}
            role="alert"
          >
            {playback.error}
          </span>
        ) : null}
      </div>
      {playback.paused ? (
        <VersionSelector
          nodeID={id}
          kind="video"
          versionCount={data.versionCount}
          selectedVersionID={data.selectedVersionID}
          versionPreviews={data.versionPreviews}
          taskLocked={Boolean(data.taskLocked)}
        />
      ) : null}
    </NodeFrame>
  );
}
