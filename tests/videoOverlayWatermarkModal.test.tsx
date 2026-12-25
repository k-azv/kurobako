import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, useRef, useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@/api/queries";
import {
  VIDEO_WATERMARK_NOTICE_DURATION_MS,
  type VideoWatermarkCommitInput,
  type VideoWatermarkTarget,
} from "@/components/shared/videoWatermark";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasVideoWatermark } from "@/features/canvas/useCanvasVideoWatermark";
import { VideoOverlayWatermarkModal } from "@/features/video-editor/VideoOverlayWatermarkModal";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import * as mediaOrigin from "@/lib/mediaOrigin";
import {
  Assets,
  Library,
  MediaFiles,
  MediaJobs,
  Projects,
  type Asset,
  type AssetItem,
  type CanvasNode,
  type JobSummary,
  type SubmitVideoOverlayWatermarkRequest,
} from "@/mygo";
import {
  cleanupDom,
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
} from "./helpers/dom";
import { makeAsset, makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
  canvasStore.getState().reset();
});

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: "always" },
      mutations: { retry: false, networkMode: "always" },
    },
  });
}

function imageExtFromMime(mimeType: string): string {
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/jpeg") return "jpg";
  return "png";
}

function resolveFetchURL(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function imageMimeFromURL(url: string): string {
  if (url.endsWith(".gif")) return "image/gif";
  if (url.endsWith(".jpg")) return "image/jpeg";
  return "image/png";
}

function makeImageAsset(
  id: string,
  name: string,
  mimeType = "image/png",
  width = 200,
  height = 100,
): Asset {
  const ext = imageExtFromMime(mimeType);
  return makeAsset({
    id,
    project_id: "proj-1",
    kind: "image",
    name,
    mime_type: mimeType,
    width,
    height,
    duration_ms: 0,
    media_url: `http://127.0.0.1:9999/media/${id}.${ext}`,
    thumbnail_url: `http://127.0.0.1:9999/media/${id}.${ext}`,
    has_metadata: false,
    has_derivation: false,
  });
}

function makeImageLibraryItem(
  id: string,
  name: string,
  scope: "project" | "global",
  mimeType = "image/png",
  width = 200,
  height = 200,
): AssetItem {
  const ext = imageExtFromMime(mimeType);
  return {
    id,
    scope,
    ...(scope === "project" ? { project_id: "proj-1" } : {}),
    kind: "image",
    name,
    blob_id: `blob-${id}`,
    media: makeMediaPreview({
      name,
      mime_type: mimeType,
      media_url: `http://127.0.0.1:9999/media/lib-${id}.${ext}`,
      thumbnail_url: `http://127.0.0.1:9999/media/lib-${id}.${ext}`,
      width,
      height,
      duration_ms: 0,
      has_metadata: false,
    }),
    created_at: 1,
    updated_at: 1,
  };
}

function makeImageCanvasNode(
  id: string,
  name: string,
  assetID: string,
  mimeType = "image/png",
  width = 200,
  height = 100,
): CanvasNode {
  const ext = imageExtFromMime(mimeType);
  return makeCanvasNode({
    node: makeNode({
      id,
      project_id: "proj-1",
      type: "image",
      name,
      current_asset_id: assetID,
      media: makeMediaPreview({
        name,
        mime_type: mimeType,
        media_url: `http://127.0.0.1:9999/media/${id}.${ext}`,
        thumbnail_url: `http://127.0.0.1:9999/media/${id}.${ext}`,
        width,
        height,
        duration_ms: 0,
      }),
    }),
  });
}

function installVideoMock(
  element: HTMLVideoElement,
  options: { durationSeconds?: number; videoWidth?: number; videoHeight?: number } = {},
) {
  let paused = true;
  let playCalls = 0;
  let pauseCalls = 0;
  const durationSeconds = options.durationSeconds ?? 10;
  const videoWidth = options.videoWidth ?? 1920;
  const videoHeight = options.videoHeight ?? 1080;

  Object.defineProperty(element, "duration", { configurable: true, get: () => durationSeconds });
  Object.defineProperty(element, "videoWidth", { configurable: true, get: () => videoWidth });
  Object.defineProperty(element, "videoHeight", { configurable: true, get: () => videoHeight });
  Object.defineProperty(element, "paused", { configurable: true, get: () => paused });
  Object.defineProperty(element, "play", {
    configurable: true,
    value: () => {
      playCalls += 1;
      paused = false;
      element.dispatchEvent(new Event("play"));
      return Promise.resolve();
    },
  });
  Object.defineProperty(element, "pause", {
    configurable: true,
    value: () => {
      pauseCalls += 1;
      paused = true;
      element.dispatchEvent(new Event("pause"));
    },
  });
  Object.defineProperty(element, "load", { configurable: true, value: () => {} });

  return {
    get playCalls() {
      return playCalls;
    },
    get pauseCalls() {
      return pauseCalls;
    },
    get paused() {
      return paused;
    },
    resetCounts() {
      playCalls = 0;
      pauseCalls = 0;
    },
  };
}

function installCorsImageMocks(options: { naturalWidth?: number; naturalHeight?: number } = {}) {
  const naturalWidth = options.naturalWidth ?? 200;
  const naturalHeight = options.naturalHeight ?? 100;
  const createdURLs: string[] = [];
  const revokedURLs: string[] = [];
  let urlSeq = 0;
  let drawImageCalls = 0;
  let toBlobCalls = 0;

  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockResolvedValue(undefined);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = resolveFetchURL(input);
    const mime = imageMimeFromURL(url);
    const body = mime === "image/gif" ? "GIF89a" : "PNGDATA";
    return new Response(new Blob([body], { type: mime }), {
      status: 200,
      headers: { "Content-Type": mime },
    });
  });

  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob: Blob) => {
    urlSeq += 1;
    const prefix = blob.type === "image/png" ? "blob:static-png-" : "blob:raw-";
    const url = `${prefix}${urlSeq}`;
    createdURLs.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedURLs.push(url);
  };

  const OriginalImage = globalThis.Image;
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = naturalWidth;
    naturalHeight = naturalHeight;
    private _src = "";
    get src() {
      return this._src;
    }
    set src(value: string) {
      this._src = value;
      if (value) {
        queueMicrotask(() => this.onload?.());
      }
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.getContext = (() =>
    ({
      drawImage: () => {
        drawImageCalls += 1;
      },
    }) as unknown as CanvasRenderingContext2D) as unknown as typeof origGetContext;
  HTMLCanvasElement.prototype.toBlob = function (callback, type) {
    toBlobCalls += 1;
    queueMicrotask(() => callback(new Blob(["STATICPNG"], { type: type || "image/png" })));
  };

  return {
    createdURLs,
    revokedURLs,
    get drawImageCalls() {
      return drawImageCalls;
    },
    get toBlobCalls() {
      return toBlobCalls;
    },
    restore() {
      originSpy.mockRestore();
      fetchSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      globalThis.Image = OriginalImage;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    },
  };
}

