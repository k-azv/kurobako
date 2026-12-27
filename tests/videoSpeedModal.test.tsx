import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  canSpeedVideoSource,
  formatSpeedMultiplier,
} from "@/components/shared/videoSpeed";
import {
  playbackVolumeToGain,
  setPlaybackVolumePct,
  togglePlaybackMuted,
} from "@/components/shared/playbackVolume";
import { VideoSpeedModal } from "@/features/video-editor/VideoSpeedModal";
import {
  computeExpectedOutputMs,
  formatSpeedInput,
  mapOutputTimeToSource,
  parseSpeedInput,
  validateVideoSpeedParams,
} from "@/features/video-editor/videoSpeedModel";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
  setPlaybackVolumePct(50);
  if (globalThis.localStorage?.getItem("kurobako.playback-volume")?.includes('"muted":true')) {
    togglePlaybackMuted();
  }
});

function installVideoMock(video: HTMLVideoElement, durationSeconds = 10) {
  let paused = true;
  let ended = false;
  let seeking = false;
  let currentTime = 0;
  let playbackRate = 1;
  let playCalls = 0;
  let pauseCalls = 0;
  const seekLog: number[] = [];

  Object.defineProperty(video, "duration", {
    configurable: true,
    get: () => durationSeconds,
  });
  Object.defineProperty(video, "paused", {
    configurable: true,
    get: () => paused,
  });
  Object.defineProperty(video, "ended", {
    configurable: true,
    get: () => ended,
  });
  Object.defineProperty(video, "seeking", {
    configurable: true,
    get: () => seeking,
  });
  Object.defineProperty(video, "playbackRate", {
    configurable: true,
    get: () => playbackRate,
    set: (value: number) => {
      playbackRate = value;
    },
  });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
      ended = false;
      seekLog.push(Math.round(value * 1000));
    },
  });
  Object.defineProperty(video, "play", {
    configurable: true,
    value: () => {
      playCalls += 1;
      paused = false;
      ended = false;
      video.dispatchEvent(new Event("play"));
      return Promise.resolve();
    },
  });
  Object.defineProperty(video, "pause", {
    configurable: true,
    value: () => {
      pauseCalls += 1;
      paused = true;
      video.dispatchEvent(new Event("pause"));
    },
  });
  return {
    get paused() {
      return paused;
    },
    get currentTime() {
      return currentTime;
    },
    get playbackRate() {
      return playbackRate;
    },
    get playCalls() {
      return playCalls;
    },
    get pauseCalls() {
      return pauseCalls;
    },
    seekLog,
    setSeeking(value: boolean) {
      seeking = value;
    },
    emitTimeUpdate(seconds: number) {
      currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate"));
    },
    emitSeeked(seconds?: number) {
      if (seconds !== undefined) {
        currentTime = seconds;
      }
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
    },
    emitNaturalEnd() {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      video.dispatchEvent(new Event("pause"));
      video.dispatchEvent(new Event("ended"));
    },
  };
}

function installRafMock() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number): void => {
    callbacks.delete(id);
  };

  return {
    step(timestamp: number) {
      const pending = Array.from(callbacks.values());
      callbacks.clear();
      for (const callback of pending) {
        callback(timestamp);
      }
    },
    get pendingCount() {
      return callbacks.size;
    },
    restore() {
      globalThis.requestAnimationFrame = originalRequest;
      globalThis.cancelAnimationFrame = originalCancel;
    },
  };
}

async function openSpeedModal(overrides: Partial<ComponentProps<typeof VideoSpeedModal>> = {}) {
  const onClose = mock(() => {});
  const onSubmit = mock(async () => {});
  const view = await render(
    <VideoSpeedModal
      open
      sourceURL="/media/shot.mp4"
      sourceName="镜头一.mp4"
      durationMs={10_000}
      onClose={onClose}
      onSubmit={onSubmit}
      {...overrides}
    />,
  );
  await flushMicrotasks(2);
  return { view, onClose, onSubmit };
}

