import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  playbackVolumeToGain,
  setPlaybackVolumePct,
  togglePlaybackMuted,
} from "@/components/shared/playbackVolume";
import { VideoEditorModal } from "@/features/video-editor/VideoEditorModal";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import { Tasks } from "@/mygo";
import { click, flushMicrotasks, pressKey, setInput, waitFor } from "./helpers/dom";
import {
  dispatchPointerEvent,
  installMediaMock,
  installRafMock,
  mockElementRect,
  openVideoWorkbench,
  resetPlaybackVolumeForTest,
} from "./helpers/videoWorkbench";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
  resetPlaybackVolumeForTest();
});

function installCanvas2DMock(enabled: boolean) {
  const proto = HTMLCanvasElement.prototype;
  const original = proto.getContext;
  const drawCalls: Array<{ width: number; height: number }> = [];
  const fakeCtx = {
    drawImage: (_src: CanvasImageSource, _x: number, _y: number, width: number, height: number) => {
      drawCalls.push({ width, height });
    },
  };
  proto.getContext = ((contextId: string) => {
    if (contextId !== "2d") return null;
    return enabled ? fakeCtx : null;
  }) as typeof proto.getContext;
  return {
    drawCalls,
    restore() {
      proto.getContext = original;
    },
  };
}

describe("VideoEditorModal (trim tool)", () => {
  test("exposes all 5 registered tabs, blocks <=100ms videos, and exports shortened clip", async () => {
    const { view, onSubmit } = await openVideoWorkbench("trim", { durationMs: 10_000 });
    const tabs = view.byTestID("video-editor-modal").querySelectorAll('[role="tab"]');
    expect(Array.from(tabs).map((tab) => tab.getAttribute("data-testid"))).toEqual([
      "video-editor-tool-trim",
      "video-editor-tool-speed",
      "video-editor-tool-mux",
      "video-editor-tool-text",
      "video-editor-tool-watermark",
    ]);
    expect(view.byTestID("video-editor-tool-trim").getAttribute("aria-selected")).toBe("true");
    expect(view.queryTestID("video-trim-full-range-hint")).toBeNull();

    const confirmBtn = view.byTestID<HTMLButtonElement>("video-trim-confirm");
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toBe("导出修剪");
    expect(view.byTestID("video-trim-header-duration").textContent).toBe("00:10.000");

    const startHandle = view.byTestID("video-trim-handle-start");
    await pressKey(startHandle, "ArrowRight", { shiftKey: true });
    await pressKey(startHandle, "ArrowRight");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("1100");
    expect(view.byTestID<HTMLInputElement>("video-trim-start-input").value).toBe("00:01.100");
    expect(confirmBtn.disabled).toBe(false);

    await click(confirmBtn);
    expect(onSubmit).toHaveBeenCalledWith({
      kind: "video_trim",
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-1",
      startMs: 1100,
      endMs: 10000,
    });
    await view.unmount();

    const short = await openVideoWorkbench("trim", { durationMs: 100 });
    expect(short.view.byTestID("video-trim-short-notice").textContent).toBe(
      activeMessages().videoTrimSourceTooShort(),
    );
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-set-in").disabled).toBe(true);
    expect(short.view.byTestID<HTMLButtonElement>("video-trim-set-out").disabled).toBe(true);
    await short.view.unmount();
  });

  test("handles pointer drag, handle focus on pointerdown, I/O markers, validation without jargon, and reset", async () => {
    const { view, onSubmit } = await openVideoWorkbench("trim", { durationMs: 10_000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installMediaMock(video, { durationSeconds: 10 });
    mockElementRect(view.byTestID("video-trim-timeline-track"), 1000, 96);

    await click(view.byTestID("video-trim-play-toggle"));
    expect(mockVideo.paused).toBe(false);

    const startHandle = view.byTestID("video-trim-handle-start");
    await dispatchPointerEvent(startHandle, "pointerdown", 0, 20, 1);
    await dispatchPointerEvent(startHandle, "pointermove", 200, 20, 1);
    await dispatchPointerEvent(startHandle, "pointerup", 200, 20, 1);
    expect(mockVideo.paused).toBe(true);
    expect(document.activeElement).toBe(startHandle);
    expect(startHandle.getAttribute("aria-valuenow")).toBe("2000");
    expect(mockVideo.currentTime).toBe(2);

    const endHandle = view.byTestID("video-trim-handle-end");
    await dispatchPointerEvent(endHandle, "pointerdown", 1000, 20, 2);
    await dispatchPointerEvent(endHandle, "pointermove", 600, 20, 2);
    await dispatchPointerEvent(endHandle, "pointerup", 600, 20, 2);
    expect(document.activeElement).toBe(endHandle);
    expect(endHandle.getAttribute("aria-valuenow")).toBe("6000");

    const playhead = view.byTestID("video-trim-playhead");
    await dispatchPointerEvent(playhead, "pointerdown", 600, 20, 3);
    await dispatchPointerEvent(playhead, "pointermove", 800, 20, 3);
    await dispatchPointerEvent(playhead, "pointerup", 800, 20, 3);
    expect(document.activeElement).toBe(playhead);
    expect(playhead.getAttribute("aria-valuenow")).toBe("8000");
    expect(view.byTestID<HTMLButtonElement>("video-trim-set-in").disabled).toBe(true);

    // Drag end back to 10s, position playhead at 8s, then test I/O hotkeys (ignored inside inputs)
    await dispatchPointerEvent(endHandle, "pointerdown", 600, 20, 4);
    await dispatchPointerEvent(endHandle, "pointermove", 1000, 20, 4);
    await dispatchPointerEvent(endHandle, "pointerup", 1000, 20, 4);
    await dispatchPointerEvent(playhead, "pointerdown", 1000, 20, 5);
    await dispatchPointerEvent(playhead, "pointermove", 800, 20, 5);
    await dispatchPointerEvent(playhead, "pointerup", 800, 20, 5);
    const stage = view.byTestID("video-trim-stage");
    await pressKey(stage, "i");
    expect(startHandle.getAttribute("aria-valuenow")).toBe("8000");

    await act(async () => mockVideo.emitTimeUpdate(9));
    await pressKey(view.byTestID<HTMLInputElement>("video-trim-start-input"), "o");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("10000");
    await pressKey(stage, "o");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("9000");

    // Validation: no mm:ss.SSS jargon, <100ms, out-of-range
    const endInput = view.byTestID<HTMLInputElement>("video-trim-end-input");
    await setInput(endInput, "bad");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().videoTrimInvalidTimeFormat(),
    );
    expect(view.byTestID("video-trim-validation-error").textContent).not.toContain("mm:ss.SSS");
    await setInput(endInput, "00:08.050");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().errVideoTrimTooShort(),
    );
    await setInput(endInput, "00:12.000");
    expect(view.byTestID("video-trim-validation-error").textContent).toBe(
      activeMessages().errVideoTrimInvalidRange(),
    );
    await setInput(endInput, "00:09.500");
    expect(view.queryTestID("video-trim-validation-error")).toBeNull();

    await click(view.byTestID("video-trim-reset"));
    expect(startHandle.getAttribute("aria-valuenow")).toBe("0");
    expect(endHandle.getAttribute("aria-valuenow")).toBe("10000");
    expect(view.byTestID<HTMLButtonElement>("video-trim-confirm").disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    await view.unmount();
  });

  test("loops across ended sequence, isolates Space on sliders/inputs, syncs volume, guards unsaved exit, and handles NTSC rounding + submit errors", async () => {
    setPlaybackVolumePct(60);
    const { view, onClose, onSubmit } = await openVideoWorkbench("trim", { durationMs: 10_000 });
    const video = view.byTestID<HTMLVideoElement>("video-trim-video");
    const mockVideo = installMediaMock(video, { durationSeconds: 10 });
    expect(video.volume).toBeCloseTo(playbackVolumeToGain(60), 4);
    await act(async () => togglePlaybackMuted());
    expect(video.muted).toBe(true);
    expect(view.byTestID("video-editor-modal").getAttribute("data-unsaved")).toBe("false");

    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:02.000");
    await setInput(view.byTestID<HTMLInputElement>("video-trim-end-input"), "00:05.000");
    await waitFor(
      () => view.byTestID("video-editor-modal").getAttribute("data-unsaved") === "true",
      "video editor marked unsaved",
    );
    const stage = view.byTestID("video-trim-stage");
    await act(async () => mockVideo.emitTimeUpdate(0));
    await pressKey(stage, " ");
    expect(mockVideo.currentTime).toBe(2);

    // Loop across timeupdate past out point and natural pause(ended=true)->ended sequence
    await act(async () => mockVideo.emitTimeUpdate(5.1));
    expect(mockVideo.currentTime).toBe(2);
    expect(mockVideo.paused).toBe(false);
    await act(async () => mockVideo.emitNaturalEnd());
    expect(mockVideo.currentTime).toBe(2);
    expect(mockVideo.paused).toBe(false);

    // Space inside inputs and [role="slider"] controls MUST NOT toggle playback
    const pauseBefore = mockVideo.pauseCalls;
    const volumeThumb = view
      .byTestID("video-trim-volume-slider")
      .querySelector<HTMLElement>('[role="slider"], input[type="range"]');
    expect(volumeThumb).not.toBeNull();
    for (const target of [
      view.byTestID("video-trim-start-input"),
      view.byTestID("video-trim-handle-start"),
      view.byTestID("video-trim-handle-end"),
      view.byTestID("video-trim-playhead"),
      volumeThumb!,
    ]) {
      await pressKey(target, " ");
    }
    expect(mockVideo.pauseCalls).toBe(pauseBefore);

    // Turning loop off pauses at out point
    await click(view.byTestID("video-trim-loop-toggle"));
    await act(async () => mockVideo.emitTimeUpdate(5.1));
    expect(mockVideo.paused).toBe(true);
    expect(mockVideo.currentTime).toBe(5);

    // 3-key unsaved confirm blocks Ctrl+Enter while open; direct submit works when clean
    await click(view.byTestID("video-trim-cancel"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "unsaved open");
    await pressKey(stage, "Enter", { ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(0);
    await click(view.byTestID("video-editor-unsaved-keep"));
    await waitFor(() => !view.queryTestID("video-editor-unsaved-dialog"), "unsaved closed");

    await pressKey(stage, "Enter", { ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await click(view.byTestID("video-trim-cancel"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "unsaved reopen");
    await click(view.byTestID("video-editor-unsaved-discard"));
    expect(onClose).toHaveBeenCalledTimes(1);
    await view.unmount();

    // Duplicate-submit guard + localized error banner
    let rejectSubmit!: (reason: unknown) => void;
    const failingSubmit = mock(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    const failed = await openVideoWorkbench("trim", {
      overrides: { onSubmit: failingSubmit },
    });
    await setInput(failed.view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:01.000");
    const confirmBtn = failed.view.byTestID<HTMLButtonElement>("video-trim-confirm");
    await click(confirmBtn);
    await waitFor(() => confirmBtn.disabled, "disabled in flight");
    await click(confirmBtn);
    expect(failingSubmit).toHaveBeenCalledTimes(1);
    await act(async () => rejectSubmit(new Error(encodeAppError("ffmpeg_not_found"))));
    await waitFor(() => Boolean(failed.view.queryTestID("video-trim-error")), "error banner");
    expect(failed.view.byTestID("video-trim-error").textContent).toContain(
      activeMessages().errFfmpegNotFound(),
    );
    await failed.view.unmount();

    // NTSC rounding caps end_ms at recorded duration_ms and falls back when recorded duration is 0
    const ntsc = await openVideoWorkbench("trim", { durationMs: 1000 });
    const ntscMock = installMediaMock(ntsc.view.byTestID<HTMLVideoElement>("video-trim-video"), {
      durationSeconds: 1.001,
    });
    await act(async () => {
      ntscMock.emitLoadedMetadata();
      ntscMock.emitDurationChange();
    });
    expect(ntsc.view.byTestID("video-trim-handle-end").getAttribute("aria-valuemax")).toBe("1000");
    await ntsc.view.unmount();

    const fallback = await openVideoWorkbench("trim", { durationMs: 0 });
    const fbMock = installMediaMock(fallback.view.byTestID<HTMLVideoElement>("video-trim-video"), {
      durationSeconds: 4.2,
    });
    await act(async () => fbMock.emitLoadedMetadata());
    expect(fallback.view.byTestID("video-trim-handle-end").getAttribute("aria-valuemax")).toBe(
      "4200",
    );
    await fallback.view.unmount();
  });
});

describe("VideoEditorModal (speed tool)", () => {
  test("renders DaVinci speed inspector without unchanged hint, dims A1 on mute, and loops/resets normal playback", async () => {
    const { view } = await openVideoWorkbench("speed");
    const video = view.byTestID<HTMLVideoElement>("video-speed-video");
    const media = installMediaMock(video, { durationSeconds: 10 });

    expect(view.byTestID("video-editor-tool-speed").getAttribute("aria-selected")).toBe("true");
    expect(view.queryTestID("video-speed-unchanged-hint")).toBeNull();
    const confirm = view.byTestID<HTMLButtonElement>("video-speed-confirm");
    expect(confirm.disabled).toBe(true);
    expect(confirm.textContent).toBe("导出变速");

    await click(view.byTestID("video-speed-audio-mute"));
    expect(confirm.disabled).toBe(true);
    expect(video.muted).toBe(true);
    expect(view.byTestID("video-speed-a1-strip").getAttribute("data-muted")).toBe("true");

    await click(view.byTestID("video-speed-audio-sync"));
    expect(video.muted).toBe(false);
    await act(async () => setPlaybackVolumePct(80));
    expect(video.volume).toBeCloseTo(playbackVolumeToGain(80), 5);
    await click(view.byTestID("video-speed-preset-200"));
    expect(video.playbackRate).toBe(2);
    expect(view.byTestID("video-speed-output-duration").textContent).toBe("00:05.000");

    await click(view.byTestID("video-speed-play-toggle"));
    await act(async () => media.emitTimeUpdate(5));
    expect(view.byTestID("video-speed-tl-clock").textContent).toBe("00:02.500");
    await act(async () => media.emitNaturalEnd());
    expect(media.paused).toBe(false);
    expect(view.byTestID("video-speed-tl-clock").textContent).toBe("00:00.000");

    await click(view.byTestID("video-speed-loop-toggle"));
    await act(async () => media.emitNaturalEnd());
    expect(media.paused).toBe(true);

    await click(view.byTestID("video-speed-reset"));
    expect(confirm.disabled).toBe(true);
    expect(video.playbackRate).toBe(1);
    await view.unmount();
  });

  test("double-buffers reverse/ping-pong on canvas when 2D exists and falls back to native video otherwise", async () => {
    const canvasMock = installCanvas2DMock(true);
    try {
      const { view } = await openVideoWorkbench("speed");
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      const media = installMediaMock(video, {
        durationSeconds: 10,
        readyState: 1,
        videoWidth: 640,
        videoHeight: 360,
      });

      await click(view.byTestID("video-speed-mode-reverse"));
      const canvas = view.byTestID<HTMLCanvasElement>("video-speed-canvas");
      expect(canvas.hidden).toBe(true);
      expect(video.className).not.toContain("is-offscreen");
      await act(async () => media.emitSeeked(10));
      expect(canvasMock.drawCalls).toHaveLength(0);
      expect(canvas.hidden).toBe(true);
      expect(video.className).not.toContain("is-offscreen");

      media.setReadyState(2);
      await act(async () => media.emitSeeked(9.5));
      expect(canvas.width).toBe(640);
      expect(canvas.height).toBe(360);
      expect(canvasMock.drawCalls).toEqual([{ width: 640, height: 360 }]);
      expect(canvas.hidden).toBe(false);
      expect(video.className).toContain("is-offscreen");

      await click(view.byTestID("video-speed-mode-normal"));
      expect(canvas.hidden).toBe(true);
      expect(video.className).not.toContain("is-offscreen");
      await view.unmount();
    } finally {
      canvasMock.restore();
    }

    const noCanvas = installCanvas2DMock(false);
    try {
      const { view } = await openVideoWorkbench("speed");
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      installMediaMock(video, { durationSeconds: 10 });
      await click(view.byTestID("video-speed-mode-reverse"));
      expect(video.className).not.toContain("is-offscreen");
      const canvas = view.queryTestID<HTMLCanvasElement>("video-speed-canvas");
      expect(canvas === null || canvas.hidden).toBe(true);
      await view.unmount();
    } finally {
      noCanvas.restore();
    }
  });

  test("drives reverse/ping-pong at 1x wall clock, coalesces seeking targets, and stops at effective video_duration_ms", async () => {
    const raf = installRafMock();
    try {
      const { view } = await openVideoWorkbench("speed", { durationMs: 10_000 });
      const video = view.byTestID<HTMLVideoElement>("video-speed-video");
      const media = installMediaMock(video, { durationSeconds: 10 });

      await click(view.byTestID("video-speed-mode-reverse"));
      await click(view.byTestID("video-speed-preset-200"));
      expect(video.muted).toBe(true);
      expect(view.byTestID("video-speed-a1-strip").getAttribute("data-muted")).toBe("false");

      await click(view.byTestID("video-speed-play-toggle"));
      await act(async () => {
        raf.step(0);
        raf.step(2_500);
      });
      expect(Math.round(media.currentTime * 1000)).toBe(5_000);

      // Skip seeks while seeking and catch up once seeked fires
      const seeksBefore = media.seekLog.length;
      media.setSeeking(true);
      await act(async () => raf.step(3_500));
      expect(media.seekLog.length).toBe(seeksBefore);
      media.setSeeking(false);
      await act(async () => raf.step(3_505));
      expect(Math.round(media.currentTime * 1000)).toBe(2_990);

      // Loop off pauses cleanly at output end
      await click(view.byTestID("video-speed-loop-toggle"));
      await act(async () => raf.step(10_000));
      expect(view.byTestID("video-speed-tl-clock").textContent).toBe("00:05.000");
      expect(raf.pendingCount).toBe(0);

      // Ping-pong turnaround mutes reverse leg
      await click(view.byTestID("video-speed-mode-ping_pong"));
      await click(view.byTestID("video-speed-loop-toggle"));
      await click(view.byTestID("video-speed-play-toggle"));
      await act(async () => {
        raf.step(10_000);
        raf.step(12_500);
      });
      expect(video.muted).toBe(false);
      await act(async () => raf.step(17_500));
      expect(media.paused).toBe(true);
      expect(video.muted).toBe(true);

      // Paused speed change syncs currentTime; reset clears pending seek target
      await click(view.byTestID("video-speed-play-toggle"));
      await click(view.byTestID("video-speed-mode-normal"));
      await pressKey(view.byTestID("video-speed-playhead"), "ArrowRight", { shiftKey: true });
      await setInput(view.byTestID("video-speed-input"), "2");
      expect(Math.round(media.currentTime * 1000)).toBe(2_000);
      media.setSeeking(true);
      await click(view.byTestID("video-speed-reset"));
      await act(async () => media.emitSeeked(9));
      expect(Math.round(media.currentTime * 1000)).toBe(0);
      await view.unmount();

      // Tail container padding must not extend effective video_duration_ms playback or reset paused End seeks
      const tail = await openVideoWorkbench("speed", { durationMs: 6_000, videoDurationMs: 2_000 });
      const tailVideo = tail.view.byTestID<HTMLVideoElement>("video-speed-video");
      const tailMedia = installMediaMock(tailVideo, { durationSeconds: 6 });
      await click(tail.view.byTestID("video-speed-preset-200"));
      await pressKey(tail.view.byTestID("video-speed-playhead"), "End");
      await act(async () => tailMedia.emitTimeUpdate(2.0));
      expect(tailMedia.paused).toBe(true);
      expect(Math.round(tailMedia.currentTime * 1000)).toBe(2_000);

      await click(tail.view.byTestID("video-speed-play-toggle"));
      await click(tail.view.byTestID("video-speed-loop-toggle"));
      tailVideo.currentTime = 2.0;
      await act(async () => raf.step(16));
      expect(tailMedia.paused).toBe(true);
      expect(Math.round(tailMedia.currentTime * 1000)).toBe(0);
      await tail.view.unmount();
    } finally {
      raf.restore();
    }
  });

  test("isolates Space, validates >60s reverse and <100ms output, guards dirty close, and prevents duplicate submit", async () => {
    const long = await openVideoWorkbench("speed", { durationMs: 61_000 });
    await click(long.view.byTestID("video-speed-mode-reverse"));
    expect(long.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(true);
    expect(long.view.byTestID("video-speed-reverse-too-long").textContent).toContain(
      activeMessages().videoSpeedReverseTooLongWarning(),
    );
    await click(long.view.byTestID("video-speed-mode-normal"));
    await click(long.view.byTestID("video-speed-preset-200"));
    expect(long.view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(false);
    await long.view.unmount();

    const short = await openVideoWorkbench("speed", { durationMs: 300 });
    await click(short.view.byTestID("video-speed-preset-400"));
    expect(short.view.byTestID("video-speed-validation-error").textContent).toContain(
      activeMessages().errVideoSpeedOutputTooShort(),
    );
    await setInput(short.view.byTestID("video-speed-input"), "5");
    expect(short.view.byTestID("video-speed-validation-error").textContent).toContain(
      activeMessages().videoSpeedInvalidSpeedFormat(),
    );
    await short.view.unmount();

    let rejectFirst!: (cause: unknown) => void;
    let resolveSecond!: () => void;
    let submitCalls = 0;
    const onSubmit = mock(
      (_submission: Parameters<ComponentProps<typeof VideoEditorModal>["onSubmit"]>[0]): Promise<void> => {
        submitCalls += 1;
        return submitCalls === 1
          ? new Promise<void>((_resolve, reject) => {
              rejectFirst = reject;
            })
          : new Promise<void>((resolve) => {
              resolveSecond = resolve;
            });
      },
    );
    const { view, onClose } = await openVideoWorkbench("speed", { overrides: { onSubmit } });
    const media = installMediaMock(view.byTestID<HTMLVideoElement>("video-speed-video"));
    const stage = view.byTestID("video-speed-stage");

    // Clean Escape closes immediately
    await pressKey(stage, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Space toggles playback on stage only, never on slider/input/tab
    await pressKey(stage, " ");
    expect(media.paused).toBe(false);
    const pauseBefore = media.pauseCalls;
    const sliderThumb = view
      .byTestID("video-speed-slider")
      .querySelector<HTMLElement>('[role="slider"], input[type="range"]');
    expect(sliderThumb).not.toBeNull();
    for (const target of [
      view.byTestID("video-speed-playhead"),
      view.byTestID("video-speed-input"),
      view.byTestID("video-speed-mode-normal"),
      sliderThumb!,
    ]) {
      await pressKey(target, " ");
    }
    expect(media.pauseCalls).toBe(pauseBefore);

    await click(view.byTestID("video-speed-mode-ping_pong"));
    await setInput(view.byTestID("video-speed-input"), "1.5");
    await click(view.byTestID("video-speed-audio-mute"));
    await click(view.byTestID("video-speed-cancel"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "unsaved open");
    await click(view.byTestID("video-editor-unsaved-keep"));

    // Ctrl+Enter submits once, ignores duplicate click/Escape, preserves error without frame buffer jargon
    await pressKey(stage, "Enter", { ctrlKey: true });
    await click(view.byTestID("video-speed-confirm"));
    await pressKey(view.byTestID("video-editor-modal"), "Escape");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => rejectFirst(new Error(encodeAppError("video_speed_reverse_memory_limit"))));
    await waitFor(() => Boolean(view.queryTestID("video-speed-error")), "speed error banner");
    expect(view.byTestID("video-speed-error").textContent).toContain(
      activeMessages().errVideoSpeedReverseMemoryLimit(),
    );
    expect(activeMessages().errVideoSpeedReverseMemoryLimit().toLowerCase()).not.toContain(
      "frame buffer",
    );

    await click(view.byTestID("video-speed-confirm"));
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]![0]).toEqual({
      kind: "video_speed",
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-1",
      mode: "ping_pong",
      speedPercent: 150,
      audioMode: "mute",
    });
    await act(async () => resolveSecond());
    await flushMicrotasks(2);
    await view.unmount();
  });

  test("reuses one video element, preserves playhead/shortcuts, resets playback state, and caches probes across all 5 modes", async () => {
    const probeSpy = spyOn(Tasks, "probeVideoAudio").mockResolvedValue({
      has_audio: true,
      display_width: 1080,
      display_height: 1920,
    });
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockResolvedValue({
      default_family: "Noto Sans CJK SC",
      fonts: [{ family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true }],
    });
    try {
      const { view } = await openVideoWorkbench("trim", { durationMs: 8000, videoDurationMs: 6000 });
      const video = view.byTestID<HTMLVideoElement>("video-trim-video");
      const media = installMediaMock(video, { durationSeconds: 8, readyState: 4 });
      let loadCalls = 0;
      Object.defineProperty(video, "load", {
        configurable: true,
        value: () => {
          loadCalls += 1;
        },
      });

      // Seek to mid-clip and start playing in Trim before switching across all 5 tools twice
      await act(async () => {
        media.emitTimeUpdate(3.25);
      });
      await click(view.byTestID("video-trim-play-toggle"));
      expect(media.paused).toBe(false);

      const sequence = [
        {
          tab: "video-editor-tool-speed",
          stageTestID: "video-speed-stage",
          videoTestID: "video-speed-video",
          clockTestID: "video-speed-playhead-clock",
        },
        {
          tab: "video-editor-tool-mux",
          stageTestID: "video-mux-stage",
          videoTestID: "video-mux-video",
          clockTestID: "video-mux-playhead-clock",
        },
        {
          tab: "video-editor-tool-text",
          stageTestID: "video-overlay-stage",
          videoTestID: "video-overlay-video",
          clockTestID: "video-overlay-playhead-clock",
        },
        {
          tab: "video-editor-tool-watermark",
          stageTestID: "video-watermark-stage",
          videoTestID: "video-watermark-video",
          clockTestID: "video-watermark-playhead-clock",
        },
        {
          tab: "video-editor-tool-trim",
          stageTestID: "video-trim-stage",
          videoTestID: "video-trim-video",
          clockTestID: "video-trim-playhead-clock",
        },
        {
          tab: "video-editor-tool-mux",
          stageTestID: "video-mux-stage",
          videoTestID: "video-mux-video",
          clockTestID: "video-mux-playhead-clock",
        },
        {
          tab: "video-editor-tool-text",
          stageTestID: "video-overlay-stage",
          videoTestID: "video-overlay-video",
          clockTestID: "video-overlay-playhead-clock",
        },
        {
          tab: "video-editor-tool-watermark",
          stageTestID: "video-watermark-stage",
          videoTestID: "video-watermark-video",
          clockTestID: "video-watermark-playhead-clock",
        },
      ] as const;

      for (const step of sequence) {
        await click(view.byTestID(step.tab));
        expect(view.byTestID(step.tab).getAttribute("aria-selected")).toBe("true");
        expect(view.byTestID<HTMLVideoElement>(step.videoTestID)).toBe(video);
        expect(media.paused).toBe(true);
        expect(media.playbackRate).toBe(1);
        expect(view.byTestID(step.clockTestID).textContent).toBe("00:03.250");
        // Verify tool handle stayed active right after switch (Space toggles playback without prior edits)
        await pressKey(view.byTestID(step.stageTestID), " ", { code: "Space" });
        expect(media.paused).toBe(false);
        await pressKey(view.byTestID(step.stageTestID), " ", { code: "Space" });
        expect(media.paused).toBe(true);
      }

      // Leaving Mux (replace mode mutes source video) must restore standard global volume/unmute in Trim
      await click(view.byTestID("video-editor-tool-mux"));
      expect(media.muted).toBe(true);
      expect(media.volume).toBe(0);
      await click(view.byTestID("video-editor-tool-trim"));
      expect(view.byTestID<HTMLVideoElement>("video-trim-video")).toBe(video);
      expect(media.muted).toBe(false);
      expect(media.volume).toBeCloseTo(playbackVolumeToGain(50), 6);

      // Leaving Speed after 2x playbackRate restores 1x; entering Speed past video_duration_ms clamps video.currentTime
      await act(async () => {
        media.emitTimeUpdate(7.5);
      });
      await click(view.byTestID("video-editor-tool-speed"));
      expect(view.byTestID("video-speed-playhead-clock").textContent).toBe("00:06.000");
      expect(media.currentTime).toBeCloseTo(6.0, 3);
      await click(view.byTestID("video-speed-preset-200"));
      expect(media.playbackRate).toBe(2);
      await click(view.byTestID("video-editor-tool-trim"));
      await click(view.byTestID("video-editor-unsaved-discard"));
      expect(media.playbackRate).toBe(1);

      expect(loadCalls).toBe(0);
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(fontSpy).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally {
      probeSpy.mockRestore();
      fontSpy.mockRestore();
    }
  });

  test("upgrades in-flight background prewarm failure to error with retry when user switches into mux or text", async () => {
    let rejectProbe!: (cause: unknown) => void;
    let rejectFonts!: (cause: unknown) => void;
    const probeSpy = spyOn(Tasks, "probeVideoAudio")
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectProbe = reject;
          }),
      )
      .mockResolvedValueOnce({ has_audio: true });
    const fontSpy = spyOn(Tasks, "listOverlayFonts")
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFonts = reject;
          }),
      )
      .mockResolvedValueOnce({
        default_family: "Noto Sans CJK SC",
        fonts: [{ family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true }],
      });
    try {
      const { view } = await openVideoWorkbench("trim", { durationMs: 8000 });
      // Wait for the 80ms background prewarm to launch both IPCs in flight
      await waitFor(
        () => probeSpy.mock.calls.length === 1 && fontSpy.mock.calls.length === 1,
        "background prewarm launched",
      );

      // Switch into mux while prewarm probe is in flight, then fail it -> must show retry instead of stuck loading
      await click(view.byTestID("video-editor-tool-mux"));
      await act(async () => {
        rejectProbe(new Error(encodeAppError("local_transcode_failed")));
        await Promise.resolve();
      });
      await waitFor(() => Boolean(view.queryTestID("video-mux-probe-retry")), "mux retry shown");
      await click(view.byTestID("video-mux-probe-retry"));
      await waitFor(
        () => !view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled,
        "mux retry succeeded",
      );

      // Switch into text while prewarm fonts is in flight, then fail it -> must show retry instead of stuck loading
      await click(view.byTestID("video-editor-tool-text"));
      await act(async () => {
        rejectFonts(new Error("fontconfig unavailable"));
        await Promise.resolve();
      });
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-retry")), "font retry shown");
      await click(view.byTestID("video-overlay-font-retry"));
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font retry succeeded",
      );

      expect(probeSpy).toHaveBeenCalledTimes(2);
      expect(fontSpy).toHaveBeenCalledTimes(2);
      await view.unmount();
    } finally {
      probeSpy.mockRestore();
      fontSpy.mockRestore();
    }
  });
});
