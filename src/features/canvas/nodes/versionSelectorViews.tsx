import type { RefObject } from "react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { type NodeVersion } from "@/mygo";
import {
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  SlidersHorizontal,
  XIcon,
} from "@/components/ui/icons";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import type { NodeKind } from "@/components/nodeKinds";
import { AudioVersionTrack, waveformHeights } from "./AudioVersionTrack";

export type VersionKind = Extract<NodeKind, "image" | "video" | "audio">;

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
}: VersionStackTriggerProps) {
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
}: VersionThumbnailProps) {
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

export function VersionVisual({
  version,
  kind,
}: {
  version: NodeVersion;
  kind: VersionKind;
}): React.JSX.Element {
  const media = version.media;
  if (!media?.media_url) {
    return (
      <span className="version-visual-placeholder">
        <MediaAssetVisual kind={kind} mode="icon" />
      </span>
    );
  }
  if (kind === "audio") {
    return (
      <span className="version-audio-preview">
        <span aria-hidden="true">
          {waveformHeights.map((height, index) => (
            <i key={`${height}-${index}`} style={{ height: `${height}px` }} />
          ))}
        </span>
        <b>V{version.version_number}</b>
      </span>
    );
  }
  if (kind === "video") {
    return (
      <video
        src={media.media_url}
        aria-label={media.name || `版本 V${version.version_number}`}
        muted
        playsInline
        preload="metadata"
      />
    );
  }
  return (
    <img
      src={media.media_url}
      alt={media.name || `版本 V${version.version_number}`}
      draggable={false}
    />
  );
}

interface RenderFloatingVersionStackProps {
  root: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  nodeID: string;
  strip: RefObject<HTMLDivElement | null>;
  orderedVersions: NodeVersion[];
  kind: VersionKind;
  selectedVersionID: string;
  taskLocked: boolean;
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
  dialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
  feedback: React.JSX.Element | null;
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
              {!orderedVersions.length ? (
                <span className="version-loading" aria-hidden="true">
                  <LoaderCircle className="spin" size={12} />
                </span>
              ) : null}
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

interface RenderAudioVersionStackProps {
  root: RefObject<HTMLDivElement | null>;
  expanded: boolean;
  drawer: RefObject<HTMLDivElement | null>;
  nodeID: string;
  latestFirst: NodeVersion[];
  selectedVersionID: string;
  taskLocked: boolean;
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
  dialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
  feedback: React.JSX.Element | null;
}

export function renderAudioVersionStack({
  root,
  expanded,
  drawer,
  nodeID,
  latestFirst,
  selectedVersionID,
  taskLocked,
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
            {!latestFirst.length ? (
              <span className="version-loading" aria-hidden="true">
                <LoaderCircle className="spin" size={13} />
              </span>
            ) : null}
          </div>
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
