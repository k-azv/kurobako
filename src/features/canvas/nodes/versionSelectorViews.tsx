import type {
  AudioHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  Ref,
  RefObject,
} from "react";
import type { NodeVersion } from "@/api/client";
import {
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  XIcon,
} from "@/components/ui/icons";
import { VersionVisual } from "@/components/shared/MediaAssetVisual";
import { formatPlaybackTime } from "@/components/shared/MediaScrubber";
import type { VersionKind } from "@/components/shared/workspaceContracts";
import { usePlaybackLifecycle } from "@/features/canvas/usePlaybackLifecycle";
import { cn } from "@/lib/utils";

const waveformHeights = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

type AudioElementProps = AudioHTMLAttributes<HTMLAudioElement> & {
  ref?: Ref<HTMLAudioElement>;
};

interface AudioVersionTrackProps {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onSwitch: () => void;
  onPointerSwitch: () => void;
  onPreview: (trigger: HTMLElement) => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

function AudioVersionTrack(props: AudioVersionTrackProps): ReactElement {
  if (!props.version.media) {
    return <AudioVersionTrackFrame {...props} playing={false} paused mediaDuration={0} />;
  }
  return <AudioVersionTrackLive {...props} />;
}

function AudioVersionTrackLive(props: AudioVersionTrackProps): ReactElement {
  const media = props.version.media!;
  const playback = usePlaybackLifecycle<HTMLAudioElement>({
    nodeID: `${props.nodeID}:version:${props.version.id}`,
    media,
    failureMessage: "音频播放失败",
  });
  return (
    <AudioVersionTrackFrame
      {...props}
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

interface AudioVersionTrackFrameProps extends AudioVersionTrackProps {
  playing: boolean;
  paused: boolean;
  onToggle?: () => void;
  mediaDuration: number;
  surfaceRef?: RefObject<HTMLDivElement | null>;
  audioProps?: AudioElementProps;
}

function AudioVersionTrackFrame({
  nodeID,
  version,
  selected,
  taskLocked,
  applying,
  applyDisabled,
  onSwitch,
  onPointerSwitch,
  onPreview,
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
}: AudioVersionTrackFrameProps): ReactElement {
  const interactive = !selected && !taskLocked;
  return (
    <div
      ref={surfaceRef}
      className={cn(
        "audio-version-track nodrag nowheel flex flex-none items-center gap-[5px] rounded-md px-2.5 py-[7px] shadow-card-sm outline-none transition-[background,box-shadow,transform] duration-[160ms] ease-optical",
        selected
          ? "is-selected bg-well shadow-aperture-resting ring-1 ring-inset ring-border-emphasis"
          : "bg-glass-menu",
        interactive
          ? "cursor-pointer hover:-translate-y-px hover:bg-well [:root[data-focus-modality='keyboard']_&]:focus:-translate-y-px [:root[data-focus-modality='keyboard']_&]:focus:bg-well"
          : "cursor-default",
        playing && "is-playing",
      )}
      data-version-id={version.id}
      data-media-focus="outer"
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
      {audioProps ? (
        <audio className="hidden" aria-hidden="true" preload="metadata" {...audioProps} />
      ) : null}
      <button
        className="audio-version-play nodrag nowheel grid size-[22px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-interactive-active p-0 text-ink-primary hover:not-disabled:bg-interactive-strong disabled:cursor-not-allowed disabled:text-ink-muted"
        type="button"
        data-media-focus="outer"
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
      <span
        className="audio-version-wave flex h-[18px] min-w-0 flex-1 items-center gap-[1.5px] overflow-hidden"
        aria-hidden="true"
      >
        {waveformHeights.map((height, index) => (
          <span
            key={`${height}-${index}`}
            className={cn(
              "w-0.5 flex-none origin-center rounded-micro",
              selected ? "bg-wave-played" : "bg-ink-on-strong/34",
            )}
            style={{ height: `${height}px` }}
          />
        ))}
      </span>
      <span className="grid min-w-8 flex-none justify-items-end gap-px">
        <b className="font-mono text-[11px] font-semibold leading-[1.3] tabular-nums whitespace-nowrap text-ink-primary">
          V{version.version_number}
        </b>
        <small className="font-mono text-[11px] font-normal leading-[1.3] tabular-nums whitespace-nowrap text-ink-muted">
          {formatPlaybackTime(mediaDuration)}
        </small>
      </span>
      <span className="flex flex-none items-center gap-px">
        <button
          className="audio-version-action nodrag nowheel grid h-5 w-4 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-secondary opacity-[0.72] hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary hover:not-disabled:opacity-100 disabled:cursor-not-allowed disabled:text-ink-muted"
          type="button"
          data-media-focus="outer"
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
            className="audio-version-action is-delete nodrag nowheel grid h-5 w-4 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-secondary opacity-[0.72] hover:not-disabled:bg-interactive-active hover:not-disabled:text-status-failed hover:not-disabled:opacity-100 disabled:cursor-not-allowed disabled:text-ink-muted"
            type="button"
            data-media-focus="outer"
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
      <span className="sr-only">{nodeID}</span>
    </div>
  );
}

interface VersionStackTriggerProps {
  nodeID: string;
  kind: VersionKind;
  versions: NodeVersion[];
  onClick: () => void;
  onPrefetch: () => void;
}

function VersionStackTrigger({
  nodeID,
  kind,
  versions,
  onClick,
  onPrefetch,
}: VersionStackTriggerProps): ReactElement {
  const stack = versions.slice(-3);
  return (
    <button
      className="group/stack nodrag nowheel relative block h-[31px] w-14 cursor-pointer border-0 bg-transparent p-0"
      type="button"
      data-testid={`version-trigger-${nodeID}`}
      aria-label="版本历史"
      aria-expanded="false"
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (event.detail > 1) return;
        onClick();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {stack.length ? (
        stack.map((version, index) => {
          const depth = stack.length - 1 - index;
          return (
            <span
              key={version.id}
              className="absolute right-0 bottom-0 block h-[31px] w-[50px] overflow-hidden rounded-xs bg-sunken shadow-card-sm transition-transform duration-[180ms] ease-optical group-hover/stack:!translate-x-0 group-hover/stack:!translate-y-0 [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
              style={{
                zIndex: index + 1,
                transform: `translate(${-depth * 4}px, ${-depth * 3}px)`,
              }}
            >
              <VersionVisual version={version} kind={kind} />
            </span>
          );
        })
      ) : (
        <>
          <span
            className="absolute right-0 bottom-0 block h-[31px] w-[50px] overflow-hidden rounded-xs bg-panel shadow-card-sm transition-transform duration-[180ms] ease-optical group-hover/stack:!translate-x-0 group-hover/stack:!translate-y-0"
            aria-hidden="true"
          />
          <span
            className="absolute right-0 bottom-0 block h-[31px] w-[50px] overflow-hidden rounded-xs bg-elevated shadow-card-sm transition-transform duration-[180ms] ease-optical group-hover/stack:!translate-x-0 group-hover/stack:!translate-y-0"
            aria-hidden="true"
          />
        </>
      )}
    </button>
  );
}

interface VersionThumbnailProps {
  nodeID: string;
  kind: VersionKind;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  applying: boolean;
  applyDisabled: boolean;
  onSwitch: () => void;
  onPointerSwitch: () => void;
  onPreview: (trigger: HTMLElement) => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

function VersionThumbnail({
  nodeID,
  kind,
  version,
  selected,
  taskLocked,
  applying,
  applyDisabled,
  onSwitch,
  onPointerSwitch,
  onPreview,
  onApply,
  onDelete,
  onOpenMenu,
  onOpenMenuKeyDown,
}: VersionThumbnailProps): ReactElement {
  return (
    <div
      className={cn(
        "version-thumbnail group/thumb relative isolate block h-[31px] w-[50px] flex-none overflow-hidden rounded-xs bg-sunken",
        selected ? "is-selected ring-[1.5px] ring-inset ring-ink-primary" : "shadow-rim-subtle",
      )}
      data-version-id={version.id}
      onContextMenu={onOpenMenu}
      onKeyDown={onOpenMenuKeyDown}
    >
      <button
        className="version-thumbnail-select nodrag nowheel block size-full cursor-pointer overflow-hidden border-0 bg-transparent p-0 text-ink-primary disabled:cursor-default aria-disabled:cursor-default [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
        type="button"
        aria-label={`切换到版本 V${version.version_number}`}
        aria-current={selected ? "true" : undefined}
        aria-disabled={taskLocked || selected}
        onPointerDown={(event) => event.stopPropagation()}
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
        <span className="pointer-events-none absolute top-0.5 left-0.5 rounded-xs bg-media-overlay px-0.5 font-mono text-[11px] font-semibold leading-[1.35] tabular-nums text-ink-primary">
          V{version.version_number}
        </span>
      </button>
      {selected ? (
        <span
          className="pointer-events-none absolute bottom-0 left-0 z-[4] size-0 border-t-8 border-t-transparent border-l-8 border-l-ink-primary"
          aria-hidden="true"
        />
      ) : (
        <button
          className="version-delete nodrag nowheel pointer-events-none absolute top-0.5 right-0.5 z-[4] grid size-3 cursor-pointer place-items-center rounded-xs border-0 bg-media-overlay p-0 text-ink-primary opacity-0 transition-opacity duration-[160ms] ease-optical group-focus-within/thumb:pointer-events-auto group-focus-within/thumb:opacity-100 group-hover/thumb:pointer-events-auto group-hover/thumb:opacity-100 hover:not-disabled:bg-well disabled:cursor-not-allowed disabled:text-ink-muted [:root[data-focus-modality='keyboard']_&]:focus:pointer-events-auto [:root[data-focus-modality='keyboard']_&]:focus:opacity-100"
          type="button"
          data-media-focus="inset"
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
      <button
        className="version-apply nodrag nowheel pointer-events-none absolute right-0.5 bottom-0.5 z-[4] grid size-3.5 cursor-pointer place-items-center rounded-xs border-0 bg-media-overlay p-0 text-ink-primary opacity-0 transition-opacity duration-[160ms] ease-optical group-focus-within/thumb:pointer-events-auto group-focus-within/thumb:opacity-100 group-hover/thumb:pointer-events-auto group-hover/thumb:opacity-100 hover:not-disabled:bg-well disabled:cursor-not-allowed disabled:text-ink-muted [:root[data-focus-modality='keyboard']_&]:focus:pointer-events-auto [:root[data-focus-modality='keyboard']_&]:focus:opacity-100"
        type="button"
        data-media-focus="inset"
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
        {applying ? <LoaderCircle className="spin" size={9} /> : <SlidersHorizontal size={9} />}
      </button>
      <span className="sr-only">{nodeID}</span>
    </div>
  );
}

interface VersionStackSharedProps {
  root: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  nodeID: string;
  selectedVersionID: string;
  taskLocked: boolean;
  loadError: string;
  applyingVersionID: string | null;
  requestSwitch: (version: NodeVersion) => void;
  requestPointerSwitch: (version: NodeVersion) => void;
  previewVersion: (version: NodeVersion, trigger: HTMLElement) => void;
  applyVersion: (version: NodeVersion) => void;
  deleteVersion: (version: NodeVersion) => void;
  openVersionMenu: (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => void;
  openVersionMenuFromKeyboard: (
    version: NodeVersion,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => void;
  toggle: () => void;
  prefetchVersions: () => void;
  retryLoad: () => void;
  dialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
  feedback: React.JSX.Element | null;
}

interface RenderFloatingVersionStackProps extends VersionStackSharedProps {
  strip: RefObject<HTMLDivElement | null>;
  orderedVersions: NodeVersion[];
  kind: VersionKind;
}

function renderVersionListPlaceholder(
  nodeID: string,
  empty: boolean,
  loadError: string,
  retryLoad: () => void,
  spinnerSize: number,
): ReactElement | null {
  if (!empty) return null;
  if (loadError) {
    return (
      <button
        className="version-collapse nodrag nowheel grid h-[25px] w-4 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-interactive-hover p-0 text-ink-secondary hover:bg-interactive-strong hover:text-ink-primary"
        type="button"
        data-media-focus="outer"
        data-testid={`version-load-retry-${nodeID}`}
        aria-label="重试加载版本列表"
        title={`${loadError}，点击重试`}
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
      className="grid h-[31px] w-6 flex-none place-items-center text-ink-muted"
      data-testid={`version-loading-${nodeID}`}
      aria-hidden="true"
    >
      <LoaderCircle className="spin" size={spinnerSize} />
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
      className="version-apply-feedback mt-1 max-w-full rounded-xs bg-glass-popover px-[7px] py-1 text-[11px] leading-[1.4] tabular-nums text-status-failed shadow-card-sm [overflow-wrap:anywhere]"
      data-testid={`version-load-error-${nodeID}`}
      role="alert"
    >
      <span>{loadError}</span>
    </div>
  );
}

export function renderFloatingVersionStack({
  root,
  expanded,
  nodeID,
  strip,
  orderedVersions,
  kind,
  selectedVersionID,
  taskLocked,
  loadError,
  applyingVersionID,
  requestSwitch,
  requestPointerSwitch,
  previewVersion,
  applyVersion,
  deleteVersion,
  openVersionMenu,
  openVersionMenuFromKeyboard,
  toggle,
  prefetchVersions,
  retryLoad,
  dialog,
  menu,
  deleteDialog,
  feedback,
}: RenderFloatingVersionStackProps): React.JSX.Element {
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
            className="version-strip nodrag nowheel flex max-w-full items-center gap-1 rounded-sm bg-glass-popover p-0.5 shadow-card-sm"
            data-testid={`version-strip-${nodeID}`}
            aria-label="版本历史"
          >
            <div
              ref={strip}
              className="version-strip-scroll flex min-w-0 flex-1 items-center gap-[5px] overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]"
            >
              {orderedVersions.map((version) => (
                <VersionThumbnail
                  key={version.id}
                  nodeID={nodeID}
                  kind={kind}
                  version={version}
                  selected={version.id === selectedVersionID}
                  taskLocked={taskLocked}
                  applying={applyingVersionID === version.id}
                  applyDisabled={Boolean(applyingVersionID)}
                  onSwitch={() => requestSwitch(version)}
                  onPointerSwitch={() => requestPointerSwitch(version)}
                  onPreview={(trigger) => previewVersion(version, trigger)}
                  onApply={() => applyVersion(version)}
                  onDelete={() => deleteVersion(version)}
                  onOpenMenu={(event) => openVersionMenu(version, event)}
                  onOpenMenuKeyDown={(event) => openVersionMenuFromKeyboard(version, event)}
                />
              ))}
              {renderVersionListPlaceholder(
                nodeID,
                !orderedVersions.length,
                loadError,
                retryLoad,
                12,
              )}
            </div>
            <button
              className="version-collapse nodrag nowheel grid h-[25px] w-4 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-interactive-hover p-0 text-ink-secondary hover:bg-interactive-strong hover:text-ink-primary"
              type="button"
              data-media-focus="outer"
              data-testid={`version-collapse-${nodeID}`}
              aria-label="收起版本历史"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                toggle();
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <ChevronRight size={11} />
            </button>
          </div>
          {renderVersionLoadError(nodeID, !orderedVersions.length, loadError)}
          {feedback}
        </>
      ) : (
        <VersionStackTrigger
          nodeID={nodeID}
          kind={kind}
          versions={orderedVersions}
          onClick={toggle}
          onPrefetch={prefetchVersions}
        />
      )}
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

export function renderAudioVersionStack({
  root,
  expanded,
  drawer,
  nodeID,
  latestFirst,
  selectedVersionID,
  taskLocked,
  loadError,
  applyingVersionID,
  requestSwitch,
  requestPointerSwitch,
  previewVersion,
  applyVersion,
  deleteVersion,
  openVersionMenu,
  openVersionMenuFromKeyboard,
  toggle,
  prefetchVersions,
  retryLoad,
  dialog,
  menu,
  deleteDialog,
  feedback,
}: RenderAudioVersionStackProps): React.JSX.Element {
  return (
    <div
      ref={root}
      className={cn(
        "version-selector audio-version-selector nodrag nowheel pointer-events-none absolute top-[calc(100%-7px)] left-0 w-[224px]",
        expanded ? "is-expanded z-[16]" : "z-[4]",
      )}
      data-version-selector="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expanded ? (
        <div
          ref={drawer}
          className="audio-version-drawer nowheel pointer-events-auto absolute top-[7px] left-0 flex w-[224px] flex-col gap-1.5 border-0 bg-transparent p-0 shadow-none"
          data-testid={`audio-version-drawer-${nodeID}`}
          data-node-id={nodeID}
          aria-label="版本历史"
        >
          <div className="audio-version-list flex max-h-[180px] flex-col gap-1.5 overflow-y-auto overscroll-contain [scrollbar-width:thin]">
            {latestFirst.map((version) => (
              <AudioVersionTrack
                key={version.id}
                nodeID={nodeID}
                version={version}
                selected={version.id === selectedVersionID}
                taskLocked={taskLocked}
                applying={applyingVersionID === version.id}
                applyDisabled={Boolean(applyingVersionID)}
                onSwitch={() => requestSwitch(version)}
                onPointerSwitch={() => requestPointerSwitch(version)}
                onPreview={(trigger) => previewVersion(version, trigger)}
                onApply={() => applyVersion(version)}
                onDelete={() => deleteVersion(version)}
                onOpenMenu={(event) => openVersionMenu(version, event)}
                onOpenMenuKeyDown={(event) => openVersionMenuFromKeyboard(version, event)}
              />
            ))}
            {renderVersionListPlaceholder(nodeID, !latestFirst.length, loadError, retryLoad, 13)}
          </div>
          {renderVersionLoadError(nodeID, !latestFirst.length, loadError)}
          {feedback}
          <button
            className="audio-version-collapse nodrag nowheel mx-auto flex h-3.5 w-[52px] flex-none cursor-pointer items-center justify-center rounded-pill border-0 bg-panel p-0 text-ink-secondary shadow-card-sm hover:bg-well hover:text-ink-primary"
            type="button"
            data-media-focus="outer"
            data-testid={`version-collapse-${nodeID}`}
            aria-label="收起版本历史"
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
      ) : (
        <button
          className="group/lip nodrag nowheel pointer-events-auto relative mx-auto block h-3.5 w-[224px] cursor-pointer border-0 bg-transparent p-0"
          type="button"
          data-testid={`version-trigger-${nodeID}`}
          aria-label="版本历史"
          aria-expanded="false"
          onPointerEnter={prefetchVersions}
          onFocus={prefetchVersions}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (event.detail > 1) return;
            toggle();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <span
            className="audio-version-lip is-back absolute top-[-7px] right-[7px] left-[7px] z-[4] block h-3.5 rounded-t-none rounded-b-sm bg-elevated shadow-card-sm transition-[background,transform] duration-[180ms,280ms] ease-optical group-hover/lip:translate-y-0.5 group-hover/lip:bg-well"
            aria-hidden="true"
          />
          <span
            className="audio-version-lip is-front absolute top-[-1px] right-3.5 left-3.5 z-[3] flex h-3.5 items-end justify-center rounded-t-none rounded-b-sm bg-glass-popover shadow-card-sm transition-[background,transform] duration-[180ms,280ms] ease-optical group-hover/lip:translate-y-[5px]"
            aria-hidden="true"
          >
            <span
              className="audio-version-grip mb-[3px] h-[2.5px] w-7 rounded-pill bg-ink-on-strong/28 transition-[background,width] duration-[200ms] ease-optical group-hover/lip:w-[34px] group-hover/lip:bg-focus-ring"
              aria-hidden="true"
            />
          </span>
        </button>
      )}
      {dialog}
      {deleteDialog}
      {menu}
    </div>
  );
}
