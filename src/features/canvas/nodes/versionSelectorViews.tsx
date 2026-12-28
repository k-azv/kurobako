import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import type { NodeVersion, NodeVersionPreview } from "@/api/client";
import {
  Check,
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  XIcon,
} from "@/components/ui/icons";
import { VERSION_WAVEFORM_HEIGHTS, VersionVisual } from "@/components/shared/MediaAssetVisual";
import { formatPlaybackTime } from "@/components/shared/MediaScrubber";
import type { VersionKind } from "@/components/shared/workspaceContracts";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { useLocale } from "@/lib/i18n";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import { stackCardStyle, useInlineVersionTransition } from "./InlineVersionTransition";

type VersionApplyButtonState = "idle" | "applying" | "applied";

const AUDIO_APPLY_TONE_CLASS: Record<VersionApplyButtonState, string> = {
  idle: "text-ink-secondary opacity-90 group-hover/track:not-disabled:text-ink-primary group-hover/track:not-disabled:opacity-100 disabled:text-ink-muted",
  applying: "text-ink-primary opacity-100",
  applied:
    "bg-status-done-soft text-status-done opacity-100 hover:not-disabled:bg-status-done-soft hover:not-disabled:text-status-done",
};

const THUMBNAIL_APPLY_TONE_CLASS: Record<VersionApplyButtonState, string> = {
  idle: "text-ink-primary disabled:text-ink-muted",
  applying: "text-ink-primary",
  applied: "text-status-done",
};

function resolveApplyButtonState(
  versionID: string,
  applyingVersionID: string | null,
  appliedVersionID: string | null,
): VersionApplyButtonState {
  if (applyingVersionID === versionID) return "applying";
  if (appliedVersionID === versionID) return "applied";
  return "idle";
}

function renderApplyButtonIcon(state: VersionApplyButtonState, size: number): ReactElement {
  if (state === "applying") return <LoaderCircle className="spin" size={size} />;
  if (state === "applied") return <Check size={size} />;
  return <SlidersHorizontal size={size} />;
}

function splitFreshBatchVersions(
  versions: readonly NodeVersion[],
  freshBatchTaskID: string | null,
): { hasFreshGrouping: boolean; fresh: NodeVersion[]; older: NodeVersion[] } {
  if (!freshBatchTaskID) {
    return { hasFreshGrouping: false, fresh: [], older: [] };
  }
  const fresh: NodeVersion[] = [];
  const older: NodeVersion[] = [];
  for (const version of versions) {
    if (version.batch_id && version.batch_id === freshBatchTaskID) fresh.push(version);
    else older.push(version);
  }
  if (fresh.length === 0) {
    return { hasFreshGrouping: false, fresh: [], older: [] };
  }
  return { hasFreshGrouping: true, fresh, older };
}

interface AudioVersionTrackProps {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  dimmed?: boolean;
  taskLocked: boolean;
  applyState: VersionApplyButtonState;
  applyDisabled: boolean;
  auditionActive: boolean;
  autoPlay: boolean;
  onStartAudition: () => void;
  onAutoPlayDone: () => void;
  onSwitch: () => void;
  onPointerSwitch: () => void;
  onPreview: (trigger: HTMLElement) => void;
  onApply: (trigger: HTMLElement) => void;
  onStartDrag: (event: ReactPointerEvent<HTMLElement>) => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

function AudioVersionAuditionPlayer({
  nodeID,
  versionID,
  media,
  surfaceRef,
  autoPlay,
  onAutoPlayDone,
  onPlaybackChange,
  toggleRef,
}: {
  nodeID: string;
  versionID: string;
  media: NonNullable<NodeVersion["media"]>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  autoPlay: boolean;
  onAutoPlayDone: () => void;
  onPlaybackChange: (state: { paused: boolean; duration: number }) => void;
  toggleRef: RefObject<(() => void) | null>;
}): ReactElement {
  const { messages } = useLocale();
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: `${nodeID}:version:${versionID}`,
    media,
    failureMessage: messages.nodeCardAudioPlaybackFailed(),
    initialVisible: true,
    surfaceRef,
    onElement: (element) => {
      audioElementRef.current = element;
    },
  });

  useLayoutEffect(() => {
    toggleRef.current = playback.toggle;
    return () => {
      if (toggleRef.current === playback.toggle) {
        toggleRef.current = null;
      }
    };
  }, [playback.toggle, toggleRef]);

  useLayoutEffect(() => {
    onPlaybackChange({ paused: playback.paused, duration: playback.duration });
  }, [onPlaybackChange, playback.duration, playback.paused]);

  // StrictMode 会重置首次 effect，保持 autoPlay 到真实 onPlay 或非 AbortError 失败才清除
  useEffect(() => {
    if (!autoPlay) return;
    const element = audioElementRef.current;
    if (!element || !element.paused) return;
    playback.toggle();
  }, [autoPlay, playback.toggle]);

  useEffect(() => {
    if (autoPlay && playback.error) {
      onAutoPlayDone();
    }
  }, [autoPlay, onAutoPlayDone, playback.error]);

  return (
    <audio
      ref={playback.mediaRef}
      className="hidden"
      aria-hidden="true"
      preload="metadata"
      {...playback.handlers}
      onPlay={() => {
        playback.handlers.onPlay();
        onAutoPlayDone();
      }}
    />
  );
}

