import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  setPlaybackVolumePct,
  togglePlaybackMuted,
} from "@/components/shared/playbackVolume";
import { AudioFadeModal } from "@/features/audio-editor/AudioFadeModal";
import {
  clampFadeInMs,
  clampFadeOutMs,
  computeLinearFadeGain,
  formatFadeSecondsInput,
  parseFadeSecondsInput,
  validateAudioFadeParams,
} from "@/features/audio-editor/audioFadeModel";
import { formatFrameTimestampMillis } from "@/lib/formatters";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import * as mediaOrigin from "@/lib/mediaOrigin";
import {
  click,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
} from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
  setPlaybackVolumePct(50);
  if (globalThis.localStorage?.getItem("kurobako.playback-volume")?.includes('"muted":true')) {
    togglePlaybackMuted();
  }
});

function installAudioMock(audio: HTMLAudioElement, durationSeconds = 10) {
  let paused = true;
  let ended = false;
  let currentTime = 0;
  let playCalls = 0;
  let pauseCalls = 0;
  const volumeAtPlay: number[] = [];
  const mutedAtPlay: boolean[] = [];

  Object.defineProperty(audio, "duration", {
    configurable: true,
    get: () => durationSeconds,
  });
  Object.defineProperty(audio, "paused", {
    configurable: true,
    get: () => paused,
  });
  Object.defineProperty(audio, "ended", {
    configurable: true,
    get: () => ended,
  });
  Object.defineProperty(audio, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
      ended = false;
    },
  });
  Object.defineProperty(audio, "play", {
    configurable: true,
    value: () => {
      playCalls += 1;
      volumeAtPlay.push(audio.volume);
      mutedAtPlay.push(audio.muted);
      paused = false;
      ended = false;
      audio.dispatchEvent(new Event("play"));
      return Promise.resolve();
    },
  });
  Object.defineProperty(audio, "pause", {
    configurable: true,
    value: () => {
      pauseCalls += 1;
      paused = true;
      audio.dispatchEvent(new Event("pause"));
    },
  });
  return {
    get paused() {
      return paused;
    },
    get currentTime() {
      return currentTime;
    },
    get playCalls() {
      return playCalls;
    },
    get pauseCalls() {
      return pauseCalls;
    },
    volumeAtPlay,
    mutedAtPlay,
    emitTimeUpdate(seconds: number) {
      currentTime = seconds;
      audio.dispatchEvent(new Event("timeupdate"));
    },
    emitNaturalEnd() {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      audio.dispatchEvent(new Event("pause"));
      audio.dispatchEvent(new Event("ended"));
    },
    emitLoadedMetadata() {
      audio.dispatchEvent(new Event("loadedmetadata"));
    },
  };
}

function mockTrackRect(track: HTMLElement, width = 1000) {
  Object.defineProperty(track, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, width, 120),
  });
}

async function openFadeModal(overrides: Partial<ComponentProps<typeof AudioFadeModal>> = {}) {
  const onClose = mock(() => {});
  const onSubmit = mock(async () => {});
  const view = await render(
    <AudioFadeModal
      open
      sourceURL="/media/voice.wav"
      sourceName="配音轨.wav"
      durationMs={10000}
      onClose={onClose}
      onSubmit={onSubmit}
      {...overrides}
    />,
  );
  await flushMicrotasks(2);
  return { view, onClose, onSubmit };
}

