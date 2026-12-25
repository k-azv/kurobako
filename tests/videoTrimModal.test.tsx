import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  setPlaybackVolumePct,
  togglePlaybackMuted,
} from "@/components/shared/playbackVolume";
import { VideoTrimModal } from "@/features/video-editor/VideoTrimModal";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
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

function installVideoMock(video: HTMLVideoElement, durationSeconds = 10) {
  let paused = true;
  let ended = false;
  let currentTime = 0;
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
    get playCalls() {
      return playCalls;
    },
    get pauseCalls() {
      return pauseCalls;
    },
    seekLog,
    emitTimeUpdate(seconds: number) {
      currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate"));
    },
    emitLoadedMetadata() {
      video.dispatchEvent(new Event("loadedmetadata"));
    },
    emitDurationChange() {
      video.dispatchEvent(new Event("durationchange"));
    },
    emitNaturalEnd() {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      video.dispatchEvent(new Event("pause"));
      video.dispatchEvent(new Event("ended"));
    },
    emitEnded() {
      video.dispatchEvent(new Event("ended"));
    },
  };
}

function mockTimelineRect(track: HTMLElement, width = 1000) {
  Object.defineProperty(track, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, width, 36),
  });
}

async function openTrimModal(overrides: Partial<ComponentProps<typeof VideoTrimModal>> = {}) {
  const onClose = mock(() => {});
  const onSubmit = mock(async () => {});
  const view = await render(
    <VideoTrimModal
      open
      sourceURL="/media/shot.mp4"
      sourceName="镜头一.mp4"
      durationMs={10000}
      onClose={onClose}
      onSubmit={onSubmit}
      {...overrides}
    />,
  );
  await flushMicrotasks(2);
  return { view, onClose, onSubmit };
}