describe("videoSpeed shared contract and pure model", () => {
  test("checks source eligibility for speed/reverse actions", () => {
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "asset-1",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(true);
    expect(
      canSpeedVideoSource({
        kind: "image",
        nodeID: "img-1",
        assetID: "asset-1",
        mediaURL: "/media/still.png",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "",
        assetID: "asset-1",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "",
        mediaURL: "/media/clip.mp4",
      }),
    ).toBe(false);
    expect(
      canSpeedVideoSource({
        kind: "video",
        nodeID: "vid-1",
        assetID: "asset-1",
        mediaURL: "",
      }),
    ).toBe(false);
  });

  test("formats and parses speed multipliers cleanly without floating-point drift", () => {
    expect(formatSpeedMultiplier(25)).toBe("0.25×");
    expect(formatSpeedMultiplier(50)).toBe("0.5×");
    expect(formatSpeedMultiplier(75)).toBe("0.75×");
    expect(formatSpeedMultiplier(100)).toBe("1×");
    expect(formatSpeedMultiplier(150)).toBe("1.5×");
    expect(formatSpeedMultiplier(200)).toBe("2×");
    expect(formatSpeedMultiplier(400)).toBe("4×");
    expect(formatSpeedMultiplier(133)).toBe("1.33×");

    expect(formatSpeedInput(100)).toBe("1");
    expect(formatSpeedInput(150)).toBe("1.5");
    expect(formatSpeedInput(25)).toBe("0.25");

    expect(parseSpeedInput("0.25")).toBe(25);
    expect(parseSpeedInput("1.5×")).toBe(150);
    expect(parseSpeedInput("2x")).toBe(200);
    expect(parseSpeedInput(" 1.33 ")).toBe(133);
    expect(parseSpeedInput("0.1")).toBe(10);
    expect(parseSpeedInput("5")).toBe(500);
    expect(parseSpeedInput("1.234")).toBeNull();
    expect(parseSpeedInput("-1")).toBeNull();
    expect(parseSpeedInput("abc")).toBeNull();
    expect(parseSpeedInput("")).toBeNull();
  });

  test("computes expected output durations and validates all guardrails", () => {
    expect(computeExpectedOutputMs("normal", 100, 10_000)).toBe(10_000);
    expect(computeExpectedOutputMs("normal", 200, 10_000)).toBe(5_000);
    expect(computeExpectedOutputMs("normal", 25, 10_000)).toBe(40_000);
    expect(computeExpectedOutputMs("reverse", 200, 10_000)).toBe(5_000);
    expect(computeExpectedOutputMs("ping_pong", 200, 10_000)).toBe(10_000);
    expect(computeExpectedOutputMs("ping_pong", 150, 3_000)).toBe(4_000);
    expect(computeExpectedOutputMs("normal", 400, 400)).toBe(100);
    expect(computeExpectedOutputMs("normal", 400, 396)).toBe(99);

    expect(validateVideoSpeedParams("normal", 100, 0)).toEqual({
      valid: false,
      reason: "loading",
    });
    expect(validateVideoSpeedParams("normal", 100, 10_000)).toEqual({
      valid: false,
      reason: "unchanged",
    });
    expect(validateVideoSpeedParams("normal", 10, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("normal", 500, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("normal", null, 10_000)).toEqual({
      valid: false,
      reason: "invalid_speed",
    });
    expect(validateVideoSpeedParams("reverse", 100, 60_001)).toEqual({
      valid: false,
      reason: "reverse_too_long",
    });
    expect(validateVideoSpeedParams("ping_pong", 200, 60_001)).toEqual({
      valid: false,
      reason: "reverse_too_long",
    });
    expect(validateVideoSpeedParams("reverse", 100, 60_000)).toEqual({
      valid: true,
      expectedOutputMs: 60_000,
    });
    expect(validateVideoSpeedParams("normal", 200, 60_001)).toEqual({
      valid: true,
      expectedOutputMs: 30_001,
    });
    expect(validateVideoSpeedParams("normal", 400, 396)).toEqual({
      valid: false,
      reason: "output_too_short",
    });
    expect(validateVideoSpeedParams("normal", 400, 400)).toEqual({
      valid: true,
      expectedOutputMs: 100,
    });
  });

  test("maps virtual 1x wall-clock output timeline to source time without double-applying speed", () => {
    // 10s source at 2x reverse finishes at 5s wall clock
    expect(mapOutputTimeToSource(0, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 0,
      sourceTimeMs: 10_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(2_500, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 2_500,
      sourceTimeMs: 5_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(5_000, "reverse", 200, 10_000)).toEqual({
      outputTimeMs: 5_000,
      sourceTimeMs: 0,
      isReverseLeg: true,
    });

    // 10s source at 2x ping-pong turns around at 5s and finishes at 10s wall clock
    expect(mapOutputTimeToSource(0, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 0,
      sourceTimeMs: 0,
      isReverseLeg: false,
    });
    expect(mapOutputTimeToSource(2_500, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 2_500,
      sourceTimeMs: 5_000,
      isReverseLeg: false,
    });
    expect(mapOutputTimeToSource(5_000, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 5_000,
      sourceTimeMs: 10_000,
      isReverseLeg: false,
    });
    expect(mapOutputTimeToSource(7_500, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 7_500,
      sourceTimeMs: 5_000,
      isReverseLeg: true,
    });
    expect(mapOutputTimeToSource(10_000, "ping_pong", 200, 10_000)).toEqual({
      outputTimeMs: 10_000,
      sourceTimeMs: 0,
      isReverseLeg: true,
    });

    // Normal mode at 0.5x stretches 10s source to 20s output
    expect(mapOutputTimeToSource(10_000, "normal", 50, 10_000)).toEqual({
      outputTimeMs: 10_000,
      sourceTimeMs: 5_000,
      isReverseLeg: false,
    });
  });
});

describe("VideoSpeedModal", () => {
  test("opens at normal 1x sync with confirm disabled and unchanged hint, and syncs native playbackRate and coordinated volume/mute", async () => {
    const { view } = await openSpeedModal();
    const video = view.byTestID<HTMLVideoElement>("video-speed-video");
    const media = installVideoMock(video, 10);

    const confirm = view.byTestID<HTMLButtonElement>("video-speed-confirm");
    expect(confirm.disabled).toBe(true);
    expect(view.byTestID("video-speed-unchanged-hint").textContent).toBe(
      activeMessages().videoSpeedUnchangedHint(),
    );
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:10.000",
    );

    // Changing only audio mode to mute while remaining normal 1x stays unchanged/disabled
    await click(view.byTestID("video-speed-audio-mute"));
    expect(confirm.disabled).toBe(true);
    expect(video.muted).toBe(true);

    // Unmute workbench, adjust global volume, and change speed to 2x
    await click(view.byTestID("video-speed-audio-sync"));
    expect(video.muted).toBe(false);
    await act(async () => {
      setPlaybackVolumePct(80);
    });
    expect(video.volume).toBeCloseTo(playbackVolumeToGain(80), 5);
    await click(view.byTestID("video-speed-preset-200"));
    expect(confirm.disabled).toBe(false);
    expect(video.playbackRate).toBe(2);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:05.000",
    );

    // Global mute overrides workbench sync
    await act(async () => {
      togglePlaybackMuted();
    });
    expect(video.muted).toBe(true);
    await act(async () => {
      togglePlaybackMuted();
    });
    expect(video.muted).toBe(false);

    // Native normal playback updates clock using output timeline and resets cleanly on natural end
    await click(view.byTestID("video-speed-play-toggle"));
    expect(media.playCalls).toBe(1);
    await act(async () => {
      media.emitTimeUpdate(5);
    });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:02.500 / 00:10.000 → 00:05.000",
    );
    await act(async () => {
      media.emitNaturalEnd();
    });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:05.000",
    );

    // Reset returns to normal + 1x + sync
    await click(view.byTestID("video-speed-reset"));
    expect(confirm.disabled).toBe(true);
    expect(video.playbackRate).toBe(1);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:10.000",
    );
    await view.unmount();
  });

  test("drives reverse and ping-pong previews at 1x wall clock, skips seeking updates, and mutes/pauses reverse leg", async () => {
    const raf = installRafMock();
    try {
      const { view } = await openSpeedModal({ durationMs: 10_000 });
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      const media = installVideoMock(video, 10);

      // Reverse 10s source at 2x -> expected 5s wall clock
      await click(view.byTestID("video-speed-mode-reverse"));
      await click(view.byTestID("video-speed-preset-200"));
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:10.000 → 00:05.000",
      );
      expect(video.muted).toBe(true);
      expect(Math.round(media.currentTime * 1000)).toBe(10_000);

      await click(view.byTestID("video-speed-play-toggle"));
      expect(media.paused).toBe(true);
      expect(video.muted).toBe(true);
      await act(async () => {
        raf.step(0);
        raf.step(2_500);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:02.500 / 00:10.000 → 00:05.000",
      );
      expect(Math.round(media.currentTime * 1000)).toBe(5_000);

      // While video.seeking is true, currentTime must not be overwritten
      const seeksBefore = media.seekLog.length;
      media.setSeeking(true);
      await act(async () => {
        raf.step(3_500);
      });
      expect(media.seekLog.length).toBe(seeksBefore);
      media.setSeeking(false);

      // First frame after seeking finishes catches up to 3.505s virtual output (2.99s source)
      await act(async () => {
        raf.step(3_505);
      });
      expect(Math.round(media.currentTime * 1000)).toBe(2_990);

      // Below-threshold delta (5ms output = 10ms source < 15ms threshold) must not trigger redundant seeks
      const seeksAfterCatchup = media.seekLog.length;
      await act(async () => {
        raf.step(3_510);
      });
      expect(media.seekLog.length).toBe(seeksAfterCatchup);

      // At 5s wall clock, reverse wraps back to virtual 0 (source 10s)
      await act(async () => {
        raf.step(5_000);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:10.000 → 00:05.000",
      );
      expect(Math.round(media.currentTime * 1000)).toBe(10_000);

      // Ping-pong 10s source at 2x -> turnaround at 5s, finishes/wraps at 10s wall clock
      await click(view.byTestID("video-speed-mode-ping_pong"));
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:10.000 → 00:10.000",
      );
      await click(view.byTestID("video-speed-play-toggle"));
      await act(async () => {
        raf.step(10_000);
        raf.step(12_500);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:02.500 / 00:10.000 → 00:10.000",
      );
      expect(Math.round(media.currentTime * 1000)).toBe(5_000);
      expect(video.muted).toBe(false);

      // Exact turnaround at 5s wall clock
      await act(async () => {
        raf.step(15_000);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:05.000 / 00:10.000 → 00:10.000",
      );
      expect(Math.round(media.currentTime * 1000)).toBe(10_000);

      // Reverse leg at 7.5s wall clock -> source 5s, paused and muted
      await act(async () => {
        raf.step(17_500);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:07.500 / 00:10.000 → 00:10.000",
      );
      expect(Math.round(media.currentTime * 1000)).toBe(5_000);
      expect(media.paused).toBe(true);
      expect(video.muted).toBe(true);

      // Finishes and wraps at 10s wall clock
      await act(async () => {
        raf.step(20_000);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:10.000 → 00:10.000",
      );
      await view.unmount();
    } finally {
      raf.restore();
    }
  });

  test("blocks >60s reverse/ping-pong with inline warning and recovers on normal, and validates <100ms output and invalid speed input", async () => {
    const longView = await openSpeedModal({ durationMs: 61_000 });
    await click(longView.view.byTestID("video-speed-preset-200"));
    expect(longView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(false);

    await click(longView.view.byTestID("video-speed-mode-reverse"));
    expect(longView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(true);
    expect(longView.view.byTestID("video-speed-reverse-too-long").textContent).toContain(
      activeMessages().videoSpeedReverseTooLongWarning(),
    );

    await click(longView.view.byTestID("video-speed-mode-ping_pong"));
    expect(longView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(true);

    await click(longView.view.byTestID("video-speed-mode-normal"));
    expect(longView.view.queryTestID("video-speed-reverse-too-long")).toBeNull();
    expect(longView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(false);
    await longView.view.unmount();

    const shortView = await openSpeedModal({ durationMs: 300 });
    await click(shortView.view.byTestID("video-speed-preset-400"));
    expect(shortView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(true);
    expect(shortView.view.byTestID("video-speed-validation-error").textContent).toContain(
      activeMessages().errVideoSpeedOutputTooShort(),
    );

    await setInput(shortView.view.byTestID("video-speed-input"), "5");
    expect(shortView.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(true);
    expect(shortView.view.byTestID("video-speed-validation-error").textContent).toContain(
      activeMessages().videoSpeedInvalidSpeedFormat(),
    );
    await shortView.view.unmount();
  });

  test("prevents duplicate submit and Escape dismissal while submitting, preserves parameters on failure, and submits exact values", async () => {
    let rejectFirst!: (cause: unknown) => void;
    let resolveSecond!: () => void;
    const onSubmit = mock((_params: Parameters<ComponentProps<typeof VideoSpeedModal>["onSubmit"]>[0]) => {
      if (onSubmit.mock.calls.length === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
    });
    const { view, onClose } = await openSpeedModal({ onSubmit });

    await click(view.byTestID("video-speed-mode-ping_pong"));
    await setInput(view.byTestID("video-speed-input"), "1.5");
    await click(view.byTestID("video-speed-audio-mute"));

    const confirm = view.byTestID<HTMLButtonElement>("video-speed-confirm");
    await click(confirm);
    await click(confirm);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(confirm.getAttribute("aria-busy")).toBe("true");

    await pressKey(view.byTestID("video-speed-modal"), "Escape");
    await flushMicrotasks(2);
    expect(onClose).toHaveBeenCalledTimes(0);

    await act(async () => {
      rejectFirst(new Error(encodeAppError("video_speed_reverse_memory_limit")));
    });
    await waitFor(
      () => Boolean(view.queryTestID("video-speed-error")),
      "video speed submit error",
    );
    expect(view.byTestID("video-speed-error").textContent).toContain(
      activeMessages().errVideoSpeedReverseMemoryLimit(),
    );
    expect(view.byTestID<HTMLInputElement>("video-speed-input").value).toBe("1.5");

    await click(confirm);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]![0]).toEqual({
      mode: "ping_pong",
      speedPercent: 150,
      audioMode: "mute",
    });
    await act(async () => {
      resolveSecond();
    });
    await flushMicrotasks(2);
    expect(onClose).toHaveBeenCalledTimes(0);
    await view.unmount();
  });

  test("syncs video.currentTime when changing speed via chip, slider, or input while paused, and avoids seeking during active normal playback", async () => {
    const { view } = await openSpeedModal({ durationMs: 10_000 });
    const video = view.byTestID<HTMLVideoElement>("video-speed-video");
    const media = installVideoMock(video, 10);
    const playhead = view.byTestID("video-speed-playhead");
    const sliderInput = view
      .byTestID("video-speed-slider")
      .querySelector<HTMLInputElement>('input[type="range"]');
    expect(sliderInput).not.toBeNull();

    // Paused in normal mode at 2s output (2s source at 1x) -> changing speed to 2x via input seeks source to 4s
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:02.000 / 00:10.000 → 00:10.000",
    );
    await setInput(view.byTestID("video-speed-input"), "2");
    expect(video.playbackRate).toBe(2);
    expect(Math.round(media.currentTime * 1000)).toBe(4_000);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:02.000 / 00:10.000 → 00:05.000",
    );

    // Changing speed via slider to 50% (0.5x) while paused updates input, playbackRate, clock, and seeks source to 1s
    await setInput(sliderInput!, "50");
    expect(view.byTestID<HTMLInputElement>("video-speed-input").value).toBe("0.5");
    expect(video.playbackRate).toBe(0.5);
    expect(Math.round(media.currentTime * 1000)).toBe(1_000);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:02.000 / 00:10.000 → 00:20.000",
    );

    // While normal playback is active, changing speed to 2x updates playbackRate and outputTimeMs without seeking
    await click(view.byTestID("video-speed-play-toggle"));
    await act(async () => {
      media.emitTimeUpdate(4);
    });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:08.000 / 00:10.000 → 00:20.000",
    );
    const seeksBeforePlayingChange = media.seekLog.length;
    await click(view.byTestID("video-speed-preset-200"));
    expect(media.seekLog.length).toBe(seeksBeforePlayingChange);
    expect(video.playbackRate).toBe(2);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:02.000 / 00:10.000 → 00:05.000",
    );

    // Paused in reverse mode at 1s output (2x -> source 8s) -> changing speed to 1x via input seeks source to 9s
    await click(view.byTestID("video-speed-mode-reverse"));
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    expect(Math.round(media.currentTime * 1000)).toBe(8_000);
    await setInput(view.byTestID("video-speed-input"), "1");
    expect(Math.round(media.currentTime * 1000)).toBe(9_000);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:01.000 / 00:10.000 → 00:10.000",
    );

    // Paused in ping-pong mode at 6s output (2x -> reverse leg: source 8s) -> changing speed to 1x switches to forward leg at source 6s
    await click(view.byTestID("video-speed-mode-ping_pong"));
    await setInput(view.byTestID("video-speed-input"), "2");
    for (let step = 0; step < 6; step += 1) {
      await pressKey(playhead, "ArrowRight", { shiftKey: true });
    }
    expect(Math.round(media.currentTime * 1000)).toBe(8_000);
    await click(view.byTestID("video-speed-preset-100"));
    expect(Math.round(media.currentTime * 1000)).toBe(6_000);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:06.000 / 00:10.000 → 00:20.000",
    );
    await view.unmount();
  });

  test("queues seek targets during video.seeking, ignores stale timeupdate, and compensates on seeked", async () => {
    const { view } = await openSpeedModal({ durationMs: 10_000 });
    const video = view.byTestID<HTMLVideoElement>("video-speed-video");
    const media = installVideoMock(video, 10);
    const playhead = view.byTestID("video-speed-playhead");

    // Enter reverse mode (seeks to 10s), simulate in-flight seeking, then click Reset
    await click(view.byTestID("video-speed-mode-reverse"));
    expect(Math.round(media.currentTime * 1000)).toBe(10_000);
    media.setSeeking(true);
    const seeksBeforeReset = media.seekLog.length;

    await click(view.byTestID("video-speed-reset"));
    expect(media.seekLog.length).toBe(seeksBeforeReset);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:10.000",
    );

    // Stale timeupdate arriving before seeked finishes must not overwrite playhead reading back to 10s
    await act(async () => {
      media.emitTimeUpdate(10);
    });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:10.000",
    );

    // Once seeked fires at the stale 10s position, modal issues compensating seek to 0s
    await act(async () => {
      media.emitSeeked(10);
    });
    expect(Math.round(media.currentTime * 1000)).toBe(0);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:10.000 → 00:10.000",
    );

    // Multiple keyboard scrubs while seeking coalesce to the final target on seeked
    media.setSeeking(true);
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    await pressKey(playhead, "ArrowRight", { shiftKey: true });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:03.000 / 00:10.000 → 00:10.000",
    );
    await act(async () => {
      media.emitTimeUpdate(0);
    });
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:03.000 / 00:10.000 → 00:10.000",
    );
    await act(async () => {
      media.emitSeeked(0);
    });
    expect(Math.round(media.currentTime * 1000)).toBe(3_000);
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:03.000 / 00:10.000 → 00:10.000",
    );
    await view.unmount();
  });

  test("queues final reverse frame when pausing during video.seeking without overriding subsequent reset target", async () => {
    const raf = installRafMock();
    try {
      const { view } = await openSpeedModal({ durationMs: 10_000 });
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      const media = installVideoMock(video, 10);

      // 10s video at 4x reverse -> 100ms output maps to 9.6s source, 250ms output maps to 9.0s source
      await click(view.byTestID("video-speed-mode-reverse"));
      await click(view.byTestID("video-speed-preset-400"));
      await click(view.byTestID("video-speed-play-toggle"));
      await act(async () => {
        raf.step(0);
        raf.step(100);
      });
      expect(Math.round(media.currentTime * 1000)).toBe(9_600);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.100 / 00:10.000 → 00:02.500",
      );

      // Advance to 250ms while seeking is active, then pause before old 9.6s seek finishes
      const seeksBeforePause = media.seekLog.length;
      media.setSeeking(true);
      await act(async () => {
        raf.step(250);
      });
      expect(media.seekLog.length).toBe(seeksBeforePause);
      expect(Math.round(media.currentTime * 1000)).toBe(9_600);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.250 / 00:10.000 → 00:02.500",
      );

      await click(view.byTestID("video-speed-play-toggle"));
      expect(raf.pendingCount).toBe(0);
      expect(media.seekLog.length).toBe(seeksBeforePause);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.250 / 00:10.000 → 00:02.500",
      );

      // Completing the stale 9.6s seek must settle video.currentTime to 9.0s while keeping playhead at 250ms
      await act(async () => {
        media.emitSeeked(9.6);
      });
      expect(Math.round(media.currentTime * 1000)).toBe(9_000);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.250 / 00:10.000 → 00:02.500",
      );

      // Resuming and resetting while seeking must land on 0s rather than the paused reverse position
      await click(view.byTestID("video-speed-play-toggle"));
      media.setSeeking(true);
      await act(async () => {
        raf.step(1_000);
        raf.step(1_100);
      });
      await click(view.byTestID("video-speed-reset"));
      await act(async () => {
        media.emitSeeked(9.0);
      });
      expect(Math.round(media.currentTime * 1000)).toBe(0);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:10.000 → 00:10.000",
      );
      await view.unmount();
    } finally {
      raf.restore();
    }
  });

  test("stops normal playback at effective video duration when container tail is longer, without resetting paused End seeks", async () => {
    const raf = installRafMock();
    try {
      // 2s effective video stream inside a 6s container (longer trailing audio)
      const { view } = await openSpeedModal({ durationMs: 2_000 });
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      const media = installVideoMock(video, 6);
      const playhead = view.byTestID("video-speed-playhead");

      await click(view.byTestID("video-speed-preset-200"));
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:02.000 → 00:01.000",
      );

      // Paused End seek lands at effective video end (2s source / 1s output) and survives browser timeupdate
      await pressKey(playhead, "End");
      expect(Math.round(media.currentTime * 1000)).toBe(2_000);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:01.000 / 00:02.000 → 00:01.000",
      );
      await act(async () => {
        media.emitTimeUpdate(2.0);
      });
      expect(media.paused).toBe(true);
      expect(Math.round(media.currentTime * 1000)).toBe(2_000);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:01.000 / 00:02.000 → 00:01.000",
      );

      // Playing from end resets to 0 and stops cleanly once effective video end is reached via rAF
      await click(view.byTestID("video-speed-play-toggle"));
      expect(media.paused).toBe(false);
      expect(Math.round(media.currentTime * 1000)).toBe(0);

      await act(async () => {
        media.emitTimeUpdate(1.0);
      });
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.500 / 00:02.000 → 00:01.000",
      );

      // Simulate native playback reaching 2.0s (before 6.0s container end) on rAF tick
      video.currentTime = 2.0;
      await act(async () => {
        raf.step(16);
      });
      expect(media.paused).toBe(true);
      expect(Math.round(media.currentTime * 1000)).toBe(0);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:02.000 → 00:01.000",
      );

      // Also verify timeupdate fallback cutoff during active playback
      await click(view.byTestID("video-speed-play-toggle"));
      expect(media.paused).toBe(false);
      await act(async () => {
        media.emitTimeUpdate(2.05);
      });
      expect(media.paused).toBe(true);
      expect(Math.round(media.currentTime * 1000)).toBe(0);
      expect(view.byTestID("video-speed-clock").textContent).toBe(
        "00:00.000 / 00:02.000 → 00:01.000",
      );

      await view.unmount();
    } finally {
      raf.restore();
    }
  });
});
