import { act } from "react";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { OverlayFontCatalog } from "@/api/client";
import type { DerivedMediaSubmission } from "@/components/shared/workspaceContracts";
import { VideoEditorModal } from "@/features/video-editor/VideoEditorModal";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import { Tasks } from "@/mygo";
import { click, flushMicrotasks, pressKey, setInput, waitFor } from "./helpers/dom";
import { makeMediaPreview } from "./helpers/factories";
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

const SAMPLE_CATALOG: OverlayFontCatalog = {
  default_family: "Noto Sans CJK SC",
  fonts: [
    { family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true },
    { family: "SimHei", display_name_zh: "黑体", supports_cjk: true },
    { family: "DejaVu Sans", supports_cjk: false },
  ],
};

afterEach(() => {
  resetLocaleForTest();
  resetPlaybackVolumeForTest();
});

describe("VideoEditorModal (subtitles direct manipulation)", () => {
  test("auto-selects CJK font, removes empty hint fluff, searches fonts bilingually, warns non-blockingly, and submits", async () => {
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const submitted: DerivedMediaSubmission[] = [];
    try {
      const { view } = await openVideoWorkbench("text", {
        width: 1920,
        height: 1080,
        overrides: { onSubmit: async (submission) => { submitted.push(submission); } },
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "recommended CJK font loaded",
      );

      expect(view.byTestID("video-editor-tool-text").getAttribute("aria-selected")).toBe("true");
      expect(view.queryTestID("video-overlay-empty-hint")).toBeNull();
      expect(view.byTestID<HTMLTextAreaElement>("video-overlay-text-input").placeholder).not.toContain(
        "Enter",
      );

      const confirmBtn = view.byTestID<HTMLButtonElement>("video-overlay-confirm");
      expect(confirmBtn.disabled).toBe(true);
      expect(confirmBtn.textContent).toBe("应用字幕");

      await setInput(view.byTestID<HTMLTextAreaElement>("video-overlay-text-input"), "夜幕降临");
      expect(confirmBtn.disabled).toBe(false);

      await click(view.byTestID("video-overlay-font-trigger"));
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-search")), "font search");
      await setInput(view.byTestID("video-overlay-font-search"), "dejavu");
      await waitFor(() => Boolean(document.querySelector('[data-font-family="DejaVu Sans"]')), "DejaVu");
      await click(document.querySelector('[data-font-family="DejaVu Sans"]')!);
      await waitFor(() => Boolean(view.queryTestID("video-overlay-cjk-warning")), "CJK warning");
      expect(confirmBtn.disabled).toBe(false);

      await click(view.byTestID("video-overlay-use-recommended-font"));
      await waitFor(() => !view.queryTestID("video-overlay-cjk-warning"), "warning cleared");

      await click(view.byTestID("video-overlay-font-trigger"));
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-search")), "search reopen");
      await setInput(view.byTestID("video-overlay-font-search"), "黑体");
      await waitFor(() => Boolean(document.querySelector('[data-font-family="SimHei"]')), "SimHei");
      await click(document.querySelector('[data-font-family="SimHei"]')!);

      await click(confirmBtn);
      await waitFor(() => submitted.length === 1, "submitted once");
      if (submitted[0]?.kind === "video_overlay_text") {
        expect(submitted[0].items[0]).toMatchObject({ font_family: "SimHei", text: "夜幕降临" });
      }
      await view.unmount();
    } finally {
      fontSpy.mockRestore();
    }
  });

  test("supports stage free drag with snap guides and Magnet toggle, 9-grid dock, XY inputs, and style presets", async () => {
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        mockElementRect(target as HTMLElement, 1000, 500);
        this.cb([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const submitted: DerivedMediaSubmission[] = [];
    try {
      const { view } = await openVideoWorkbench("text", {
        width: 1000,
        height: 500,
        overrides: { onSubmit: async (submission) => { submitted.push(submission); } },
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font ready",
      );

      await setInput(view.byTestID("video-overlay-text-input"), "主角登场");
      await click(view.byTestID("video-overlay-preset-cinema_yellow"));
      let itemEl = view.byTestID("video-overlay-preview-item-0");
      expect(itemEl.dataset.overlayColor).toBe("amber");
      expect(itemEl.dataset.overlayBackdrop).toBe("outline");
      expect(itemEl.dataset.posX).toBe("500");
      expect(itemEl.dataset.posY).toBe("840");

      // Drag near center snaps to (500, 500) with guide lines
      await dispatchPointerEvent(itemEl, "pointerdown", 500, 420, 1);
      await dispatchPointerEvent(itemEl, "pointermove", 488, 256, 1);
      expect(view.queryTestID("video-overlay-snap-x")).not.toBeNull();
      expect(view.queryTestID("video-overlay-snap-y")).not.toBeNull();
      itemEl = view.byTestID("video-overlay-preview-item-0");
      expect(itemEl.dataset.posX).toBe("500");
      expect(itemEl.dataset.posY).toBe("500");
      await dispatchPointerEvent(itemEl, "pointerup", 488, 256, 1);
      expect(view.queryTestID("video-overlay-snap-x")).toBeNull();

      // Magnet toggle disables snapping; N hotkey re-enables it
      await click(view.byTestID("video-overlay-snap-toggle"));
      await dispatchPointerEvent(itemEl, "pointerdown", 500, 250, 2);
      await dispatchPointerEvent(itemEl, "pointermove", 488, 256, 2);
      await dispatchPointerEvent(itemEl, "pointerup", 488, 256, 2);
      expect(view.byTestID("video-overlay-preview-item-0").dataset.posX).toBe("488");
      expect(view.byTestID("video-overlay-preview-item-0").dataset.posY).toBe("512");

      await pressKey(view.byTestID("video-overlay-stage"), "n");
      expect(view.byTestID("video-overlay-snap-toggle").getAttribute("aria-pressed")).toBe("true");

      await click(view.byTestID("video-overlay-pos-top_left"));
      expect(view.byTestID<HTMLInputElement>("video-overlay-pos-x-input").value).toBe("16");
      await setInput(view.byTestID("video-overlay-pos-x-input"), "27.5");
      await setInput(view.byTestID("video-overlay-pos-y-input"), "62.5");
      await click(view.byTestID("video-overlay-preset-big_title"));

      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitted.length === 1, "submitted free coords");
      if (submitted[0]?.kind === "video_overlay_text") {
        expect(submitted[0].items[0]).toMatchObject({
          text: "主角登场",
          position_x_permille: 275,
          position_y_permille: 625,
          font_size_pct: 8,
          font_weight: "bold",
          color: "white",
          backdrop: "outline",
        });
      }
      await view.unmount();
    } finally {
      globalThis.ResizeObserver = origRO;
      fontSpy.mockRestore();
    }
  });

  test("supports T1 clip move/trim drag, I/O live markers, local undo/redo isolation, and dirty tool-switch guard", async () => {
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const windowUndoListener = mock(() => {});
    window.addEventListener("keydown", windowUndoListener);
    try {
      const { view, onClose, onSubmit } = await openVideoWorkbench("text", {
        width: 1920,
        height: 1080,
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font ready",
      );

      const videoEl = view.byTestID<HTMLVideoElement>("video-overlay-video");
      const mockVideo = installMediaMock(videoEl, { durationSeconds: 10 });
      mockElementRect(view.byTestID("video-overlay-timeline-track"), 1000, 80);

      // Space isolated inside textarea and playhead slider
      const textarea = view.byTestID<HTMLTextAreaElement>("video-overlay-text-input");
      await setInput(textarea, "开场白");
      await pressKey(textarea, " ", { code: "Space" });
      expect(mockVideo.paused).toBe(true);
      await pressKey(view.byTestID("video-overlay-stage"), " ", { code: "Space" });
      expect(mockVideo.paused).toBe(false);
      await pressKey(view.byTestID("video-overlay-playhead"), " ", { code: "Space" });
      expect(mockVideo.paused).toBe(false);
      await click(view.byTestID("video-overlay-play-toggle"));

      await act(async () => mockVideo.emitTimeUpdate(2.0));
      await click(view.byTestID("video-overlay-add-title"));
      await setInput(textarea, "标题");

      await dispatchPointerEvent(view.byTestID("video-overlay-clip-1"), "pointerdown", 250, 20, 1);
      await dispatchPointerEvent(view.byTestID("video-overlay-clip-1"), "pointermove", 350, 20, 1);
      await dispatchPointerEvent(view.byTestID("video-overlay-clip-1"), "pointerup", 350, 20, 1);
      expect(view.byTestID<HTMLInputElement>("video-overlay-start-input").value).toBe("00:03.000");
      expect(view.byTestID<HTMLInputElement>("video-overlay-end-input").value).toBe("00:06.000");

      await dispatchPointerEvent(view.byTestID("video-overlay-clip-handle-end-1"), "pointerdown", 600, 20, 2);
      await dispatchPointerEvent(view.byTestID("video-overlay-clip-handle-end-1"), "pointermove", 450, 20, 2);
      await dispatchPointerEvent(view.byTestID("video-overlay-clip-handle-end-1"), "pointerup", 450, 20, 2);
      expect(view.byTestID<HTMLInputElement>("video-overlay-end-input").value).toBe("00:04.500");

      const stage = view.byTestID("video-overlay-stage");
      videoEl.currentTime = 3.2;
      await pressKey(stage, "i");
      expect(view.byTestID<HTMLInputElement>("video-overlay-start-input").value).toBe("00:03.200");
      videoEl.currentTime = 5.1;
      await pressKey(stage, "o");
      expect(view.byTestID<HTMLInputElement>("video-overlay-end-input").value).toBe("00:05.100");

      await click(view.byTestID("video-overlay-delete-selected"));
      expect(view.byTestID("video-overlay-item-count").textContent).toBe("1 / 50");
      await click(view.byTestID("video-overlay-undo"));
      expect(view.byTestID("video-overlay-item-count").textContent).toBe("2 / 50");

      await pressKey(stage, "Delete");
      await pressKey(stage, "z", { ctrlKey: true });
      await pressKey(stage, "z", { ctrlKey: true, shiftKey: true });
      expect(view.byTestID("video-overlay-item-count").textContent).toBe("1 / 50");
      expect(windowUndoListener).not.toHaveBeenCalled();

      await click(view.byTestID("video-editor-tool-trim"));
      await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "unsaved guard");
      await click(view.byTestID("video-editor-unsaved-keep"));

      while (!view.byTestID<HTMLButtonElement>("video-overlay-undo").disabled) {
        await click(view.byTestID("video-overlay-undo"));
      }
      await pressKey(stage, "Escape");
      expect(view.queryTestID("video-editor-unsaved-dialog")).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
      await view.unmount();
    } finally {
      window.removeEventListener("keydown", windowUndoListener);
      fontSpy.mockRestore();
    }
  });

  test("handles font retry, stale font isolation, <100ms block, rAF sync, and duplicate-submit guard", async () => {
    let resolveStale!: (catalog: OverlayFontCatalog) => void;
    let fontCall = 0;
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockImplementation(() => {
      fontCall += 1;
      if (fontCall === 1) return Promise.reject(new Error("fontconfig failed"));
      if (fontCall === 2) return Promise.resolve(SAMPLE_CATALOG);
      if (fontCall === 3) return new Promise((resolve) => { resolveStale = resolve; });
      return Promise.resolve({
        default_family: "SimHei",
        fonts: [{ family: "SimHei", display_name_zh: "黑体", supports_cjk: true }],
      });
    });

    let rejectSubmit!: (reason: unknown) => void;
    let resolveSubmit!: () => void;
    let submitCalls = 0;
    const onSubmit = mock(
      () => new Promise<void>((resolve, reject) => {
        submitCalls += 1;
        resolveSubmit = resolve;
        rejectSubmit = reject;
      }),
    );
    const raf = installRafMock();
    try {
      const { view, onClose } = await openVideoWorkbench("text", {
        width: 1920,
        height: 1080,
        overrides: { onSubmit },
      });
      await waitFor(() => Boolean(view.queryTestID("video-overlay-font-retry")), "font retry");
      await click(view.byTestID("video-overlay-font-retry"));
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font retry ok",
      );

      await setInput(view.byTestID("video-overlay-text-input"), "中部首条");
      await click(view.byTestID("video-overlay-pos-middle_center"));
      await click(view.byTestID("video-overlay-add-subtitle"));
      await setInput(view.byTestID("video-overlay-text-input"), "中部次条");
      await click(view.byTestID("video-overlay-pos-middle_center"));
      const videoEl = view.byTestID<HTMLVideoElement>("video-overlay-video");
      installMediaMock(videoEl, { durationSeconds: 10 });
      await setInput(view.byTestID("video-overlay-start-input"), "00:01.000");
      await setInput(view.byTestID("video-overlay-end-input"), "00:01.100");
      expect(view.queryTestID("video-overlay-preview-item-1")).toBeNull();
      await click(view.byTestID("video-overlay-play-toggle"));
      videoEl.currentTime = 1.05;
      await act(async () => raf.step(performance.now()));
      expect(view.queryTestID("video-overlay-preview-item-1")).not.toBeNull();

      await pressKey(view.byTestID("video-overlay-stage"), "Enter", { ctrlKey: true });
      await waitFor(() => submitCalls === 1, "first submit");
      await click(view.byTestID("video-overlay-confirm"));
      await pressKey(view.byTestID("video-editor-modal"), "Escape");
      expect(submitCalls).toBe(1);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => rejectSubmit(new Error("boom")));
      await waitFor(() => Boolean(view.queryTestID("video-overlay-error")), "submit error");
      await click(view.byTestID("video-overlay-confirm"));
      await waitFor(() => submitCalls === 2, "retry submit");
      await act(async () => resolveSubmit());
      await flushMicrotasks();

      await view.rerender(
        <VideoEditorModal
          open
          projectID="proj-1"
          sourceNodeID="vid-short"
          sourceAssetID="asset-short"
          media={makeMediaPreview({ name: "短片.mp4", media_url: "/media/s1.mp4", mime_type: "video/mp4", duration_ms: 80 })}
          initialTool="text"
          onClose={onClose}
          onSubmit={onSubmit}
        />,
      );
      expect(view.byTestID("video-overlay-short-notice").textContent).toBe(
        activeMessages().videoOverlayTextSourceTooShort(),
      );

      await view.rerender(
        <VideoEditorModal
          open
          projectID="proj-1"
          sourceNodeID="vid-2"
          sourceAssetID="asset-2"
          media={makeMediaPreview({ name: "镜头二.mp4", media_url: "/media/s2.mp4", mime_type: "video/mp4", duration_ms: 5000 })}
          initialTool="text"
          onClose={onClose}
          onSubmit={onSubmit}
        />,
      );
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("黑体") ?? false,
        "second source font",
      );
      await act(async () => resolveStale(SAMPLE_CATALOG));
      await flushMicrotasks();
      expect(view.byTestID("video-overlay-font-trigger").textContent).toContain("黑体");
      await view.unmount();
    } finally {
      raf.restore();
      fontSpy.mockRestore();
    }
  });

  test("aligns overlay rect flush with video stage, reacts to window resize without ResizeObserver, and replaces placeholder on short clips", async () => {
    const fontSpy = spyOn(Tasks, "listOverlayFonts").mockResolvedValue(SAMPLE_CATALOG);
    const origRO = globalThis.ResizeObserver;
    // @ts-expect-error simulating environment without ResizeObserver
    globalThis.ResizeObserver = undefined;
    const submitted: DerivedMediaSubmission[] = [];
    try {
      const { view } = await openVideoWorkbench("text", {
        durationMs: 3000,
        width: 1920,
        height: 1080,
        overrides: { onSubmit: async (submission) => { submitted.push(submission); } },
      });
      await waitFor(
        () => view.byTestID("video-overlay-font-trigger").textContent?.includes("思源黑体 CN") ?? false,
        "font ready",
      );

      const stage = view.byTestID("video-overlay-stage");
      expect(stage.classList.contains("is-flush")).toBe(true);
      mockElementRect(stage, 1000, 600);
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      const overlayRect = view.byTestID("video-overlay-rect");
      expect(overlayRect.style.left).toBe("0px");
      expect(overlayRect.style.top).toBe("18.75px");
      expect(overlayRect.style.width).toBe("1000px");
      expect(overlayRect.style.height).toBe("562.5px");

      // Clicking + Title on a 3s clip replaces the initial unedited empty placeholder in place
      await click(view.byTestID("video-overlay-add-title"));
      expect(view.byTestID("video-overlay-item-count").textContent).toBe("1 / 50");
      expect(view.byTestID<HTMLInputElement>("video-overlay-pos-x-input").value).toBe("50");
      expect(view.byTestID<HTMLInputElement>("video-overlay-pos-y-input").value).toBe("18");
      await setInput(view.byTestID("video-overlay-text-input"), "片头标题");
      expect(view.queryTestID("video-overlay-validation-error")).toBeNull();
      const confirmBtn = view.byTestID<HTMLButtonElement>("video-overlay-confirm");
      expect(confirmBtn.disabled).toBe(false);
      await click(confirmBtn);
      await waitFor(() => submitted.length === 1, "short clip title submitted");
      if (submitted[0]?.kind === "video_overlay_text") {
        expect(submitted[0].items).toHaveLength(1);
        expect(submitted[0].items[0]).toMatchObject({
          text: "片头标题",
          position_x_permille: 500,
          position_y_permille: 180,
          font_size_pct: 8,
          font_weight: "bold",
        });
      }
      await view.unmount();
    } finally {
      globalThis.ResizeObserver = origRO;
      fontSpy.mockRestore();
    }
  });
});
