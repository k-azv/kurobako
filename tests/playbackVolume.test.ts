import { describe, expect, test } from "bun:test";
import {
  applyPlaybackVolume,
  createPlaybackVolumeStore,
  DEFAULT_PLAYBACK_VOLUME_PCT,
  effectivePlaybackVolumePct,
  parsePlaybackVolume,
  PLAYBACK_VOLUME_STORAGE_KEY,
  playbackVolumeToGain,
  type VolumeStorage,
} from "@/features/media/playbackVolume";

function memoryStorage(initial: Record<string, string> = {}): VolumeStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
  };
}

describe("playbackVolume", () => {
  test("computes perceptual quadratic attenuation curve and clamps inputs", () => {
    expect(DEFAULT_PLAYBACK_VOLUME_PCT).toBe(50);
    expect(playbackVolumeToGain(50)).toBe(0.25);
    expect(playbackVolumeToGain(0)).toBe(0);
    expect(playbackVolumeToGain(100)).toBe(1);
    expect(playbackVolumeToGain(25)).toBeCloseTo(0.0625, 10);
    expect(playbackVolumeToGain(-12)).toBe(0);
    expect(playbackVolumeToGain(180)).toBe(1);
    expect(playbackVolumeToGain(Number.NaN)).toBe(0.25);
  });

  test("parses stored volume defensively", () => {
    expect(parsePlaybackVolume(null)).toEqual({ sliderPct: 50, muted: false });
    expect(parsePlaybackVolume("not-json")).toEqual({
      sliderPct: 50,
      muted: false,
    });
    expect(parsePlaybackVolume("[]")).toEqual({ sliderPct: 50, muted: false });
    expect(
      parsePlaybackVolume(JSON.stringify({ sliderPct: 142.6, muted: true })),
    ).toEqual({ sliderPct: 100, muted: true });
    expect(
      parsePlaybackVolume(JSON.stringify({ sliderPct: -9, muted: "yes" })),
    ).toEqual({ sliderPct: 0, muted: false });
    expect(
      parsePlaybackVolume(JSON.stringify({ sliderPct: "bad", muted: true })),
    ).toEqual({ sliderPct: 50, muted: true });
  });

  test("preserves mute orthogonality and auto-unmutes when adjusted above zero", () => {
    const storage = memoryStorage();
    const store = createPlaybackVolumeStore(storage);

    expect(store.getSnapshot()).toEqual({ sliderPct: 50, muted: false });
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(50);

    store.setSliderPct(72);
    expect(store.getSnapshot()).toEqual({ sliderPct: 72, muted: false });
    expect(
      parsePlaybackVolume(storage.getItem(PLAYBACK_VOLUME_STORAGE_KEY)),
    ).toEqual({ sliderPct: 72, muted: false });

    // Muting keeps sliderPct intact and restores it on unmute
    store.toggleMuted();
    expect(store.getSnapshot()).toEqual({ sliderPct: 72, muted: true });
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(0);

    store.toggleMuted();
    expect(store.getSnapshot()).toEqual({ sliderPct: 72, muted: false });
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(72);

    // Stepping while muted adjusts from the pre-mute sliderPct and unmutes above 0
    store.toggleMuted();
    store.stepSliderPct(5);
    expect(store.getSnapshot()).toEqual({ sliderPct: 77, muted: false });

    // Stepping down while muted adjusts from pre-mute sliderPct and unmutes when result stays above 0
    store.setSliderPct(40);
    store.toggleMuted();
    store.stepSliderPct(-5);
    expect(store.getSnapshot()).toEqual({ sliderPct: 35, muted: false });

    // Stepping down to 0 from muted state stays muted at 0, while stepping up from 0 unmutes to 5
    store.setSliderPct(5);
    store.toggleMuted();
    store.stepSliderPct(-5);
    expect(store.getSnapshot()).toEqual({ sliderPct: 0, muted: true });
    store.stepSliderPct(5);
    expect(store.getSnapshot()).toEqual({ sliderPct: 5, muted: false });

    // Setting slider to 0 without muting keeps muted false
    store.setMuted(false);
    store.setSliderPct(0);
    expect(store.getSnapshot()).toEqual({ sliderPct: 0, muted: false });
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(0);

    // Reopening from persisted storage restores state
    store.setSliderPct(64);
    store.toggleMuted();
    const reloaded = createPlaybackVolumeStore(storage);
    expect(reloaded.getSnapshot()).toEqual({ sliderPct: 64, muted: true });
  });

  test("handles unavailable or throwing storage and notifies subscribers only on changes", () => {
    const throwingStorage: VolumeStorage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
    };
    const store = createPlaybackVolumeStore(throwingStorage);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    const first = store.getSnapshot();
    store.setSliderPct(50);
    expect(store.getSnapshot()).toBe(first);
    expect(notifications).toBe(0);

    store.setSliderPct(35);
    expect(notifications).toBe(1);
    expect(store.getSnapshot()).toEqual({ sliderPct: 35, muted: false });

    unsubscribe();
    store.toggleMuted();
    expect(notifications).toBe(1);
    expect(createPlaybackVolumeStore(null).getSnapshot()).toEqual({
      sliderPct: 50,
      muted: false,
    });
  });
});

