import { useEffect, useRef, type RefObject } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  applyPlaybackGain,
  applyPlaybackVolume,
  playbackVolumeToGain,
  usePlaybackVolume,
  type PlaybackVolumeState,
} from "./playbackVolume";

const VOLUME_REALIGN_TOLERANCE = 1e-4;
const MAX_VOLUME_REALIGN_ATTEMPTS = 3;

export function bindVolumeRealign(
  element: HTMLMediaElement,
  getVolumeState: () => PlaybackVolumeState,
): { cleanup: () => void; reset: () => void } {
  let attempts = 0;
  // WebKitGTK/GStreamer 在快速拖滑块时可能把上一步的异步 volumechange 晚到回写到 <audio>/<video>，
  // 仅靠 React useEffect 单次写入会被旧增益覆盖（media_playback 曾实测停在 0.65²）；
  // 此处监听 volumechange 有界重对齐且不覆写 element.muted，守卫见 tests/playbackVolume.test.ts
  const onVolumeChange = () => {
    const expectedGain = playbackVolumeToGain(getVolumeState().sliderPct);
    if (
      Math.abs(element.volume - expectedGain) <= VOLUME_REALIGN_TOLERANCE ||
      attempts >= MAX_VOLUME_REALIGN_ATTEMPTS
    ) {
      return;
    }
    attempts += 1;
    applyPlaybackGain(element, expectedGain, element.muted);
  };
  element.addEventListener("volumechange", onVolumeChange);
  return {
    cleanup: () => element.removeEventListener("volumechange", onVolumeChange),
    reset: () => {
      attempts = 0;
    },
  };
}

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
  const volumeStateRef = useRef(volumeState);
  const resetRealignRef = useRef<(() => void) | null>(null);
  volumeStateRef.current = volumeState;

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element) return;
    resetRealignRef.current?.();
    applyPlaybackVolume(element, volumeState);
  }, [url, active, target, player, volumeState]);

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element || !active) {
      resetRealignRef.current = null;
      return;
    }
    const binding = bindVolumeRealign(element, () => volumeStateRef.current);
    resetRealignRef.current = binding.reset;
    return () => {
      binding.cleanup();
      if (resetRealignRef.current === binding.reset) {
        resetRealignRef.current = null;
      }
    };
  }, [url, active, target, player]);

  return player;
}
