import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AudioHTMLAttributes,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Nodes, type NodeVersion } from "../../mygo";
import {
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  Pause,
  Play,
  SlidersHorizontal,
  XIcon,
} from "../ui/icons";
import { VersionSelectorContext } from "./contexts";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { formatPlaybackTime } from "./MediaScrubber";
import { translateLibraryError } from "../../errorMessages";
import type { NodeKind } from "./nodeKinds";
import { usePlaybackLifecycle } from "./usePlaybackLifecycle";

type VersionKind = Extract<NodeKind, "image" | "video" | "audio">;

const waveformHeights = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

type AudioElementProps = AudioHTMLAttributes<HTMLAudioElement> & {
  ref?: Ref<HTMLAudioElement>;
};

export function VersionSelector({
  nodeID,
  kind,
  versionCount,
  selectedVersionID,
  taskLocked,
  placement = "inline",
}: {
  nodeID: string;
  kind: VersionKind;
  versionCount: number;
  selectedVersionID: string;
  taskLocked: boolean;
  placement?: "inline" | "audio";
}) {
  const {
    expandedNodeID,
    setExpandedNodeID,
    onRequestSwitchVersion,
    onApplyVersionConfig,
    onDeleteVersion,
    onAudioDrawerResize,
  } = useContext(VersionSelectorContext);
  const expanded = expandedNodeID === nodeID;
  const [versions, setVersions] = useState<NodeVersion[]>([]);
  const [pendingVersion, setPendingVersion] = useState<NodeVersion | null>(
    null,
  );
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const shouldLoad =
    versionCount >= 2 && (placement === "inline" || expanded);

  useEffect(() => {
    if (versionCount < 2 && expanded) setExpandedNodeID(null);
  }, [expanded, setExpandedNodeID, versionCount]);

  useEffect(() => {
    if (!shouldLoad) return;
    let active = true;
    void Nodes.listNodeVersions(nodeID)
      .then((next) => {
        if (!active) return;
        setVersions(
          [...next].sort(
            (left, right) => left.version_number - right.version_number,
          ),
        );
      })
      .catch(() => {
        if (active) setVersions([]);
      });
    return () => {
      active = false;
    };
  }, [nodeID, selectedVersionID, shouldLoad, versionCount]);

  useEffect(() => {
    if (!expanded || placement !== "inline") return;
    const element = strip.current;
    if (!element) return;
    const frame = requestAnimationFrame(() => {
      element.scrollLeft = element.scrollWidth;
    });
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (versions.length < 4) return;
      event.preventDefault();
      element.scrollLeft += event.deltaY || event.deltaX;
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("wheel", onWheel);
    };
  }, [expanded, placement, versions.length]);

  useEffect(() => {
    if (!expanded || placement !== "audio") return;
    const element = drawer.current;
    if (!element) return;
    const report = () => {
      onAudioDrawerResize(nodeID, element.getBoundingClientRect().bottom);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element);
    const settle = window.setTimeout(report, 320);
    return () => {
      window.clearTimeout(settle);
      observer.disconnect();
      onAudioDrawerResize(nodeID, null);
    };
  }, [expanded, nodeID, onAudioDrawerResize, placement]);

  const orderedVersions = useMemo(
    () =>
      [...versions].sort(
        (left, right) => left.version_number - right.version_number,
      ),
    [versions],
  );
  const latestFirst = useMemo(
    () => [...orderedVersions].reverse(),
    [orderedVersions],
  );

  if (versionCount < 2) return null;

  const toggle = () => {
    setExpandedNodeID(expanded ? null : nodeID);
  };
  const requestSwitch = (version: NodeVersion) => {
    if (taskLocked || version.id === selectedVersionID) return;
    setPendingVersion(version);
  };
  const applyVersion = (version: NodeVersion) => {
    if (taskLocked) return;
    void onApplyVersionConfig(nodeID, version.id).catch(() => {});
  };
  const deleteVersion = (version: NodeVersion) => {
    if (taskLocked || version.id === selectedVersionID) return;
    void onDeleteVersion(nodeID, version.id);
  };

  const dialog = pendingVersion ? (
    <VersionSwitchDialog
      anchorRef={root}
      version={pendingVersion}
      onClose={() => setPendingVersion(null)}
      onConfirm={async (applyConfig) => {
        await onRequestSwitchVersion(nodeID, pendingVersion, applyConfig);
        setPendingVersion(null);
      }}
    />
  ) : null;

  if (placement === "audio") {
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
                  onSwitch={() => requestSwitch(version)}
                  onApply={() => applyVersion(version)}
                  onDelete={() => deleteVersion(version)}
                />
              ))}
              {!latestFirst.length ? (
                <span className="version-loading" aria-hidden="true">
                  <LoaderCircle className="spin" size={13} />
                </span>
              ) : null}
            </div>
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
      </div>
    );
  }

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
                onSwitch={() => requestSwitch(version)}
                onApply={() => applyVersion(version)}
                onDelete={() => deleteVersion(version)}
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
      ) : (
        <VersionStackTrigger
          nodeID={nodeID}
          kind={kind}
          versions={orderedVersions}
          onClick={toggle}
        />
      )}
      {dialog}
    </div>
  );
}

