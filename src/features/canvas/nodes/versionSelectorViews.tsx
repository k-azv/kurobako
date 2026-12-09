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
      className="version-stack-trigger nodrag nowheel"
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
              className="version-stack-frame"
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
          <span className="version-stack-frame is-placeholder is-back" aria-hidden="true" />
          <span className="version-stack-frame is-placeholder" aria-hidden="true" />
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
      className={`version-thumbnail${selected ? " is-selected" : ""}`}
      data-version-id={version.id}
      onContextMenu={onOpenMenu}
      onKeyDown={onOpenMenuKeyDown}
    >
      <button
        className="version-thumbnail-select nodrag nowheel"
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
        <span className="version-number">V{version.version_number}</span>
      </button>
      {selected ? (
        <span className="version-selected-mark" aria-hidden="true" />
      ) : (
        <button
          className="version-delete nodrag nowheel"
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
      <button
        className="version-apply nodrag nowheel"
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
        className="version-collapse nodrag nowheel"
        type="button"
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
    <span className="version-loading" aria-hidden="true">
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
      className="version-apply-feedback is-write-failed"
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
      className="version-selector inline-version-selector nodrag nowheel"
      data-version-selector="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expanded ? (
        <>
          <div
            className="version-strip nodrag nowheel"
            data-testid={`version-strip-${nodeID}`}
            aria-label="版本历史"
          >
            <div ref={strip} className="version-strip-scroll">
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
              className="version-collapse nodrag nowheel"
              type="button"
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
      className={`version-selector audio-version-selector nodrag nowheel${
        expanded ? " is-expanded" : ""
      }`}
      data-version-selector="true"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expanded ? (
        <div
          ref={drawer}
          className="audio-version-drawer nowheel"
          data-testid={`audio-version-drawer-${nodeID}`}
          data-node-id={nodeID}
          aria-label="版本历史"
        >
          <div className="audio-version-list">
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
            className="audio-version-collapse nodrag nowheel"
            type="button"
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
          className="audio-version-trigger nodrag nowheel"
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
          <span className="audio-version-lip is-back" aria-hidden="true" />
          <span className="audio-version-lip is-front" aria-hidden="true">
            <span className="audio-version-grip" aria-hidden="true" />
          </span>
        </button>
      )}
      {dialog}
      {deleteDialog}
      {menu}
    </div>
  );
}
