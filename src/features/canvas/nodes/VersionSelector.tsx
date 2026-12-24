import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactElement,
  RefObject,
} from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { api, type NodeVersion, type NodeVersionPreview } from "@/api/client";
import { VersionDeleteDialog, VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionKind,
} from "@/components/shared/workspaceContracts";
import {
  Eye,
  RotateCcw,
  SlidersHorizontal,
  SquareArrowUpRight,
  Trash2,
} from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import { MultiSelectionContext, VersionSelectorContext } from "@/features/canvas/contexts";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages, useLocale } from "@/lib/i18n";
import { focusConnectedElement } from "@/lib/focus";
import { isSameBatchDirectSwitch } from "@/lib/versionBatch";
import { FloatingVersionStack, renderAudioVersionStack } from "./versionSelectorViews";

const VERSION_POINTER_DOUBLE_CLICK_WINDOW_MS = 600;
const VERSION_APPLIED_FLASH_MS = 1500;

interface VersionContextMenuState {
  version: NodeVersion;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
  fallbackFocus: HTMLElement | null;
}

interface VersionContextMenuProps {
  menu: VersionContextMenuState;
  selected: boolean;
  taskLocked: boolean;
  applyDisabled: boolean;
  onClose: () => void;
  onPreview: (version: NodeVersion) => void;
  onSwitch: (version: NodeVersion) => void;
  onApply: (version: NodeVersion) => void;
  onBranch: (version: NodeVersion) => void;
  onDelete: (version: NodeVersion) => void;
}

function VersionContextMenu({
  menu,
  selected,
  taskLocked,
  applyDisabled,
  onClose,
  onPreview,
  onSwitch,
  onApply,
  onBranch,
  onDelete,
}: VersionContextMenuProps): ReactElement {
  const { messages } = useLocale();
  const focusReturn = useMenuFocusReturn({
    menuKey: menu,
    returnFocus: menu.returnFocus,
    fallbackFocus: menu.fallbackFocus,
  });

  const runAction = (handoffFocus: boolean, action: () => void) => {
    if (handoffFocus) focusReturn.handoff();
    action();
  };

  return (
    <ContextMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      anchor={menu.anchor}
      side="bottom"
      align="start"
      sideOffset={6}
      finalFocus={focusReturn.finalFocus}
      testID="version-context-menu"
      ariaLabel={messages.nodeCardVersionMenuAriaLabel(menu.version.version_number)}
    >
      <MenuItem
        testID="version-context-preview"
        icon={<Eye size={15} />}
        disabled={!menu.version.media?.media_url}
        onClick={() => runAction(true, () => onPreview(menu.version))}
      >
        {messages.nodeCardPreviewVersion()}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-switch"
        icon={<RotateCcw size={15} />}
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onSwitch(menu.version))}
      >
        {messages.nodeCardSwitchVersion()}
      </MenuItem>
      <MenuItem
        testID="version-context-apply"
        icon={<SlidersHorizontal size={15} />}
        disabled={taskLocked || applyDisabled}
        onClick={() => runAction(false, () => onApply(menu.version))}
      >
        {messages.nodeCardApplyConfig()}
      </MenuItem>
      <MenuItem
        testID="version-context-branch"
        icon={<SquareArrowUpRight size={15} />}
        disabled={!menu.version.media?.media_url}
        onClick={() => runAction(false, () => onBranch(menu.version))}
      >
        {messages.nodeCardBranchVersion()}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onDelete(menu.version))}
      >
        {messages.nodeCardDeleteVersion()}
      </MenuItem>
    </ContextMenu>
  );
}

function clearVersionSwitchTimer(switchTimer: RefObject<number | null>): void {
  if (switchTimer.current === null) return;
  window.clearTimeout(switchTimer.current);
  switchTimer.current = null;
}

function versionDeleteBlockedReason(
  version: NodeVersion,
  taskLocked: boolean,
  selectedVersionID: string,
): string {
  if (taskLocked) return activeMessages().nodeCardTaskLockedDeleteVersion();
  if (version.id === selectedVersionID) return activeMessages().canvasCannotDeleteSelectedVersion();
  return "";
}

function focusTargetFor(item: HTMLElement): HTMLElement | null {
  if (item.classList.contains("audio-version-track")) return item;
  return item.querySelector<HTMLElement>(".version-thumbnail-select") ?? item;
}