describe("audioFadeModel", () => {
  test("computes linear gain, clamps non-overlapping handles, parses/formats seconds, and validates boundaries", () => {
    expect(computeLinearFadeGain(0, 10000, 2000, 3000)).toBe(0);
    expect(computeLinearFadeGain(500, 10000, 2000, 3000)).toBeCloseTo(0.25, 6);
    expect(computeLinearFadeGain(2000, 10000, 2000, 3000)).toBe(1);
    expect(computeLinearFadeGain(5000, 10000, 2000, 3000)).toBe(1);
    expect(computeLinearFadeGain(8500, 10000, 2000, 3000)).toBeCloseTo(0.5, 6);
    expect(computeLinearFadeGain(10000, 10000, 2000, 3000)).toBe(0);
    expect(computeLinearFadeGain(0, 10000, 0, 0)).toBe(1);

    expect(clampFadeInMs(9000, 3000, 10000)).toBe(7000);
    expect(clampFadeOutMs(9000, 4000, 10000)).toBe(6000);
    expect(clampFadeInMs(30, 0, 10000)).toBe(0);
    expect(clampFadeInMs(70, 0, 10000)).toBe(100);
    expect(clampFadeOutMs(40, 0, 10000)).toBe(0);
    expect(clampFadeInMs(100, 9950, 10000)).toBe(0);

    expect(formatFadeSecondsInput(0)).toBe("0");
    expect(formatFadeSecondsInput(500)).toBe("0.5");
    expect(formatFadeSecondsInput(1250)).toBe("1.25");
    expect(formatFadeSecondsInput(2000)).toBe("2");
    expect(parseFadeSecondsInput("0")).toBe(0);
    expect(parseFadeSecondsInput("1.5")).toBe(1500);
    expect(parseFadeSecondsInput("0.125")).toBe(125);
    expect(parseFadeSecondsInput("-0.5")).toBe(-500);
    expect(parseFadeSecondsInput("1.2345")).toBeNull();
    expect(parseFadeSecondsInput("abc")).toBeNull();
    expect(parseFadeSecondsInput("")).toBeNull();

    expect(validateAudioFadeParams(0, 0, 0)).toEqual({ valid: false, reason: "loading" });
    expect(validateAudioFadeParams(0, 0, 80)).toEqual({ valid: false, reason: "source_too_short" });
    expect(validateAudioFadeParams(0, 0, 10000)).toEqual({ valid: false, reason: "unchanged" });
    expect(validateAudioFadeParams(50, 0, 10000)).toEqual({ valid: false, reason: "too_short" });
    expect(validateAudioFadeParams(0, 99, 10000)).toEqual({ valid: false, reason: "too_short" });
    expect(validateAudioFadeParams(6000, 5000, 10000)).toEqual({ valid: false, reason: "overlap" });
    expect(validateAudioFadeParams(-100, 0, 10000)).toEqual({
      valid: false,
      reason: "invalid_range",
    });
    expect(validateAudioFadeParams(null, 0, 10000)).toEqual({
      valid: false,
      reason: "invalid_format",
    });
    expect(validateAudioFadeParams(1000, 0, 10000)).toEqual({ valid: true });
    expect(validateAudioFadeParams(0, 1000, 10000)).toEqual({ valid: true });
    expect(validateAudioFadeParams(5000, 5000, 10000)).toEqual({ valid: true });
  });
});

