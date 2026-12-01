import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Nodes, type NodeVersion } from "@/mygo";
import {
  ChevronRight,
  ChevronUp,
  LoaderCircle,
  SlidersHorizontal,
  XIcon,
} from "@/components/ui/icons";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import { VersionSelectorContext } from "@/features/canvas/contexts";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import type { NodeKind } from "@/components/nodeKinds";
import { AudioVersionTrack, waveformHeights } from "./AudioVersionTrack";
import { VersionContextMenu, type VersionContextMenuState } from "./VersionContextMenu";
import { VersionSwitchDialog } from "./VersionSwitchDialog";

type VersionKind = Extract<NodeKind, "image" | "video" | "audio">;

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
  const [pendingVersion, setPendingVersion] = useState<NodeVersion | null>(null);
  const [versionMenu, setVersionMenu] = useState<VersionContextMenuState | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const shouldLoad = versionCount >= 2 && (placement === "inline" || expanded);

  useEffect(() => {
    if (versionCount < 2 && expanded) setExpandedNodeID(null);
  }, [expanded, setExpandedNodeID, versionCount]);

  useEffect(() => {
    if (!expanded || versionCount < 2) setVersionMenu(null);
  }, [expanded, versionCount]);

  useEffect(() => {
    if (!shouldLoad) return;
    let active = true;
    void Nodes.listNodeVersions(nodeID)
      .then((next) => {
        if (!active) return;
        setVersions([...next].sort((left, right) => left.version_number - right.version_number));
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
    () => [...versions].sort((left, right) => left.version_number - right.version_number),
    [versions],
  );
  const latestFirst = useMemo(() => [...orderedVersions].reverse(), [orderedVersions]);

  if (versionCount < 2) return null;

  const focusTargetFor = (item: HTMLElement) => {
    if (item.classList.contains("audio-version-track")) return item;
    return item.querySelector<HTMLElement>(".version-thumbnail-select") ?? item;
  };
  const versionFocusTarget = (versionID: string) => {
    const item = Array.from(
      root.current?.querySelectorAll<HTMLElement>("[data-version-id]") ?? [],
    ).find((element) => element.dataset.versionId === versionID);
    return item ? focusTargetFor(item) : root.current;
  };
  const restoreVersionFocus = (versionID: string) => {
    requestAnimationFrame(() => {
      const target = versionFocusTarget(versionID);
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  };
  const openVersionMenu = (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => {
    if (pendingVersion) return;
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setVersionMenu({
      version,
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: focusTargetFor(event.currentTarget),
      fallbackFocus: root.current,
    });
  };
  const openVersionMenuFromKeyboard = (
    version: NodeVersion,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => {
    if (pendingVersion) return;
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    setVersionMenu({
      version,
      anchor: menuRectAnchor(event.currentTarget.getBoundingClientRect()),
      returnFocus: focusTargetFor(event.currentTarget),
      fallbackFocus: root.current,
    });
  };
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
  const openSwitchDialog = (version: NodeVersion) => {
    setVersionMenu(null);
    setPendingVersion(version);
  };
  const closeSwitchDialog = () => {
    const version = pendingVersion;
    setPendingVersion(null);
    if (version) restoreVersionFocus(version.id);
  };

  const dialog = pendingVersion ? (
    <VersionSwitchDialog
      anchorRef={root}
      version={pendingVersion}
      onClose={closeSwitchDialog}
      onConfirm={async (applyConfig) => {
        await onRequestSwitchVersion(nodeID, pendingVersion, applyConfig);
        setPendingVersion(null);
        restoreVersionFocus(pendingVersion.id);
      }}
    />
  ) : null;
  const menu = versionMenu ? (
    <VersionContextMenu
      menu={versionMenu}
      selected={versionMenu.version.id === selectedVersionID}
      taskLocked={taskLocked}
      onClose={() => setVersionMenu(null)}
      onSwitch={openSwitchDialog}
      onApply={applyVersion}
      onDelete={deleteVersion}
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
        {menu}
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
      ) : (
        <VersionStackTrigger
          nodeID={nodeID}
          kind={kind}
          versions={orderedVersions}
          onClick={toggle}
        />
      )}
      {dialog}
      {menu}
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
          <span className="version-stack-frame is-placeholder is-back" aria-hidden="true" />
          <span className="version-stack-frame is-placeholder" aria-hidden="true" />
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
  onOpenMenu,
  onOpenMenuKeyDown,
}: {
  nodeID: string;
  kind: VersionKind;
  version: NodeVersion;
  selected: boolean;
  taskLocked: boolean;
  onSwitch: () => void;
  onApply: () => void;
  onDelete: () => void;
  onOpenMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onOpenMenuKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}) {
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

function VersionVisual({ version, kind }: { version: NodeVersion; kind: VersionKind }) {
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
