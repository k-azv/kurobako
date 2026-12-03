import type {
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
  SetStateAction,
} from "react";
import { menuPointAnchor, menuRectAnchor } from "@/components/ui/menu";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "@/features/canvas/canvasVersionCoordinator";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { translateLibraryError } from "@/lib/errorMessages";
import type { NodeVersion } from "@/mygo";
import { VersionContextMenu, type VersionContextMenuState } from "./VersionContextMenu";
import { VersionDeleteDialog } from "./VersionDeleteDialog";
import { VersionSwitchDialog } from "./VersionSwitchDialog";
import type { VersionKind } from "./versionSelectorViews";

export const VERSION_POINTER_DOUBLE_CLICK_WINDOW_MS = 600;

export function clearVersionSwitchTimer(switchTimer: RefObject<number | null>): void {
  if (switchTimer.current === null) return;
  window.clearTimeout(switchTimer.current);
  switchTimer.current = null;
}

export interface VersionApplyFeedback {
  versionID: string;
  versionNumber: number;
  status: "applying" | VersionApplyOutcome["status"];
  message: string;
}

interface CreateVersionActionsOptions {
  root: RefObject<HTMLDivElement | null>;
  pendingVersion: NodeVersion | null;
  pendingDelete: NodeVersion | null;
  setPendingDelete: Dispatch<SetStateAction<NodeVersion | null>>;
  applyFeedback: VersionApplyFeedback | null;
  setApplyFeedback: Dispatch<SetStateAction<VersionApplyFeedback | null>>;
  applyingVersionID: string | null;
  setApplyingVersionID: Dispatch<SetStateAction<string | null>>;
  versions: NodeVersion[];
  setVersions: Dispatch<SetStateAction<NodeVersion[]>>;
  setVersionMenu: Dispatch<SetStateAction<VersionContextMenuState | null>>;
  setExpandedNodeID: (nodeID: string | null) => void;
  expanded: boolean;
  nodeID: string;
  kind: VersionKind;
  taskLocked: boolean;
  selectedVersionID: string;
  setPendingVersion: Dispatch<SetStateAction<NodeVersion | null>>;
  onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  onDeleteVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  onOpenVersionViewer: (
    nodeID: string,
    versionID: string,
    versions: NodeVersion[],
    selectedVersionID: string,
    returnFocus: HTMLElement | null,
  ) => void;
  versionMenu: VersionContextMenuState | null;
  switchTimer: RefObject<number | null>;
}

interface VersionFocusActions {
  focusTargetFor: (item: HTMLElement) => HTMLElement | null;
  restoreVersionFocus: (versionID: string) => void;
  focusNodeMainCard: () => void;
}

function createVersionFocusActions(
  root: RefObject<HTMLDivElement | null>,
  nodeID: string,
): VersionFocusActions {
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
  return { focusTargetFor, restoreVersionFocus, focusNodeMainCard };
}

