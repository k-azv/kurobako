import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { MediaPreview } from "@/api/client";
import { useManagedMediaElement, useMediaConsumers } from "@/components/shared/managedMedia";
import { useMediaPlayback } from "@/components/shared/useMediaPlayback";
import type { MediaPlaybackHandlers, PlaybackArbitrator } from "@/lib/mediaPlayback";
import { isPlaybackSuspendedFocusTarget } from "@/lib/uiTargets";
import { PlaybackSuspensionContext } from "./contexts";

export interface CanvasPlaybackArbitrator extends PlaybackArbitrator {
  readonly store: StoreApi<{ readonly playingID: string | null }>;
  getPlayingID(): string | null;
  subscribe(listener: () => void): () => void;
}

export function createCanvasPlaybackCoordinator(): CanvasPlaybackArbitrator {
  const store = createStore<{ readonly playingID: string | null }>(() => ({ playingID: null }));
  let requestedID: string | null = null;

  const publishPlayingID = (id: string | null): void => {
    if (store.getState().playingID === id) return;
    store.setState({ playingID: id });
  };

  return {
    store,
    startPlayback: (id: string): void => {
      requestedID = id;
      publishPlayingID(id);
    },
    reportPlayback: (id: string): void => {
      // <video>/<audio> 的 play 事件异步投递，拒绝已被新播放取代的旧元素回执
      if (requestedID !== id) return;
      publishPlayingID(id);
    },
    finishPlayback: (id: string): void => {
      if (requestedID === id) requestedID = null;
      if (store.getState().playingID === id) publishPlayingID(null);
    },
    getPlayingID: (): string | null => store.getState().playingID,
    subscribe: (listener: () => void): (() => void) => store.subscribe(() => listener()),
  };
}

export interface FocusEventLike {
  readonly type: string;
  readonly target: EventTarget | null;
  readonly relatedTarget?: EventTarget | null;
}

export interface DocumentFocusTarget {
  readonly hidden: boolean;
  readonly activeElement?: Element | null;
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
  let focusSuspended = false;
  let disconnectActive: (() => void) | null = null;

  const notifyFocus = (suspended: boolean): void => {
    if (disposed) return;
    focusSuspended = suspended;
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
    listener(focusSuspended);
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
    const initialSuspended = options.isSuspendedTarget(documentTarget.activeElement ?? null);
    if (initialSuspended !== focusSuspended) {
      notifyFocus(initialSuspended);
    }
    return disconnect;
  };