function setElementRect(element: HTMLElement, width: number, height: number, left = 0, top = 0) {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => {},
    }),
  });
}

async function renderWatermarkModal(
  overrides: Partial<ComponentProps<typeof VideoOverlayWatermarkModal>> = {},
  client = makeQueryClient(),
) {
  const onClose = mock(() => {});
  const onSubmit = mock(
    async (_input: Omit<VideoWatermarkCommitInput, "sourceNodeID" | "sourceAssetID">) => {},
  );
  const view = await render(
    <QueryClientProvider client={client}>
      <VideoOverlayWatermarkModal
        open
        projectID="proj-1"
        sourceAssetID="asset-v1"
        sourceURL="http://127.0.0.1:9999/media/src.mp4"
        sourceName="镜头一"
        videoDurationMs={5000}
        sourceWidth={1920}
        sourceHeight={1080}
        onClose={onClose}
        onSubmit={onSubmit}
        {...overrides}
      />
    </QueryClientProvider>,
  );
  await flushMicrotasks(2);
  return { view, onClose, onSubmit, client };
}

describe("VideoOverlayWatermarkModal", () => {
  test("disables submit when unselected, allows stage playback, and isolates undo keys", async () => {
    const cors = installCorsImageMocks();
    try {
      const { view } = await renderWatermarkModal();
      const confirm = view.byTestID("video-watermark-confirm") as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      expect(view.byTestID("video-watermark-modal").textContent).toContain("请先选择水印图片");

      const video = view.byTestID("video-watermark-video") as HTMLVideoElement;
      const videoMock = installVideoMock(video);
      const stage = view.byTestID("video-watermark-stage");

      await click(stage);
      expect(videoMock.playCalls).toBe(1);
      await pressKey(stage, " ", { code: "Space" });
      expect(videoMock.pauseCalls).toBe(1);

      const undoEvent = new KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      let outerSawUndo = false;
      const listener = () => {
        outerSawUndo = true;
      };
      document.addEventListener("keydown", listener);
      try {
        await act(async () => {
          stage.dispatchEvent(undoEvent);
        });
      } finally {
        document.removeEventListener("keydown", listener);
      }
      expect(undoEvent.defaultPrevented).toBe(true);
      expect(outerSawUndo).toBe(false);
      await view.unmount();
    } finally {
      cors.restore();
    }
  });

  test("switches in-place across all 4 sources, filters candidates, isolates canvas cache key, and handles local import", async () => {
    const cors = installCorsImageMocks();
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [
        makeImageCanvasNode("n-png", "Logo PNG", "asset-canvas-png", "image/png"),
        makeImageCanvasNode("n-webp", "Skip WebP", "asset-canvas-webp", "image/webp"),
      ],
      groups: [],
    });
    const projectSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
      makeImageAsset("a-png", "角标一.png", "image/png"),
      makeImageAsset("a-jpg", "印章二.jpg", "image/jpeg"),
      makeImageAsset("a-webp", "不支持.webp", "image/webp"),
    ]);
    const libSpy = spyOn(Library, "listMediaItems").mockResolvedValue([
      makeImageLibraryItem("l-proj", "项目商标.png", "project"),
      makeImageLibraryItem("l-glob", "全局印章.png", "global"),
    ]);
    const chooseSpy = spyOn(MediaFiles, "chooseImage").mockResolvedValue("/tmp/local-logo.png");
    const importSpy = spyOn(Assets, "importImageFile").mockResolvedValue(
      makeImageAsset("a-imported", "local-logo.png", "image/png", 160, 80),
    );
    try {
      const { view, client } = await renderWatermarkModal();
      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-png")),
        "canvas PNG candidate loaded",
      );
      expect(view.queryTestID("video-watermark-picker-item-canvas-n-webp")).toBeNull();
      expect(
        client.getQueryData([...queryKeys.projects.all, "canvas-image-nodes", "proj-1"]),
      ).toBeDefined();

      // Switch to project assets tab and search filter
      await click(view.byTestID("video-watermark-picker-tab-project"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-project-a-png")),
        "project PNG loaded",
      );
      expect(view.queryTestID("video-watermark-picker-item-project-a-webp")).toBeNull();
      await setInput(view.byTestID("video-watermark-picker-search") as HTMLInputElement, "印章");
      expect(view.queryTestID("video-watermark-picker-item-project-a-png")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-item-project-a-jpg")).toBeTruthy();

      // Switch to library tab and scope filter
      await setInput(view.byTestID("video-watermark-picker-search") as HTMLInputElement, "");
      await click(view.byTestID("video-watermark-picker-tab-library"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-library-l-glob")),
        "library global item loaded",
      );
      await click(view.byTestID("video-watermark-picker-scope-global"));
      expect(view.queryTestID("video-watermark-picker-item-library-l-proj")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-item-library-l-glob")).toBeTruthy();

      // Escape inside picker returns to main without closing modal
      await pressKey(view.byTestID("video-watermark-picker"), "Escape");
      expect(view.byTestID("video-watermark-main").hidden).toBe(false);
      expect(view.byTestID("video-watermark-picker").hidden).toBe(true);

      // Re-open picker and import local file
      await click(view.byTestID("video-watermark-choose-image"));
      await click(view.byTestID("video-watermark-picker-tab-local"));
      await click(view.byTestID("video-watermark-picker-choose-local"));
      await waitFor(
        () => view.byTestID("video-watermark-main").hidden === false,
        "returned after local import",
      );
      expect(chooseSpy).toHaveBeenCalledTimes(1);
      expect(importSpy).toHaveBeenCalledWith("proj-1", "/tmp/local-logo.png");
      expect(view.byTestID("video-watermark-selected-name").textContent).toBe("local-logo.png");
      await view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
      projectSpy.mockRestore();
      libSpy.mockRestore();
      chooseSpy.mockRestore();
      importSpy.mockRestore();
    }
  });

  test("positions overlay from video decoded size, drag/click never toggle playback, supports nudge/presets/XY/reset", async () => {
    const cors = installCorsImageMocks({ naturalWidth: 200, naturalHeight: 100 });
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [makeImageCanvasNode("n-logo", "Brand Logo", "asset-logo", "image/png", 200, 100)],
      groups: [],
    });
    try {
      const { view, onSubmit } = await renderWatermarkModal({
        sourceWidth: 640,
        sourceHeight: 480,
      });
      const stage = view.byTestID("video-watermark-stage");
      const video = view.byTestID("video-watermark-video") as HTMLVideoElement;
      const videoMock = installVideoMock(video, {
        durationSeconds: 5,
        videoWidth: 1024,
        videoHeight: 576,
      });
      setElementRect(stage, 800, 450, 0, 0);
      await act(async () => {
        video.dispatchEvent(new Event("loadedmetadata"));
      });

      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-logo")),
        "logo listed",
      );
      await click(view.byTestID("video-watermark-picker-item-canvas-n-logo"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-overlay")),
        "watermark overlay rendered",
      );

      // Default bottom-right 96%, 96%
      expect(view.byTestID("video-watermark-preset-bottom_right").getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect((view.byTestID("video-watermark-pos-x") as HTMLInputElement).value).toBe("96");
      expect((view.byTestID("video-watermark-pos-y") as HTMLInputElement).value).toBe("96");
      const contentBox = view.byTestID("video-watermark-content-box");
      expect(contentBox.style.width).toBe("800px");
      expect(contentBox.style.height).toBe("450px");

      // Click and drag+release watermark must NEVER toggle video playback
      const overlay = view.byTestID("video-watermark-overlay");
      await dispatchPointer(overlay, "pointerdown", { pointerId: 1, clientX: 700, clientY: 400 });
      await dispatchPointer(overlay, "pointermove", { pointerId: 1, clientX: 540, clientY: 320 });
      await dispatchPointer(overlay, "pointerup", { pointerId: 1, clientX: 540, clientY: 320 });
      // Simulate browser bubbling a click on stage right after pointerup
      await click(stage);
      expect(videoMock.playCalls).toBe(0);
      expect(videoMock.pauseCalls).toBe(0);
      expect(view.byTestID("video-watermark-preset-bottom_right").getAttribute("aria-pressed")).toBe(
        "false",
      );

      // Clicking directly on watermark overlay also never toggles playback
      await click(overlay);
      expect(videoMock.playCalls).toBe(0);

      // Apply preset and keyboard nudge
      await click(view.byTestID("video-watermark-preset-center"));
      expect((view.byTestID("video-watermark-pos-x") as HTMLInputElement).value).toBe("50");
      expect((view.byTestID("video-watermark-pos-y") as HTMLInputElement).value).toBe("50");
      await pressKey(overlay, "ArrowLeft", { shiftKey: false });
      await pressKey(overlay, "ArrowUp", { shiftKey: true });
      expect((view.byTestID("video-watermark-pos-x") as HTMLInputElement).value).toBe("49");
      expect((view.byTestID("video-watermark-pos-y") as HTMLInputElement).value).toBe("45");

      // Reset restores default (96, 96) / 20% / 80%
      await click(view.byTestID("video-watermark-reset"));
      expect((view.byTestID("video-watermark-pos-x") as HTMLInputElement).value).toBe("96");
      expect((view.byTestID("video-watermark-pos-y") as HTMLInputElement).value).toBe("96");

      // Invalid XY disables submit and shows inline validation error
      await setInput(view.byTestID("video-watermark-pos-x") as HTMLInputElement, "120");
      expect((view.byTestID("video-watermark-confirm") as HTMLButtonElement).disabled).toBe(true);
      expect(view.byTestID("video-watermark-validation-error").textContent).toContain("0%");

      // Fix XY and submit
      await setInput(view.byTestID("video-watermark-pos-x") as HTMLInputElement, "96");
      await click(view.byTestID("video-watermark-confirm"));
      expect(onSubmit).toHaveBeenCalledWith({
        imageSource: { kind: "project_asset", assetID: "asset-logo" },
        scalePct: 20,
        opacityPct: 80,
        positionXPermille: 960,
        positionYPermille: 960,
      });
      await view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
    }
  });

  test("extracts static frame-0 PNG for GIF watermarks via CORS canvas and revokes object URLs", async () => {
    const cors = installCorsImageMocks({ naturalWidth: 120, naturalHeight: 120 });
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [makeImageCanvasNode("n-gif", "Spin.gif", "asset-gif", "image/gif", 120, 120)],
      groups: [],
    });
    try {
      const { view } = await renderWatermarkModal();
      setElementRect(view.byTestID("video-watermark-stage"), 800, 450, 0, 0);
      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-gif")),
        "gif listed",
      );
      await click(view.byTestID("video-watermark-picker-item-canvas-n-gif"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-overlay")),
        "static gif overlay rendered",
      );
      const img = view.byTestID("video-watermark-overlay").querySelector("img") as HTMLImageElement;
      expect(img.getAttribute("src")).toMatch(/^blob:static-png-/);
      expect(cors.drawImageCalls).toBe(1);
      expect(cors.toBlobCalls).toBe(1);
      const staticURL = img.getAttribute("src")!;
      await view.unmount();
      expect(cors.revokedURLs).toContain(staticURL);
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
    }
  });

  test("keeps modal open with inline error on submit failure and prevents Escape while submitting", async () => {
    const cors = installCorsImageMocks();
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [makeImageCanvasNode("n-logo", "Logo", "asset-logo", "image/png")],
      groups: [],
    });
    let rejectSubmit!: (error: Error) => void;
    const onSubmit = mock(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    try {
      const { view, onClose } = await renderWatermarkModal({ onSubmit });
      setElementRect(view.byTestID("video-watermark-stage"), 800, 450, 0, 0);
      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-logo")),
        "logo ready",
      );
      await click(view.byTestID("video-watermark-picker-item-canvas-n-logo"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-overlay")),
        "overlay ready",
      );

      await click(view.byTestID("video-watermark-confirm"));
      expect((view.byTestID("video-watermark-confirm") as HTMLButtonElement).disabled).toBe(true);
      await pressKey(view.byTestID("video-watermark-modal"), "Escape");
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        rejectSubmit(new Error(encodeAppError("video_watermark_invalid_params")));
        await flushMicrotasks(2);
      });
      expect(view.byTestID("video-watermark-error").textContent).toBe(
        activeMessages().errVideoWatermarkInvalidParams(),
      );
      expect(onClose).not.toHaveBeenCalled();
      await view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
    }
  });

  test("useCanvasVideoWatermark submits library item request, closes viewer first, shows notice, and clears on deletion", async () => {
    const submitSpy = spyOn(MediaJobs, "submitVideoOverlayWatermark").mockResolvedValue({
      id: "job-wm-1",
      project_id: "proj-1",
      operation: "video_overlay_watermark",
      status: "queued",
      progress: 0,
      source_node_id: "node-v1",
      source_node_name: "镜头视频",
      source_node_kind: "video",
      source_asset_id: "asset-v1",
      created_at: 1,
      updated_at: 1,
    } satisfies JobSummary);
    const notices: Array<{ text: string; durationMs?: number }> = [];
    const focused: string[] = [];
    let viewerClosed = 0;
    let commitRef!: (input: VideoWatermarkCommitInput) => Promise<void>;
    let openFromViewerRef!: (target: VideoWatermarkTarget) => void;
    let clearMatchingRef!: (fn: (nodeID: string) => boolean) => void;
    const latestTarget: { current: VideoWatermarkTarget | null } = { current: null };

    function Harness() {
      const [target, setTarget] = useState<VideoWatermarkTarget | null>(null);
      latestTarget.current = target;
      const flow = useRef(null);
      const controller = useCanvasVideoWatermark({
        projectID: "proj-1",
        target,
        setTarget,
        flow,
        setConfigurationNode: () => {},
        closeEditing: () => {},
        closeViewer: () => {
          viewerClosed += 1;
        },
        showNotice: (text, _t, opts) => {
          notices.push({ text, durationMs: opts?.durationMs });
        },
        handoffFocusToNodeCard: (id) => focused.push(id),
      });
      commitRef = controller.commit;
      openFromViewerRef = controller.openFromViewer;
      clearMatchingRef = controller.clearMatching;
      return <div data-testid="harness">{target?.sourceNodeID ?? "none"}</div>;
    }

    try {
      const view = await render(<Harness />);
      await act(async () => {
        openFromViewerRef({
          sourceNodeID: "node-v1",
          sourceAssetID: "asset-v1",
          media: makeMediaPreview({ name: "镜头视频", mime_type: "video/mp4", duration_ms: 5000 }),
        });
      });
      expect(viewerClosed).toBe(1);
      expect(view.byTestID("harness").textContent).toBe("node-v1");

      await act(async () => {
        await commitRef({
          sourceNodeID: "node-v1",
          sourceAssetID: "asset-v1",
          imageSource: { kind: "library_item", libraryItemID: "lib-img-1" },
          scalePct: 25,
          opacityPct: 70,
          positionXPermille: 40,
          positionYPermille: 960,
        });
      });
      const req = submitSpy.mock.calls[0]![0] as SubmitVideoOverlayWatermarkRequest;
      expect(req.watermark_library_item_id).toBe("lib-img-1");
      expect(req.watermark_asset_id).toBeUndefined();
      expect(req.scale_pct).toBe(25);
      expect(req.opacity_pct).toBe(70);
      expect(req.position_x_permille).toBe(40);
      expect(req.position_y_permille).toBe(960);
      expect(latestTarget.current).toBeNull();
      expect(notices[0]?.text).toBe(activeMessages().canvasVideoWatermarkQueued("镜头视频"));
      expect(notices[0]?.durationMs).toBe(VIDEO_WATERMARK_NOTICE_DURATION_MS);
      expect(focused).toEqual(["node-v1"]);

      // Re-open and clear when source node deleted
      await act(async () => {
        openFromViewerRef({
          sourceNodeID: "node-v2",
          sourceAssetID: "asset-v2",
          media: makeMediaPreview({ name: "镜头2", mime_type: "video/mp4", duration_ms: 5000 }),
        });
      });
      await act(async () => {
        clearMatchingRef((id) => id === "node-v2");
      });
      expect(latestTarget.current).toBeNull();
      await view.unmount();
    } finally {
      submitSpy.mockRestore();
    }
  });

  test("uses probed square-pixel display dimensions over coded videoWidth/videoHeight for SAR videos", async () => {
    const cors = installCorsImageMocks({ naturalWidth: 120, naturalHeight: 120 });
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockResolvedValue({
      has_audio: false,
      display_width: 512,
      display_height: 288,
    });
    const listAssetsSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
      makeImageAsset("asset-sq", "square.png", "image/png", 120, 120),
    ]);
    try {
      const { view } = await renderWatermarkModal({
        sourceWidth: 360,
        sourceHeight: 288,
      });
      const stage = view.byTestID("video-watermark-stage") as HTMLDivElement;
      const video = view.byTestID("video-watermark-video") as HTMLVideoElement;
      setElementRect(stage, 800, 450);
      installVideoMock(video, { durationSeconds: 2, videoWidth: 360, videoHeight: 288 });
      await act(async () => {
        video.dispatchEvent(new Event("loadedmetadata"));
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => probeSpy.mock.calls.length === 1, "probe invoked");

      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-picker")), "picker open");
      await click(view.byTestID("video-watermark-picker-tab-project"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-project-asset-sq")),
        "square asset listed",
      );
      await click(view.byTestID("video-watermark-picker-item-project-asset-sq"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-overlay")),
        "overlay visible",
      );

      await click(view.byTestID("video-watermark-preset-center"));
      const overlay = view.byTestID("video-watermark-overlay") as HTMLDivElement;
      const contentBox = view.byTestID("video-watermark-content-box") as HTMLDivElement;
      expect(contentBox.style.width).toBe("800px");
      expect(contentBox.style.height).toBe("450px");
      expect(video.style.width).toBe("800px");
      expect(video.style.height).toBe("450px");
      expect(video.style.objectFit).toBe("fill");
      expect(Number.parseFloat(overlay.style.width)).toBeCloseTo((102 / 512) * 100, 2);
      expect(Number.parseFloat(overlay.style.height)).toBeCloseTo((102 / 288) * 100, 2);
      expect(Number.parseFloat(overlay.style.top)).toBeCloseTo((93 / 288) * 100, 2);
      await view.unmount();
    } finally {
      probeSpy.mockRestore();
      listAssetsSpy.mockRestore();
      cors.restore();
    }
  });

  test("ignores stale local import callbacks after returning or switching tabs", async () => {
    const cors = installCorsImageMocks();
    const libSpy = spyOn(Library, "listMediaItems").mockResolvedValue([
      makeImageLibraryItem("l-glob", "全局商标.png", "global"),
    ]);
    const projectSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
      makeImageAsset("a-proj", "项目角标.png", "image/png"),
    ]);
    let chooseSeq = 0;
    const chooseSpy = spyOn(MediaFiles, "chooseImage").mockImplementation(async () => {
      chooseSeq += 1;
      return `/tmp/local-${chooseSeq}.png`;
    });
    let resolveFirst!: (asset: Asset) => void;
    let rejectSecond!: (err: Error) => void;
    let resolveThird!: (asset: Asset) => void;
    let importSeq = 0;
    const importSpy = spyOn(Assets, "importImageFile").mockImplementation(
      () =>
        new Promise<Asset>((resolve, reject) => {
          importSeq += 1;
          if (importSeq === 1) resolveFirst = resolve;
          else if (importSeq === 2) rejectSecond = reject;
          else resolveThird = resolve;
        }),
    );

    try {
      const { view } = await renderWatermarkModal();

      // Race 1: start local import A, click Back, re-enter picker and browse library, then resolve A
      await click(view.byTestID("video-watermark-choose-image"));
      await click(view.byTestID("video-watermark-picker-tab-local"));
      await click(view.byTestID("video-watermark-picker-choose-local"));
      await waitFor(() => importSpy.mock.calls.length === 1, "import A started");

      await click(view.byTestID("video-watermark-picker-back"));
      expect(view.byTestID("video-watermark-main").hidden).toBe(false);
      await click(view.byTestID("video-watermark-choose-image"));
      await click(view.byTestID("video-watermark-picker-tab-library"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-library-l-glob")),
        "library visible after re-entering picker",
      );

      await act(async () => {
        resolveFirst(makeImageAsset("a-stale-1", "stale-1.png", "image/png"));
        await flushMicrotasks(3);
      });
      expect(view.byTestID("video-watermark-picker").hidden).toBe(false);
      expect(view.byTestID("video-watermark-main").hidden).toBe(true);
      expect(view.byTestID("video-watermark-selected-name").textContent).not.toBe("stale-1.png");
      expect(view.queryTestID("video-watermark-picker-error")).toBeNull();

      // Race 2: start local import B, switch tab away and back, start import C, then reject B
      await click(view.byTestID("video-watermark-picker-tab-local"));
      const localBtn = view.byTestID("video-watermark-picker-choose-local") as HTMLButtonElement;
      expect(localBtn.disabled).toBe(false);
      await click(localBtn);
      await waitFor(() => importSpy.mock.calls.length === 2, "import B started");

      await click(view.byTestID("video-watermark-picker-tab-project"));
      await click(view.byTestID("video-watermark-picker-tab-local"));
      const localBtnAfterSwitch = view.byTestID(
        "video-watermark-picker-choose-local",
      ) as HTMLButtonElement;
      expect(localBtnAfterSwitch.disabled).toBe(false);
      await click(localBtnAfterSwitch);
      await waitFor(() => importSpy.mock.calls.length === 3, "import C started");
      expect(
        (view.byTestID("video-watermark-picker-choose-local") as HTMLButtonElement).disabled,
      ).toBe(true);

      await act(async () => {
        rejectSecond(new Error(encodeAppError("video_watermark_invalid_params")));
        await flushMicrotasks(3);
      });
      expect(view.queryTestID("video-watermark-picker-error")).toBeNull();
      expect(
        (view.byTestID("video-watermark-picker-choose-local") as HTMLButtonElement).disabled,
      ).toBe(true);

      await act(async () => {
        resolveThird(makeImageAsset("a-fresh-3", "fresh-3.png", "image/png"));
        await flushMicrotasks(3);
      });
      await waitFor(
        () => view.byTestID("video-watermark-main").hidden === false,
        "returned after import C",
      );
      expect(view.byTestID("video-watermark-selected-name").textContent).toBe("fresh-3.png");
      await view.unmount();
    } finally {
      cors.restore();
      libSpy.mockRestore();
      projectSpy.mockRestore();
      chooseSpy.mockRestore();
      importSpy.mockRestore();
    }
  });

  test("shows original asset filename for renamed canvas image nodes without duplicating matching names", async () => {
    const cors = installCorsImageMocks();
    const renamedNode = makeCanvasNode({
      node: makeNode({
        id: "n-renamed",
        project_id: "proj-1",
        type: "image",
        name: "主视觉角标",
        current_asset_id: "asset-renamed",
        media: makeMediaPreview({
          name: "raw-brand-mark.png",
          mime_type: "image/png",
          media_url: "http://127.0.0.1:9999/media/n-renamed.png",
          thumbnail_url: "http://127.0.0.1:9999/media/n-renamed.png",
          width: 240,
          height: 120,
          duration_ms: 0,
        }),
      }),
    });
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [
        renamedNode,
        makeImageCanvasNode("n-same", "Logo PNG", "asset-same", "image/png"),
      ],
      groups: [],
    });
    try {
      const { view } = await renderWatermarkModal();
      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(
        () => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-renamed")),
        "renamed canvas node listed",
      );
      const renamedCard = view.byTestID("video-watermark-picker-item-canvas-n-renamed");
      expect(renamedCard.textContent).toContain("主视觉角标");
      expect(renamedCard.textContent).toContain("raw-brand-mark.png");
      expect(renamedCard.textContent).toContain("240×120");

      const sameCard = view.byTestID("video-watermark-picker-item-canvas-n-same");
      expect(sameCard.textContent?.match(/Logo PNG/g)?.length).toBe(1);

      await setInput(
        view.byTestID("video-watermark-picker-search") as HTMLInputElement,
        "raw-brand-mark",
      );
      expect(view.queryTestID("video-watermark-picker-item-canvas-n-same")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-item-canvas-n-renamed")).toBeTruthy();
      await view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
    }
  });
});
