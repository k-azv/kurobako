import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { MediaPreview } from "../../mygo";
import type { MediaPlaybackHandlers } from "../../mediaPlayback";
import { useManagedMediaElement } from "../../useManagedMediaElement";
import { useMediaConsumers } from "../../mediaConsumers";
import { useMediaPlayback } from "../../useMediaPlayback";
import { PlaybackSuspensionContext } from "./contexts";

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
}: {
  nodeID: string;
  media: MediaPreview;
  failureMessage: string;
  onElement?: (element: MediaElement | null) => void;
}): PlaybackLifecycle<MediaElement> {
  const surface = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [focusSuspended, setFocusSuspended] = useState(false);
  const [selectionSuspended, setSelectionSuspended] = useState(false);
  const {
    suspended: suspensionActive,
    selectedNodeID,
    arbitrator,
    registerFocusListener,
    registerPauseHandler,
  } = useContext(PlaybackSuspensionContext);
  const previousSelectedRef = useRef(selectedNodeID);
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
  }, []);

  useEffect(() => registerFocusListener(setFocusSuspended), [registerFocusListener]);

  useEffect(
    () => registerPauseHandler(() => player.current?.pause()),
    [player, registerPauseHandler],
  );

  useEffect(() => {
    const previous = previousSelectedRef.current;
    previousSelectedRef.current = selectedNodeID;
    if (selectedNodeID === null || selectedNodeID === nodeID) {
      setSelectionSuspended(false);
      return;
    }
    if (previous !== selectedNodeID) {
      setSelectionSuspended(true);
    }
  }, [nodeID, selectedNodeID]);

  const anotherNodePlaying = useSyncExternalStore(arbitrator.subscribe, () => {
    const active = arbitrator.getPlayingID();
    return active !== null && active !== nodeID;
  });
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
