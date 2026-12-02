import type { Dispatch, RefObject, SetStateAction } from "react";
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
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import { VersionSelectorContext } from "@/features/canvas/contexts";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { VersionContextMenu, type VersionContextMenuState } from "./VersionContextMenu";
import { VersionSwitchDialog } from "./VersionSwitchDialog";
import {
  type VersionKind,
  renderAudioVersionStack,
  renderFloatingVersionStack,
} from "./versionSelectorViews";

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
}): React.JSX.Element | null {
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

  const { latestFirst, orderedVersions } = useVersionList({
    versionCount,
    expanded,
    setExpandedNodeID,
    setVersionMenu,
    shouldLoad,
    nodeID,
    setVersions,
    selectedVersionID,
    placement,
    strip,
    versions,
    drawer,
    onAudioDrawerResize,
  });

  if (versionCount < 2) return null;

  const {
    requestSwitch,
    applyVersion,
    deleteVersion,
    openVersionMenu,
    openVersionMenuFromKeyboard,
    toggle,
    dialog,
    menu,
  } = createVersionActions({
    root,
    pendingVersion,
    setVersionMenu,
    setExpandedNodeID,
    expanded,
    nodeID,
    taskLocked,
    selectedVersionID,
    setPendingVersion,
    onApplyVersionConfig,
    onDeleteVersion,
    onRequestSwitchVersion,
    versionMenu,
  });

  if (placement === "audio") {
    return renderAudioVersionStack({
      root,
      expanded,
      drawer,
      nodeID,
      latestFirst,
      selectedVersionID,
      taskLocked,
      requestSwitch,
      applyVersion,
      deleteVersion,
      openVersionMenu,
      openVersionMenuFromKeyboard,
      toggle,
      dialog,
      menu,
    });
  }

  return renderFloatingVersionStack({
    root,
    expanded,
    nodeID,
    strip,
    orderedVersions,
    kind,
    selectedVersionID,
    taskLocked,
    requestSwitch,
    applyVersion,
    deleteVersion,
    openVersionMenu,
    openVersionMenuFromKeyboard,
    toggle,
    dialog,
    menu,
  });
}

interface CreateVersionActionsOptions {
  root: RefObject<HTMLDivElement | null>;
  pendingVersion: NodeVersion | null;
  setVersionMenu: Dispatch<SetStateAction<VersionContextMenuState | null>>;
  setExpandedNodeID: (nodeID: string | null) => void;
  expanded: boolean;
  nodeID: string;
  taskLocked: boolean;
  selectedVersionID: string;
  setPendingVersion: Dispatch<SetStateAction<NodeVersion | null>>;
  onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<string>;
  onDeleteVersion: (nodeID: string, versionID: string) => Promise<void>;
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
  ) => Promise<void>;
  versionMenu: VersionContextMenuState | null;
}

function createVersionActions({
  root,
  pendingVersion,
  setVersionMenu,
  setExpandedNodeID,
  expanded,
  nodeID,
  taskLocked,
  selectedVersionID,
  setPendingVersion,
  onApplyVersionConfig,
  onDeleteVersion,
  onRequestSwitchVersion,
  versionMenu,
}: CreateVersionActionsOptions) {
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
  return {
    requestSwitch,
    applyVersion,
    deleteVersion,
    openVersionMenu,
    openVersionMenuFromKeyboard,
    toggle,
    dialog,
    menu,
  };
}

interface UseVersionListOptions {
  versionCount: number;
  expanded: boolean;
  setExpandedNodeID: (nodeID: string | null) => void;
  setVersionMenu: Dispatch<SetStateAction<VersionContextMenuState | null>>;
  shouldLoad: boolean;
  nodeID: string;
  setVersions: Dispatch<SetStateAction<NodeVersion[]>>;
  selectedVersionID: string;
  placement: "inline" | "audio";
  strip: RefObject<HTMLDivElement | null>;
  versions: NodeVersion[];
  drawer: RefObject<HTMLDivElement | null>;
  onAudioDrawerResize: (nodeID: string, bottom: number | null) => void;
}

function useVersionList({
  versionCount,
  expanded,
  setExpandedNodeID,
  setVersionMenu,
  shouldLoad,
  nodeID,
  setVersions,
  selectedVersionID,
  placement,
  strip,
  versions,
  drawer,
  onAudioDrawerResize,
}: UseVersionListOptions) {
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
  return { latestFirst, orderedVersions };
}
