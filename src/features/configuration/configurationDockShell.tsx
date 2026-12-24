import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { onFileDrop } from "mygo-runtime";
import { api } from "@/api/client";
import {
  useSettingsModal,
  type SettingsModalHandle,
} from "@/components/shared/settingsModalContext";
import { Surface } from "@/components/ui/surface";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "@/lib/fileDrop";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { hasDraggedFiles, mediaFileFrom } from "@/lib/mediaAssets";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import {
  hasBlockingOverlay,
  isRedoShortcut,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "@/lib/uiTargets";
import { formatConfigurationError } from "./ConfigurationControls";
import type { ConfigurationDockLayout } from "./configFormHelpers";

export interface ConfigurationDockShellProps {
  dock: RefObject<HTMLElement | null>;
  nodeID: string;
  audio: boolean;
  suspended: boolean;
  readOnly: boolean;
  isDirty: boolean;
  isSaving: boolean;
  hasFailure: boolean;
  drawerTransition: boolean;
  layout: ConfigurationDockLayout;
  anchorCenterX: number;
  readOnlyRef: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  pickerOpen: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  closeCanvasLayerRef: RefObject<() => void>;
  restoreDockFocus: () => void;
  onUndo?: () => Promise<void>;
  onRedo?: () => Promise<void>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  setError: Dispatch<SetStateAction<string>>;
  children: (helpers: { onOpenProviders: () => void }) => ReactNode;
}

export function useDrawerTransition(
  nodeID: string,
  bottom: number,
  drawerBottom: number | undefined,
): boolean {
  const [drawerTransition, setDrawerTransition] = useState(false);
  const previousAnchorBounds = useRef({ bottom, drawerBottom });
  const drawerTransitionTimer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    window.clearTimeout(drawerTransitionTimer.current);
    previousAnchorBounds.current = { bottom, drawerBottom };
    setDrawerTransition(false);
  }, [nodeID]);

  useLayoutEffect(() => {
    const previous = previousAnchorBounds.current;
    previousAnchorBounds.current = { bottom, drawerBottom };
    const sameBottom = Math.abs(previous.bottom - bottom) < 0.5;
    const presenceChanged = (previous.drawerBottom !== undefined) !== (drawerBottom !== undefined);
    const heightChanged =
      sameBottom && Math.abs((previous.drawerBottom ?? 0) - (drawerBottom ?? 0)) >= 0.5;
    if (presenceChanged || heightChanged) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(true);
      drawerTransitionTimer.current = window.setTimeout(() => setDrawerTransition(false), 340);
    } else if (!sameBottom) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(false);
    }
  }, [bottom, drawerBottom]);

  useEffect(() => () => window.clearTimeout(drawerTransitionTimer.current), []);
  return drawerTransition;
}

