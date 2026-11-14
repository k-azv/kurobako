import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import type { MediaPreview } from "../../mygo";
import { useManagedMediaElement } from "../../useManagedMediaElement";
import { useMediaConsumers } from "../../mediaConsumers";
import { PlaybackSuspensionContext } from "./contexts";

const suspendedFocusTargets =
  ".node-configuration, .canvas-toolbar, .hud-pill, .task-trigger, .canvas-zoom-controls, [role='dialog'], [role='menu'], .ui-popover, input, textarea, select, [contenteditable='true']";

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
}) {
  const surface = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(true);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(media.duration_ms / 1000);
  const [error, setError] = useState("");
  const [focusSuspended, setFocusSuspended] = useState(false);
  const suspension = useContext(PlaybackSuspensionContext);
  const activeConsumer = useMediaConsumers(media.media_url);
  const player = useManagedMediaElement(media.media_url, visible || activeConsumer);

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

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      setFocusSuspended(
        target instanceof Element && Boolean(target.closest(suspendedFocusTargets)),
      );
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  useEffect(() => {
    const pause = () => player.current?.pause();
    const onVisibilityChange = () => {
      if (document.hidden) pause();
    };
    window.addEventListener("blur", pause);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", pause);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [player]);

  const selectionSuspended =
    suspension.selectedNodeID !== null && suspension.selectedNodeID !== nodeID;
  const suspended = suspension.suspended || focusSuspended || selectionSuspended;

  useEffect(() => {
    if (!visible || suspended) player.current?.pause();
  }, [player, suspended, visible]);

  const toggle = useCallback(() => {
    const element = player.current;
    if (!element) return;
    if (element.paused) {
      void element
        .play()
        .then(() => setError(""))
        .catch((cause) => setError(errorMessage(cause, failureMessage)));
    } else {
      element.pause();
    }
  }, [failureMessage, player]);

  const seek = useCallback((value: number) => {
    if (player.current) player.current.currentTime = value;
    setPosition(value);
  }, [player]);

  const handlers = useMemo(
    () => ({
      onPlay: () => setPaused(false),
      onPause: () => setPaused(true),
      onEnded: () => setPaused(true),
      onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
        setPosition(event.currentTarget.currentTime);
      },
      onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
        const next = event.currentTarget.duration;
        if (Number.isFinite(next) && next > 0) setDuration(next);
      },
      onEmptied: () => {
        setPosition(0);
        setPaused(true);
      },
    }),
    [],
  );

  return { surface, mediaRef, visible, paused, position, duration, error, toggle, seek, handlers };
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
