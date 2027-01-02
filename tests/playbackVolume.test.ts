import { describe, expect, test } from "bun:test";
import { bindVolumeRealign } from "@/components/shared/managedMedia";
import {
  applyPlaybackGain,
  applyPlaybackVolume,
  applyPlaybackVolumeWithGain,
  createPlaybackVolumeStore,
  DEFAULT_PLAYBACK_VOLUME_PCT,
  effectivePlaybackVolumePct,
  parsePlaybackVolume,
  PLAYBACK_VOLUME_STORAGE_KEY,
  playbackVolumeToGain,
  type VolumeStorage,
} from "@/components/shared/playbackVolume";

function memoryStorage(
  initial: Record<string, string> = {},
): VolumeStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, val) => void data.set(key, val),
  };
}
const pv = (sliderPct: number, muted: boolean) => ({ sliderPct, muted });
const readStored = (storage: VolumeStorage) =>
  parsePlaybackVolume(storage.getItem(PLAYBACK_VOLUME_STORAGE_KEY));

describe("playbackVolume", () => {
  test("computes quadratic gain curve, clamps inputs, and parses stored volume defensively", () => {
    expect(DEFAULT_PLAYBACK_VOLUME_PCT).toBe(50);
    for (const [pct, gain] of [
      [50, 0.25],
      [0, 0],
      [100, 1],
      [25, 0.0625],
      [-12, 0],
      [180, 1],
      [Number.NaN, 0.25],
    ] as const)
      expect(playbackVolumeToGain(pct)).toBeCloseTo(gain, 10);
    for (const [raw, sliderPct, muted] of [
      [null, 50, false],
      ["not-json", 50, false],
      ["[]", 50, false],
      [JSON.stringify(pv(142.6, true)), 100, true],
      [JSON.stringify({ sliderPct: -9, muted: "yes" }), 0, false],
      [JSON.stringify({ sliderPct: "bad", muted: true }), 50, true],
    ] as const)
      expect(parsePlaybackVolume(raw)).toEqual(pv(sliderPct, muted));
  });

  test("preserves mute orthogonality, auto-unmutes above zero, and restores persisted state", () => {
    const storage = memoryStorage();
    const store = createPlaybackVolumeStore(storage);
    expect(store.getSnapshot()).toEqual(pv(50, false));
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(50);

    store.setSliderPct(72);
    expect(readStored(storage)).toEqual(pv(72, false));
    store.toggleMuted();
    expect(store.getSnapshot()).toEqual(pv(72, true));
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(0);
    store.toggleMuted();
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(72);

    store.toggleMuted();
    store.stepSliderPct(5);
    expect(store.getSnapshot()).toEqual(pv(77, false));

    store.setSliderPct(40);
    store.toggleMuted();
    store.stepSliderPct(-5);
    expect(store.getSnapshot()).toEqual(pv(35, false));

    store.setSliderPct(5);
    store.toggleMuted();
    store.stepSliderPct(-5);
    expect(store.getSnapshot()).toEqual(pv(0, true));
    store.stepSliderPct(5);
    expect(store.getSnapshot()).toEqual(pv(5, false));

    store.setMuted(false);
    store.setSliderPct(0);
    expect(store.getSnapshot()).toEqual(pv(0, false));
    expect(effectivePlaybackVolumePct(store.getSnapshot())).toBe(0);

    store.setSliderPct(64);
    store.toggleMuted();
    expect(createPlaybackVolumeStore(storage).getSnapshot()).toEqual(pv(64, true));
  });

  test("handles throwing/null storage, defers drag writes until persist, and retries flaky element writes", () => {
    const fail = (msg: string) => () => {
      throw new Error(msg);
    };
    const throwingStore = createPlaybackVolumeStore({
      getItem: fail("denied"),
      setItem: fail("quota"),
    });
    let notes = 0;
    const unsub = throwingStore.subscribe(() => void (notes += 1));
    const initial = throwingStore.getSnapshot();
    throwingStore.setSliderPct(50);
    expect(throwingStore.getSnapshot()).toBe(initial);
    expect(notes).toBe(0);
    throwingStore.setSliderPct(35);
    expect(notes).toBe(1);
    unsub();
    throwingStore.toggleMuted();
    expect(notes).toBe(1);
    expect(createPlaybackVolumeStore(null).getSnapshot()).toEqual(pv(50, false));

    let setCalls = 0;
    const base = memoryStorage();
    const dragStore = createPlaybackVolumeStore({
      getItem: (key) => base.getItem(key),
      setItem: (key, val) => ((setCalls += 1), base.setItem(key, val)),
    });
    dragStore.setSliderPct(60, { persist: false });
    dragStore.setSliderPct(65, { persist: false });
    expect(setCalls).toBe(0);
    dragStore.persist();
    dragStore.persist();
    expect(setCalls).toBe(1);
    expect(readStored(base)).toEqual(pv(65, false));
    dragStore.stepSliderPct(5);
    dragStore.toggleMuted();
    expect(setCalls).toBe(3);

    const element = { volume: 1, muted: false } as HTMLMediaElement;
    const cases: Array<[number, boolean, number]> = [
      [50, false, 0.25],
      [80, true, 0.64],
      [0, false, 0],
      [1, false, 0.0001],
      [0, false, 0],
      [3, false, 0.0009],
      [0, false, 0],
    ];
    for (const [sliderPct, muted, gain] of cases) {
      applyPlaybackVolume(element, pv(sliderPct, muted));
      expect(element.volume).toBeCloseTo(gain, 10);
      expect(element.muted).toBe(muted);
    }

    let actualVolume = 0;
    let writes = 0;
    const flaky = { muted: false } as unknown as HTMLMediaElement;
    Object.defineProperty(flaky, "volume", {
      get: () => actualVolume,
      set: (next: number) => {
        if (++writes > 1) actualVolume = next;
      },
    });
    applyPlaybackVolume(flaky, pv(3, false));
    expect(writes).toBe(2);
    expect(flaky.volume).toBeCloseTo(0.0009, 10);

    let gainActualVolume = 0;
    let gainWrites = 0;
    let gainActualMuted = true;
    let muteWrites = 0;
    const flakyGain = {} as unknown as HTMLMediaElement;
    Object.defineProperty(flakyGain, "volume", {
      get: () => gainActualVolume,
      set: (next: number) => {
        if (++gainWrites > 1) gainActualVolume = next;
      },
    });
    Object.defineProperty(flakyGain, "muted", {
      get: () => gainActualMuted,
      set: (next: boolean) => {
        if (++muteWrites > 1) gainActualMuted = next;
      },
    });
    applyPlaybackGain(flakyGain, 0.25 * 0.6, false);
    expect(gainWrites).toBe(2);
    expect(flakyGain.volume).toBeCloseTo(0.15, 10);
    expect(muteWrites).toBe(2);
    expect(flakyGain.muted).toBe(false);

    applyPlaybackGain(flakyGain, 1.5, true);
    expect(flakyGain.volume).toBe(1);
    expect(flakyGain.muted).toBe(true);

    applyPlaybackGain(flakyGain, Number.NaN, false);
    expect(flakyGain.volume).toBe(0);
    expect(flakyGain.muted).toBe(false);

    let gainVolume = 1;
    let volGainWrites = 0;
    const flakyVolumeGain = { muted: false } as unknown as HTMLMediaElement;
    Object.defineProperty(flakyVolumeGain, "volume", {
      get: () => gainVolume,
      set: (next: number) => {
        if (++volGainWrites > 1) gainVolume = next;
      },
    });
    applyPlaybackVolumeWithGain(flakyVolumeGain, pv(50, false), 0.5);
    expect(volGainWrites).toBe(2);
    expect(flakyVolumeGain.volume).toBeCloseTo(0.125, 10);
    applyPlaybackVolumeWithGain(flakyVolumeGain, pv(100, true), 0);
    expect(flakyVolumeGain.volume).toBe(0);
    expect(flakyVolumeGain.muted).toBe(true);
    applyPlaybackVolumeWithGain(flakyVolumeGain, pv(50, false), 2.5);
    expect(flakyVolumeGain.volume).toBeCloseTo(0.25, 10);
    applyPlaybackVolumeWithGain(flakyVolumeGain, pv(50, false), -0.4);
    expect(flakyVolumeGain.volume).toBe(0);
  });

  test("realigns async stale volumechange rollbacks without overriding muted and caps retries", () => {
    const listeners = new Set<() => void>();
    let currentVolume = 0.49;
    let currentMuted = true;
    let volumeWrites = 0;
    let mutedWrites = 0;
    const element = {
      addEventListener: (type: string, listener: () => void) => {
        if (type === "volumechange") listeners.add(listener);
      },
      removeEventListener: (type: string, listener: () => void) => {
        if (type === "volumechange") listeners.delete(listener);
      },
    } as unknown as HTMLMediaElement;
    Object.defineProperty(element, "volume", {
      get: () => currentVolume,
      set: (next: number) => {
        volumeWrites += 1;
        currentVolume = next;
      },
    });
    Object.defineProperty(element, "muted", {
      get: () => currentMuted,
      set: (next: boolean) => {
        mutedWrites += 1;
        currentMuted = next;
      },
    });
    const emitVolumeChange = () => {
      for (const listener of listeners) listener();
    };

    let state = pv(70, false);
    const binding = bindVolumeRealign(element, () => state);

    // Late GStreamer rollback to 65% (0.4225) realigns to 70% (0.49) without touching muted
    currentVolume = 0.4224932789802551;
    emitVolumeChange();
    expect(currentVolume).toBeCloseTo(0.49, 10);
    expect(currentMuted).toBe(true);
    expect(mutedWrites).toBe(0);
    expect(volumeWrites).toBe(1);

    // Float32 rounding within 1e-4 tolerance does not trigger another write
    currentVolume = 0.49000000953674316;
    emitVolumeChange();
    expect(volumeWrites).toBe(1);

    // Repeated rollbacks stop after 3 total realigns until reset()
    for (let attempt = 0; attempt < 4; attempt += 1) {
      currentVolume = 0.4225;
      emitVolumeChange();
    }
    expect(volumeWrites).toBe(3);
    expect(currentVolume).toBeCloseTo(0.4225, 10);

    // Resetting (e.g. on volumeState/url/active change) restores retry budget
    state = pv(80, false);
    binding.reset();
    currentVolume = 0.49;
    emitVolumeChange();
    expect(volumeWrites).toBe(4);
    expect(currentVolume).toBeCloseTo(0.64, 10);

    binding.cleanup();
    currentVolume = 0.25;
    emitVolumeChange();
    expect(volumeWrites).toBe(4);
  });
});
