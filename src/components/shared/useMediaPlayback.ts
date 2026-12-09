import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { mediaElementErrorMessage, mediaPlaybackErrorMessage } from "@/lib/mediaAssets";
import {
  createMediaPlaybackController,
  type MediaElementLike,
  type MediaPlaybackErrorFormatters,
  type MediaPlaybackHandlers,
  type PlaybackMode,
} from "@/lib/mediaPlayback";

export interface UseMediaPlaybackOptions {
  mode: PlaybackMode;
  target?: MediaElementLike | null;
  elementRef?: { readonly current: MediaElementLike | null };
  mediaURL: string;
  durationMs: number;
  failureMessage: string;
}

export interface UseMediaPlaybackResult {
  paused: boolean;
  position: number;
  duration: number;
  error: string;
  toggle: () => void;
  seek: (value: number) => void;
  setError: (message: string) => void;
  handlers: MediaPlaybackHandlers;
}

const browserErrorFormatters: MediaPlaybackErrorFormatters = {
  formatPlaybackError: mediaPlaybackErrorMessage,
  formatElementError: (error, fallback) =>
    mediaElementErrorMessage(error as MediaError | null, fallback),
  isAbortError: (cause) => cause instanceof DOMException && cause.name === "AbortError",
};

export function useMediaPlayback(options: UseMediaPlaybackOptions): UseMediaPlaybackResult {
  const coordinated = options.mode.kind === "coordinated" ? options.mode : null;
  const arbitrator = coordinated?.arbitrator ?? null;
  const coordinatedID = coordinated?.id ?? null;
  const target = useRef(options.target);
  const elementRef = useRef(options.elementRef);
  const failureMessage = useRef(options.failureMessage);

  useLayoutEffect(() => {
    target.current = options.target;
    elementRef.current = options.elementRef;
    failureMessage.current = options.failureMessage;
  });

  const controller = useMemo(
    () =>
      createMediaPlaybackController({
        getElement: () => {
          const playbackTarget = target.current;
          return playbackTarget !== undefined
            ? playbackTarget
            : (elementRef.current?.current ?? null);
        },
        mode: coordinated ?? { kind: "standalone" },
        initialDurationSeconds: options.durationMs / 1000,
        failureMessage: options.failureMessage,
        getFailureMessage: () => failureMessage.current,
        formatters: browserErrorFormatters,
      }),
    [arbitrator, coordinatedID],
  );

  const [snapshot, setSnapshot] = useState(() => controller.snapshot);

  useEffect(() => {
    setSnapshot(controller.snapshot);
    return controller.subscribe(() => {
      setSnapshot(controller.snapshot);
    });
  }, [controller]);

  useEffect(() => {
    controller.reset(options.durationMs / 1000);
  }, [controller, options.durationMs, options.mediaURL, options.target]);

  useEffect(() => {
    if (arbitrator === null || coordinatedID === null) return;
    return () => arbitrator.finishPlayback(coordinatedID);
  }, [arbitrator, coordinatedID]);

  return {
    paused: snapshot.paused,
    position: snapshot.position,
    duration: snapshot.duration,
    error: snapshot.error,
    toggle: controller.toggle,
    seek: controller.seek,
    setError: controller.setError,
    handlers: controller.handlers,
  };
}