function AudioVersionTrack(props: AudioVersionTrackProps): ReactElement {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<(() => void) | null>(null);
  const fallbackDuration = (props.version.media?.duration_ms ?? 0) / 1000;
  const [playbackState, setPlaybackState] = useState<{
    paused: boolean;
    duration: number;
  } | null>(null);

  useEffect(() => {
    if (!props.auditionActive) setPlaybackState(null);
  }, [props.auditionActive]);

  const handlePlaybackChange = useCallback((next: { paused: boolean; duration: number }) => {
    setPlaybackState((current) =>
      current && current.paused === next.paused && current.duration === next.duration
        ? current
        : next,
    );
  }, []);

  const paused = props.auditionActive && playbackState ? playbackState.paused : true;
  const playing = !paused;
  const mediaDuration =
    props.auditionActive && playbackState ? playbackState.duration : fallbackDuration;

  const handleToggle = props.version.media
    ? () => {
        if (props.auditionActive && toggleRef.current) {
          props.onAutoPlayDone();
          toggleRef.current();
        } else {
          props.onStartAudition();
        }
      }
    : undefined;

  return (
    <AudioVersionTrackFrame
      {...props}
      playing={playing}
      paused={paused}
      onToggle={handleToggle}
      mediaDuration={mediaDuration}
      surfaceRef={surfaceRef}
    >
      {props.auditionActive && props.version.media ? (
        <AudioVersionAuditionPlayer
          nodeID={props.nodeID}
          versionID={props.version.id}
          media={props.version.media}
          surfaceRef={surfaceRef}
          autoPlay={props.autoPlay}
          onAutoPlayDone={props.onAutoPlayDone}
          onPlaybackChange={handlePlaybackChange}
          toggleRef={toggleRef}
        />
      ) : null}
    </AudioVersionTrackFrame>
  );
}

function audioWaveformBarCount(width: number): number {
  if (width <= 0) return VERSION_WAVEFORM_HEIGHTS.length;
  return Math.max(VERSION_WAVEFORM_HEIGHTS.length, Math.floor((width + 2) / 4));
}

function sampleWaveformHeights(count: number): number[] {
  const base = VERSION_WAVEFORM_HEIGHTS;
  return Array.from({ length: count }, (_entry, index) => {
    const height = base[index % base.length]!;
    const cycle = Math.floor(index / base.length);
    if (cycle === 0) return height;
    const offset = ((cycle * 3 + index) % 5) - 2;
    return Math.min(16, Math.max(4, height + offset));
  });
}

