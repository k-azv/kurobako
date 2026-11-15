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
import {
  mediaElementErrorMessage,
  mediaPlaybackErrorMessage,
} from "../../mediaAssets";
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
  const [selectionSuspended, setSelectionSuspended] = useState(false);
  const {
    suspended: suspensionActive,
    selectedNodeID,
    playingNodeID,
    startPlayback,
    reportPlayback,
    finishPlayback,
  } = useContext(PlaybackSuspensionContext);
  const previousSelectedRef = useRef(selectedNodeID);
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
    player.current?.pause();
    setDuration(media.duration_ms / 1000);
    setPosition(0);
    setPaused(true);
    setError("");
    finishPlayback(nodeID);
  }, [finishPlayback, media.duration_ms, media.media_url, nodeID, player]);

  useEffect(
    () => () => {
      finishPlayback(nodeID);
    },
    [finishPlayback, nodeID],
  );

  useEffect(() => {
    const updateFocusSuspension = (event: FocusEvent) => {
      // focusout 的 relatedTarget 才是当前焦点去向，activeElement 此时可能仍是旧元素
      const target =
        event.type === "focusin" ? event.target : event.relatedTarget;
      setFocusSuspended(
        target instanceof Element &&
          !target.closest(".volume-control") &&
          Boolean(target.closest(suspendedFocusTargets)),
      );
    };
    document.addEventListener("focusin", updateFocusSuspension);
    document.addEventListener("focusout", updateFocusSuspension);
    return () => {
      document.removeEventListener("focusin", updateFocusSuspension);
      document.removeEventListener("focusout", updateFocusSuspension);
    };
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

  const anotherNodePlaying =
    playingNodeID !== null && playingNodeID !== nodeID;
  const suspended =
    suspensionActive || focusSuspended || selectionSuspended || anotherNodePlaying;

  useEffect(() => {
    if (!visible || suspended) player.current?.pause();
  }, [player, suspended, visible]);

  const toggle = useCallback(() => {
    const element = player.current;
    if (!element) return;
    if (element.paused) {
      setSelectionSuspended(false);
      startPlayback(nodeID);
      void element
        .play()
        .then(() => setError(""))
        .catch((cause) => {
          finishPlayback(nodeID);
          if (cause instanceof DOMException && cause.name === "AbortError") {
            setPaused(element.paused);
            return;
          }
          setPaused(true);
          setError(mediaPlaybackErrorMessage(cause, failureMessage));
        });
    } else {
      element.pause();
      finishPlayback(nodeID);
    }
  }, [failureMessage, finishPlayback, nodeID, player, startPlayback]);

  const seek = useCallback((value: number) => {
    if (player.current) player.current.currentTime = value;
    setPosition(value);
  }, [player]);

  const handlers = useMemo(
    () => ({
      onPlay: () => {
        setPaused(false);
        setSelectionSuspended(false);
        setError("");
        reportPlayback(nodeID);
      },
      onPause: () => {
        setPaused(true);
        finishPlayback(nodeID);
      },
      onEnded: () => {
        setPaused(true);
        finishPlayback(nodeID);
      },
      onError: (event: SyntheticEvent<HTMLMediaElement>) => {
        setPaused(true);
        setError(
          mediaElementErrorMessage(event.currentTarget.error, failureMessage),
        );
        finishPlayback(nodeID);
      },
      onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
        setPosition(event.currentTarget.currentTime);
      },
      onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
        const next = event.currentTarget.duration;
        if (Number.isFinite(next) && next > 0) setDuration(next);
        setError("");
      },
      onEmptied: () => {
        setPosition(0);
        setPaused(true);
        finishPlayback(nodeID);
      },
    }),
    [failureMessage, finishPlayback, nodeID, reportPlayback, startPlayback],
  );

  return { surface, mediaRef, visible, paused, position, duration, error, toggle, seek, handlers };
}
