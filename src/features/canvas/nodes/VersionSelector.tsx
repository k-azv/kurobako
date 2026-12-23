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
import { api, type NodeVersion } from "@/api/client";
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

interface VersionSelectorProps {
  nodeID: string;
  kind: VersionKind;
  versionCount: number;
  selectedVersionID: string;
  taskLocked: boolean;
  placement?: "inline" | "audio";
}

export function VersionSelector({
  nodeID,
  kind,
  versionCount,
  selectedVersionID,
  taskLocked,
  placement = "inline",
}: VersionSelectorProps): ReactElement | null {
  useLocale();
  const ctx = useContext(VersionSelectorContext);
  const multiSelected = useContext(MultiSelectionContext)?.has(nodeID) ?? false;
  const expanded = useStore(ctx.expandedStore, (state) => state.expandedNodeID === nodeID);
  const [prefetched, setPrefetched] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [versions, setVersions] = useState<NodeVersion[]>([]);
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
  const inFlightSeqRef = useRef(0);
  const inFlightApplyRef = useRef<{ nodeID: string; seq: number } | null>(null);
  const appliedTimerRef = useRef<number | null>(null);
  const pendingApplyFocusRef = useRef<{ element: HTMLElement; versionID: string } | null>(null);
  const prevExpandedRef = useRef(expanded);
  const focusInsideRef = useRef(false);
  const restoreTriggerFocusRef = useRef(false);
  const onVersionListChangeRef = useRef(ctx.onVersionListChange);

  useEffect(() => {
    onVersionListChangeRef.current = ctx.onVersionListChange;
  }, [ctx.onVersionListChange]);

  // 延迟到悬停/聚焦预取或实际展开后再请求版本列表，避免画布挂载时并发拉取全部多版本节点
  const shouldLoad = versionCount >= 2 && (expanded || prefetched);
  const prefetchVersions = useCallback(() => setPrefetched(true), []);
  const retryLoad = useCallback(() => {
    setLoadError("");
    setReloadToken((count) => count + 1);
  }, []);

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
    focusConnectedElement(
      root.current?.querySelector<HTMLElement>(`[data-testid="version-trigger-${nodeID}"]`) ?? null,
    );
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
    if (!shouldLoad) return;
    let active = true;
    setLoadError("");
    void api.nodes
      .listNodeVersions(nodeID)
      .then((next) => {
        if (!active) return;
        const ordered = [...next].sort((left, right) => left.version_number - right.version_number);
        setVersions(ordered);
        setLoadError("");
        setPrefetched(true);
        // 发布回调会随展开状态重建，不能把它的身份变化当成重读版本列表的信号
        onVersionListChangeRef.current(nodeID, ordered);
      })
      .catch((cause) => {
        if (!active) return;
        setVersions([]);
        setPrefetched(false);
        setLoadError(
          translateLibraryError(cause, activeMessages().nodeCardVersionListLoadFailed()),
        );
      });
    return () => {
      active = false;
    };
  }, [nodeID, reloadToken, selectedVersionID, shouldLoad, versionCount]);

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
  const requestSwitch = (version: NodeVersion) => {
    if (pendingDelete || taskLocked || version.id === selectedVersionID) return;
    cancelPendingPointerSwitch();
    setPendingVersion(version);
  };
  const requestPointerSwitch = (version: NodeVersion) => {
    if (pendingDelete || taskLocked || version.id === selectedVersionID) return;
    cancelPendingPointerSwitch();
    switchTimer.current = window.setTimeout(() => {
      switchTimer.current = null;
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
    const result = await ctx.onDeleteVersion(nodeID, version.id);
    const remaining = [...result.remaining].sort(
      (left, right) => left.version_number - right.version_number,
    );
    setVersions(remaining);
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
    retryLoad,
    dialog,
    deleteDialog,
    menu,
  };

  if (placement === "audio") {
    return renderAudioVersionStack({ ...sharedProps, drawer, latestFirst });
  }
  return (
    <FloatingVersionStack {...sharedProps} strip={strip} orderedVersions={versions} kind={kind} />
  );
}