function AudioVersionWaveform({ selected }: { selected: boolean }): ReactElement {
  const waveRef = useRef<HTMLSpanElement>(null);
  const [barCount, setBarCount] = useState<number>(VERSION_WAVEFORM_HEIGHTS.length);

  useLayoutEffect(() => {
    const element = waveRef.current;
    if (!element) return;
    const measure = () => {
      const next = audioWaveformBarCount(element.clientWidth);
      setBarCount((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const heights = useMemo(() => sampleWaveformHeights(barCount), [barCount]);

  return (
    <span
      ref={waveRef}
      className="audio-version-wave flex h-[18px] min-w-0 flex-1 items-center justify-between overflow-hidden"
      aria-hidden="true"
    >
      {heights.map((height, index) => (
        <span
          key={index}
          className={cn(
            "w-0.5 flex-none origin-center rounded-micro",
            selected ? "bg-wave-played" : "bg-wave-unplayed",
          )}
          style={{ height: `${height}px` }}
        />
      ))}
    </span>
  );
}

interface AudioVersionTrackFrameProps extends Omit<AudioVersionTrackProps, "nodeID"> {
  playing: boolean;
  paused: boolean;
  onToggle?: () => void;
  mediaDuration: number;
  surfaceRef: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
}

function AudioVersionTrackFrame({
  version,
  selected,
  dimmed = false,
  taskLocked,
  applyState,
  applyDisabled,
  onSwitch,
  onPointerSwitch,
  onPreview,
  onApply,
  onStartDrag,
  onDelete,
  onOpenMenu,
  onOpenMenuKeyDown,
  playing,
  paused,
  onToggle,
  mediaDuration,
  surfaceRef,
  children,
}: AudioVersionTrackFrameProps): ReactElement {
  const { messages } = useLocale();
  const interactive = !selected && !taskLocked;
  const applying = applyState === "applying";
  return (
    <div
      ref={surfaceRef}
      className={cn(
        "audio-version-track group/track nodrag nowheel flex flex-none items-center gap-[5px] rounded-md px-2.5 py-[7px] outline-none transition-[background-color,box-shadow,translate] duration-[150ms] ease-optical",
        selected
          ? "is-selected bg-well ring-1 ring-inset ring-border-emphasis"
          : "bg-glass-menu ring-1 ring-inset ring-rim-resting",
        interactive
          ? "cursor-pointer hover:-translate-y-px hover:bg-well hover:ring-border-strong [:root[data-focus-modality='keyboard']_&]:focus:-translate-y-px [:root[data-focus-modality='keyboard']_&]:focus:bg-well"
          : "cursor-default",
        playing && "is-playing",
      )}
      data-version-id={version.id}
      data-media-focus="outer"
      role="group"
      tabIndex={0}
      aria-label={
        interactive
          ? messages.nodeCardSwitchToVersionAriaLabel(version.version_number)
          : messages.nodeCardVersionAriaLabel(version.version_number)
      }
      aria-current={selected ? "true" : undefined}
      onContextMenu={onOpenMenu}
      onPointerDown={(event) => {
        event.stopPropagation();
        onStartDrag(event);
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (!interactive || event.detail > 1) return;
        if (event.detail === 0) onSwitch();
        else onPointerSwitch();
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onPreview(event.currentTarget);
      }}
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
      {children}
      <button
        className="audio-version-play nodrag nowheel grid size-[22px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-interactive-active p-0 text-ink-primary hover:not-disabled:bg-interactive-strong disabled:cursor-not-allowed disabled:text-ink-muted"
        type="button"
        data-media-focus="outer"
        data-testid={`version-audio-play-${version.id}`}
        aria-label={paused ? messages.nodeCardPlayAudition() : messages.nodeCardPauseAudition()}
        disabled={!onToggle}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onToggle?.();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {paused ? <Play size={11} variant="fill" /> : <Pause size={11} variant="fill" />}
      </button>
      <AudioVersionWaveform selected={selected} />
      <span className="audio-version-meta grid min-w-12 flex-none justify-items-end gap-px">
        <b
          className={cn(
            "font-mono text-[11px] font-semibold leading-[1.3] tabular-nums whitespace-nowrap transition-colors duration-[150ms] ease-optical",
            dimmed
              ? "text-ink-secondary group-hover/track:text-ink-primary group-focus/track:text-ink-primary group-focus-within/track:text-ink-primary"
              : "text-ink-primary",
          )}
        >
          V{version.version_number}
        </b>
        <small className="font-mono text-[11px] font-normal leading-[1.3] tabular-nums whitespace-nowrap text-ink-muted">
          {formatPlaybackTime(mediaDuration)}
        </small>
      </span>
      <span className="audio-version-actions">
        <button
          className={cn(
            "audio-version-action nodrag nowheel grid h-5 w-[18px] cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 transition-[background-color,color,opacity] duration-[150ms] ease-optical hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary hover:not-disabled:opacity-100 disabled:cursor-not-allowed",
            AUDIO_APPLY_TONE_CLASS[applyState],
          )}
          type="button"
          data-media-focus="outer"
          data-testid={`version-apply-${version.id}`}
          data-apply-state={applyState}
          aria-label={messages.nodeCardApplyVersionConfigAriaLabel(version.version_number)}
          title={messages.nodeCardApplyConfig()}
          disabled={taskLocked || applyDisabled}
          aria-busy={applying || undefined}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onApply(event.currentTarget);
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {renderApplyButtonIcon(applyState, 11)}
        </button>
        {selected ? (
          <span
            className="audio-version-action-spacer pointer-events-none block h-5 w-[18px]"
            data-testid={`version-delete-spacer-${version.id}`}
            aria-hidden="true"
          />
        ) : (
          <button
            className="audio-version-action is-delete nodrag nowheel grid h-5 w-[18px] cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-secondary opacity-90 transition-[background-color,color,opacity] duration-[150ms] ease-optical group-hover/track:not-disabled:text-ink-primary group-hover/track:not-disabled:opacity-100 hover:not-disabled:bg-status-failed-soft hover:not-disabled:text-status-failed hover:not-disabled:opacity-100 disabled:cursor-not-allowed disabled:text-ink-muted"
            type="button"
            data-media-focus="outer"
            data-testid={`version-delete-${version.id}`}
            aria-label={messages.nodeCardDeleteVersionAriaLabel(version.version_number)}
            title={messages.nodeCardDeleteVersion()}
            disabled={taskLocked}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <XIcon size={10} />
          </button>
        )}
      </span>
    </div>
  );
}

interface VersionStackTriggerProps {
  nodeID: string;
  kind: VersionKind;
  versions: readonly NodeVersionPreview[];
  hiddenVisual: boolean;
  hoverSuppressed: boolean;
  onClick: (buttonElement: HTMLButtonElement) => void;
  onPrefetch: () => void;
  onFocusPrefetch: () => void;
  onPointerLeave: () => void;
}

function VersionStackTrigger({
  nodeID,
  kind,
  versions,
  hiddenVisual,
  hoverSuppressed,
  onClick,
  onPrefetch,
  onFocusPrefetch,
  onPointerLeave,
}: VersionStackTriggerProps): ReactElement {
  const { messages } = useLocale();
  const stack = versions.slice(-3);
  const stackFrameClass =
    "version-stack-card absolute right-0 bottom-0 block h-[26px] w-[42px] overflow-hidden rounded-xs shadow-card-sm";
  return (
    <button
      className={cn(
        "version-stack-trigger group/stack nodrag nowheel relative block h-[34px] w-[52px] cursor-pointer border-0 bg-transparent p-0",
        hiddenVisual && "opacity-0",
      )}
      type="button"
      data-testid={`version-trigger-${nodeID}`}
      data-hover-suppressed={hoverSuppressed ? "true" : undefined}
      aria-label={messages.nodeCardVersionHistoryAriaLabel()}
      aria-expanded="false"
      onPointerEnter={onPrefetch}
      onPointerLeave={onPointerLeave}
      onFocus={onFocusPrefetch}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onClick(event.currentTarget);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {stack.length ? (
        stack.map((version, index) => (
          <span
            key={version.id}
            className={cn(stackFrameClass, "bg-sunken")}
            style={stackCardStyle(stack.length - 1 - index, index + 1)}
          >
            <VersionVisual version={version} kind={kind} />
          </span>
        ))
      ) : (
        <>
          <span
            className={cn(stackFrameClass, "bg-panel")}
            style={stackCardStyle(1, 1)}
            aria-hidden="true"
          />
          <span
            className={cn(stackFrameClass, "bg-elevated")}
            style={stackCardStyle(0, 2)}
            aria-hidden="true"
          />
        </>
      )}
    </button>
  );
}

interface VersionThumbnailProps {
  kind: VersionKind;
  version: NodeVersion;
  selected: boolean;
  dimmed?: boolean;
  taskLocked: boolean;
  applyState: VersionApplyButtonState;
  applyDisabled: boolean;
  onSwitch: () => void;
  onPointerSwitch: () => void;
  onPreview: (trigger: HTMLElement) => void;
  onApply: (trigger: HTMLElement) => void;
  onStartDrag?: (event: ReactPointerEvent<HTMLElement>) => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

function VersionThumbnail({
  kind,
  version,
  selected,
  dimmed = false,
  taskLocked,
  applyState,
  applyDisabled,
  onSwitch,
  onPointerSwitch,
  onPreview,
  onApply,
  onStartDrag,
  onDelete,
  onOpenMenu,
  onOpenMenuKeyDown,
}: VersionThumbnailProps): ReactElement {
  const { messages } = useLocale();
  const applying = applyState === "applying";
  const applied = applyState === "applied";
  return (
    <div
      className={cn(
        "version-thumbnail group/thumb relative isolate block h-[29px] w-[44px] flex-none overflow-hidden rounded-xs bg-sunken",
        selected && "is-selected",
        dimmed &&
          "opacity-55 transition-opacity duration-[150ms] ease-optical hover:opacity-100 focus-within:opacity-100",
      )}
      data-version-id={version.id}
      onContextMenu={onOpenMenu}
      onKeyDown={onOpenMenuKeyDown}
    >
      <button
        className="version-thumbnail-select nodrag nowheel block size-full cursor-pointer overflow-hidden border-0 bg-transparent p-0 text-ink-primary disabled:cursor-default aria-disabled:cursor-default"
        type="button"
        aria-label={messages.nodeCardSwitchToVersionAriaLabel(version.version_number)}
        aria-current={selected ? "true" : undefined}
        aria-disabled={taskLocked || selected}
        onPointerDown={(event) => {
          event.stopPropagation();
          onStartDrag?.(event);
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (taskLocked || selected) return;
          if (event.detail > 1) return;
          if (event.detail === 0) onSwitch();
          else onPointerSwitch();
        }}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onPreview(event.currentTarget);
        }}
      >
        <VersionVisual version={version} kind={kind} />
        <span className="pointer-events-none absolute top-[2px] left-[2px] max-w-[calc(100%-18px)] truncate rounded-micro bg-media-overlay px-[3px] py-px font-mono text-[11px] font-semibold leading-[1.15] tabular-nums text-ink-primary">
          V{version.version_number}
        </span>
      </button>
      {selected ? null : (
        <span
          className="pointer-events-none absolute inset-0 z-[2] rounded-xs shadow-rim-subtle"
          aria-hidden="true"
        />
      )}
      {selected ? (
        <span
          className="pointer-events-none absolute top-[2px] right-[2px] z-[4] grid size-[13px] place-items-center rounded-micro bg-ink-primary text-ink-inverse"
          aria-hidden="true"
        >
          <Check size={9} strokeWidth={2.5} />
        </span>
      ) : (
        <button
          className="version-delete nodrag nowheel pointer-events-none absolute top-[1px] right-[1px] z-[4] grid h-[13px] w-[15px] cursor-pointer place-items-center rounded-xs border-0 bg-media-overlay p-0 text-ink-primary opacity-0 transition-opacity duration-[150ms] ease-optical group-focus-within/thumb:pointer-events-auto group-focus-within/thumb:opacity-100 group-hover/thumb:pointer-events-auto group-hover/thumb:opacity-100 hover:not-disabled:bg-well disabled:cursor-not-allowed disabled:text-ink-muted [:root[data-focus-modality='keyboard']_&]:focus:pointer-events-auto [:root[data-focus-modality='keyboard']_&]:focus:opacity-100"
          type="button"
          data-media-focus="inset"
          data-testid={`version-delete-${version.id}`}
          aria-label={messages.nodeCardDeleteVersionAriaLabel(version.version_number)}
          title={messages.nodeCardDeleteVersion()}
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
      <button
        className={cn(
          "version-apply nodrag nowheel absolute right-[1px] bottom-[1px] z-[4] grid h-[13px] w-[15px] cursor-pointer place-items-center rounded-xs border-0 bg-media-overlay p-0 transition-opacity duration-[150ms] ease-optical hover:not-disabled:bg-well disabled:cursor-not-allowed [:root[data-focus-modality='keyboard']_&]:focus:pointer-events-auto [:root[data-focus-modality='keyboard']_&]:focus:opacity-100",
          applying || applied
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0 group-focus-within/thumb:pointer-events-auto group-focus-within/thumb:opacity-100 group-hover/thumb:pointer-events-auto group-hover/thumb:opacity-100",
          THUMBNAIL_APPLY_TONE_CLASS[applyState],
        )}
        type="button"
        data-media-focus="inset"
        data-testid={`version-apply-${version.id}`}
        data-apply-state={applyState}
        aria-label={messages.nodeCardApplyVersionConfigAriaLabel(version.version_number)}
        title={messages.nodeCardApplyConfig()}
        disabled={taskLocked || applyDisabled}
        aria-busy={applying || undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onApply(event.currentTarget);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {renderApplyButtonIcon(applyState, 9)}
      </button>
    </div>
  );
}

interface VersionStackSharedProps {
  root: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  nodeID: string;
  selectedVersionID: string;
  freshBatchTaskID?: string | null;
  taskLocked: boolean;
  loadError: string;
  applyingVersionID: string | null;
  appliedVersionID: string | null;
  requestSwitch: (version: NodeVersion) => void;
  requestPointerSwitch: (version: NodeVersion) => void;
  previewVersion: (version: NodeVersion, trigger: HTMLElement) => void;
  applyVersion: (version: NodeVersion, trigger?: HTMLElement | null) => void;
  startVersionDrag: (version: NodeVersion, event: ReactPointerEvent<HTMLElement>) => void;
  deleteVersion: (version: NodeVersion) => void;
  openVersionMenu: (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => void;
  openVersionMenuFromKeyboard: (
    version: NodeVersion,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => void;
  toggle: () => void;
  prefetchVersions: () => void;
  prefetchOnFocus: () => void;
  retryLoad: () => void;
  dialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
}

interface RenderFloatingVersionStackProps extends VersionStackSharedProps {
  strip: RefObject<HTMLDivElement | null>;
  orderedVersions: NodeVersion[];
  versionPreviews?: NodeVersionPreview[];
  kind: VersionKind;
}

interface VersionListPlaceholderProps {
  nodeID: string;
  loadError: string;
  retryLoad: () => void;
  placement: "inline" | "audio";
}

function VersionListPlaceholder({
  nodeID,
  loadError,
  retryLoad,
  placement,
}: VersionListPlaceholderProps): ReactElement {
  const { messages } = useLocale();
  if (loadError) {
    return (
      <button
        className={cn(
          "version-collapse nodrag nowheel grid w-4 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-interactive-hover p-0 text-ink-secondary hover:bg-interactive-strong hover:text-ink-primary",
          placement === "inline" ? "h-6" : "h-[25px]",
        )}
        type="button"
        data-media-focus="outer"
        data-testid={`version-load-retry-${nodeID}`}
        aria-label={messages.nodeCardRetryVersionListAriaLabel()}
        title={messages.nodeCardLoadErrorRetryTitle(loadError)}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          retryLoad();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <RotateCcw size={11} />
      </button>
    );
  }
  return (
    <span
      className={cn(
        "grid w-6 flex-none place-items-center text-ink-muted",
        placement === "inline" ? "h-[29px]" : "h-[31px]",
      )}
      data-testid={`version-loading-${nodeID}`}
      aria-hidden="true"
    >
      <LoaderCircle className="spin" size={placement === "inline" ? 12 : 13} />
    </span>
  );
}

function renderVersionLoadError(
  nodeID: string,
  empty: boolean,
  loadError: string,
): ReactElement | null {
  if (!empty || !loadError) return null;
  return (
    <div
      className="version-load-error mt-1 max-w-full rounded-xs bg-glass-popover px-[7px] py-1 text-[11px] leading-[1.4] tabular-nums text-status-failed shadow-card-sm [overflow-wrap:anywhere]"
      data-testid={`version-load-error-${nodeID}`}
      role="alert"
    >
      <span>{loadError}</span>
    </div>
  );
}

export function FloatingVersionStack({
  root,
  expanded,
  nodeID,
  strip,
  orderedVersions,
  versionPreviews,
  kind,
  selectedVersionID,
  freshBatchTaskID = null,
  taskLocked,
  loadError,
  applyingVersionID,
  appliedVersionID,
  requestSwitch,
  requestPointerSwitch,
  previewVersion,
  applyVersion,
  startVersionDrag,
  deleteVersion,
  openVersionMenu,
  openVersionMenuFromKeyboard,
  toggle,
  prefetchVersions,
  prefetchOnFocus,
  retryLoad,
  dialog,
  menu,
  deleteDialog,
}: RenderFloatingVersionStackProps): React.JSX.Element {
  const { messages } = useLocale();
  const stackVersions: readonly NodeVersionPreview[] =
    versionPreviews !== undefined ? versionPreviews : orderedVersions;
  const freshSplit = useMemo(
    () => splitFreshBatchVersions(orderedVersions, freshBatchTaskID),
    [freshBatchTaskID, orderedVersions],
  );
  const transition = useInlineVersionTransition({
    stripRef: strip,
    nodeID,
    kind,
    expanded,
    orderedVersions,
    stackVersions,
    selectedVersionID,
    freshBatchTaskID,
    toggle,
  });
  const hideRealStrip = transition.transitioning && expanded;
  const renderThumbnail = (version: NodeVersion, dimmed = false) => (
    <VersionThumbnail
      key={version.id}
      kind={kind}
      version={version}
      selected={version.id === selectedVersionID}
      dimmed={dimmed}
      taskLocked={taskLocked}
      applyState={resolveApplyButtonState(version.id, applyingVersionID, appliedVersionID)}
      applyDisabled={Boolean(applyingVersionID)}
      onSwitch={() => requestSwitch(version)}
      onPointerSwitch={() => requestPointerSwitch(version)}
      onPreview={(trigger) => previewVersion(version, trigger)}
      onApply={(trigger) => applyVersion(version, trigger)}
      onStartDrag={
        transition.transitioning ? undefined : (event) => startVersionDrag(version, event)
      }
      onDelete={() => deleteVersion(version)}
      onOpenMenu={(event) => openVersionMenu(version, event)}
      onOpenMenuKeyDown={(event) => openVersionMenuFromKeyboard(version, event)}
    />
  );
  return (
    <div
      ref={root}
      className="version-selector inline-version-selector nodrag nowheel absolute right-2 bottom-2 z-[6] max-w-[calc(100%-16px)]"
      data-version-selector="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expanded ? (
        <>
          <div
            className={cn(
              // relative 建立局部 offsetParent，确保横向溢出与各缩放倍率下测量坐标不含外层偏移
              "version-strip nodrag nowheel relative flex max-w-full items-center gap-1 rounded-sm bg-glass-popover p-0.5 shadow-card-sm",
              hideRealStrip && "opacity-0",
            )}
            data-testid={`version-strip-${nodeID}`}
            data-transitioning={hideRealStrip ? "true" : undefined}
            data-fresh-batch={freshSplit.hasFreshGrouping ? "true" : undefined}
            aria-label={messages.nodeCardVersionHistoryAriaLabel()}
          >
            <div
              ref={strip}
              className="version-strip-scroll relative flex min-w-0 flex-1 items-center gap-[5px] overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]"
              onScroll={(event) => transition.onStripScroll(event.currentTarget)}
            >
              {freshSplit.hasFreshGrouping ? (
                <>
                  {freshSplit.older.map((version) => renderThumbnail(version, true))}
                  {freshSplit.older.length > 0 ? (
                    <span
                      className="version-fresh-divider h-[22px] w-px flex-none bg-border-emphasis"
                      data-testid={`version-fresh-divider-${nodeID}`}
                      aria-hidden="true"
                    />
                  ) : null}
                  <div
                    className="version-fresh-group flex flex-none items-center gap-[5px] rounded-sm bg-interactive-subtle p-[2px] ring-1 ring-inset ring-border-strong"
                    data-testid={`version-fresh-group-${nodeID}`}
                    data-fresh-batch-task-id={freshBatchTaskID ?? undefined}
                  >
                    {freshSplit.fresh.map((version) => renderThumbnail(version, false))}
                  </div>
                </>
              ) : (
                orderedVersions.map((version) => renderThumbnail(version, false))
              )}
              {!orderedVersions.length ? (
                <VersionListPlaceholder
                  nodeID={nodeID}
                  loadError={loadError}
                  retryLoad={retryLoad}
                  placement="inline"
                />
              ) : null}
            </div>
            <button
              className="version-collapse nodrag nowheel grid h-6 w-[18px] flex-none cursor-pointer place-items-center rounded-xs border-0 bg-interactive-strong p-0 text-ink-primary transition-colors duration-[150ms] ease-optical hover:bg-interactive-active active:scale-[0.96]"
              type="button"
              data-media-focus="outer"
              data-testid={`version-collapse-${nodeID}`}
              aria-label={messages.nodeCardCollapseVersionHistoryAriaLabel()}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                transition.collapse(event.currentTarget);
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <ChevronRight size={12} />
            </button>
          </div>
          {renderVersionLoadError(nodeID, !orderedVersions.length, loadError)}
        </>
      ) : (
        <VersionStackTrigger
          nodeID={nodeID}
          kind={kind}
          versions={stackVersions}
          hiddenVisual={transition.transitioning && !expanded}
          hoverSuppressed={transition.hoverSuppressed}
          onClick={transition.expand}
          onPrefetch={prefetchVersions}
          onFocusPrefetch={prefetchOnFocus}
          onPointerLeave={transition.clearHoverSuppression}
        />
      )}
      {transition.stage}
      {dialog}
      {deleteDialog}
      {menu}
    </div>
  );
}

interface RenderAudioVersionStackProps extends VersionStackSharedProps {
  drawer: RefObject<HTMLDivElement | null>;
  latestFirst: NodeVersion[];
}

function AudioVersionDrawer({
  drawer,
  nodeID,
  latestFirst,
  selectedVersionID,
  freshBatchTaskID = null,
  taskLocked,
  loadError,
  applyingVersionID,
  appliedVersionID,
  requestSwitch,
  requestPointerSwitch,
  previewVersion,
  applyVersion,
  startVersionDrag,
  deleteVersion,
  openVersionMenu,
  openVersionMenuFromKeyboard,
  toggle,
  retryLoad,
}: Omit<
  RenderAudioVersionStackProps,
  "root" | "expanded" | "prefetchVersions" | "prefetchOnFocus" | "dialog" | "menu" | "deleteDialog"
>): ReactElement {
  const { messages } = useLocale();
  const listRef = useRef<HTMLDivElement>(null);
  const [showBottomFade, setShowBottomFade] = useState(false);
  const [auditionedIDs, setAuditionedIDs] = useState<Set<string>>(() => new Set());
  const [autoPlayVersionID, setAutoPlayVersionID] = useState<string | null>(null);
  const freshSplit = useMemo(
    () => splitFreshBatchVersions(latestFirst, freshBatchTaskID),
    [freshBatchTaskID, latestFirst],
  );
  const updateBottomFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const overflows = el.scrollHeight > el.clientHeight + 2;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    setShowBottomFade(overflows && !atBottom);
  }, []);
  useLayoutEffect(() => {
    updateBottomFade();
  }, [latestFirst.length, updateBottomFade]);
  const startAudition = useCallback((versionID: string) => {
    setAuditionedIDs((current) => {
      if (current.has(versionID)) return current;
      const next = new Set(current);
      next.add(versionID);
      return next;
    });
    setAutoPlayVersionID(versionID);
  }, []);
  const clearAutoPlay = useCallback((versionID: string) => {
    setAutoPlayVersionID((current) => (current === versionID ? null : current));
  }, []);

  const actionsExpanded = Boolean(applyingVersionID || appliedVersionID);
  const renderTrack = (version: NodeVersion, dimmed = false) => (
    <AudioVersionTrack
      key={version.id}
      nodeID={nodeID}
      version={version}
      selected={version.id === selectedVersionID}
      dimmed={dimmed}
      taskLocked={taskLocked}
      applyState={resolveApplyButtonState(version.id, applyingVersionID, appliedVersionID)}
      applyDisabled={Boolean(applyingVersionID)}
      auditionActive={auditionedIDs.has(version.id)}
      autoPlay={autoPlayVersionID === version.id}
      onStartAudition={() => startAudition(version.id)}
      onAutoPlayDone={() => clearAutoPlay(version.id)}
      onSwitch={() => requestSwitch(version)}
      onPointerSwitch={() => requestPointerSwitch(version)}
      onPreview={(trigger) => previewVersion(version, trigger)}
      onApply={(trigger) => applyVersion(version, trigger)}
      onStartDrag={(event) => startVersionDrag(version, event)}
      onDelete={() => deleteVersion(version)}
      onOpenMenu={(event) => openVersionMenu(version, event)}
      onOpenMenuKeyDown={(event) => openVersionMenuFromKeyboard(version, event)}
    />
  );

  return (
    <div
      ref={drawer}
      className="audio-version-drawer nowheel pointer-events-auto absolute top-[10px] left-0 flex w-full flex-col gap-1.5 border-0 bg-transparent p-0"
      data-testid={`audio-version-drawer-${nodeID}`}
      data-node-id={nodeID}
      data-actions-expanded={actionsExpanded ? "true" : "false"}
      data-fresh-batch={freshSplit.hasFreshGrouping ? "true" : undefined}
      aria-label={messages.nodeCardVersionHistoryAriaLabel()}
    >
      <div
        ref={listRef}
        onScroll={updateBottomFade}
        className={cn(
          "audio-version-list flex max-h-[156px] flex-col gap-1.5 overflow-y-auto overscroll-contain pr-3 pb-0.5 [scrollbar-width:thin]",
          showBottomFade && "has-bottom-fade",
        )}
      >
        {freshSplit.hasFreshGrouping ? (
          <>
            <div
              className="version-fresh-group flex flex-col gap-1.5 rounded-lg bg-interactive-subtle p-1 ring-1 ring-inset ring-border-strong"
              data-testid={`version-fresh-group-${nodeID}`}
              data-fresh-batch-task-id={freshBatchTaskID ?? undefined}
            >
              {freshSplit.fresh.map((version) => renderTrack(version, false))}
            </div>
            {freshSplit.older.length > 0 ? (
              <div
                className="version-fresh-divider my-0.5 h-px w-full flex-none bg-border-strong"
                data-testid={`version-fresh-divider-${nodeID}`}
                aria-hidden="true"
              />
            ) : null}
            {freshSplit.older.map((version) => renderTrack(version, true))}
          </>
        ) : (
          latestFirst.map((version) => renderTrack(version, false))
        )}
        {!latestFirst.length ? (
          <VersionListPlaceholder
            nodeID={nodeID}
            loadError={loadError}
            retryLoad={retryLoad}
            placement="audio"
          />
        ) : null}
      </div>
      {renderVersionLoadError(nodeID, !latestFirst.length, loadError)}
      <button
        className="audio-version-collapse nodrag nowheel relative mx-auto flex h-3.5 w-[52px] flex-none cursor-pointer items-center justify-center rounded-pill border-0 bg-panel p-0 text-ink-secondary shadow-card-sm hover:bg-well hover:text-ink-primary before:absolute before:inset-x-[-8px] before:-top-1 before:-bottom-1.5 before:content-['']"
        type="button"
        data-media-focus="outer"
        data-testid={`version-collapse-${nodeID}`}
        aria-label={messages.nodeCardCollapseVersionHistoryAriaLabel()}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          toggle();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <ChevronUp size={10} />
      </button>
    </div>
  );
}

function AudioVersionStack({
  root,
  expanded,
  prefetchVersions,
  prefetchOnFocus,
  dialog,
  menu,
  deleteDialog,
  ...drawerProps
}: RenderAudioVersionStackProps): React.JSX.Element {
  const { messages } = useLocale();
  const { drawer, nodeID, latestFirst, toggle } = drawerProps;
  const reducedMotion = usePrefersReducedMotion();
  const prevExpandedRef = useRef(expanded);
  const snapshotRef = useRef<{ rowCount: number; height: number } | null>(null);
  const [exitGhost, setExitGhost] = useState<{
    key: number;
    rowCount: number;
    height: number;
  } | null>(null);
  const exitSeqRef = useRef(0);

  useLayoutEffect(() => {
    if (expanded) {
      snapshotRef.current = {
        rowCount: Math.max(1, Math.min(latestFirst.length, 3)),
        height: drawer.current?.offsetHeight ?? 0,
      };
    }
    const wasExpanded = prevExpandedRef.current;
    prevExpandedRef.current = expanded;
    if (!wasExpanded || expanded || reducedMotion) {
      if (expanded) setExitGhost(null);
      return;
    }
    const snap = snapshotRef.current;
    if (!snap || snap.rowCount <= 0) return;
    const key = ++exitSeqRef.current;
    setExitGhost({ key, rowCount: snap.rowCount, height: snap.height });
    const timer = window.setTimeout(() => {
      setExitGhost((current) => (current?.key === key ? null : current));
    }, 170);
    return () => window.clearTimeout(timer);
  }, [drawer, expanded, latestFirst.length, reducedMotion]);

  return (
    <div
      ref={root}
      className={cn(
        "version-selector audio-version-selector nodrag nowheel pointer-events-none absolute top-[calc(100%-7px)] left-0 w-full",
        expanded ? "is-expanded z-[16]" : "z-[4]",
      )}
      data-version-selector="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expanded ? (
        <AudioVersionDrawer {...drawerProps} />
      ) : (
        <button
          className="group/lip nodrag nowheel pointer-events-auto relative mx-auto block h-3.5 w-full cursor-pointer border-0 bg-transparent p-0 before:absolute before:inset-x-0 before:top-0 before:h-6 before:content-['']"
          type="button"
          data-testid={`version-trigger-${nodeID}`}
          aria-label={messages.nodeCardVersionHistoryAriaLabel()}
          aria-expanded="false"
          onPointerEnter={prefetchVersions}
          onFocus={prefetchOnFocus}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (event.detail > 1) return;
            toggle();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <span
            className="audio-version-lip is-back absolute top-[-7px] right-[7px] left-[7px] z-[4] block h-3.5 rounded-t-none rounded-b-sm bg-elevated shadow-card-sm transition-[background-color,translate] duration-[150ms] ease-optical group-hover/lip:translate-y-0.5 group-hover/lip:bg-well"
            aria-hidden="true"
          />
          <span
            className="audio-version-lip is-front absolute top-[-1px] right-3.5 left-3.5 z-[3] flex h-3.5 items-end justify-center rounded-t-none rounded-b-sm bg-glass-popover shadow-card-sm transition-[background-color,translate] duration-[150ms] ease-optical group-hover/lip:translate-y-[5px]"
            aria-hidden="true"
          >
            <span
              className="audio-version-grip mb-[3px] h-[2.5px] w-7 rounded-pill bg-ink-on-strong/28 transition-[background-color,width] duration-[200ms] ease-optical group-hover/lip:w-[34px] group-hover/lip:bg-focus-ring"
              aria-hidden="true"
            />
          </span>
        </button>
      )}
      {exitGhost ? (
        <div
          key={exitGhost.key}
          className="audio-version-drawer-exit pointer-events-none absolute top-[10px] left-0 z-[15] flex w-full flex-col gap-1.5 overflow-hidden"
          style={exitGhost.height > 0 ? { maxHeight: `${exitGhost.height}px` } : undefined}
          aria-hidden="true"
          onAnimationEnd={() =>
            setExitGhost((current) => (current?.key === exitGhost.key ? null : current))
          }
        >
          {Array.from({ length: exitGhost.rowCount }).map((_entry, index) => (
            <span
              key={index}
              className="block h-[42px] w-full rounded-md bg-glass-menu ring-1 ring-inset ring-rim-resting"
            />
          ))}
        </div>
      ) : null}
      {dialog}
      {deleteDialog}
      {menu}
    </div>
  );
}

export function renderAudioVersionStack(props: RenderAudioVersionStackProps): React.JSX.Element {
  return <AudioVersionStack {...props} />;
}