export function ConfigurationDockShell({
  dock,
  nodeID,
  audio,
  suspended,
  readOnly,
  isDirty,
  isSaving,
  hasFailure,
  drawerTransition,
  layout,
  anchorCenterX,
  readOnlyRef,
  suspendedRef,
  sessionID,
  isCurrentSession,
  pickerOpen,
  setPickerOpen,
  modelPopoverOpen,
  setModelPopoverOpen,
  closeCanvasLayerRef,
  restoreDockFocus,
  onUndo,
  onRedo,
  addBrowserFile,
  addLocalPath,
  addLocalPathRef,
  setError,
  children,
}: ConfigurationDockShellProps): ReactElement {
  const { messages } = useLocale();
  const settingsModal = useSettingsModal();
  const reducedMotion = usePrefersReducedMotion();
  const previousTopRef = useRef<number | null>(null);
  const previousNodeIDRef = useRef(nodeID);
  const activeAnimationRef = useRef<Animation | null>(null);

  useEffect(() => {
    return () => {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const element = dock.current;
    if (!element) return;
    if (previousNodeIDRef.current !== nodeID) {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
      previousNodeIDRef.current = nodeID;
      previousTopRef.current = null;
      return;
    }
    if (!drawerTransition) {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
      return;
    }
    const running = activeAnimationRef.current;
    const currentVisualTop = running ? element.getBoundingClientRect().top : null;
    if (running) {
      running.cancel();
      activeAnimationRef.current = null;
    }
    const nextTop = element.getBoundingClientRect().top;
    const startTop = currentVisualTop ?? previousTopRef.current;
    previousTopRef.current = nextTop;
    if (reducedMotion || startTop === null || typeof element.animate !== "function") {
      return;
    }
    const deltaY = startTop - nextTop;
    if (Math.abs(deltaY) < 1) return;
    const animation = element.animate(
      [
        { transform: `translate3d(-50%, ${deltaY}px, 0)` },
        { transform: "translate3d(-50%, 0, 0)" },
      ],
      { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    activeAnimationRef.current = animation;
    const clearAnimation = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null;
      }
    };
    animation.onfinish = clearAnimation;
    animation.oncancel = clearAnimation;
  }, [dock, drawerTransition, layout.bottom, layout.top, nodeID, reducedMotion]);

  useEffect(() => {
    if (drawerTransition) return;
    const frame = requestAnimationFrame(() => {
      const element = dock.current;
      if (element) {
        previousTopRef.current = element.getBoundingClientRect().top;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [dock, drawerTransition, layout.bottom, layout.top, nodeID]);

  useEffect(() => {
    return onFileDrop((drop) => {
      if (hasBlockingOverlay()) return;
      if (
        readOnlyRef.current ||
        suspendedRef.current ||
        !isReferenceDropPoint(drop.x, drop.y, dock.current)
      ) {
        return;
      }
      const path = firstMediaPath(drop.paths);
      if (!path || !claimDesktopFileDrop(drop)) return;
      const session = sessionID.current;
      void addLocalPathRef.current(path).catch((cause) => {
        if (isCurrentSession(session)) {
          setError(formatConfigurationError(cause));
        }
      });
    });
  }, [addLocalPathRef, dock, isCurrentSession, readOnlyRef, sessionID, setError, suspendedRef]);

  const onOpenProviders = () => {
    settingsModal.openSettings({ section: "providers", onClose: restoreDockFocus });
  };

  return (
    <Surface
      as="aside"
      ref={dock}
      variant="popover"
      rim="none"
      radius="2xl"
      className="node-configuration nodrag nowheel fixed z-70 flex flex-col gap-2.5 overflow-x-hidden overflow-y-auto overscroll-contain scroll-py-3.5 border border-rim-resting bg-glass-panel! px-4 py-3.5 outline-none data-[suspended=true]:pointer-events-none data-[suspended=true]:invisible max-[760px]:px-3 max-[760px]:py-3"
      role="dialog"
      aria-label={messages.panelRegionAriaLabel()}
      aria-hidden={suspended}
      inert={suspended}
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      data-config-dirty={isDirty}
      data-config-saving={isSaving}
      data-config-failed={hasFailure}
      data-read-only={readOnly ? "true" : "false"}
      data-placement={layout.placement}
      data-audio={audio || undefined}
      data-suspended={suspended}
      data-drawer-transition={drawerTransition ? "true" : "false"}
      tabIndex={-1}
      style={dockStyle(layout, anchorCenterX, audio)}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onDragOver={(event) => handleDockDragOver(event, readOnly)}
      onDrop={(event) => handleDockDrop(event, readOnly)}
      onPaste={(event) =>
        handleDockPaste(event, {
          readOnly,
          addBrowserFile,
          addLocalPath,
          sessionID,
          isCurrentSession,
          setError,
        })
      }
      onKeyDown={(event) =>
        handleDockKeyDown(event, {
          dock,
          suspended,
          onUndo,
          onRedo,
          pickerOpen,
          setPickerOpen,
          modelPopoverOpen,
          setModelPopoverOpen,
          settingsModal,
          closeCanvasLayerRef,
          sessionID,
          isCurrentSession,
          setError,
        })
      }
    >
      {children({ onOpenProviders })}
    </Surface>
  );
}

function dockStyle(
  layout: ConfigurationDockLayout,
  anchorCenterX: number,
  audio: boolean,
): Record<string, string | number | undefined> {
  const horizontal = audio
    ? {
        "--configuration-audio-width": `${layout.width}px`,
        "--configuration-anchor-x": `${anchorCenterX}px`,
        "--configuration-left-inset": `${layout.leftInset}px`,
      }
    : { left: layout.left, width: layout.width };
  return { ...horizontal, top: layout.top, bottom: layout.bottom, maxHeight: layout.maxHeight };
}

function handleDockKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  context: {
    dock: RefObject<HTMLElement | null>;
    suspended: boolean;
    onUndo?: () => Promise<void>;
    onRedo?: () => Promise<void>;
    pickerOpen: boolean;
    setPickerOpen: Dispatch<SetStateAction<boolean>>;
    modelPopoverOpen: boolean;
    setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
    settingsModal: SettingsModalHandle;
    closeCanvasLayerRef: RefObject<() => void>;
    sessionID: RefObject<number>;
    isCurrentSession: (session: number) => boolean;
    setError: Dispatch<SetStateAction<string>>;
  },
): void {
  if (shouldIsolateOverlayUndo(event.nativeEvent)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (
    hasBlockingOverlay(event.target) ||
    !(event.target instanceof Element && context.dock.current?.contains(event.target))
  ) {
    return;
  }
  if (context.suspended) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const textEntry = isTextEntryTarget(event.target);
  const keyEvent = event.nativeEvent;
  const undo = isUndoShortcut(keyEvent);
  const redo = isRedoShortcut(keyEvent);
  if (undo || redo) {
    if (event.defaultPrevented || isImeComposingKeyEvent(keyEvent)) return;
    if (textEntry) return;
    event.preventDefault();
    event.stopPropagation();
    const action = undo ? context.onUndo : context.onRedo;
    if (action) {
      const session = context.sessionID.current;
      void action().catch((cause) => {
        if (context.isCurrentSession(session)) {
          context.setError(formatConfigurationError(cause));
        }
      });
    }
    return;
  }
  if (event.key === "Escape") {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (context.pickerOpen) context.setPickerOpen(false);
    else if (context.modelPopoverOpen) context.setModelPopoverOpen(false);
    else if (context.settingsModal.isOpen) context.settingsModal.closeSettings();
    else context.closeCanvasLayerRef.current();
    return;
  }
  if (!textEntry && (event.key === "Delete" || event.key === "Backspace")) {
    event.stopPropagation();
  }
}

function handleDockPaste(
  event: ReactClipboardEvent<HTMLElement>,
  context: {
    readOnly: boolean;
    addBrowserFile: (file: File) => Promise<void>;
    addLocalPath: (path: string) => Promise<void>;
    sessionID: RefObject<number>;
    isCurrentSession: (session: number) => boolean;
    setError: Dispatch<SetStateAction<string>>;
  },
): void {
  if (context.readOnly) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (isTextEntryTarget(event.target) || hasBlockingOverlay(event.target)) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const file = mediaFileFrom(event.clipboardData);
  if (file) {
    if (!claimDomFileDrop(undefined, [file.name])) {
      return;
    }
    void context.addBrowserFile(file);
    return;
  }
  const session = context.sessionID.current;
  void (async () => {
    const path = firstMediaPath(await api.mediaFiles.readClipboardMedia());
    if (path && context.isCurrentSession(session)) await context.addLocalPath(path);
  })().catch((cause) => {
    if (context.isCurrentSession(session)) {
      context.setError(formatConfigurationError(cause));
    }
  });
}

function handleDockDragOver(event: ReactDragEvent<HTMLElement>, readOnly: boolean): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
    return;
  }
  if (!readOnly) return;
  event.preventDefault();
  event.stopPropagation();
}

function handleDockDrop(event: ReactDragEvent<HTMLElement>, readOnly: boolean): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!readOnly) return;
  event.preventDefault();
  event.stopPropagation();
}
