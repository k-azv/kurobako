export interface FocusEventLike {
  readonly type: string;
  readonly target: EventTarget | null;
  readonly relatedTarget?: EventTarget | null;
}

export interface DocumentFocusTarget {
  readonly hidden: boolean;
  addEventListener(
    type: "focusin" | "focusout" | "visibilitychange",
    listener: (event: FocusEventLike) => void,
  ): void;
  removeEventListener(
    type: "focusin" | "focusout" | "visibilitychange",
    listener: (event: FocusEventLike) => void,
  ): void;
}

export interface WindowBlurTarget {
  addEventListener(type: "blur", listener: (event: FocusEventLike) => void): void;
  removeEventListener(type: "blur", listener: (event: FocusEventLike) => void): void;
}

export interface PlaybackFocusRegistry {
  registerFocusListener(listener: (suspended: boolean) => void): () => void;
  registerPauseHandler(pause: () => void): () => void;
}

export interface CanvasPlaybackFocus extends PlaybackFocusRegistry {
  connect(targets: {
    documentTarget: DocumentFocusTarget;
    windowTarget: WindowBlurTarget;
  }): () => void;
  dispose(): void;
}

type FocusListener = (suspended: boolean) => void;
type PauseHandler = () => void;

export function createCanvasPlaybackFocus(options: {
  isSuspendedTarget: (target: unknown) => boolean;
  documentTarget?: DocumentFocusTarget;
  windowTarget?: WindowBlurTarget;
}): CanvasPlaybackFocus {
  const focusListeners = new Map<symbol, FocusListener>();
  const pauseHandlers = new Map<symbol, PauseHandler>();
  let disposed = false;
  let disconnectActive: (() => void) | null = null;

  const notifyFocus = (suspended: boolean): void => {
    if (disposed) return;
    for (const listener of focusListeners.values()) listener(suspended);
  };

  const notifyPause = (): void => {
    if (disposed) return;
    for (const pause of pauseHandlers.values()) pause();
  };

  const registerFocusListener = (listener: FocusListener): (() => void) => {
    if (disposed) return () => {};
    const key = Symbol("playback-focus-listener");
    focusListeners.set(key, listener);
    return () => {
      focusListeners.delete(key);
    };
  };

  const registerPauseHandler = (pause: PauseHandler): (() => void) => {
    if (disposed) return () => {};
    const key = Symbol("playback-pause-handler");
    pauseHandlers.set(key, pause);
    return () => {
      pauseHandlers.delete(key);
    };
  };

  const connect = ({
    documentTarget,
    windowTarget,
  }: {
    documentTarget: DocumentFocusTarget;
    windowTarget: WindowBlurTarget;
  }): (() => void) => {
    disconnectActive?.();
    if (disposed) return () => {};

    let active = true;
    const onFocus = (event: FocusEventLike): void => {
      if (!active) return;
      // For focusout, relatedTarget is where focus is going. document.activeElement
      // may still point at the old element while focusout is being dispatched.
      const target = event.type === "focusin" ? event.target : (event.relatedTarget ?? null);
      notifyFocus(options.isSuspendedTarget(target));
    };
    const onVisibilityChange = (): void => {
      if (active && documentTarget.hidden) notifyPause();
    };
    const onBlur = (): void => {
      if (active) notifyPause();
    };
    const disconnect = (): void => {
      if (!active) return;
      active = false;
      if (disconnectActive === disconnect) disconnectActive = null;
      documentTarget.removeEventListener("focusin", onFocus);
      documentTarget.removeEventListener("focusout", onFocus);
      documentTarget.removeEventListener("visibilitychange", onVisibilityChange);
      windowTarget.removeEventListener("blur", onBlur);
    };

    documentTarget.addEventListener("focusin", onFocus);
    documentTarget.addEventListener("focusout", onFocus);
    documentTarget.addEventListener("visibilitychange", onVisibilityChange);
    windowTarget.addEventListener("blur", onBlur);
    disconnectActive = disconnect;
    return disconnect;
  };

  const focus: CanvasPlaybackFocus = {
    registerFocusListener,
    registerPauseHandler,
    connect,
    dispose() {
      if (disposed) return;
      disposed = true;
      disconnectActive?.();
      disconnectActive = null;
    },
  };

  if (options.documentTarget && options.windowTarget) {
    focus.connect({
      documentTarget: options.documentTarget,
      windowTarget: options.windowTarget,
    });
  }

  return focus;
}
