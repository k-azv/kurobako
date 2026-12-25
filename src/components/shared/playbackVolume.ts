import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

export const DEFAULT_PLAYBACK_VOLUME_PCT = 50;
export const PLAYBACK_VOLUME_STORAGE_KEY = "kurobako.playback-volume";

export interface PlaybackVolumeState {
  readonly sliderPct: number;
  readonly muted: boolean;
}

export type VolumeStorage = Pick<Storage, "getItem" | "setItem">;

const VOLUME_WRITE_TOLERANCE = 1e-6;

function defaultPlaybackVolumeState(): PlaybackVolumeState {
  return { sliderPct: DEFAULT_PLAYBACK_VOLUME_PCT, muted: false };
}

function clampVolumePct(value: number, fallback = DEFAULT_PLAYBACK_VOLUME_PCT): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

// Perceptual quadratic curve: 50% maps to element.volume = 0.25 (~ -12 dB)
export function playbackVolumeToGain(sliderPct: number): number {
  const normalized = clampVolumePct(sliderPct) / 100;
  return Math.min(1, Math.max(0, normalized * normalized));
}

export function effectivePlaybackVolumePct(state: PlaybackVolumeState): number {
  return state.muted ? 0 : state.sliderPct;
}

function needsVolumeWrite(currentVolume: number, nextVolume: number): boolean {
  if (nextVolume === 0) {
    return currentVolume !== 0;
  }
  return Math.abs(currentVolume - nextVolume) > VOLUME_WRITE_TOLERANCE;
}

export function applyPlaybackGain(element: HTMLMediaElement, gain: number, muted: boolean): void {
  const nextVolume = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : 0;
  if (needsVolumeWrite(element.volume, nextVolume)) {
    element.volume = nextVolume;
    // WebKitGTK/GStreamer audio elements can discard the first write while pipeline state settles; retry once if read-back still differs
    if (needsVolumeWrite(element.volume, nextVolume)) {
      element.volume = nextVolume;
    }
  }
  if (element.muted !== muted) {
    element.muted = muted;
    // Retry once when WebKitGTK/GStreamer discards the initial muted assignment before pipeline ready
    if (element.muted !== muted) {
      element.muted = muted;
    }
  }
}

export function applyPlaybackVolumeWithGain(
  element: HTMLMediaElement,
  state: PlaybackVolumeState,
  gainMultiplier: number,
): void {
  const clampedMultiplier = Number.isFinite(gainMultiplier)
    ? Math.min(1, Math.max(0, gainMultiplier))
    : 1;
  applyPlaybackGain(
    element,
    playbackVolumeToGain(state.sliderPct) * clampedMultiplier,
    state.muted,
  );
}

export function applyPlaybackVolume(element: HTMLMediaElement, state: PlaybackVolumeState): void {
  applyPlaybackGain(element, playbackVolumeToGain(state.sliderPct), state.muted);
}

export function parsePlaybackVolume(raw: string | null): PlaybackVolumeState {
  if (!raw) {
    return defaultPlaybackVolumeState();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaultPlaybackVolumeState();
    }
    const record = parsed as Record<string, unknown>;
    const sliderPct =
      typeof record.sliderPct === "number"
        ? clampVolumePct(record.sliderPct)
        : DEFAULT_PLAYBACK_VOLUME_PCT;
    const muted = typeof record.muted === "boolean" ? record.muted : false;
    return { sliderPct, muted };
  } catch {
    return defaultPlaybackVolumeState();
  }
}

function readStoredVolume(storage: VolumeStorage | null): PlaybackVolumeState {
  if (!storage) {
    return defaultPlaybackVolumeState();
  }
  try {
    return parsePlaybackVolume(storage.getItem(PLAYBACK_VOLUME_STORAGE_KEY));
  } catch {
    return defaultPlaybackVolumeState();
  }
}

function writeStoredVolume(storage: VolumeStorage | null, state: PlaybackVolumeState): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(PLAYBACK_VOLUME_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or security restrictions without breaking playback
  }
}

function defaultStorage(): VolumeStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

interface SetSliderPctOptions {
  readonly persist?: boolean;
}

export interface PlaybackVolumeStore {
  getSnapshot(): PlaybackVolumeState;
  subscribe(listener: () => void): () => void;
  setSliderPct(nextPct: number, options?: SetSliderPctOptions): void;
  stepSliderPct(delta: number): void;
  toggleMuted(): void;
  setMuted(muted: boolean): void;
  persist(): void;
  reloadFromStorage(): void;
}

export function createPlaybackVolumeStore(
  storage: VolumeStorage | null = defaultStorage(),
): PlaybackVolumeStore {
  let current: PlaybackVolumeState = readStoredVolume(storage);
  let dirty = false;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const persist = () => {
    if (!dirty) {
      return;
    }
    writeStoredVolume(storage, current);
    dirty = false;
  };

  const commit = (next: PlaybackVolumeState, shouldPersist = true) => {
    if (next.sliderPct !== current.sliderPct || next.muted !== current.muted) {
      current = next;
      dirty = true;
      notify();
    }
    if (shouldPersist) {
      persist();
    }
  };

  const setLevel = (nextPct: number, shouldPersist: boolean) => {
    if (!Number.isFinite(nextPct)) {
      return;
    }
    const sliderPct = clampVolumePct(nextPct, current.sliderPct);
    const muted = sliderPct > 0 ? false : current.muted;
    commit({ sliderPct, muted }, shouldPersist);
  };

  return {
    getSnapshot: (): PlaybackVolumeState => current,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSliderPct: (nextPct: number, options?: SetSliderPctOptions): void => {
      setLevel(nextPct, options?.persist ?? true);
    },
    stepSliderPct: (delta: number): void => {
      if (!Number.isFinite(delta) || delta === 0) {
        return;
      }
      const base = current.sliderPct;
      setLevel(base + delta, true);
    },
    toggleMuted: (): void => {
      commit({ sliderPct: current.sliderPct, muted: !current.muted }, true);
    },
    setMuted: (muted: boolean): void => {
      commit({ sliderPct: current.sliderPct, muted }, true);
    },
    persist,
    reloadFromStorage: (): void => {
      const next = readStoredVolume(storage);
      dirty = false;
      if (next.sliderPct !== current.sliderPct || next.muted !== current.muted) {
        current = next;
        notify();
      }
    },
  };
}

const defaultStore = createPlaybackVolumeStore();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === PLAYBACK_VOLUME_STORAGE_KEY) {
      defaultStore.reloadFromStorage();
    }
  });
}

const defaultVolumeZustand = createStore<PlaybackVolumeState>(() => defaultStore.getSnapshot());
defaultStore.subscribe(() => {
  defaultVolumeZustand.setState(defaultStore.getSnapshot());
});

export const setPlaybackVolumePct = defaultStore.setSliderPct;
export const stepPlaybackVolume = defaultStore.stepSliderPct;
export const togglePlaybackMuted = defaultStore.toggleMuted;
export const persistPlaybackVolume = defaultStore.persist;

export function usePlaybackVolume(): PlaybackVolumeState {
  return useStore(defaultVolumeZustand);
}