function VersionStackTrigger({
  nodeID,
  kind,
  versions,
  onClick,
}: {
  nodeID: string;
  kind: VersionKind;
  versions: NodeVersion[];
  onClick: () => void;
}) {
  const stack = versions.slice(-3);
  return (
    <button
      className="version-stack-trigger nodrag nowheel"
      type="button"
      data-testid={`version-trigger-${nodeID}`}
      aria-label="版本历史"
      aria-expanded="false"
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
          <span
            className="version-stack-frame is-placeholder is-back"
            aria-hidden="true"
          />
          <span
            className="version-stack-frame is-placeholder"
            aria-hidden="true"
          />
        </>
      )}
    </button>
  );
}

function VersionThumbnail({
  nodeID,
  kind,
  version,
  selected,
  taskLocked,
  onSwitch,
  onApply,
  onDelete,
}: {
  nodeID: string;
  kind: VersionKind;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      className={`version-thumbnail${selected ? " is-selected" : ""}`}
      data-version-id={version.id}
    >
      <button
        className="version-thumbnail-select nodrag nowheel"
        type="button"
        aria-label={`切换到版本 V${version.version_number}`}
        aria-current={selected ? "true" : undefined}
        disabled={taskLocked}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onSwitch();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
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
        disabled={taskLocked}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onApply();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <SlidersHorizontal size={9} />
      </button>
      <span className="sr-only">{nodeID}</span>
    </div>
  );
}

function AudioVersionTrack(props: {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
}) {
  if (!props.version.media) {
    return (
      <AudioVersionTrackFrame
        {...props}
        playing={false}
        paused
        mediaDuration={0}
      />
    );
  }
  return <AudioVersionTrackLive {...props} />;
}

function AudioVersionTrackLive({
  nodeID,
  version,
  selected,
  taskLocked,
  onSwitch,
  onApply,
  onDelete,
}: {
  nodeID: string;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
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
      onSwitch={onSwitch}
      onApply={onApply}
      onDelete={onDelete}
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
  onSwitch,
  onApply,
  onDelete,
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
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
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
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={
        interactive ? `切换到版本 V${version.version_number}` : undefined
      }
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (interactive) onSwitch();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (!interactive) return;
        if (event.target !== event.currentTarget) return;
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
        {paused ? (
          <Play size={11} fill="currentColor" />
        ) : (
          <Pause size={11} fill="currentColor" />
        )}
      </button>
      <span className="audio-version-wave" aria-hidden="true">
        {waveformHeights.map((height, index) => (
          <span
            key={`${height}-${index}`}
            style={{ height: `${height}px` }}
          />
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
          disabled={taskLocked}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onApply();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <SlidersHorizontal size={10} />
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

function VersionSwitchDialog({
  anchorRef,
  version,
  onClose,
  onConfirm,
}: {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onConfirm: (applyConfig: boolean) => Promise<void>;
}) {
  const [applyConfig, setApplyConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [placed, setPlaced] = useState(false);

  useLayoutEffect(() => {
    const place = () => {
      const dialog = dialogRef.current;
      const anchor = anchorRef.current;
      const width = dialog?.offsetWidth || 320;
      const height = dialog?.offsetHeight || 180;
      const margin = 10;
      const anchorRect = anchor?.getBoundingClientRect();
      const anchorLeft = anchorRect?.left ?? window.innerWidth / 2;
      const anchorWidth = anchorRect?.width ?? 0;
      const anchorTop = anchorRect?.top ?? window.innerHeight / 2;
      const anchorBottom = anchorRect?.bottom ?? anchorTop;
      let left = anchorLeft + anchorWidth / 2 - width / 2;
      let top = anchorBottom + 8;
      if (top + height > window.innerHeight - margin) {
        top = anchorTop - height - 8;
      }
      left = Math.min(
        Math.max(margin, left),
        Math.max(margin, window.innerWidth - width - margin),
      );
      top = Math.min(
        Math.max(margin, top),
        Math.max(margin, window.innerHeight - height - margin),
      );
      setPosition({ left, top });
      setPlaced(true);
    };
    place();
    const frame = requestAnimationFrame(place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  return createPortal(
    <div
      className="version-switch-layer"
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target !== event.currentTarget || busy) return;
        onClose();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div
        ref={dialogRef}
        className="version-switch-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`切换至版本 V${version.version_number}`}
        tabIndex={-1}
        style={{
          left: position.left,
          top: position.top,
          visibility: placed ? "visible" : "hidden",
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onClose();
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <h2 className="version-switch-title">
          切换至版本 V{version.version_number}
        </h2>
        <label className="version-switch-check">
          <input
            type="checkbox"
            data-testid="version-switch-apply-checkbox"
            checked={applyConfig}
            disabled={busy}
            onChange={(event) => setApplyConfig(event.target.checked)}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          />
          <span>同时应用此版本配置到草稿</span>
        </label>
        {error ? (
          <p className="version-switch-error" role="alert">
            {error}
          </p>
        ) : null}
        <footer className="version-switch-actions">
          <button
            className="version-switch-secondary nodrag nowheel"
            type="button"
            data-testid="version-switch-cancel"
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            取消
          </button>
          <button
            className="version-switch-primary nodrag nowheel"
            type="button"
            data-testid="version-switch-confirm"
            disabled={busy}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (busy) return;
              setBusy(true);
              setError("");
              void onConfirm(applyConfig)
                .catch((cause) => {
                  setError(translateLibraryError(cause, "切换版本失败"));
                })
                .finally(() => setBusy(false));
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {busy ? (
              <LoaderCircle className="spin" size={12} />
            ) : null}
            <span>确认切换</span>
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function VersionVisual({
  version,
  kind,
}: {
  version: NodeVersion;
  kind: VersionKind;
}) {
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