function findVersionFocusTarget(root: HTMLElement | null, versionID: string): HTMLElement | null {
  const item = Array.from(root?.querySelectorAll<HTMLElement>("[data-version-id]") ?? []).find(
    (element) => element.dataset.versionId === versionID,
  );
  return item ? focusTargetFor(item) : root;
}

interface LoadedVersionsCache {
  readonly nodeID: string;
  readonly key: string;
  readonly items: NodeVersion[];
}

function buildVersionPreviewSignature(previews: readonly NodeVersionPreview[] | undefined): string {
  if (previews === undefined) return "undefined";
  return JSON.stringify(
    previews.map((item) => [
      item.id,
      item.version_number,
      item.media
        ? [
            item.media.media_url,
            item.media.thumbnail_url ?? null,
            item.media.name,
            item.media.mime_type,
            item.media.width,
            item.media.height,
            item.media.duration_ms,
            item.media.fps,
            item.media.size_bytes,
            item.media.has_metadata,
            item.media.has_derivation,
          ]
        : null,
    ]),
  );
}

interface VersionSelectorProps {
  nodeID: string;
  kind: VersionKind;
  versionCount: number;
  selectedVersionID: string;
  versionPreviews?: NodeVersionPreview[];
  taskLocked: boolean;
  placement?: "inline" | "audio";
}

