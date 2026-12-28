import { useLayoutEffect, useRef } from "react";
import { Pause, Play } from "@/components/ui/icons";
import type { MediaPreview } from "@/api/client";
import type { TaskUnit } from "@/lib/taskState";
import { MediaScrubber, formatPlaybackTime } from "@/components/shared/MediaScrubber";
import { EmptyMediaNode, NodeFrame } from "./NodeFrame";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { focusConnectedElement } from "@/lib/focus";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { VersionSelector } from "./VersionSelector";

const audioWaveHeights = [7, 14, 18, 11, 15] as const;

export function AudioNode({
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
        variant="audio"
        layoutWidth={data.layoutWidth}
        layoutHeight={data.layoutHeight}
        media={null}
        selected={selected}
        resizable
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
        <EmptyMediaNode kind="audio" compact />
      </NodeFrame>
    );
  }
  return <AudioPlayer id={id} media={data.media} data={data} selected={selected} />;
}

function AudioPlayer({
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
    taskLocked?: boolean;
    displayTask?: TaskUnit | null;
  };
  selected: boolean;
}) {
  const { messages } = useLocale();
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: id,
    media,
    failureMessage: messages.nodeCardAudioPlaybackFailed(),
  });
  const playButtonRef = useRef<HTMLButtonElement>(null);
  const scrubberRowRef = useRef<HTMLDivElement>(null);
  const scrubberFocusedRef = useRef(false);
  const prevPausedRef = useRef(playback.paused);

  useLayoutEffect(() => {
    const wasPaused = prevPausedRef.current;
    prevPausedRef.current = playback.paused;
    if (!playback.paused || wasPaused) return;
    const row = scrubberRowRef.current;
    const active = document.activeElement;
    const stillInside = Boolean(row && active instanceof Node && row.contains(active));
    const droppedByInert =
      scrubberFocusedRef.current && (active === null || active === document.body);
    if (stillInside || droppedByInert) {
      scrubberFocusedRef.current = false;
      focusConnectedElement(playButtonRef.current);
    }
  }, [playback.paused]);

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="audio"
      layoutWidth={data.layoutWidth}
      layoutHeight={data.layoutHeight}
      media={media}
      selected={selected}
      resizable
      mainCardClassName={playback.paused ? "" : "h-[88px]"}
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
      <div ref={playback.surface} className="flex h-full min-h-0 min-w-0 flex-col">
        <audio
          className="hidden"
          aria-hidden="true"
          ref={playback.mediaRef}
          preload="metadata"
          {...playback.handlers}
        />
        <div className="flex w-full min-w-0 flex-none items-center gap-2.5">
          <button
            ref={playButtonRef}
            className="audio-play-circle nodrag grid size-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-interactive-hover text-ink-primary transition-[background,scale] duration-[150ms] ease-optical hover:scale-[1.04] hover:bg-interactive-strong active:scale-[0.96]"
            type="button"
            data-media-focus="outer"
            data-media-playback-control="true"
            aria-label={
              playback.paused ? messages.nodeCardPlayAudio() : messages.nodeCardPauseAudio()
            }
            data-testid={`audio-play-${id}`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              playback.toggle();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {playback.paused ? (
              <Play size={15} variant="fill" />
            ) : (
              <Pause size={15} variant="fill" />
            )}
          </button>
          <span className="grid min-w-0 flex-1 gap-px">
            <strong className="truncate text-[13px] font-semibold leading-[1.35] text-ink-primary">
              {media.name || messages.nodeCardAudioContentFallback()}
            </strong>
            <small className="font-mono text-[11px] tabular-nums text-ink-muted">
              {formatPlaybackTime(playback.duration)}
            </small>
          </span>
          <div
            className={cn(
              "audio-wave ml-auto flex h-[18px] flex-none items-center gap-[2.5px]",
              !playback.paused && "playing",
            )}
            data-testid={`audio-waveform-${id}`}
            aria-hidden="true"
          >
            {audioWaveHeights.map((height, index) => (
              <span
                key={`${height}-${index}`}
                className="w-[2.5px] flex-none origin-center rounded-micro bg-ink-primary"
                style={{ height }}
              />
            ))}
          </div>
        </div>
        <div
          ref={scrubberRowRef}
          inert={playback.paused}
          className={cn(
            "audio-scrubber-row mt-2 flex h-[22px] flex-none items-center overflow-hidden transition-[opacity,translate] duration-[150ms] ease-optical",
            playback.paused
              ? "pointer-events-none -translate-y-1 opacity-0"
              : "translate-y-0 opacity-100",
          )}
          onFocus={() => {
            scrubberFocusedRef.current = true;
          }}
          onBlur={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            ) {
              return;
            }
            if (event.relatedTarget !== null) {
              scrubberFocusedRef.current = false;
            }
          }}
        >
          <MediaScrubber
            testID={`audio-scrubber-${id}`}
            label={messages.nodeCardAudioProgress()}
            value={playback.position}
            max={playback.duration}
            className="h-[22px] w-full flex-1 [&_.media-scrubber-track]:bg-ink-primary/35"
            onSeek={playback.seek}
          />
          <span className="flex-none whitespace-nowrap font-mono text-[11px] tabular-nums text-ink-primary/80">
            {formatPlaybackTime(playback.position)}
          </span>
        </div>
        {playback.error ? (
          <span
            className="absolute inset-x-2 bottom-2 z-[7] rounded-xs bg-panel px-[7px] py-1 text-[11px] text-status-failed ring-1 ring-inset ring-status-failed-border"
            role="alert"
          >
            {playback.error}
          </span>
        ) : null}
      </div>
    </NodeFrame>
  );
}