function createVersionApplyAction({
  nodeID,
  taskLocked,
  applyingVersionID,
  setApplyFeedback,
  setApplyingVersionID,
  onApplyVersionConfig,
}: Pick<
  CreateVersionActionsOptions,
  | "nodeID"
  | "taskLocked"
  | "applyingVersionID"
  | "setApplyFeedback"
  | "setApplyingVersionID"
  | "onApplyVersionConfig"
>): (version: NodeVersion) => void {
  return (version) => {
    if (taskLocked || applyingVersionID) return;
    setApplyingVersionID(version.id);
    setApplyFeedback({
      versionID: version.id,
      versionNumber: version.version_number,
      status: "applying",
      message: "应用配置中",
    });
    void onApplyVersionConfig(nodeID, version.id)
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
}

interface VersionDeleteActions {
  deleteVersion: (version: NodeVersion) => void;
  closeDeleteDialog: () => void;
  confirmDelete: () => Promise<VersionDeleteResult>;
}

function createVersionDeleteActions({
  pendingVersion,
  pendingDelete,
  setPendingDelete,
  versions,
  setVersions,
  setVersionMenu,
  nodeID,
  taskLocked,
  selectedVersionID,
  onDeleteVersion,
  restoreVersionFocus,
  focusNodeMainCard,
}: Pick<
  CreateVersionActionsOptions,
  | "pendingVersion"
  | "pendingDelete"
  | "setPendingDelete"
  | "versions"
  | "setVersions"
  | "setVersionMenu"
  | "nodeID"
  | "taskLocked"
  | "selectedVersionID"
  | "onDeleteVersion"
> & {
  restoreVersionFocus: (versionID: string) => void;
  focusNodeMainCard: () => void;
}): VersionDeleteActions {
  const deleteVersion = (version: NodeVersion) => {
    if (pendingVersion || pendingDelete || taskLocked || version.id === selectedVersionID) {
      return;
    }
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
    const ordered = [...versions].sort((left, right) => left.version_number - right.version_number);
    const deletedIndex = ordered.findIndex((item) => item.id === version.id);
    const result = await onDeleteVersion(nodeID, version.id);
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
  return { deleteVersion, closeDeleteDialog, confirmDelete };
}

interface VersionMenuActions {
  openVersionMenu: (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => void;
  openVersionMenuFromKeyboard: (
    version: NodeVersion,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => void;
  toggle: () => void;
  requestSwitch: (version: NodeVersion) => void;
  requestPointerSwitch: (version: NodeVersion) => void;
  previewVersion: (version: NodeVersion, returnFocus: HTMLElement | null) => void;
  openSwitchDialog: (version: NodeVersion) => void;
  closeSwitchDialog: () => void;
}

function createVersionMenuActions({
  root,
  pendingVersion,
  pendingDelete,
  setVersionMenu,
  setExpandedNodeID,
  expanded,
  nodeID,
  taskLocked,
  selectedVersionID,
  versions,
  switchTimer,
  onOpenVersionViewer,
  setPendingVersion,
  focusTargetFor,
  restoreVersionFocus,
}: Pick<
  CreateVersionActionsOptions,
  | "root"
  | "pendingVersion"
  | "pendingDelete"
  | "setVersionMenu"
  | "setExpandedNodeID"
  | "expanded"
  | "nodeID"
  | "taskLocked"
  | "selectedVersionID"
  | "versions"
  | "switchTimer"
  | "onOpenVersionViewer"
  | "setPendingVersion"
> &
  Pick<VersionFocusActions, "focusTargetFor" | "restoreVersionFocus">): VersionMenuActions {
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
    cancelPendingPointerSwitch();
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
    cancelPendingPointerSwitch();
    setExpandedNodeID(expanded ? null : nodeID);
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
    onOpenVersionViewer(nodeID, version.id, versions, selectedVersionID, returnFocus);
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
  return {
    openVersionMenu,
    openVersionMenuFromKeyboard,
    toggle,
    requestSwitch,
    requestPointerSwitch,
    previewVersion,
    openSwitchDialog,
    closeSwitchDialog,
  };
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

function applyFeedbackRole(status: VersionApplyFeedback["status"]): "status" | "alert" {
  return status === "applying" || status === "applied" || status === "cancelled"
    ? "status"
    : "alert";
}

function renderVersionApplyFeedback(
  feedback: VersionApplyFeedback | null,
): React.JSX.Element | null {
  if (!feedback) return null;
  const role = applyFeedbackRole(feedback.status);
  return (
    <div
      className={`version-apply-feedback is-${feedback.status}`}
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

interface VersionActionViews {
  dialog: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  applyFeedbackElement: React.JSX.Element | null;
}

function renderVersionActionViews({
  root,
  nodeID,
  kind,
  taskLocked,
  selectedVersionID,
  pendingVersion,
  pendingDelete,
  versionMenu,
  applyFeedback,
  closeSwitchDialog,
  closeDeleteDialog,
  confirmDelete,
  setVersionMenu,
  onRequestSwitchVersion,
  onPreviewVersionConfig,
  onRetryVersionConfig,
  onRetryVersionCanvasReload,
  applyVersion,
  deleteVersion,
  openSwitchDialog,
  previewVersion,
}: Pick<
  CreateVersionActionsOptions,
  | "root"
  | "nodeID"
  | "kind"
  | "taskLocked"
  | "selectedVersionID"
  | "pendingVersion"
  | "pendingDelete"
  | "versionMenu"
  | "applyFeedback"
  | "setVersionMenu"
  | "onRequestSwitchVersion"
  | "onPreviewVersionConfig"
  | "onRetryVersionConfig"
  | "onRetryVersionCanvasReload"
> & {
  closeSwitchDialog: () => void;
  closeDeleteDialog: () => void;
  confirmDelete: () => Promise<VersionDeleteResult>;
  applyVersion: (version: NodeVersion) => void;
  deleteVersion: (version: NodeVersion) => void;
  openSwitchDialog: (version: NodeVersion) => void;
  previewVersion: (version: NodeVersion, returnFocus: HTMLElement | null) => void;
}): VersionActionViews {
  const dialog = pendingVersion ? (
    <VersionSwitchDialog
      anchorRef={root}
      version={pendingVersion}
      onClose={closeSwitchDialog}
      onPreviewApply={() => onPreviewVersionConfig(nodeID, pendingVersion.id)}
      onConfirm={(applyConfig, previewPlan) =>
        onRequestSwitchVersion(nodeID, pendingVersion, applyConfig, previewPlan)
      }
      onRetryApply={(version, previewPlan) => onRetryVersionConfig(nodeID, version, previewPlan)}
      onRetryCanvasReload={() => onRetryVersionCanvasReload(nodeID)}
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
  return {
    dialog,
    deleteDialog,
    menu,
    applyFeedbackElement: renderVersionApplyFeedback(applyFeedback),
  };
}

export function createVersionActions(options: CreateVersionActionsOptions): {
  requestSwitch: (version: NodeVersion) => void;
  requestPointerSwitch: (version: NodeVersion) => void;
  previewVersion: (version: NodeVersion, returnFocus: HTMLElement | null) => void;
  applyVersion: (version: NodeVersion) => void;
  deleteVersion: (version: NodeVersion) => void;
  openVersionMenu: (version: NodeVersion, event: ReactMouseEvent<HTMLElement>) => void;
  openVersionMenuFromKeyboard: (
    version: NodeVersion,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => void;
  toggle: () => void;
  dialog: React.JSX.Element | null;
  deleteDialog: React.JSX.Element | null;
  menu: React.JSX.Element | null;
  applyFeedbackElement: React.JSX.Element | null;
} {
  const focus = createVersionFocusActions(options.root, options.nodeID);
  const menuActions = createVersionMenuActions({
    ...options,
    ...focus,
  });
  const applyVersion = createVersionApplyAction(options);
  const deleteActions = createVersionDeleteActions({
    ...options,
    restoreVersionFocus: focus.restoreVersionFocus,
    focusNodeMainCard: focus.focusNodeMainCard,
  });
  const views = renderVersionActionViews({
    ...options,
    ...menuActions,
    ...deleteActions,
    applyVersion,
    deleteVersion: deleteActions.deleteVersion,
    previewVersion: menuActions.previewVersion,
  });
  return {
    requestSwitch: menuActions.requestSwitch,
    requestPointerSwitch: menuActions.requestPointerSwitch,
    previewVersion: menuActions.previewVersion,
    applyVersion,
    deleteVersion: deleteActions.deleteVersion,
    openVersionMenu: menuActions.openVersionMenu,
    openVersionMenuFromKeyboard: menuActions.openVersionMenuFromKeyboard,
    toggle: menuActions.toggle,
    dialog: views.dialog,
    deleteDialog: views.deleteDialog,
    menu: views.menu,
    applyFeedbackElement: views.applyFeedbackElement,
  };
}