  const focus: CanvasPlaybackFocus = {
    registerFocusListener,
    registerPauseHandler,
    connect,
    dispose() {
      if (disposed) return;
      disposed = true;
      focusSuspended = false;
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

interface VideoPositionReader {
  readMs(): number;
  pauseAndReadMs(): number;
}

export interface VideoPositionRegistry {
  registerVideoPosition(nodeID: string, reader: VideoPositionReader): () => void;
  readVideoPosition(nodeID: string): number;
  pauseAndReadVideoPosition(nodeID: string): number;
}

function normalizeVideoTimeMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function createCanvasVideoPositionRegistry(): VideoPositionRegistry {
  const readers = new Map<string, VideoPositionReader>();
  return {
    registerVideoPosition: (nodeID, reader) => {
      readers.set(nodeID, reader);
      return () => {
        if (readers.get(nodeID) === reader) readers.delete(nodeID);
      };
    },
    readVideoPosition: (nodeID) => {
      const reader = readers.get(nodeID);
      return reader ? normalizeVideoTimeMs(reader.readMs()) : 0;
    },
    pauseAndReadVideoPosition: (nodeID) => {
      const reader = readers.get(nodeID);
      return reader ? normalizeVideoTimeMs(reader.pauseAndReadMs()) : 0;
    },
  };
}

export interface CanvasPlaybackState extends PlaybackFocusRegistry, VideoPositionRegistry {
  arbitrator: CanvasPlaybackArbitrator;
}

export function useCanvasPlayback(): CanvasPlaybackState {
  const arbitrator = useMemo(() => createCanvasPlaybackCoordinator(), []);
  const focus = useMemo(
    () => createCanvasPlaybackFocus({ isSuspendedTarget: isPlaybackSuspendedFocusTarget }),
    [],
  );
  const videoPositions = useMemo(() => createCanvasVideoPositionRegistry(), []);

  useLayoutEffect(() => focus.connect({ documentTarget: document, windowTarget: window }), [focus]);

  return useMemo(
    () => ({
      arbitrator,
      registerFocusListener: focus.registerFocusListener,
      registerPauseHandler: focus.registerPauseHandler,
      registerVideoPosition: videoPositions.registerVideoPosition,
      readVideoPosition: videoPositions.readVideoPosition,
      pauseAndReadVideoPosition: videoPositions.pauseAndReadVideoPosition,
    }),
    [arbitrator, focus, videoPositions],
  );
}

export interface PlaybackLifecycle<MediaElement extends HTMLMediaElement> {
  surface: RefObject<HTMLDivElement | null>;
  mediaRef: (element: MediaElement | null) => void;
  visible: boolean;
  paused: boolean;
  position: number;
  duration: number;
  error: string;
  toggle: () => void;
  seek: (value: number) => void;
  handlers: MediaPlaybackHandlers;
}

export function usePlaybackLifecycle<MediaElement extends HTMLMediaElement>({
  nodeID,
  media,
  failureMessage,
  onElement,
  initialVisible = false,
  surfaceRef,
}: {
  nodeID: string;
  media: MediaPreview;
  failureMessage: string;
  onElement?: (element: MediaElement | null) => void;
  initialVisible?: boolean;
  surfaceRef?: RefObject<HTMLDivElement | null>;
}): PlaybackLifecycle<MediaElement> {
  const internalSurface = useRef<HTMLDivElement>(null);
  const surface = surfaceRef ?? internalSurface;
  const [visible, setVisible] = useState(initialVisible);
  const [focusSuspended, setFocusSuspended] = useState(false);
  const [selectionSuspended, setSelectionSuspended] = useState(false);
  const {
    suspended: suspensionActive,
    selectedNodeStore,
    arbitrator,
    registerFocusListener,
    registerPauseHandler,
  } = useContext(PlaybackSuspensionContext);
  const previousSelectedRef = useRef(selectedNodeStore.getState().selectedNodeID);
  const activeConsumer = useMediaConsumers(media.media_url);
  const player = useManagedMediaElement(media.media_url, visible || activeConsumer);
  const playback = useMediaPlayback({
    mode: { kind: "coordinated", id: nodeID, arbitrator },
    elementRef: player,
    mediaURL: media.media_url,
    durationMs: media.duration_ms,
    failureMessage,
  });

  const mediaRef = useCallback(
    (element: MediaElement | null) => {
      player.current = element;
      onElement?.(element);
    },
    [onElement, player],
  );

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry?.isIntersecting ?? false);
    });
    if (surface.current) observer.observe(surface.current);
    return () => observer.disconnect();
  }, [surface]);

  useEffect(() => registerFocusListener(setFocusSuspended), [registerFocusListener]);

  useEffect(
    () => registerPauseHandler(() => player.current?.pause()),
    [player, registerPauseHandler],
  );

  useEffect(() => {
    const syncSelection = () => {
      const previous = previousSelectedRef.current;
      const selected = selectedNodeStore.getState().selectedNodeID;
      previousSelectedRef.current = selected;
      if (selected === null || selected === nodeID) {
        setSelectionSuspended(false);
        return;
      }
      if (previous !== selected) {
        setSelectionSuspended(true);
      }
    };
    const unsubscribe = selectedNodeStore.subscribe(syncSelection);
    syncSelection();
    return unsubscribe;
  }, [nodeID, selectedNodeStore]);

  const anotherNodePlaying = useStore(
    arbitrator.store,
    (state) => state.playingID !== null && state.playingID !== nodeID,
  );
  const suspended = suspensionActive || focusSuspended || selectionSuspended || anotherNodePlaying;

  useEffect(() => {
    if (!visible || suspended) player.current?.pause();
  }, [player, suspended, visible]);

  const toggle = useCallback(() => {
    const element = player.current;
    if (!element) return;
    if (element.paused) setSelectionSuspended(false);
    playback.toggle();
  }, [playback.toggle, player]);

  const handlers = useMemo(
    () => ({
      ...playback.handlers,
      onPlay: () => {
        setSelectionSuspended(false);
        playback.handlers.onPlay();
      },
    }),
    [playback.handlers],
  );

  return {
    surface,
    mediaRef,
    visible,
    paused: playback.paused,
    position: playback.position,
    duration: playback.duration,
    error: playback.error,
    toggle,
    seek: playback.seek,
    handlers,
  };
}