describe("VideoTrimModal", () => {
  test("disables Start Trim for default full range, blocks <=100ms videos explicitly, and enables submit after shortening range", async () => {
    const { view, onSubmit } = await openTrimModal({ durationMs: 10000 });
    const confirmBtn = view.byTestID<HTMLButtonElement>("video-trim-confirm");
    expect(confirmBtn.disabled).toBe(true);
    expect(view.byTestID("video-trim-full-range-hint").textContent).toBe(
      activeMessages().videoTrimFullRangeHint(),
    );
    expect(view.byTestID("video-trim-duration").textContent).toBe("00:10.000");

    const startHandle = view.byTestID("video-trim-handle-start");
    expect(startHandle.getAttribute("role")).toBe("slider");
    expect(startHandle.getAttribute("aria-valuemin")).toBe("0");
    expect(startHandle.getAttribute("aria-valuemax")).toBe("10000");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("0");

    await pressKey(startHandle, "ArrowRight", { shiftKey: true });
    expect(startHandle.getAttribute("aria-valuenow")).toBe("1000");
    expect(view.byTestID("video-trim-duration").textContent).toBe("00:09.000");
    expect(confirmBtn.disabled).toBe(false);

    await pressKey(startHandle, "ArrowRight");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("1100");
    expect(view.byTestID<HTMLInputElement>("video-trim-start-input").value).toBe("00:01.100");

    await click(confirmBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(1100, 10000);
    await view.unmount();

    const short = await openTrimModal({ durationMs: 100 });
    expect(short.view.byTestID("video-trim-short-notice").textContent).toBe(
      activeMessages().videoTrimSourceTooShort(),
    );
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-set-in").disabled).toBe(true);
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-set-out").disabled).toBe(true);
    await short.view.unmount();
  });

  test("pauses and seeks while dragging In/Out handles, supports independent playhead with Set In/Set Out/Reset, and validates manual inputs", async () => {
    const { view, onSubmit } = await openTrimModal({ durationMs: 10000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installVideoMock(video, 10);
    const track = view.byTestID("video-trim-timeline-track");
    mockTimelineRect(track, 1000);

    // Start playing first to verify handle drag immediately pauses
    await click(view.byTestID("video-trim-play-toggle"));
    expect(mockVideo.paused).toBe(false);

    const startHandle = view.byTestID("video-trim-handle-start");
    await act(async () => {
      startHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, pointerId: 1 }),
      );
      startHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 200, pointerId: 1 }),
      );
      startHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 200, pointerId: 1 }),
      );
    });
    expect(mockVideo.paused).toBe(true);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(mockVideo.currentTime).toBe(2);

    const endHandle = view.byTestID("video-trim-handle-end");
    await act(async () => {
      endHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 1000, pointerId: 2 }),
      );
      endHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 600, pointerId: 2 }),
      );
      endHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 600, pointerId: 2 }),
      );
    });
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");
    expect(mockVideo.currentTime).toBe(6);

    // Drag independent playhead to 8s without altering In/Out handles ([2s, 6s]):
    // Set In must stay disabled instead of silently pushing end to 10s
    const playhead = view.byTestID("video-trim-playhead");
    const setInBtn = view.byTestID<HTMLButtonElement>("video-trim-set-in");
    const setOutBtn = view.byTestID<HTMLButtonElement>("video-trim-set-out");
    await act(async () => {
      playhead.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 600, pointerId: 3 }),
      );
      playhead.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 800, pointerId: 3 }),
      );
      playhead.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 800, pointerId: 3 }),
      );
    });
    expect(playhead.getAttribute("aria-valuenow")).toBe("8000");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");
    expect(setInBtn.disabled).toBe(true);
    await click(setInBtn);
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");

    // Drag end to 10s first, then Set In moves start to playhead 8s -> [8s, 10s]
    await act(async () => {
      endHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 600, pointerId: 4 }),
      );
      endHandle.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 1000, pointerId: 4 }),
      );
      endHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 1000, pointerId: 4 }),
      );
    });
    await act(async () => {
      playhead.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 1000, pointerId: 5 }),
      );
      playhead.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, clientX: 800, pointerId: 5 }),
      );
      playhead.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 800, pointerId: 5 }),
      );
    });
    expect(setInBtn.disabled).toBe(false);
    await click(setInBtn);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("8000");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("10000");
    expect(setOutBtn.disabled).toBe(true);

    // Manual input validation: invalid format, < 100ms, out-of-range
    const endInput = view.byTestID<HTMLInputElement>("video-trim-end-input");
    await setInput(endInput, "bad");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().videoTrimInvalidTimeFormat(),
    );
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);

    await setInput(endInput, "00:08.050");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().errVideoTrimTooShort(),
    );
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);

    await setInput(endInput, "00:12.000");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().errVideoTrimInvalidRange(),
    );
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);

    await setInput(endInput, "00:09.500");
    expect(view.queryTestID("video-trim-validation-error")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(false);

    await click(view.byTestID("video-trim-reset"));
    expect(startHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("10000");
    expect(playhead.getAttribute("aria-valuenow")).toBe("0");
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    await view.unmount();
  });

  test("loops playback within selected range, jumps to start when playing outside range, toggles via Space, and syncs global volume/mute", async () => {
    setPlaybackVolumePct(60);
    const { view } = await openTrimModal({ durationMs: 10000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installVideoMock(video, 10);
    expect(video.volume).toBeCloseTo(0.36, 4);
    expect(video.muted).toBe(false);

    await act(async () => {
      togglePlaybackMuted();
    });
    expect(video.muted).toBe(true);

    // Narrow to [2000, 5000]
    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:02.000");
    await setInput(view.byTestID<HTMLInputElement>("video-trim-end-input"), "00:05.000");

    // Put playhead outside selection (at 0s), then press Space on stage -> jumps to 2s and plays
    const stage = view.byTestID("video-trim-stage");
    await act(async () => {
      mockVideo.emitTimeUpdate(0);
    });
    await pressKey(stage, " ");
    expect(mockVideo.playCalls).toBe(1);
    expect(mockVideo.currentTime).toBe(2);

    // Reaching end loops back to start while continuing playback
    await act(async () => {
      mockVideo.emitTimeUpdate(5.1);
    });
    expect(mockVideo.currentTime).toBe(2);
    expect(mockVideo.paused).toBe(false);

    // Reaching ended also loops back to start
    await act(async () => {
      mockVideo.emitEnded();
    });
    expect(mockVideo.currentTime).toBe(2);
    expect(mockVideo.playCalls).toBeGreaterThanOrEqual(2);

    // Space inside text input does NOT toggle playback
    const startInput = view.byTestID<HTMLInputElement>("video-trim-start-input");
    const pauseBefore = mockVideo.pauseCalls;
    await pressKey(startInput, " ");
    expect(mockVideo.pauseCalls).toBe(pauseBefore);

    // Space on stage pauses playback
    await pressKey(stage, " ");
    expect(mockVideo.paused).toBe(true);
    await view.unmount();
  });

  test("prevents duplicate submission while in flight and displays localized error banner on rejection", async () => {
    let rejectSubmit!: (reason: unknown) => void;
    const onSubmit = mock(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    const { view, onClose } = await openTrimModal({ durationMs: 10000, onSubmit });
    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:01.000");
    await setInput(view.byTestID<HTMLInputElement>("video-trim-end-input"), "00:04.000");

    const confirmBtn = view.byTestID<HTMLButtonElement>("video-trim-confirm");
    await click(confirmBtn);
    await waitFor(() => confirmBtn.disabled, "submit disabled while in flight");
    expect(confirmBtn.getAttribute("aria-busy")).toBe("true");
    await click(confirmBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectSubmit(new Error('kurobako_err:{"code":"ffmpeg_not_found"}'));
    });
    await waitFor(() => Boolean(view.queryTestID("video-trim-error")), "error banner shown");
    expect(view.byTestID("video-trim-error").textContent).toContain(
      activeMessages().errFfmpegNotFound(),
    );
    expect(confirmBtn.disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    await view.unmount();
  });

  test("caps end_ms at recorded media.duration_ms for NTSC rounding and falls back when recorded duration is missing", async () => {
    const { view, onSubmit } = await openTrimModal({ durationMs: 1000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installVideoMock(video, 1.001);
    await act(async () => {
      mockVideo.emitLoadedMetadata();
      mockVideo.emitDurationChange();
    });

    expect(view.byTestID("video-trim-handle-end").getAttribute("aria-valuemax")).toBe("1000");
    expect(view.byTestID<HTMLInputElement>("video-trim-end-input").value).toBe("00:01.000");

    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:00.200");
    await click(view.byTestID<HTMLButtonElement>("video-trim-confirm"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(200, 1000);
    await view.unmount();

    const fallback = await openTrimModal({ durationMs: 0 });
    const fallbackVideo = fallback.view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockFallback = installVideoMock(fallbackVideo, 4.2);
    await act(async () => {
      mockFallback.emitLoadedMetadata();
    });
    expect(fallback.view.byTestID("video-trim-handle-end").getAttribute("aria-valuemax")).toBe(
      "4200",
    );
    expect(fallback.view.byTestID<HTMLInputElement>("video-trim-end-input").value).toBe(
      "00:04.200",
    );
    await fallback.view.unmount();
  });

  test("keeps looping back to selection start across real pause(ended=true) -> ended sequence at source end", async () => {
    const { view } = await openTrimModal({ durationMs: 10000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installVideoMock(video, 10);

    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:02.000");
    await click(view.byTestID("video-trim-play-toggle"));
    expect(mockVideo.playCalls).toBe(1);
    expect(mockVideo.paused).toBe(false);

    await act(async () => {
      mockVideo.emitNaturalEnd();
    });
    expect(mockVideo.currentTime).toBe(2);
    expect(mockVideo.playCalls).toBe(2);
    expect(mockVideo.paused).toBe(false);
    await view.unmount();
  });

  test("focuses start, end, and playhead handles on pointerdown so arrow and Shift+arrow nudges work immediately", async () => {
    const { view } = await openTrimModal({ durationMs: 10000 });
    const track = view.byTestID("video-trim-timeline-track");
    mockTimelineRect(track, 1000);
    const stage = view.byTestID("video-trim-stage");
    const startHandle = view.byTestID("video-trim-handle-start");
    const endHandle = view.byTestID("video-trim-handle-end");
    const playhead = view.byTestID("video-trim-playhead");

    stage.focus();
    await act(async () => {
      startHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 200, pointerId: 1 }),
      );
      startHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 200, pointerId: 1 }),
      );
    });
    expect(document.activeElement).toBe(startHandle);
    await pressKey(document.activeElement as HTMLElement, "ArrowRight");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2100");
    await pressKey(document.activeElement as HTMLElement, "ArrowRight", { shiftKey: true });
    expect(startHandle.getAttribute("aria-valuenow")).toBe("3100");

    await act(async () => {
      endHandle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 800, pointerId: 2 }),
      );
      endHandle.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 800, pointerId: 2 }),
      );
    });
    expect(document.activeElement).toBe(endHandle);
    await pressKey(document.activeElement as HTMLElement, "ArrowLeft", { shiftKey: true });
    expect(endHandle.getAttribute("aria-valuenow")).toBe("7000");
    await pressKey(document.activeElement as HTMLElement, "ArrowLeft");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6900");

    await act(async () => {
      playhead.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 400, pointerId: 3 }),
      );
      playhead.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 400, pointerId: 3 }),
      );
    });
    expect(document.activeElement).toBe(playhead);
    await pressKey(document.activeElement as HTMLElement, "ArrowRight", { shiftKey: true });
    expect(playhead.getAttribute("aria-valuenow")).toBe("5000");
    await pressKey(document.activeElement as HTMLElement, "ArrowLeft");
    expect(playhead.getAttribute("aria-valuenow")).toBe("4900");
    await view.unmount();
  });

  test("disables Set Out at or before start and Set In at or after end without shifting the opposite handle", async () => {
    const { view } = await openTrimModal({ durationMs: 10000 });
    const startHandle = view.byTestID("video-trim-handle-start");
    const endHandle = view.byTestID("video-trim-handle-end");
    const playhead = view.byTestID("video-trim-playhead");
    const setInBtn = view.byTestID<HTMLButtonElement>("video-trim-set-in");
    const setOutBtn = view.byTestID<HTMLButtonElement>("video-trim-set-out");
    const startInput = view.byTestID<HTMLInputElement>("video-trim-start-input");
    const endInput = view.byTestID<HTMLInputElement>("video-trim-end-input");

    await setInput(startInput, "00:02.000");
    await setInput(endInput, "00:06.000");

    // Playhead at end (6s): Set In is disabled and end stays 6s
    expect(playhead.getAttribute("aria-valuenow")).toBe("6000");
    expect(setInBtn.disabled).toBe(true);
    expect(setOutBtn.disabled).toBe(false);
    await click(setInBtn);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");

    // Move playhead to start (2s): Set Out is disabled and start stays 2s
    await act(async () => {
      playhead.focus();
    });
    await pressKey(playhead, "ArrowLeft", { shiftKey: true });
    await pressKey(playhead, "ArrowLeft", { shiftKey: true });
    await pressKey(playhead, "ArrowLeft", { shiftKey: true });
    await pressKey(playhead, "ArrowLeft", { shiftKey: true });
    expect(playhead.getAttribute("aria-valuenow")).toBe("2000");
    expect(setOutBtn.disabled).toBe(true);
    expect(setInBtn.disabled).toBe(false);
    await click(setOutBtn);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");

    // Move playhead to 00:00.000 (before start): Set Out stays disabled and never pushes start back to 0
    await pressKey(playhead, "Home");
    expect(playhead.getAttribute("aria-valuenow")).toBe("0");
    expect(setOutBtn.disabled).toBe(true);
    await click(setOutBtn);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");
    await view.unmount();
  });
});