describe("playbackVolume", () => {

  test("defers storage writes during pointer drags until persist is called", () => {
    let setCalls = 0;
    const base = memoryStorage();
    const countedStorage: VolumeStorage = {
      getItem: (key) => base.getItem(key),
      setItem: (key, value) => {
        setCalls += 1;
        base.setItem(key, value);
      },
    };
    const store = createPlaybackVolumeStore(countedStorage);
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.setSliderPct(60, { persist: false });
    store.setSliderPct(65, { persist: false });
    expect(store.getSnapshot()).toEqual({ sliderPct: 65, muted: false });
    expect(notifications).toBe(2);
    expect(setCalls).toBe(0);
    expect(base.getItem(PLAYBACK_VOLUME_STORAGE_KEY)).toBeNull();

    store.persist();
    expect(setCalls).toBe(1);
    expect(parsePlaybackVolume(base.getItem(PLAYBACK_VOLUME_STORAGE_KEY))).toEqual({
      sliderPct: 65,
      muted: false,
    });

    // Redundant persist without changes does not write again
    store.persist();
    expect(setCalls).toBe(1);

    // Discrete operations persist immediately
    store.stepSliderPct(5);
    expect(setCalls).toBe(2);
    store.toggleMuted();
    expect(setCalls).toBe(3);
  });

  test("applies gain, muted flags, low-volume steps, and zeroing precisely", () => {
    const mockElement = { volume: 1, muted: false } as HTMLMediaElement;
    applyPlaybackVolume(mockElement, { sliderPct: 50, muted: false });
    expect(mockElement.volume).toBe(0.25);
    expect(mockElement.muted).toBe(false);

    applyPlaybackVolume(mockElement, { sliderPct: 80, muted: true });
    expect(mockElement.volume).toBeCloseTo(0.64, 10);
    expect(mockElement.muted).toBe(true);

    // Low-volume steps (1% -> 0.0001, 3% -> 0.0009) and 3% -> 0% must write accurately
    applyPlaybackVolume(mockElement, { sliderPct: 0, muted: false });
    expect(mockElement.volume).toBe(0);

    applyPlaybackVolume(mockElement, { sliderPct: 1, muted: false });
    expect(mockElement.volume).toBeCloseTo(0.0001, 10);

    applyPlaybackVolume(mockElement, { sliderPct: 0, muted: false });
    expect(mockElement.volume).toBe(0);

    applyPlaybackVolume(mockElement, { sliderPct: 3, muted: false });
    expect(mockElement.volume).toBeCloseTo(0.0009, 10);

    applyPlaybackVolume(mockElement, { sliderPct: 0, muted: false });
    expect(mockElement.volume).toBe(0);

    // Retries once if first write is discarded while pipeline settles
    let actualVolume = 0;
    let writes = 0;
    const flakyElement = {
      muted: false,
      get volume() {
        return actualVolume;
      },
      set volume(next: number) {
        writes += 1;
        if (writes > 1) {
          actualVolume = next;
        }
      },
    } as unknown as HTMLMediaElement;

    applyPlaybackVolume(flakyElement, { sliderPct: 3, muted: false });
    expect(writes).toBe(2);
    expect(flakyElement.volume).toBeCloseTo(0.0009, 10);
  });
});
