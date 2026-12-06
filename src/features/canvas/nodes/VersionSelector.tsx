import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Nodes, type NodeVersion } from "@/mygo";
import { VersionSelectorContext } from "@/features/canvas/contexts";
import type { VersionContextMenuState } from "./VersionContextMenu";
import {
  clearVersionSwitchTimer,
  createVersionActions,
  type VersionApplyFeedback,
} from "./versionSelectorActions";
import {
  type VersionKind,
  renderAudioVersionStack,
  renderFloatingVersionStack,
} from "./versionSelectorViews";

interface VersionSelectorProps {
  nodeID: string;
  kind: VersionKind;
  versionCount: number;
  selectedVersionID: string;
  taskLocked: boolean;
  placement?: "inline" | "audio";
}

function useVersionSelectorModel({
  nodeID,
  kind,
  versionCount,
  selectedVersionID,
  taskLocked,
  placement = "inline",
}: VersionSelectorProps) {
  const {
    subscribeExpanded,
    getExpandedNodeID,
    setExpandedNodeID,
    onRequestSwitchVersion,
    onPreviewVersionConfig,
    onApplyVersionConfig,
    onDeleteVersion,
    onRetryVersionConfig,
    onRetryVersionCanvasReload,
    onOpenVersionViewer,
    onVersionListChange,
    onAudioDrawerResize,
  } = useContext(VersionSelectorContext);
  const expanded = useSyncExternalStore(subscribeExpanded, () => getExpandedNodeID() === nodeID);
  const [prefetched, setPrefetched] = useState(false);
  const [versions, setVersions] = useState<NodeVersion[]>([]);
  const [pendingVersion, setPendingVersion] = useState<NodeVersion | null>(null);
  const [pendingDelete, setPendingDelete] = useState<NodeVersion | null>(null);
  const [applyFeedback, setApplyFeedback] = useState<VersionApplyFeedback | null>(null);
  const [applyingVersionID, setApplyingVersionID] = useState<string | null>(null);
  const [versionMenu, setVersionMenu] = useState<VersionContextMenuState | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const switchTimer = useRef<number | null>(null);
  // 延迟到悬停/聚焦预取或实际展开后再请求版本列表，避免画布挂载时并发拉取全部多版本节点
  const shouldLoad = versionCount >= 2 && (expanded || prefetched);
  const prefetchVersions = useCallback(() => {
    setPrefetched(true);
  }, []);

  useEffect(
    () => () => {
      clearVersionSwitchTimer(switchTimer);
    },
    [],
  );
  useEffect(() => {
    if (!expanded || taskLocked) clearVersionSwitchTimer(switchTimer);
  }, [expanded, taskLocked]);
  useEffect(() => {
    clearVersionSwitchTimer(switchTimer);
  }, [selectedVersionID, versionCount]);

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
    onVersionListChange,
    onAudioDrawerResize,
  });

  if (versionCount < 2) return null;

  const actions = createVersionActions({
    root,
    pendingVersion,
    setVersionMenu,
    setExpandedNodeID,
    expanded,
    nodeID,
    kind,
    taskLocked,
    selectedVersionID,
    setPendingVersion,
    pendingDelete,
    setPendingDelete,
    applyFeedback,
    setApplyFeedback,
    applyingVersionID,
    setApplyingVersionID,
    versions,
    setVersions,
    onApplyVersionConfig,
    onDeleteVersion,
    onRetryVersionConfig,
    onRetryVersionCanvasReload,
    onOpenVersionViewer,
    onRequestSwitchVersion,
    onPreviewVersionConfig,
    versionMenu,
    switchTimer,
  });
  return {
    expanded,
    root,
    strip,
    drawer,
    latestFirst,
    orderedVersions,
    applyingVersionID,
    prefetchVersions,
    ...actions,
  };
}

export function VersionSelector({
  nodeID,
  kind,
  versionCount,
  selectedVersionID,
  taskLocked,
  placement = "inline",
}: VersionSelectorProps): React.JSX.Element | null {
  const model = useVersionSelectorModel({
    nodeID,
    kind,
    versionCount,
    selectedVersionID,
    taskLocked,
    placement,
  });
  if (!model) return null;
  const {
    expanded,
    root,
    strip,
    drawer,
    latestFirst,
    orderedVersions,
    requestSwitch,
    requestPointerSwitch,
    previewVersion,
    applyVersion,
    deleteVersion,
    openVersionMenu,
    openVersionMenuFromKeyboard,
    toggle,
    dialog,
    deleteDialog,
    menu,
    applyFeedbackElement,
    applyingVersionID,
    prefetchVersions,
  } = model;

  if (placement === "audio") {
    return renderAudioVersionStack({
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
      deleteDialog,
      menu,
      feedback: applyFeedbackElement,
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
    deleteDialog,
    menu,
    feedback: applyFeedbackElement,
  });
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
  onVersionListChange: (nodeID: string, versions: NodeVersion[]) => void;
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
  onVersionListChange,
  onAudioDrawerResize,
}: UseVersionListOptions) {
  const onVersionListChangeRef = useRef(onVersionListChange);
  useEffect(() => {
    onVersionListChangeRef.current = onVersionListChange;
  }, [onVersionListChange]);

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
        const ordered = [...next].sort((left, right) => left.version_number - right.version_number);
        setVersions(ordered);
        // 发布回调会随展开状态重建，不能把它的身份变化当成重读版本列表的信号
        onVersionListChangeRef.current(nodeID, ordered);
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
