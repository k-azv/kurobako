import { useEffect, useRef, type RefObject } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { applyPlaybackVolume, usePlaybackVolume } from "./playbackVolume";

interface MediaConsumerState {
  readonly counts: Readonly<Record<string, number>>;
}

const consumers = new Map<string, Set<symbol>>();
const consumerStore = createStore<MediaConsumerState>(() => ({ counts: {} }));

function publishConsumerCount(url: string, count: number): void {
  const current = consumerStore.getState().counts;
  if ((current[url] ?? 0) === count) return;
  const next = { ...current };
  if (count > 0) next[url] = count;
  else delete next[url];
  consumerStore.setState({ counts: next });
}

export function registerMediaConsumer(url: string): () => void {
  const identity = Symbol();
  const entries = consumers.get(url) ?? new Set<symbol>();
  entries.add(identity);
  consumers.set(url, entries);
  publishConsumerCount(url, entries.size);
  return () => {
    entries.delete(identity);
    if (!entries.size) consumers.delete(url);
    publishConsumerCount(url, entries.size);
  };
}

export function useMediaConsumers(url: string): boolean {
  return useStore(consumerStore, (state) => (state.counts[url] ?? 0) > 0);
}

export function useManagedMediaSource(
  url: string,
  active: boolean,
  target?: HTMLMediaElement | null,
): RefObject<HTMLMediaElement | null> {
  const player = useRef<HTMLMediaElement | null>(null);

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

  return player;
}

export function useManagedMediaElement(
  url: string,
  active: boolean,
  target?: HTMLMediaElement | null,
): RefObject<HTMLMediaElement | null> {
  const player = useManagedMediaSource(url, active, target);
  const volumeState = usePlaybackVolume();

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element) return;
    applyPlaybackVolume(element, volumeState);
  }, [url, active, target, player, volumeState]);

  return player;
}
