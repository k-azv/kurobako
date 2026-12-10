import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  RefObject,
} from "react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { api, type NodeVersion } from "@/api/client";
import { VersionDeleteDialog, VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionKind,
} from "@/components/shared/workspaceContracts";
import { Eye, RotateCcw, SlidersHorizontal, Trash2 } from "@/components/ui/icons";
import {
  ContextMenu,
  MenuItem,
  MenuSeparator,
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import { VersionSelectorContext } from "@/features/canvas/contexts";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { translateLibraryError } from "@/lib/errorMessages";
import { cn } from "@/lib/utils";
import { renderAudioVersionStack, renderFloatingVersionStack } from "./versionSelectorViews";

const VERSION_POINTER_DOUBLE_CLICK_WINDOW_MS = 600;

interface VersionContextMenuState {
  version: NodeVersion;
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
  fallbackFocus: HTMLElement | null;
}

interface VersionApplyFeedback {
  versionID: string;
  versionNumber: number;
  status: "applying" | VersionApplyOutcome["status"];
  message: string;
}

interface VersionContextMenuProps {
  menu: VersionContextMenuState;
  selected: boolean;
  taskLocked: boolean;
  onClose: () => void;
  onPreview: (version: NodeVersion) => void;
  onSwitch: (version: NodeVersion) => void;
  onApply: (version: NodeVersion) => void;
  onDelete: (version: NodeVersion) => void;
}

function VersionContextMenu({
  menu,
  selected,
  taskLocked,
  onClose,
  onPreview,
  onSwitch,
  onApply,
  onDelete,
}: VersionContextMenuProps): ReactElement {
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
      ariaLabel={`版本 V${menu.version.version_number} 菜单`}
    >
      <MenuItem
        testID="version-context-preview"
        icon={<Eye size={15} />}
        disabled={!menu.version.media?.media_url}
        onClick={() => runAction(true, () => onPreview(menu.version))}
      >
        预览此版本
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-switch"
        icon={<RotateCcw size={15} />}
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onSwitch(menu.version))}
      >
        切换到此版本
      </MenuItem>
      <MenuItem
        testID="version-context-apply"
        icon={<SlidersHorizontal size={15} />}
        disabled={taskLocked}
        onClick={() => runAction(false, () => onApply(menu.version))}
      >
        应用配置到草稿
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        testID="version-context-delete"
        icon={<Trash2 size={15} />}
        danger
        disabled={taskLocked || selected}
        onClick={() => runAction(true, () => onDelete(menu.version))}
      >
        删除版本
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
  if (taskLocked) return "节点存在未结束的生成任务，暂时无法删除版本";
  if (version.id === selectedVersionID) return "当前选用的生成版本不能删除";
  return "";
}

function feedbackToneClass(status: VersionApplyFeedback["status"]): string {
  if (status === "applied") return "text-status-done";
  if (status === "write-failed" || status === "reload-failed" || status === "preview-changed") {
    return "text-status-failed";
  }
  return "text-ink-secondary";
}

function renderVersionApplyFeedback(feedback: VersionApplyFeedback | null): ReactElement | null {
  if (!feedback) return null;
  const role =
    feedback.status === "applying" ||
    feedback.status === "applied" ||
    feedback.status === "cancelled"
      ? "status"
      : "alert";
  return (
    <div
      className={cn(
        "version-apply-feedback mt-1 max-w-full rounded-xs bg-glass-popover px-[7px] py-1 text-[11px] leading-[1.4] tabular-nums shadow-card-sm [overflow-wrap:anywhere]",
        feedbackToneClass(feedback.status),
      )}
      data-testid="version-apply-feedback"
      data-version-id={feedback.versionID}
      data-status={feedback.status}
      role={role}
      aria-live={role === "status" ? "polite" : undefined}
    >
      <span>
        V{feedback.versionNumber} {feedback.message}
      </span>
    </div>
  );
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
  const ctx = useContext(VersionSelectorContext);
  const expanded = useStore(ctx.expandedStore, (state) => state.expandedNodeID === nodeID);
  const [prefetched, setPrefetched] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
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
  useEffect(() => {
    if (versionCount < 2 && expanded) ctx.setExpandedNodeID(null);
  }, [ctx, expanded, versionCount]);
  useEffect(() => {
    if (!expanded || versionCount < 2) setVersionMenu(null);
  }, [expanded, versionCount]);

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
        setLoadError(translateLibraryError(cause, "版本列表加载失败"));
      });
    return () => {
      active = false;
    };
  }, [nodeID, reloadToken, selectedVersionID, shouldLoad, versionCount]);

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

  const focusTargetFor = (item: HTMLElement): HTMLElement | null => {
    if (item.classList.contains("audio-version-track")) return item;
    return item.querySelector<HTMLElement>(".version-thumbnail-select") ?? item;
  };
  const restoreVersionFocus = (versionID: string) => {
    requestAnimationFrame(() => {
      const item = Array.from(
        root.current?.querySelectorAll<HTMLElement>("[data-version-id]") ?? [],
      ).find((element) => element.dataset.versionId === versionID);
      const target = item ? focusTargetFor(item) : root.current;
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
  const applyVersion = (version: NodeVersion) => {
    if (taskLocked || applyingVersionID) return;
    cancelPendingPointerSwitch();
    setApplyingVersionID(version.id);
    setApplyFeedback({
      versionID: version.id,
      versionNumber: version.version_number,
      status: "applying",
      message: "应用配置中",
    });
    void ctx
      .onApplyVersionConfig(nodeID, version.id)
      .catch((cause): VersionApplyOutcome => ({
        status: "write-failed",
        message: translateLibraryError(cause, "应用配置失败"),
      }))
      .then((outcome) => {
        setApplyFeedback({
          versionID: version.id,
          versionNumber: version.version_number,
          status: outcome.status,
          message: outcome.message,
        });
        setApplyingVersionID(null);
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
      throw new Error("待删除的生成版本已失效");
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
      onClose={() => setVersionMenu(null)}
      onPreview={(version) => previewVersion(version, versionMenu.returnFocus)}
      onSwitch={openSwitchDialog}
      onApply={applyVersion}
      onDelete={deleteVersion}
    />
  ) : null;
  const feedback = renderVersionApplyFeedback(applyFeedback);

  const sharedProps = {
    root,
    expanded,
    nodeID,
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
    deleteDialog,
    menu,
    feedback,
  };

  if (placement === "audio") {
    return renderAudioVersionStack({ ...sharedProps, drawer, latestFirst });
  }
  return renderFloatingVersionStack({ ...sharedProps, strip, orderedVersions: versions, kind });
}
