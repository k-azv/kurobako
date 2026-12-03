import {
  type AudioHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type Ref,
  type RefObject,
} from "react";
import { LoaderCircle, Pause, Play, SlidersHorizontal, XIcon } from "@/components/ui/icons";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { formatPlaybackTime } from "@/features/media/MediaScrubber";
import type { NodeVersion } from "@/mygo";

export const waveformHeights = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

type AudioElementProps = AudioHTMLAttributes<HTMLAudioElement> & {
  ref?: Ref<HTMLAudioElement>;
};

export interface AudioVersionTrackProps {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export function AudioVersionTrack(props: AudioVersionTrackProps): ReactElement {
  if (!props.version.media) {
    return <AudioVersionTrackFrame {...props} playing={false} paused mediaDuration={0} />;
  }
  return <AudioVersionTrackLive {...props} />;
}

function AudioVersionTrackLive({
  nodeID,
  version,
  selected,
  taskLocked,
  applying,
  applyDisabled,
  onSwitch,
  onApply,
  onDelete,
  onOpenMenu,
  onOpenMenuKeyDown,
}: {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}) {
  const media = version.media!;
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: `${nodeID}:version:${version.id}`,
    media,
    failureMessage: "音频播放失败",
  });
  return (
    <AudioVersionTrackFrame
      nodeID={nodeID}
      version={version}
      selected={selected}
      taskLocked={taskLocked}
      applying={applying}
      applyDisabled={applyDisabled}
      onSwitch={onSwitch}
      onApply={onApply}
      onDelete={onDelete}
      onOpenMenu={onOpenMenu}
      onOpenMenuKeyDown={onOpenMenuKeyDown}
      playing={!playback.paused}
      paused={playback.paused}
      onToggle={playback.toggle}
      mediaDuration={playback.duration}
      surfaceRef={playback.surface}
      audioProps={{
        ref: playback.mediaRef,
        ...playback.handlers,
      }}
    />
  );
}

function AudioVersionTrackFrame({
  nodeID,
  version,
  selected,
  taskLocked,
  applying,
  applyDisabled,
  onSwitch,
  onApply,
  onDelete,
  onOpenMenu,
  onOpenMenuKeyDown,
  playing,
  paused,
  onToggle,
  mediaDuration,
  surfaceRef,
  audioProps,
}: {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  playing: boolean;
  paused: boolean;
  onToggle?: () => void;
  mediaDuration: number;
  surfaceRef?: RefObject<HTMLDivElement | null>;
  audioProps?: AudioElementProps;
}) {
  const interactive = !selected && !taskLocked;
  return (
    <div
      ref={surfaceRef}
      className={`audio-version-track nodrag nowheel${selected ? " is-selected" : ""}${
        playing ? " is-playing" : ""
      }`}
      data-version-id={version.id}
      role={interactive ? "button" : "group"}
      tabIndex={0}
      aria-label={
        interactive ? `切换到版本 V${version.version_number}` : `版本 V${version.version_number}`
      }
      aria-current={selected ? "true" : undefined}
      onContextMenu={onOpenMenu}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (interactive) onSwitch();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        onOpenMenuKeyDown(event);
        if (!interactive) return;
        if (event.target !== event.currentTarget) return;
        if (event.defaultPrevented) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        onSwitch();
      }}
    >
      {audioProps ? (
        <audio
          className="native-media-element"
          aria-hidden="true"
          preload="metadata"
          {...audioProps}
        />
      ) : null}
      <button
        className="audio-version-play nodrag nowheel"
        type="button"
        data-testid={`version-audio-play-${version.id}`}
        aria-label={paused ? "播放试听" : "暂停试听"}
        disabled={!onToggle}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onToggle?.();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {paused ? <Play size={11} fill="currentColor" /> : <Pause size={11} fill="currentColor" />}
      </button>
      <span className="audio-version-wave" aria-hidden="true">
        {waveformHeights.map((height, index) => (
          <span key={`${height}-${index}`} style={{ height: `${height}px` }} />
        ))}
      </span>
      <span className="audio-version-meta">
        <b>V{version.version_number}</b>
        <small>{formatPlaybackTime(mediaDuration)}</small>
      </span>
      {renderVersionActions({
        version,
        taskLocked,
        applying,
        applyDisabled,
        onApply,
        selected,
        onDelete,
      })}
      <span className="sr-only">{nodeID}</span>
    </div>
  );
}

interface RenderVersionActionsProps {
  version: NodeVersion;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onApply: () => void;
  selected: boolean;
  onDelete: () => void;
}

function renderVersionActions({
  version,
  taskLocked,
  applying,
  applyDisabled,
  onApply,
  selected,
  onDelete,
}: RenderVersionActionsProps) {
  return (
    <span className="audio-version-actions">
      <button
        className="audio-version-action nodrag nowheel"
        type="button"
        data-testid={`version-apply-${version.id}`}
        aria-label={`应用版本 V${version.version_number} 的配置`}
        title="应用配置到草稿"
        disabled={taskLocked || applyDisabled}
        aria-busy={applying}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onApply();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {applying ? <LoaderCircle className="spin" size={10} /> : <SlidersHorizontal size={10} />}
      </button>
      {selected ? null : (
        <button
          className="audio-version-action is-delete nodrag nowheel"
          type="button"
          data-testid={`version-delete-${version.id}`}
          aria-label={`删除版本 V${version.version_number}`}
          title="删除版本"
          disabled={taskLocked}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <XIcon size={9} />
        </button>
      )}
    </span>
  );
}