export function VersionSelector({
  nodeID,
  kind,
  versionCount,
  selectedVersionID,
  versionPreviews,
  taskLocked,
  placement = "inline",
}: VersionSelectorProps): ReactElement | null {
  useLocale();
  const ctx = useContext(VersionSelectorContext);
  const multiSelected = useContext(MultiSelectionContext)?.has(nodeID) ?? false;
  const expanded = useStore(ctx.expandedStore, (state) => state.expandedNodeID === nodeID);
  const freshBatchTaskID = useStore(
    ctx.expandedStore,
    (state) => state.freshBatchByNode?.get(nodeID) ?? null,
  );
  const [prefetchedKey, setPrefetchedKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [loadedVersions, setLoadedVersions] = useState<LoadedVersionsCache | null>(null);
  const [pendingVersion, setPendingVersion] = useState<NodeVersion | null>(null);
  const [pendingDelete, setPendingDelete] = useState<NodeVersion | null>(null);
  const [applyingVersionID, setApplyingVersionID] = useState<string | null>(null);
  const [appliedVersionID, setAppliedVersionID] = useState<string | null>(null);
  const [versionMenu, setVersionMenu] = useState<VersionContextMenuState | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const switchTimer = useRef<number | null>(null);
  const flashEpochRef = useRef(0);
  const listRequestSeqRef = useRef(0);
  const inFlightSeqRef = useRef(0);
  const inFlightApplyRef = useRef<{ nodeID: string; seq: number } | null>(null);
  const inFlightSwitchRef = useRef(false);
  const appliedTimerRef = useRef<number | null>(null);
  const pendingApplyFocusRef = useRef<{ element: HTMLElement; versionID: string } | null>(null);
  const prevExpandedRef = useRef(expanded);
  const focusInsideRef = useRef(false);
  const restoreTriggerFocusRef = useRef(false);
  const suppressFocusPrefetchRef = useRef(false);
  const onVersionListChangeRef = useRef(ctx.onVersionListChange);

  const previewSignature = useMemo(
    () => buildVersionPreviewSignature(versionPreviews),
    [versionPreviews],
  );
  const versionKey = JSON.stringify([nodeID, versionCount, selectedVersionID, previewSignature]);
  const currentNodeIDRef = useRef(nodeID);
  const versionKeyRef = useRef(versionKey);

  useLayoutEffect(() => {
    currentNodeIDRef.current = nodeID;
    versionKeyRef.current = versionKey;
  }, [nodeID, versionKey]);

  useEffect(() => {
    onVersionListChangeRef.current = ctx.onVersionListChange;
  }, [ctx.onVersionListChange]);

  // 延迟到悬停/聚焦预取或实际展开后再请求版本列表，避免画布挂载时并发拉取全部多版本节点
  const isPrefetched = prefetchedKey === versionKey;
  const shouldLoad = versionCount >= 2 && (expanded || isPrefetched);
  const prefetchVersions = useCallback(() => setPrefetchedKey(versionKey), [versionKey]);
  const prefetchOnFocus = useCallback(() => {
    if (suppressFocusPrefetchRef.current) return;
    prefetchVersions();
  }, [prefetchVersions]);
  const retryLoad = useCallback(() => {
    setLoadError("");
    setReloadToken((count) => count + 1);
  }, []);

  const isFresh =
    loadedVersions !== null &&
    loadedVersions.nodeID === nodeID &&
    loadedVersions.key === versionKey;
  // 仅上一帧处于展开态时保留旧完整列表，保障展开刷新无闪烁及刷新期收起过渡捕获快照；折叠态过期后直开显示加载占位
  const keepStaleForTransition =
    loadedVersions !== null && loadedVersions.nodeID === nodeID && prevExpandedRef.current;
  const versions = useMemo(
    () => (isFresh || keepStaleForTransition ? loadedVersions.items : []),
    [isFresh, keepStaleForTransition, loadedVersions],
  );
  const selectedVersion = useMemo(
    () => versions.find((item) => item.id === selectedVersionID) ?? null,
    [selectedVersionID, versions],
  );
  const selectedVersionRef = useRef<NodeVersion | null>(selectedVersion);
  useLayoutEffect(() => {
    selectedVersionRef.current = selectedVersion;
  }, [selectedVersion]);

  const clearAppliedTimer = useCallback(() => {
    if (appliedTimerRef.current === null) return;
    window.clearTimeout(appliedTimerRef.current);
    appliedTimerRef.current = null;
  }, []);

  const resetApplyFlash = useCallback(() => {
    flashEpochRef.current += 1;
    clearAppliedTimer();
    pendingApplyFocusRef.current = null;
    setAppliedVersionID(null);
  }, [clearAppliedTimer]);

  useEffect(
    () => () => {
      clearVersionSwitchTimer(switchTimer);
      flashEpochRef.current += 1;
      listRequestSeqRef.current += 1;
      inFlightSeqRef.current += 1;
      inFlightApplyRef.current = null;
      clearAppliedTimer();
      pendingApplyFocusRef.current = null;
    },
    [clearAppliedTimer],
  );
  useEffect(() => {
    if (!expanded || taskLocked) clearVersionSwitchTimer(switchTimer);
  }, [expanded, taskLocked]);
  useEffect(() => {
    clearVersionSwitchTimer(switchTimer);
  }, [selectedVersionID, versionCount]);
  useEffect(() => {
    inFlightSeqRef.current += 1;
    inFlightApplyRef.current = null;
    setApplyingVersionID(null);
    resetApplyFlash();
  }, [nodeID, resetApplyFlash]);
  useEffect(() => {
    if (versionCount < 2 && expanded) ctx.setExpandedNodeID(null);
  }, [ctx, expanded, versionCount]);
  useEffect(() => {
    if (!expanded || versionCount < 2) {
      setVersionMenu(null);
      resetApplyFlash();
    }
  }, [expanded, resetApplyFlash, versionCount]);
  const selectorVisible = versionCount >= 2;
  useEffect(() => {
    const element = root.current;
    if (!selectorVisible || !element) {
      focusInsideRef.current = false;
      return;
    }
    const handleFocusIn = () => {
      focusInsideRef.current = true;
    };
    const handleFocusOut = (event: FocusEvent) => {
      // 抽屉卸载移除当前焦点节点时保持标记，交由收拢 effect 决定是否回焦触发入口
      if (event.target instanceof Node && !event.target.isConnected) return;
      if (!(event.relatedTarget instanceof Node) || !element.contains(event.relatedTarget)) {
        focusInsideRef.current = false;
      }
    };
    element.addEventListener("focusin", handleFocusIn);
    element.addEventListener("focusout", handleFocusOut);
    return () => {
      element.removeEventListener("focusin", handleFocusIn);
      element.removeEventListener("focusout", handleFocusOut);
    };
  }, [selectorVisible]);
  useLayoutEffect(() => {
    const wasExpanded = prevExpandedRef.current;
    prevExpandedRef.current = expanded;
    if (!wasExpanded || expanded) return;
    const shouldRestore = restoreTriggerFocusRef.current || focusInsideRef.current;
    restoreTriggerFocusRef.current = false;
    focusInsideRef.current = false;
    if (!shouldRestore || versionCount < 2) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    // 收拢回焦会同步触发 onFocus，若不临时抑制会误启动后台 listNodeVersions 预取并破坏折叠态懒失效零重拉契约
    suppressFocusPrefetchRef.current = true;
    try {
      focusConnectedElement(
        root.current?.querySelector<HTMLElement>(`[data-testid="version-trigger-${nodeID}"]`) ??
          null,
      );
    } finally {
      suppressFocusPrefetchRef.current = false;
    }
  }, [expanded, nodeID, versionCount]);
  useEffect(() => {
    if (!expanded || applyingVersionID !== null || taskLocked) return;
    const pending = pendingApplyFocusRef.current;
    if (!pending) return;
    pendingApplyFocusRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      return;
    }
    if (pending.element.isConnected && !pending.element.hasAttribute("disabled")) {
      pending.element.focus({ preventScroll: true });
      return;
    }
    const fallback = findVersionFocusTarget(root.current, pending.versionID);
    if (fallback?.isConnected) fallback.focus({ preventScroll: true });
  }, [applyingVersionID, expanded, taskLocked]);

  useEffect(() => {
    if (expanded) return;
    setLoadedVersions((current) =>
      current && (current.nodeID !== nodeID || current.key !== versionKey) ? null : current,
    );
    setPrefetchedKey((current) => (current !== null && current !== versionKey ? null : current));
  }, [expanded, nodeID, versionKey]);

  useEffect(() => {
    if (!shouldLoad) return;
    let active = true;
    const requestNodeID = nodeID;
    const requestKey = versionKey;
    const requestSeq = ++listRequestSeqRef.current;
    setLoadError("");
    void api.nodes
      .listNodeVersions(requestNodeID)
      .then((next) => {
        if (!active || listRequestSeqRef.current !== requestSeq) return;
        const ordered = [...next].sort((left, right) => left.version_number - right.version_number);
        setLoadedVersions({ nodeID: requestNodeID, key: requestKey, items: ordered });
        setLoadError("");
        setPrefetchedKey(requestKey);
        // 发布回调会随展开状态重建，不能把它的身份变化当成重读版本列表的信号
        onVersionListChangeRef.current(requestNodeID, ordered);
      })
      .catch((cause) => {
        if (!active || listRequestSeqRef.current !== requestSeq) return;
        setLoadedVersions(null);
        setPrefetchedKey((current) => (current === requestKey ? null : current));
        setLoadError(
          translateLibraryError(cause, activeMessages().nodeCardVersionListLoadFailed()),
        );
      });
    return () => {
      active = false;
    };
  }, [nodeID, reloadToken, shouldLoad, versionKey]);

  useEffect(() => {
    if (!expanded || placement !== "inline") return;
    const element = strip.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (versions.length < 4) return;
      event.preventDefault();
      element.scrollLeft += event.deltaY || event.deltaX;
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
    };
  }, [expanded, placement, versions.length]);

  useEffect(() => {
    if (!expanded || placement !== "audio") return;
    const element = drawer.current;
    if (!element) return;
    let reported: number | null = null;
    const reportHeight = (height: number) => {
      if (reported === height) return;
      reported = height;
      ctx.onAudioDrawerResize(nodeID, height);
    };
    const observer = new ResizeObserver((entries) => {
      const blockSize = entries[0]?.borderBoxSize?.[0]?.blockSize;
      const height =
        typeof blockSize === "number" && blockSize > 0 ? blockSize : element.offsetHeight;
      reportHeight(height);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      ctx.onAudioDrawerResize(nodeID, null);
    };
  }, [ctx, expanded, nodeID, placement]);

  const latestFirst = useMemo(() => [...versions].reverse(), [versions]);

  if (versionCount < 2) return null;

  const restoreVersionFocus = (versionID: string) => {
    requestAnimationFrame(() => {
      const target = findVersionFocusTarget(root.current, versionID);
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  };
  const focusNodeMainCard = () => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const target = Array.from(
          document.querySelectorAll<HTMLElement>("[data-canvas-main-card]"),
        ).find((element) => element.dataset.canvasMainCard === nodeID);
        target?.focus({ preventScroll: true });
      });
    });
  };

  const cancelPendingPointerSwitch = () => clearVersionSwitchTimer(switchTimer);
  const openVersionMenu = (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => {
    if (pendingVersion || pendingDelete) return;
    cancelPendingPointerSwitch();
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
    if (pendingVersion || pendingDelete) return;
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    cancelPendingPointerSwitch();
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
    cancelPendingPointerSwitch();
    if (expanded && root.current?.contains(document.activeElement)) {
      restoreTriggerFocusRef.current = true;
    }
    ctx.setExpandedNodeID(expanded ? null : nodeID);
  };
  const performDirectSwitch = (version: NodeVersion) => {
    if (inFlightSwitchRef.current) return;
    const switchNodeID = nodeID;
    inFlightSwitchRef.current = true;
    void ctx
      .onRequestSwitchVersion(switchNodeID, version, false)
      .then((result) => {
        if (result.apply?.status === "reload-failed" && currentNodeIDRef.current === switchNodeID) {
          ctx.onDirectSwitchError?.(result.apply.message);
        }
      })
      .catch((cause) => {
        if (currentNodeIDRef.current !== switchNodeID) return;
        ctx.onDirectSwitchError?.(
          translateLibraryError(cause, activeMessages().canvasMediaOperationFailed()),
        );
      })
      .finally(() => {
        inFlightSwitchRef.current = false;
      });
  };
  const requestSwitch = (version: NodeVersion) => {
    if (pendingDelete || taskLocked || version.id === selectedVersionID) return;
    cancelPendingPointerSwitch();
    if (isSameBatchDirectSwitch(selectedVersionRef.current, version)) {
      performDirectSwitch(version);
      return;
    }
    setPendingVersion(version);
  };
  const requestPointerSwitch = (version: NodeVersion) => {
    if (pendingDelete || taskLocked || version.id === selectedVersionID) return;
    cancelPendingPointerSwitch();
    switchTimer.current = window.setTimeout(() => {
      switchTimer.current = null;
      if (isSameBatchDirectSwitch(selectedVersionRef.current, version)) {
        performDirectSwitch(version);
        return;
      }
      setPendingVersion(version);
    }, VERSION_POINTER_DOUBLE_CLICK_WINDOW_MS);
  };
  const previewVersion = (version: NodeVersion, returnFocus: HTMLElement | null) => {
    cancelPendingPointerSwitch();
    setVersionMenu(null);
    if (!version.media?.media_url) return;
    ctx.onOpenVersionViewer(nodeID, version.id, versions, selectedVersionID, returnFocus);
  };
  const openSwitchDialog = (version: NodeVersion) => {
    cancelPendingPointerSwitch();
    setVersionMenu(null);
    if (isSameBatchDirectSwitch(selectedVersionRef.current, version)) {
      performDirectSwitch(version);
      return;
    }
    setPendingVersion(version);
  };
  const closeSwitchDialog = () => {
    const version = pendingVersion;
    setPendingVersion(null);
    if (version) restoreVersionFocus(version.id);
  };
  const applyVersion = (version: NodeVersion, trigger?: HTMLElement | null) => {
    if (taskLocked || inFlightApplyRef.current !== null) return;
    cancelPendingPointerSwitch();
    clearAppliedTimer();
    const activeElement = document.activeElement;
    // 加载态会设置 disabled 并在真实浏览器内立刻丢失焦点，记录原聚焦控件以便弹窗取消或结束后恢复
    if (
      trigger &&
      root.current?.contains(trigger) &&
      (activeElement === trigger || activeElement?.closest?.(".ui-menu-popup"))
    ) {
      pendingApplyFocusRef.current = { element: trigger, versionID: version.id };
    } else if (activeElement instanceof HTMLElement && root.current?.contains(activeElement)) {
      pendingApplyFocusRef.current = { element: activeElement, versionID: version.id };
    } else {
      pendingApplyFocusRef.current = null;
    }
    const flashEpoch = flashEpochRef.current;
    const inFlightSeq = ++inFlightSeqRef.current;
    const targetNodeID = nodeID;
    inFlightApplyRef.current = { nodeID: targetNodeID, seq: inFlightSeq };
    setAppliedVersionID(null);
    setApplyingVersionID(version.id);
    void ctx
      .onApplyVersionConfig(targetNodeID, version.id)
      .catch((): VersionApplyOutcome => ({ status: "write-failed", message: "" }))
      .then((outcome) => {
        if (
          inFlightApplyRef.current?.seq === inFlightSeq &&
          inFlightApplyRef.current.nodeID === targetNodeID
        ) {
          inFlightApplyRef.current = null;
          setApplyingVersionID(null);
        }
        if (flashEpochRef.current !== flashEpoch || outcome.status !== "applied") return;
        setAppliedVersionID(version.id);
        appliedTimerRef.current = window.setTimeout(() => {
          appliedTimerRef.current = null;
          if (flashEpochRef.current !== flashEpoch) return;
          setAppliedVersionID((current) => (current === version.id ? null : current));
        }, VERSION_APPLIED_FLASH_MS);
      });
  };
  const branchVersion = (version: NodeVersion) => {
    if (!version.media?.media_url) return;
    cancelPendingPointerSwitch();
    setVersionMenu(null);
    void ctx.onBranchVersion(nodeID, version, { source: "menu" });
  };
  const startVersionDrag = (version: NodeVersion, event: ReactPointerEvent<HTMLElement>) => {
    if (
      event.button !== 0 ||
      multiSelected ||
      pendingVersion ||
      pendingDelete ||
      !version.media?.media_url
    ) {
      return;
    }
    ctx.onStartVersionDrag({
      sourceNodeID: nodeID,
      kind,
      version,
      pointerID: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      target: event.target,
      onActivated: () => {
        cancelPendingPointerSwitch();
        setVersionMenu(null);
      },
    });
  };
  const deleteVersion = (version: NodeVersion) => {
    if (pendingVersion || pendingDelete || taskLocked || version.id === selectedVersionID) {
      return;
    }
    cancelPendingPointerSwitch();
    setVersionMenu(null);
    setPendingDelete(version);
  };
  const closeDeleteDialog = () => {
    const version = pendingDelete;
    setPendingDelete(null);
    if (version) restoreVersionFocus(version.id);
  };
  const confirmDelete = async (): Promise<VersionDeleteResult> => {
    if (!pendingDelete) {
      throw new Error(activeMessages().nodeCardDeleteVersionStale());
    }
    const version = pendingDelete;
    const deletedIndex = versions.findIndex((item) => item.id === version.id);
    const requestNodeID = nodeID;
    const seqBeforeDelete = listRequestSeqRef.current;
    const result = await ctx.onDeleteVersion(requestNodeID, version.id);
    const remaining = [...result.remaining].sort(
      (left, right) => left.version_number - right.version_number,
    );
    // 仅在删除等待期间没有更新的列表请求启动时写入存活列表，并递增序号丢弃删除前的迟到响应
    if (
      currentNodeIDRef.current === requestNodeID &&
      listRequestSeqRef.current === seqBeforeDelete
    ) {
      listRequestSeqRef.current += 1;
      setLoadedVersions((current) => ({
        nodeID: requestNodeID,
        key: current?.nodeID === requestNodeID ? current.key : versionKeyRef.current,
        items: remaining,
      }));
    }
    setPendingDelete(null);
    if (result.collapsed || remaining.length < 2) {
      focusNodeMainCard();
    } else {
      const next = remaining[Math.min(Math.max(deletedIndex, 0), remaining.length - 1)];
      if (next) restoreVersionFocus(next.id);
    }
    return result;
  };

  const dialog = pendingVersion ? (
    <VersionSwitchDialog
      anchorRef={root}
      version={pendingVersion}
      onClose={closeSwitchDialog}
      onPreviewApply={() => ctx.onPreviewVersionConfig(nodeID, pendingVersion.id)}
      onConfirm={(applyConfig, previewPlan) =>
        ctx.onRequestSwitchVersion(nodeID, pendingVersion, applyConfig, previewPlan)
      }
      onRetryApply={(version, previewPlan) =>
        ctx.onRetryVersionConfig(nodeID, version, previewPlan)
      }
      onRetryCanvasReload={() => ctx.onRetryVersionCanvasReload(nodeID)}
    />
  ) : null;
  const deleteDialog = pendingDelete ? (
    <VersionDeleteDialog
      anchorRef={root}
      version={pendingDelete}
      kind={kind}
      blockedReason={versionDeleteBlockedReason(pendingDelete, taskLocked, selectedVersionID)}
      onClose={closeDeleteDialog}
      onConfirm={confirmDelete}
    />
  ) : null;
  const menu = versionMenu ? (
    <VersionContextMenu
      menu={versionMenu}
      selected={versionMenu.version.id === selectedVersionID}
      taskLocked={taskLocked}
      applyDisabled={Boolean(applyingVersionID)}
      onClose={() => setVersionMenu(null)}
      onPreview={(version) => previewVersion(version, versionMenu.returnFocus)}
      onSwitch={openSwitchDialog}
      onApply={(version) => applyVersion(version, versionMenu.returnFocus)}
      onBranch={branchVersion}
      onDelete={deleteVersion}
    />
  ) : null;

  const sharedProps = {
    root,
    expanded,
    nodeID,
    selectedVersionID,
    freshBatchTaskID,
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
    deleteDialog,
    menu,
  };

  if (placement === "audio") {
    return renderAudioVersionStack({ ...sharedProps, drawer, latestFirst });
  }
  return (
    <FloatingVersionStack
      {...sharedProps}
      strip={strip}
      orderedVersions={versions}
      versionPreviews={versionPreviews}
      kind={kind}
    />
  );
}
