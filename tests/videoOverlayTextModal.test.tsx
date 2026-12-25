import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { OverlayFontCatalog, VideoOverlayTextItem } from "@/api/client";
import { setPlaybackVolumePct, togglePlaybackMuted } from "@/components/shared/playbackVolume";
import { VideoOverlayTextModal } from "@/features/video-editor/VideoOverlayTextModal";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import { MediaJobs } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const SAMPLE_CATALOG: OverlayFontCatalog = {
  default_family: "Noto Sans CJK SC",
  fonts: [
    { family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true },
    { family: "SimHei", display_name_zh: "黑体", supports_cjk: true },
    { family: "DejaVu Sans", supports_cjk: false },
  ],
};

function installVideoMock(
  video: HTMLVideoElement,
  options: { durationSeconds?: number; videoWidth?: number; videoHeight?: number } = {},
) {
  const durationSeconds = options.durationSeconds ?? 10;
  let paused = true;
  let ended = false;
  let currentTime = 0;

  Object.defineProperty(video, "duration", { configurable: true, get: () => durationSeconds });
  Object.defineProperty(video, "videoWidth", {
    configurable: true,
    get: () => options.videoWidth ?? 1920,
  });
  Object.defineProperty(video, "videoHeight", {
    configurable: true,
    get: () => options.videoHeight ?? 1080,
  });
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  Object.defineProperty(video, "ended", { configurable: true, get: () => ended });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
      ended = false;
    },
  });
  Object.defineProperty(video, "play", {
    configurable: true,
    value: () => {
      paused = false;
      ended = false;
      video.dispatchEvent(new Event("play"));
      return Promise.resolve();
    },
  });
  Object.defineProperty(video, "pause", {
    configurable: true,
    value: () => {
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
    emitTimeUpdate(seconds: number) {
      currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate"));
    },
    emitEnded() {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      video.dispatchEvent(new Event("pause"));
      video.dispatchEvent(new Event("ended"));
    },
  };
}

function renderModal(overrides: Partial<ComponentProps<typeof VideoOverlayTextModal>> = {}) {
  const props: ComponentProps<typeof VideoOverlayTextModal> = {
    open: true,
    sourceURL: "/media/clip.mp4",
    sourceName: "镜头一.mp4",
    durationMs: 10_000,
    videoWidth: 1920,
    videoHeight: 1080,
    onClose: mock(() => {}),
    onSubmit: mock(async () => {}),
    ...overrides,
  };
  return render(<VideoOverlayTextModal {...props} />);
}

afterEach(() => {
  resetLocaleForTest();
  setPlaybackVolumePct(50);
  if (globalThis.localStorage?.getItem("kurobako.playback-volume")?.includes('"muted":true')) {
    togglePlaybackMuted();
  }
});

describe("VideoOverlayTextModal", () => {
  test("auto-selects recommended CJK font, supports bilingual font search, warns non-blockingly on non-CJK font with Chinese text, and restores recommended font", async () => {
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const submitted: VideoOverlayTextItem[][] = [];
    try {
      const view = await renderModal({
        onSubmit: async (items) => {
          submitted.push(items);
        },
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "recommended CJK font loaded",
      );

      // 默认空白正文禁用提交并显示轻量内联提示
      expect((view.byTestID("video-overlay-confirm") as HTMLButtonElement).disabled).toBe(true);
      expect(view.byTestID("video-overlay-empty-hint").textContent).toBe(
        activeMessages().videoOverlayTextEmptyHint(),
      );

      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "夜幕降临");
      expect((view.byTestID("video-overlay-confirm") as HTMLButtonElement).disabled).toBe(false);
      expect(view.queryTestID("video-overlay-cjk-warning")).toBeNull();

      // 打开可搜索字体选择器，按英文搜索 DejaVu 并选中非 CJK 字体
      await click(view.byTestID("video-overlay-font-trigger"));
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-search")), "font search visible");
      await setInput(view.byTestID("video-overlay-font-search") as HTMLInputElement, "dejavu");
      await waitFor(
        () => Boolean(document.querySelector('[data-font-family="DejaVu Sans"]')),
        "DejaVu option visible",
      );
      expect(document.querySelector('[data-font-family="SimHei"]')).toBeNull();
      await click(document.querySelector('[data-font-family="DejaVu Sans"]')!);

      await waitFor(() => Boolean(view.queryTestID("video-overlay-cjk-warning")), "CJK warning visible");
      // 非阻塞警告：提交按钮仍可用
      expect((view.byTestID("video-overlay-confirm") as HTMLButtonElement).disabled).toBe(false);

      // 一键切回推荐 CJK 字体
      await click(view.byTestID("video-overlay-use-recommended-font"));
      await waitFor(() => !view.queryTestID("video-overlay-cjk-warning"), "CJK warning cleared");
      expect(view.byTestID("video-overlay-font-trigger").textContent).toContain("思源黑体 CN");

      // 再搜索中文别名“黑体”
      await click(view.byTestID("video-overlay-font-trigger"));
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-search")), "font search reopened");
      await setInput(view.byTestID("video-overlay-font-search") as HTMLInputElement, "黑体");
      await waitFor(
        () => Boolean(document.querySelector('[data-font-family="SimHei"]')),
        "SimHei option visible",
      );
      expect(document.querySelector('[data-font-family="DejaVu Sans"]')).toBeNull();
      await click(document.querySelector('[data-font-family="SimHei"]')!);

      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitted.length === 1, "submitted once");
      expect(submitted[0]?.[0]?.font_family).toBe("SimHei");
      expect(submitted[0]?.[0]?.text).toBe("夜幕降临");
      await view.unmount();
    } finally {
      fontSpy.mockRestore();
    }
  });

  test("manages multiple presets, style sync to overlay, Set In/Out, end-frame pause visibility, and Space toggle", async () => {
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const submitted: VideoOverlayTextItem[][] = [];
    try {
      const view = await renderModal({
        onSubmit: async (items) => {
          submitted.push(items);
        },
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "recommended font ready",
      );

      const videoEl = view.byTestID("video-overlay-video") as HTMLVideoElement;
      const mockVideo = installVideoMock(videoEl, {
        durationSeconds: 10,
        videoWidth: 1920,
        videoHeight: 1080,
      });

      // 输入第 1 条（默认占满全片 0..10s，底中），含换行
      const textarea = view.byTestID("video-overlay-text-input") as HTMLTextAreaElement;
      await setInput(textarea, "第一行\n第二行");
      await click(view.byTestID("video-overlay-color-black"));
      await click(view.byTestID("video-overlay-backdrop-box"));
      await click(view.byTestID("video-overlay-weight-bold"));

      await waitFor(() => Boolean(view.queryTestID("video-overlay-preview-item-0")), "first preview item");
      const firstPreview = view.byTestID("video-overlay-preview-item-0");
      expect(firstPreview.dataset.overlayColor).toBe("black");
      expect(firstPreview.dataset.overlayContrast).toBe("light");
      expect(firstPreview.dataset.overlayBackdrop).toBe("box");
      expect(firstPreview.dataset.position).toBe("bottom_center");

      // 在文本框内按 Space 不切换播放；在舞台按 Space 切换播放/暂停
      await pressKey(textarea, " ", { code: "Space" });
      expect(mockVideo.paused).toBe(true);
      await pressKey(view.byTestID("video-overlay-stage"), " ", { code: "Space" });
      expect(mockVideo.paused).toBe(false);

      // 推进至 2.5s 并暂停，新增「+ 标题」预设并抓取时间点
      await act(async () => {
        mockVideo.emitTimeUpdate(2.5);
      });
      await click(view.byTestID("video-overlay-play-toggle"));
      expect(mockVideo.paused).toBe(true);

      await click(view.byTestID("video-overlay-add-title"));
      expect((view.byTestID("video-overlay-start-input") as HTMLInputElement).value).toBe(
        "00:02.500",
      );
      expect((view.byTestID("video-overlay-end-input") as HTMLInputElement).value).toBe(
        "00:05.500",
      );
      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "片头标题");
      await click(view.byTestID("video-overlay-pos-top_left"));

      // 在 2.5s 时可同时看到两条；在 10.0s 暂停于片尾时仅保留占满全片的第 1 条
      await waitFor(() => Boolean(view.queryTestID("video-overlay-preview-item-1")), "second preview item");
      await act(async () => {
        mockVideo.emitEnded();
      });
      await waitFor(() => !view.queryTestID("video-overlay-preview-item-1"), "second hidden at end");
      expect(view.queryTestID("video-overlay-preview-item-0")).not.toBeNull();

      // 删除第 2 条，重新添加标题并测试设为入点 / 设为出点
      await click(view.byTestID("video-overlay-item-delete-1"));
      await waitFor(() => !view.queryTestID("video-overlay-item-1"), "second item deleted");

      await click(view.byTestID("video-overlay-add-title"));
      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "新标题");
      await act(async () => {
        mockVideo.emitTimeUpdate(1.0);
      });
      await click(view.byTestID("video-overlay-set-in"));
      await act(async () => {
        mockVideo.emitTimeUpdate(4.0);
      });
      await click(view.byTestID("video-overlay-set-out"));
      expect((view.byTestID("video-overlay-start-input") as HTMLInputElement).value).toBe(
        "00:01.000",
      );
      expect((view.byTestID("video-overlay-end-input") as HTMLInputElement).value).toBe(
        "00:04.000",
      );

      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitted.length === 1, "submitted payload");
      expect(submitted[0]).toHaveLength(2);
      expect(submitted[0]?.[0]?.color).toBe("black");
      expect(submitted[0]?.[0]?.backdrop).toBe("box");
      expect(submitted[0]?.[0]?.font_weight).toBe("bold");
      expect(submitted[0]?.[1]?.start_ms).toBe(1000);
      expect(submitted[0]?.[1]?.end_ms).toBe(4000);
      await view.unmount();
    } finally {
      fontSpy.mockRestore();
    }
  });

  test("isolates overlay undo shortcuts, prevents duplicate submit/dismiss while in flight, surfaces error banner, and handles font load failure retry", async () => {
    let failFonts = true;
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockImplementation(async () => {
      if (failFonts) throw new Error("fontconfig failed");
      return SAMPLE_CATALOG;
    });
    let resolveSubmit!: () => void;
    let rejectSubmit!: (reason: unknown) => void;
    let submitCalls = 0;
    const onClose = mock(() => {});
    const onSubmit = mock(
      () =>
        new Promise<void>((resolve, reject) => {
          submitCalls += 1;
          resolveSubmit = resolve;
          rejectSubmit = reject;
        }),
    );

    const windowUndoListener = mock(() => {});
    window.addEventListener("keydown", windowUndoListener);
    try {
      const view = await renderModal({ onClose, onSubmit });
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-retry")), "font retry shown");
      failFonts = false;
      await click(view.byTestID("video-overlay-font-retry"));
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font retry succeeded",
      );

      // 非输入区按 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y 被拦截不冒泡到 window
      const stage = view.byTestID("video-overlay-stage");
      await pressKey(stage, "z", { ctrlKey: true });
      await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
      await pressKey(stage, "y", { ctrlKey: true });
      expect(windowUndoListener).not.toHaveBeenCalled();

      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "片名");
      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitCalls === 1, "first submit started");

      // 提交期间防重入并阻止 Escape / 关闭按钮误关
      await click(view.byTestID("video-overlay-confirm"));
      await pressKey(view.byTestID("video-overlay-text-modal"), "Escape");
      expect(submitCalls).toBe(1);
      expect(onClose).not.toHaveBeenCalled();

      // 失败后保留输入原位报错
      await act(async () => {
        rejectSubmit(new Error("boom"));
      });
      await waitFor(() => Boolean(view.queryTestID("video-overlay-error")), "submit error shown");
      expect((view.byTestID("video-overlay-text-input") as HTMLTextAreaElement).value).toBe("片名");

      // 重试成功
      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitCalls === 2, "retry submit started");
      await act(async () => {
        resolveSubmit();
      });
      await flushMicrotasks();
      await view.unmount();
    } finally {
      window.removeEventListener("keydown", windowUndoListener);
      fontSpy.mockRestore();
    }
  });

  test("ignores stale font catalog response after source change and blocks <100ms videos", async () => {
    let resolveFirst!: (catalog: OverlayFontCatalog) => void;
    let callCount = 0;
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<OverlayFontCatalog>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        default_family: "SimHei",
        fonts: [{ family: "SimHei", display_name_zh: "黑体", supports_cjk: true }],
      });
    });

    try {
      const view = await renderModal({ durationMs: 80, sourceURL: "/media/short-1.mp4" });
      expect(view.queryTestID("video-overlay-short-notice")).not.toBeNull();
      expect((view.byTestID("video-overlay-confirm") as HTMLButtonElement).disabled).toBe(true);

      await view.rerender(
        <VideoOverlayTextModal
          open
          sourceURL="/media/short-2.mp4"
          sourceName="镜头二.mp4"
          durationMs={5000}
          videoWidth={1080}
          videoHeight={1920}
          onClose={mock(() => {})}
          onSubmit={mock(async () => {})}
        />,
      );
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("黑体") ?? false,
        "second source font loaded",
      );
      // 过期响应不应覆盖当前会话字体
      await act(async () => {
        resolveFirst(SAMPLE_CATALOG);
      });
      await flushMicrotasks();
      expect(view.byTestID("video-overlay-font-trigger").textContent).toContain("黑体");
      await view.unmount();
    } finally {
      fontSpy.mockRestore();
    }
  });

  test("pins primary middle-anchor item in centered slot and places overlapping items in downward tail", async () => {
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    try {
      const view = await renderModal();
      await waitFor(
        () =>
          view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "recommended font ready",
      );
      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "中部首条");
      await click(view.byTestID("video-overlay-pos-middle_center"));
      await waitFor(
        () => Boolean(view.queryTestID("video-overlay-preview-item-0")),
        "primary middle item visible",
      );

      await click(view.byTestID("video-overlay-add-subtitle"));
      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "中部次条");
      await click(view.byTestID("video-overlay-pos-middle_center"));
      await waitFor(
        () => Boolean(view.queryTestID("video-overlay-preview-item-1")),
        "overlapping middle item visible",
      );

      const anchor = view.byTestID("video-overlay-anchor-middle_center");
      const slot = anchor.querySelector(".video-overlay-middle-slot");
      const tail = slot?.querySelector(".video-overlay-middle-tail");
      const first = view.byTestID("video-overlay-preview-item-0");
      const second = view.byTestID("video-overlay-preview-item-1");
      expect(slot).not.toBeNull();
      expect(tail).not.toBeNull();
      expect(first.parentElement).toBe(slot);
      expect(second.parentElement).toBe(tail);
      await view.unmount();
    } finally {
      fontSpy.mockRestore();
    }
  });

  test("syncs 100ms subtitles via rAF during playback, cancels on pause, and reads live video currentTime for presets and markers", async () => {
    const fontSpy = spyOn(MediaJobs, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const origRAF = globalThis.requestAnimationFrame;
    const origCAF = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const pending = new Map<number, FrameRequestCallback>();
    const cancelled: number[] = [];
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      pending.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      cancelled.push(id);
      pending.delete(id);
    };
    const flushRAF = async () => {
      const entries = Array.from(pending.entries());
      pending.clear();
      await act(async () => {
        for (const [, cb] of entries) cb(performance.now());
      });
    };

    try {
      const view = await renderModal();
      await waitFor(
        () =>
          view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "recommended font ready",
      );
      const videoEl = view.byTestID("video-overlay-video") as HTMLVideoElement;
      const mockVideo = installVideoMock(videoEl, { durationSeconds: 10 });

      await setInput(view.byTestID("video-overlay-text-input") as HTMLTextAreaElement, "短闪字幕");
      await setInput(view.byTestID("video-overlay-start-input") as HTMLInputElement, "00:01.000");
      await setInput(view.byTestID("video-overlay-end-input") as HTMLInputElement, "00:01.100");
      expect(view.queryTestID("video-overlay-preview-item-0")).toBeNull();

      // 开始播放后不派发 timeupdate，仅推进 currentTime + rAF 即可命中 100ms 短字幕
      await click(view.byTestID("video-overlay-play-toggle"));
      expect(mockVideo.paused).toBe(false);
      expect(pending.size).toBeGreaterThan(0);

      videoEl.currentTime = 1.05;
      await flushRAF();
      expect(view.queryTestID("video-overlay-preview-item-0")).not.toBeNull();

      videoEl.currentTime = 1.15;
      await flushRAF();
      expect(view.queryTestID("video-overlay-preview-item-0")).toBeNull();

      // 直接改动 currentTime（无 timeupdate、无 rAF），预设与入/出点必须读到实时播放头
      videoEl.currentTime = 2.34;
      await click(view.byTestID("video-overlay-add-title"));
      expect((view.byTestID("video-overlay-start-input") as HTMLInputElement).value).toBe(
        "00:02.340",
      );
      expect((view.byTestID("video-overlay-end-input") as HTMLInputElement).value).toBe(
        "00:05.340",
      );

      videoEl.currentTime = 3.1;
      await click(view.byTestID("video-overlay-set-in"));
      expect((view.byTestID("video-overlay-start-input") as HTMLInputElement).value).toBe(
        "00:03.100",
      );

      // 推进 rAF 到 3.3s 使「设为出点」可用，再无事件跃迁至 4.6s 仍须抓取实时值
      videoEl.currentTime = 3.3;
      await flushRAF();
      videoEl.currentTime = 4.6;
      await click(view.byTestID("video-overlay-set-out"));
      expect((view.byTestID("video-overlay-end-input") as HTMLInputElement).value).toBe(
        "00:04.600",
      );
      expect(view.byTestID("video-overlay-playhead-clock").textContent).toContain("00:04.600");

      // 暂停后取消在途 rAF
      await click(view.byTestID("video-overlay-play-toggle"));
      expect(mockVideo.paused).toBe(true);
      expect(cancelled.length).toBeGreaterThan(0);
      expect(pending.size).toBe(0);
      await view.unmount();
    } finally {
      globalThis.requestAnimationFrame = origRAF;
      globalThis.cancelAnimationFrame = origCAF;
      fontSpy.mockRestore();
    }
  });
});
