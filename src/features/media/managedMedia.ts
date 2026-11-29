import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { applyPlaybackVolume, usePlaybackVolume } from "./playbackVolume";

const consumers = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

// Each registration belongs to one active viewer and must be released on close.
export function registerMediaConsumer(url: string): () => void {
  const identity = Symbol();
  const entries = consumers.get(url) ?? new Set<symbol>();
  entries.add(identity);
  consumers.set(url, entries);
  notify();
  return () => {
    entries.delete(identity);
    if (!entries.size) consumers.delete(url);
    notify();
  };
}

export function useMediaConsumers(url: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => (consumers.get(url)?.size ?? 0) > 0,
  );
}

export function useManagedMediaElement(
  url: string,
  active: boolean,
  target?: HTMLMediaElement | null,
): RefObject<HTMLMediaElement | null> {
  const player = useRef<HTMLMediaElement | null>(null);
  const volumeState = usePlaybackVolume();

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element || !active) return;
    element.src = url;
    element.load();
    return () => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [url, active, target]);

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element) return;
    applyPlaybackVolume(element, volumeState);
  }, [url, active, target, volumeState]);

  return player;
}