describe("AudioFadeModal", () => {
  test("shows fallback bars and retry on waveform origin failure while keeping playback and editing operable, and prevents duplicate submission", async () => {
    const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockRejectedValueOnce(
      new Error("origin unavailable"),
    );
    let rejectSubmit!: (reason: unknown) => void;
    const onSubmit = mock(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );

    try {
      const { view, onClose } = await openFadeModal({ durationMs: 8000, onSubmit });
      await waitFor(
        () => Boolean(view.queryTestID("audio-fade-waveform-error")),
        "waveform origin error displayed",
      );
      expect(view.queryTestID("audio-fade-waveform-fallback")).not.toBeNull();
      expect(view.byTestID("audio-fade-waveform-error").textContent).toContain("origin unavailable");

      // Playback and editing remain fully usable during waveform failure
      const audio = view.byTestID<HTMLAudioElement>("audio-fade-audio");
      const mockAudio = installAudioMock(audio, 8);
      await click(view.byTestID("audio-fade-in-preset-1000"));
      await click(view.byTestID("audio-fade-play-toggle"));
      expect(mockAudio.paused).toBe(false);

      // Retry button re-runs origin registration, clears "origin unavailable", and stays operable even if Happy-DOM lacks AudioContext/media server
      originSpy.mockResolvedValue(undefined);
      await click(view.byTestID("audio-fade-waveform-retry"));
      await waitFor(() => originSpy.mock.calls.length === 2, "origin registration retried");
      await flushMicrotasks(4);
      const retryErrorText = view.queryTestID("audio-fade-waveform-error")?.textContent ?? "";
      expect(retryErrorText).not.toContain("origin unavailable");
      expect(mockAudio.paused).toBe(false);
      expect(view.byTestID<HTMLInputElement>("audio-fade-in-input").value).toBe("1");

      // Duplicate submit guard & error display
      const confirmBtn = view.byTestID<HTMLButtonElement>("audio-fade-confirm");
      await click(confirmBtn);
      await waitFor(() => confirmBtn.disabled, "submit disabled while in flight");
      expect(confirmBtn.getAttribute("aria-busy")).toBe("true");
      await click(confirmBtn);
      expect(onSubmit).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectSubmit(new Error('kurobako_err:{"code":"ffmpeg_not_found"}'));
      });
      await waitFor(() => Boolean(view.queryTestID("audio-fade-error")), "submit error banner");
      expect(view.byTestID("audio-fade-error").textContent).toContain(
        activeMessages().errFfmpegNotFound(),
      );
      expect(confirmBtn.disabled).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      await view.unmount();
    } finally {
      originSpy.mockRestore();
    }
  });

  test("starts at 0/0 disabled, supports drag clamping, keyboard 0.1s/1.0s nudging, presets, numeric validation, Reset, and <100ms block", async () => {
    const { view, onSubmit } = await openFadeModal({ durationMs: 4000 });
    const confirmBtn = view.byTestID<HTMLButtonElement>("audio-fade-confirm");
    const inHandle = view.byTestID("audio-fade-handle-in");
    const outHandle = view.byTestID("audio-fade-handle-out");
    const track = view.byTestID("audio-fade-waveform-track");
    mockTrackRect(track, 1000);

    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toBe("应用淡入淡出");
    expect(view.queryTestID("audio-fade-unchanged-hint")).toBeNull();
    expect(view.queryTestID("audio-fade-summary")).toBeNull();
    expect(view.byTestID("audio-fade-total-duration").textContent).toBe("00:04.000");
    expect(view.byTestID("audio-fade-playhead-clock").textContent).toBe("00:00.000");
    expect(inHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("0");

    // Keyboard stepping: fade-in ArrowRight +0.1s, Shift+ArrowRight +1.0s
    await act(async () => {
      inHandle.focus();
    });
    await pressKey(inHandle, "ArrowRight", { shiftKey: true });
    await pressKey(inHandle, "ArrowRight");
    expect(inHandle.getAttribute("aria-valuenow")).toBe("1100");
    expect(view.byTestID<HTMLInputElement>("audio-fade-in-input").value).toBe("1.1");
    expect(confirmBtn.disabled).toBe(false);

    // Preset chips exceeding remaining duration (4000 - 1100 = 2900ms) are disabled
    expect(view.byTestID<HTMLButtonElement>("audio-fade-out-preset-2000").disabled).toBe(false);
    expect(view.byTestID<HTMLButtonElement>("audio-fade-out-preset-3000").disabled).toBe(true);

    // Select 2s fade-out preset -> remaining for fade-in is 2s, so fade-in 3s preset disables
    await click(view.byTestID("audio-fade-out-preset-2000"));
    expect(outHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(view.byTestID<HTMLButtonElement>("audio-fade-in-preset-3000").disabled).toBe(true);

    // Drag fade-in handle past fade-out boundary (clientX=900 -> 3600ms) -> clamped to 2000ms
    await act(async () => {
      inHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 275, pointerId: 1 }),
      );
      inHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 900, pointerId: 1 }),
      );
      inHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 900, pointerId: 1 }),
      );
    });
    expect(inHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("2000");

    // Fade-out handle keyboard ArrowLeft increases duration (moves boundary left), ArrowRight decreases
    await act(async () => {
      inHandle.focus();
    });
    await pressKey(inHandle, "ArrowLeft", { shiftKey: true });
    expect(inHandle.getAttribute("aria-valuenow")).toBe("1000");
    await act(async () => {
      outHandle.focus();
    });
    await pressKey(outHandle, "ArrowLeft");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("2100");
    await pressKey(outHandle, "ArrowRight", { shiftKey: true });
    expect(outHandle.getAttribute("aria-valuenow")).toBe("1100");

    // Manual validation errors: bad format, < 0.1s, overlap
    const inInput = view.byTestID<HTMLInputElement>("audio-fade-in-input");
    await setInput(inInput, "oops");
    expect(view.byTestID("audio-fade-validation-error").textContent).toBe(
      activeMessages().audioFadeInvalidFormat(),
    );
    expect(confirmBtn.disabled).toBe(true);

    await setInput(inInput, "0.05");
    expect(view.byTestID("audio-fade-validation-error").textContent).toBe(
      activeMessages().errAudioFadeTooShort(),
    );
    expect(confirmBtn.disabled).toBe(true);

    await setInput(inInput, "3.5");
    expect(view.byTestID("audio-fade-validation-error").textContent).toBe(
      activeMessages().errAudioFadeOverlap(),
    );
    expect(confirmBtn.disabled).toBe(true);

    // Reducing fade-out so the temporarily overlapping fade-in fits must commit both sides to handles, presets, and gain state
    const outInput = view.byTestID<HTMLInputElement>("audio-fade-out-input");
    await setInput(outInput, "0");
    expect(view.queryTestID("audio-fade-validation-error")).toBeNull();
    expect(inHandle.getAttribute("aria-valuenow")).toBe("3500");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(view.byTestID<HTMLButtonElement>("audio-fade-out-preset-1000").disabled).toBe(true);
    expect(confirmBtn.disabled).toBe(false);

    await setInput(outInput, "1.1");
    await setInput(inInput, "1.5");
    expect(view.queryTestID("audio-fade-validation-error")).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    await click(confirmBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(1500, 1100);

    // Per-section reset clears only its own side; global reset clears both
    await click(view.byTestID("audio-fade-reset-in"));
    expect(inHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("1100");
    expect(confirmBtn.disabled).toBe(false);
    await setInput(inInput, "1.5");
    await click(view.byTestID("audio-fade-reset-out"));
    expect(inHandle.getAttribute("aria-valuenow")).toBe("1500");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("0");

    await click(view.byTestID("audio-fade-reset"));
    expect(inHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(outHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(confirmBtn.disabled).toBe(true);
    await view.unmount();

    // < 100ms source audio explicitly blocked
    const tooShort = await openFadeModal({ durationMs: 80 });
    expect(tooShort.view.byTestID("audio-fade-short-notice").textContent).toBe(
      activeMessages().audioFadeSourceTooShort(),
    );
    expect(tooShort.view.byTestID<HTMLButtonElement>("audio-fade-confirm").disabled).toBe(true);
    expect(tooShort.view.byTestID<HTMLInputElement>("audio-fade-in-input").disabled).toBe(true);
    await tooShort.view.unmount();
  });

  test("commits temporarily overlapping input when the other side is resolved by preset chip, handle drag, or keyboard", async () => {
    setPlaybackVolumePct(100);
    const seekTo = async (track: HTMLElement, clientX: number, pointerId: number) => {
      await act(async () => {
        track.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX, pointerId }),
        );
        track.dispatchEvent(
          new PointerEvent("pointerup", { bubbles: true, button: 0, clientX, pointerId }),
        );
      });
    };

    const assertSyncedState = (
      view: Awaited<ReturnType<typeof openFadeModal>>["view"],
      expectedInMs: number,
      expectedOutMs: number,
      durationMs: number,
    ) => {
      expect(view.queryTestID("audio-fade-validation-error")).toBeNull();
      expect(view.byTestID("audio-fade-handle-in").getAttribute("aria-valuenow")).toBe(
        String(expectedInMs),
      );
      expect(view.byTestID("audio-fade-handle-out").getAttribute("aria-valuenow")).toBe(
        String(expectedOutMs),
      );
      const ramps = view.byTestID("audio-fade-envelope").querySelectorAll("line");
      const expectedInPct = (expectedInMs / durationMs) * 100;
      expect(ramps[0]?.getAttribute("x2")).toBe(String(expectedInPct));
      if (expectedOutMs > 0) {
        expect(ramps).toHaveLength(2);
        expect(ramps[1]?.getAttribute("x1")).toBe(String(100 - (expectedOutMs / durationMs) * 100));
      } else {
        expect(ramps).toHaveLength(1);
      }
      expect(view.byTestID("audio-fade-badge-in").textContent).toBe(
        expectedInMs > 0 ? `+${(expectedInMs / 1000).toFixed(2).padStart(5, "0")}s` : "",
      );
      expect(view.byTestID("audio-fade-badge-out").textContent).toBe(
        expectedOutMs > 0 ? `-${(expectedOutMs / 1000).toFixed(2).padStart(5, "0")}s` : "",
      );
    };

    // 1. Preset chip recovery: 1s/1.1s -> fade-in input "3.5" (overlap) -> fade-out preset 0s
    const presetCase = await openFadeModal({ durationMs: 4000 });
    const presetAudio = presetCase.view.byTestID<HTMLAudioElement>("audio-fade-audio");
    installAudioMock(presetAudio, 4);
    const presetTrack = presetCase.view.byTestID("audio-fade-waveform-track");
    mockTrackRect(presetTrack, 1000);
    await setInput(presetCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "1");
    await setInput(presetCase.view.byTestID<HTMLInputElement>("audio-fade-out-input"), "1.1");
    await setInput(presetCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "3.5");
    expect(presetCase.view.byTestID("audio-fade-validation-error").textContent).toBe(
      activeMessages().errAudioFadeOverlap(),
    );
    await click(presetCase.view.byTestID("audio-fade-out-preset-0"));
    assertSyncedState(presetCase.view, 3500, 0, 4000);
    expect(presetCase.view.byTestID<HTMLButtonElement>("audio-fade-out-preset-1000").disabled).toBe(
      true,
    );
    // At 1.75s (clientX=437.5 -> 1750ms) on a 3500ms fade-in, gain must be 0.5 (not 1.0 from stale 1000ms)
    await seekTo(presetTrack, 437.5, 1);
    expect(presetAudio.volume).toBeCloseTo(0.5, 3);
    await click(presetCase.view.byTestID("audio-fade-confirm"));
    expect(presetCase.onSubmit).toHaveBeenCalledWith(3500, 0);
    await presetCase.view.unmount();

    // 2. Handle drag recovery: 1s/1.1s -> fade-in input "3.5" (overlap) -> drag fade-out handle to 0.5s
    const dragCase = await openFadeModal({ durationMs: 4000 });
    const dragAudio = dragCase.view.byTestID<HTMLAudioElement>("audio-fade-audio");
    installAudioMock(dragAudio, 4);
    const dragTrack = dragCase.view.byTestID("audio-fade-waveform-track");
    mockTrackRect(dragTrack, 1000);
    const dragOutHandle = dragCase.view.byTestID("audio-fade-handle-out");
    await setInput(dragCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "1");
    await setInput(dragCase.view.byTestID<HTMLInputElement>("audio-fade-out-input"), "1.1");
    await setInput(dragCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "3.5");
    await act(async () => {
      dragOutHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 725, pointerId: 2 }),
      );
      dragOutHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 875, pointerId: 2 }),
      );
      dragOutHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 875, pointerId: 2 }),
      );
    });
    assertSyncedState(dragCase.view, 3500, 500, 4000);
    await seekTo(dragTrack, 437.5, 3);
    expect(dragAudio.volume).toBeCloseTo(0.5, 3);
    await click(dragCase.view.byTestID("audio-fade-confirm"));
    expect(dragCase.onSubmit).toHaveBeenCalledWith(3500, 500);
    await dragCase.view.unmount();

    // 3. Keyboard arrow recovery: 1s/1.1s -> fade-in input "3.5" (overlap) -> Shift+ArrowRight on fade-out handle (0.1s)
    const keyCase = await openFadeModal({ durationMs: 4000 });
    const keyAudio = keyCase.view.byTestID<HTMLAudioElement>("audio-fade-audio");
    installAudioMock(keyAudio, 4);
    const keyTrack = keyCase.view.byTestID("audio-fade-waveform-track");
    mockTrackRect(keyTrack, 1000);
    const keyOutHandle = keyCase.view.byTestID("audio-fade-handle-out");
    await setInput(keyCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "1");
    await setInput(keyCase.view.byTestID<HTMLInputElement>("audio-fade-out-input"), "1.1");
    await setInput(keyCase.view.byTestID<HTMLInputElement>("audio-fade-in-input"), "3.5");
    await act(async () => {
      keyOutHandle.focus();
    });
    await pressKey(keyOutHandle, "ArrowRight", { shiftKey: true });
    assertSyncedState(keyCase.view, 3500, 100, 4000);
    await seekTo(keyTrack, 437.5, 4);
    expect(keyAudio.volume).toBeCloseTo(0.5, 3);
    await click(keyCase.view.byTestID("audio-fade-confirm"));
    expect(keyCase.onSubmit).toHaveBeenCalledWith(3500, 100);
    await keyCase.view.unmount();
  });

  test("uses single volume writer for real-time fade gain (pre-play zero gain, paused global volume change, replay from end, drag without pausing)", async () => {
    setPlaybackVolumePct(100); // slider gain = 1.0 so element.volume equals fadeGain directly
    const { view } = await openFadeModal({ durationMs: 10000 });
    const audio = view.byTestID<HTMLAudioElement>("audio-fade-audio");
    const mockAudio = installAudioMock(audio, 10);
    const track = view.byTestID("audio-fade-waveform-track");
    mockTrackRect(track, 1000);

    await setInput(view.byTestID<HTMLInputElement>("audio-fade-in-input"), "2");
    await setInput(view.byTestID<HTMLInputElement>("audio-fade-out-input"), "2");

    // At t=0 with fade-in=2s, volume MUST already be 0 before play()
    expect(audio.volume).toBe(0);

    // Changing global volume while paused MUST NOT write raw unattenuated volume!
    await act(async () => {
      setPlaybackVolumePct(50); // slider gain = 0.25
    });
    expect(audio.volume).toBe(0);

    // Seek into mid fade-in (1s / 2s = 0.5 gain) while paused -> 0.25 * 0.5 = 0.125
    await act(async () => {
      track.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, pointerId: 1 }),
      );
      track.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 100, pointerId: 1 }),
      );
    });
    expect(mockAudio.currentTime).toBeCloseTo(1, 3);
    expect(audio.volume).toBeCloseTo(0.125, 4);

    // Seek back to 0 and start play -> volume passed at play() call is 0
    await act(async () => {
      track.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, pointerId: 2 }),
      );
      track.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 0, pointerId: 2 }),
      );
    });
    await click(view.byTestID("audio-fade-play-toggle"));
    expect(mockAudio.volumeAtPlay[0]).toBe(0);
    expect(mockAudio.paused).toBe(false);

    // During playback at 5s (full sustain), dragging fade-in handle must NOT pause or steal playhead
    await act(async () => {
      mockAudio.emitTimeUpdate(5);
    });
    expect(audio.volume).toBeCloseTo(0.25, 4);
    const inHandle = view.byTestID("audio-fade-handle-in");
    await act(async () => {
      inHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 200, pointerId: 3 }),
      );
      inHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 600, pointerId: 3 }),
      );
      inHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 600, pointerId: 3 }),
      );
    });
    expect(mockAudio.paused).toBe(false);
    expect(mockAudio.currentTime).toBe(5);
    // fade-in is now 6s -> at 5s gain is 5/6 * 0.25
    expect(audio.volume).toBeCloseTo((5 / 6) * 0.25, 4);

    // Mute syncs orthogonally
    await act(async () => {
      togglePlaybackMuted();
    });
    expect(audio.muted).toBe(true);
    await act(async () => {
      togglePlaybackMuted();
    });
    expect(audio.muted).toBe(false);

    // Natural end -> replay from end resets currentTime=0 and applies fade-in start gain=0 before play()
    await act(async () => {
      mockAudio.emitNaturalEnd();
    });
    expect(mockAudio.paused).toBe(true);
    expect(audio.volume).toBe(0);

    await click(view.byTestID("audio-fade-play-toggle"));
    expect(mockAudio.playCalls).toBe(2);
    expect(mockAudio.currentTime).toBe(0);
    expect(mockAudio.volumeAtPlay[1]).toBe(0);

    // Space inside text input or focused [role="slider"] does not toggle playback; Space on stage pauses playback
    const pauseBefore = mockAudio.pauseCalls;
    await pressKey(view.byTestID<HTMLInputElement>("audio-fade-in-input"), " ");
    expect(mockAudio.pauseCalls).toBe(pauseBefore);
    await pressKey(inHandle, " ");
    expect(mockAudio.pauseCalls).toBe(pauseBefore);
    const volumeSlider = view
      .byTestID("audio-fade-volume-slider")
      .querySelector('[role="slider"]');
    if (volumeSlider instanceof HTMLElement) {
      await pressKey(volumeSlider, " ");
      expect(mockAudio.pauseCalls).toBe(pauseBefore);
    }
    await pressKey(view.byTestID("audio-fade-stage"), " ");
    expect(mockAudio.paused).toBe(true);
    await view.unmount();
  });

  test("attenuates waveform bars, updates duration badges, supports loop playback, jump-to-start, Ctrl/Cmd+Enter submit, and 3-button unsaved exit confirmation", async () => {
    setPlaybackVolumePct(100);
    const { view, onClose, onSubmit } = await openFadeModal({ durationMs: 8000 });
    const audio = view.byTestID<HTMLAudioElement>("audio-fade-audio");
    const mockAudio = installAudioMock(audio, 8);

    // Clean close skips unsaved dialog
    await click(view.byTestID("audio-fade-cancel"));
    expect(view.queryTestID("audio-fade-unsaved-dialog")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Re-set fades and check live badge + attenuated bars
    await click(view.byTestID("audio-fade-in-preset-1000"));
    await setInput(view.byTestID<HTMLInputElement>("audio-fade-out-input"), "1.5");
    expect(view.byTestID("audio-fade-badge-in").textContent).toBe("+01.00s");
    expect(view.byTestID("audio-fade-badge-out").textContent).toBe("-01.50s");
    const bars = Array.from(view.byTestID("audio-fade-waveform-fallback").children) as HTMLElement[];
    const firstOpacity = Number.parseFloat(bars[0]?.style.opacity ?? "1");
    const midOpacity = Number.parseFloat(bars[Math.floor(bars.length / 2)]?.style.opacity ?? "0");
    expect(firstOpacity).toBeLessThan(midOpacity);

    // Loop playback restarts from t=0 with zero fade-in gain
    const loopBtn = view.byTestID<HTMLButtonElement>("audio-fade-loop-toggle");
    expect(loopBtn.getAttribute("aria-pressed")).toBe("false");
    await click(loopBtn);
    expect(loopBtn.getAttribute("aria-pressed")).toBe("true");
    await click(view.byTestID("audio-fade-play-toggle"));
    expect(mockAudio.playCalls).toBe(1);
    await act(async () => {
      mockAudio.emitNaturalEnd();
    });
    expect(mockAudio.playCalls).toBe(2);
    expect(mockAudio.currentTime).toBe(0);
    expect(mockAudio.volumeAtPlay[1]).toBe(0);
    expect(mockAudio.paused).toBe(false);

    // Jump to start button and Home key reset playhead to 0
    await act(async () => {
      mockAudio.emitTimeUpdate(4);
    });
    expect(view.byTestID("audio-fade-playhead-clock").textContent).toBe(
      formatFrameTimestampMillis(4000),
    );
    await click(view.byTestID("audio-fade-home"));
    expect(mockAudio.currentTime).toBe(0);
    await act(async () => {
      mockAudio.emitTimeUpdate(3);
    });
    await pressKey(view.byTestID("audio-fade-stage"), "Home");
    expect(mockAudio.currentTime).toBe(0);

    // Ctrl+Enter submits directly when valid
    await pressKey(view.byTestID("audio-fade-stage"), "Enter", { ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(1000, 1500);
    onSubmit.mockClear();

    // Dirty exit via Escape opens 3-button confirmation -> Keep Editing retains state
    await pressKey(view.byTestID("audio-fade-stage"), "Escape");
    await waitFor(
      () => Boolean(view.queryTestID("audio-fade-unsaved-dialog")),
      "unsaved dialog shown on Escape",
    );
    expect(onClose).not.toHaveBeenCalled();
    await click(view.byTestID("audio-fade-unsaved-keep"));
    await waitFor(
      () => view.queryTestID("audio-fade-unsaved-dialog") === null,
      "unsaved dialog dismissed",
    );
    expect(view.byTestID<HTMLInputElement>("audio-fade-in-input").value).toBe("1");

    // Dirty exit via Cancel -> Discard closes editor
    await click(view.byTestID("audio-fade-cancel"));
    await waitFor(
      () => Boolean(view.queryTestID("audio-fade-unsaved-dialog")),
      "unsaved dialog shown on Cancel",
    );
    await click(view.byTestID("audio-fade-unsaved-discard"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Dirty exit via Cancel -> Commit submits directly
    await click(view.byTestID("audio-fade-cancel"));
    await waitFor(
      () => Boolean(view.queryTestID("audio-fade-unsaved-dialog")),
      "unsaved dialog shown for direct commit",
    );
    await click(view.byTestID("audio-fade-unsaved-commit"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(1000, 1500);

    // Invalid dirty input disables Commit inside unsaved dialog
    await setInput(view.byTestID<HTMLInputElement>("audio-fade-in-input"), "bad");
    await click(view.byTestID("audio-fade-cancel"));
    await waitFor(
      () => Boolean(view.queryTestID("audio-fade-unsaved-dialog")),
      "unsaved dialog shown for invalid dirty state",
    );
    expect(view.byTestID<HTMLButtonElement>("audio-fade-unsaved-commit").disabled).toBe(true);
    await click(view.byTestID("audio-fade-unsaved-discard"));
    await view.unmount();
  });
});
