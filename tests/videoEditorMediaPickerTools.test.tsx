import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { queryKeys } from "@/api/queries";
import { setPlaybackVolumePct } from "@/components/shared/playbackVolume";
import type { DerivedMediaSubmission } from "@/components/shared/workspaceContracts";
import { canvasStore } from "@/features/canvas/canvasStore";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages, resetLocaleForTest } from "@/lib/i18n";
import * as mediaOrigin from "@/lib/mediaOrigin";
import {
  Assets,
  Library,
  MediaFiles,
  Projects,
  Tasks,
  type Asset,
  type AssetItem,
  type CanvasNode,
  type VideoAudioProbeResult,
} from "@/mygo";
import {
  cleanupDom,
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  setInput,
  waitFor,
} from "./helpers/dom";
import {
  makeAsset,
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
} from "./helpers/factories";
import {
  installMediaMock,
  mockElementRect,
  openVideoWorkbench,
  resetPlaybackVolumeForTest,
} from "./helpers/videoWorkbench";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
  canvasStore.getState().reset();
  resetPlaybackVolumeForTest();
});

function imageExt(mimeType: string): string {
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/jpeg") return "jpg";
  return "png";
}

function makeAudioAsset(id: string, name: string, durationMs: number): Asset {
  return makeAsset({
    id,
    project_id: "proj-1",
    kind: "audio",
    name,
    mime_type: "audio/mpeg",
    duration_ms: durationMs,
    width: 0,
    height: 0,
    media_url: `/media/${id}.mp3`,
    has_metadata: false,
    has_derivation: false,
  });
}

function makeImageAsset(id: string, name: string, mimeType = "image/png", width = 200, height = 100): Asset {
  const ext = imageExt(mimeType);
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

function makeLibraryItem(
  id: string,
  name: string,
  scope: "project" | "global",
  kind: "audio" | "image",
  mimeType = kind === "audio" ? "audio/wav" : "image/png",
  durationMs = kind === "audio" ? 4000 : 0,
): AssetItem {
  const ext = kind === "audio" ? "wav" : imageExt(mimeType);
  return {
    id,
    scope,
    ...(scope === "project" ? { project_id: "proj-1" } : {}),
    kind,
    name,
    blob_id: `blob-${id}`,
    media: makeMediaPreview({
      name,
      mime_type: mimeType,
      media_url: kind === "audio" ? `/media/lib-${id}.${ext}` : `http://127.0.0.1:9999/media/lib-${id}.${ext}`,
      thumbnail_url: kind === "image" ? `http://127.0.0.1:9999/media/lib-${id}.${ext}` : undefined,
      duration_ms: durationMs,
      width: kind === "audio" ? 0 : 200,
      height: kind === "audio" ? 0 : 200,
      has_metadata: false,
    }),
    created_at: 1,
    updated_at: 1,
  };
}

function makeCanvasAudioNode(id: string, assetID: string, name: string, durationMs: number): CanvasNode {
  return makeCanvasNode({
    node: makeNode({
      id,
      type: "audio",
      name,
      current_asset_id: assetID,
      media: makeMediaPreview({
        name: `${name}.mp3`,
        mime_type: "audio/mpeg",
        media_url: `/media/${assetID}.mp3`,
        duration_ms: durationMs,
        width: 0,
        height: 0,
      }),
    }),
  });
}

function makeImageCanvasNode(
  id: string,
  name: string,
  assetID: string,
  mimeType = "image/png",
  width = 200,
  height = 100,
): CanvasNode {
  const ext = imageExt(mimeType);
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

async function dispatchMouseDrag(target: Element, type: "pointerdown" | "pointermove" | "pointerup", clientX: number) {
  await act(async () => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY: 20 }),
    );
  });
}

function installCorsImageMocks(options: { naturalWidth?: number; naturalHeight?: number } = {}) {
  const naturalWidth = options.naturalWidth ?? 200;
  const naturalHeight = options.naturalHeight ?? 100;
  const revokedURLs: string[] = [];
  let urlSeq = 0;
  let drawImageCalls = 0;
  let toBlobCalls = 0;

  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockResolvedValue(undefined);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    let url: string;
    if (typeof input === "string") url = input;
    else if (input instanceof URL) url = input.href;
    else url = input.url;

    let mime = "image/png";
    if (url.endsWith(".gif")) mime = "image/gif";
    else if (url.endsWith(".jpg")) mime = "image/jpeg";
    return new Response(new Blob([mime === "image/gif" ? "GIF89a" : "PNGDATA"], { type: mime }), {
      status: 200,
      headers: { "Content-Type": mime },
    });
  });

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob: Blob) => `${blob.type === "image/png" ? "blob:static-png-" : "blob:raw-"}${++urlSeq}`;
  URL.revokeObjectURL = (url: string) => {
    revokedURLs.push(url);
  };

  const OrigImage = globalThis.Image;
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
      if (value) queueMicrotask(() => this.onload?.());
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.getContext = (() =>
    ({ drawImage: () => { drawImageCalls += 1; } }) as unknown as CanvasRenderingContext2D) as unknown as typeof origGetContext;
  HTMLCanvasElement.prototype.toBlob = function (callback, type) {
    toBlobCalls += 1;
    queueMicrotask(() => callback(new Blob(["STATICPNG"], { type: type || "image/png" })));
  };

  return {
    revokedURLs,
    get drawImageCalls() { return drawImageCalls; },
    get toBlobCalls() { return toBlobCalls; },
    restore() {
      originSpy.mockRestore();
      fetchSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.Image = OrigImage;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    },
  };
}

function stubMuxPickerData() {
  const getCanvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
    project: makeProject({ id: "proj-1", name: "P" }),
    nodes: [
      makeCanvasAudioNode("aud-node-1", "aud-canvas-1", "画布旁白", 3000),
      makeCanvasNode({
        node: makeNode({ id: "aud-node-empty", type: "audio", name: "空音频", current_asset_id: "" }),
      }),
    ],
    groups: [],
  });
  const listAssetsSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
    makeAudioAsset("aud-proj-1", "项目音效", 2000),
    makeImageAsset("img-proj-1", "静帧.png"),
  ]);
  const listLibrarySpy = spyOn(Library, "listMediaItems").mockResolvedValue([
    makeLibraryItem("lib-proj-aud", "项目库配乐", "project", "audio", "audio/wav", 4000),
    makeLibraryItem("lib-global-aud", "全局背景乐", "global", "audio", "audio/wav", 12000),
  ]);
  return {
    restore() {
      getCanvasSpy.mockRestore();
      listAssetsSpy.mockRestore();
      listLibrarySpy.mockRestore();
    },
  };
}

describe("VideoEditorModal mux tool and InPlaceMediaPicker", () => {
  test("probes source audio per session, locks replace on silent videos, and supports retry on failure", async () => {
    let resolveSilent!: (result: VideoAudioProbeResult) => void;
    const probeSpy = spyOn(Tasks, "probeVideoAudio").mockImplementationOnce(
      () => new Promise((resolve) => { resolveSilent = resolve; }),
    );
    try {
      const first = await openVideoWorkbench("mux", { withQueryClient: true });
      expect(first.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled).toBe(true);
      expect(first.view.queryTestID("video-mux-probe-pending")).not.toBeNull();
      expect(first.view.byTestID("video-mux-confirm").textContent).toBe("合入音频");

      await act(async () => {
        resolveSilent({ has_audio: false });
        await Promise.resolve();
      });
      await waitFor(() => first.view.queryTestID("video-mux-source-no-audio") !== null, "silent hint");
      expect(first.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled).toBe(true);
      expect(first.view.byTestID("video-mux-a1-strip").classList.contains("is-muted")).toBe(true);
      await first.view.unmount();

      probeSpy
        .mockRejectedValueOnce(new Error(encodeAppError("local_transcode_failed")))
        .mockResolvedValueOnce({ has_audio: true });

      const second = await openVideoWorkbench("mux", {
        withQueryClient: true,
        sourceAssetID: "vid-asset-2",
      });
      await waitFor(() => second.view.queryTestID("video-mux-probe-retry") !== null, "probe retry");
      await click(second.view.byTestID("video-mux-probe-retry"));
      await waitFor(() => !second.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, "mix unlocked");
      expect(probeSpy).toHaveBeenCalledTimes(3);
      await second.view.unmount();
    } finally {
      probeSpy.mockRestore();
    }
  });

  test("uses 3-tab InPlaceMediaPicker with audition, one-step local import, cache preservation, and Escape priority", async () => {
    const probeSpy = spyOn(Tasks, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const stubs = stubMuxPickerData();
    const chooseSpy = spyOn(MediaFiles, "chooseAudio");
    const importSpy = spyOn(Assets, "importAudioFile");
    try {
      const { view, client, onClose, onSubmit } = await openVideoWorkbench("mux", {
        withQueryClient: true,
      });
      await waitFor(() => !view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, "mix ready");
      await click(view.byTestID("video-mux-mode-mix"));
      await click(view.byTestID("video-mux-policy-loop_audio"));

      await click(view.byTestID("video-mux-choose-audio"));
      await waitFor(() => !view.byTestID("video-mux-picker").hasAttribute("hidden"), "picker open");
      expect(view.queryTestID("video-mux-picker-tab-local")).toBeNull();
      expect(view.queryTestID("video-mux-picker-import-local")).not.toBeNull();

      await pressKey(view.byTestID("video-mux-picker"), "Escape");
      await waitFor(() => view.byTestID("video-mux-picker").hasAttribute("hidden"), "picker Esc");
      expect(onClose).not.toHaveBeenCalled();

      await click(view.byTestID("video-mux-choose-audio"));
      await waitFor(() => view.queryTestID("video-mux-picker-item-canvas-aud-node-1") !== null, "canvas audio");
      expect(view.queryTestID("video-mux-picker-item-canvas-aud-node-empty")).toBeNull();
      expect(client!.getQueryData([...queryKeys.projects.all, "canvas-audio-nodes", "proj-1"])).toBeDefined();

      await click(view.byTestID("video-mux-picker-tab-project"));
      await waitFor(() => view.queryTestID("video-mux-picker-item-project-aud-proj-1") !== null, "project audio");
      expect(client!.getQueryData<Asset[]>(queryKeys.library.projectAssets("proj-1"))?.length).toBe(2);

      await click(view.byTestID("video-mux-picker-tab-library"));
      await waitFor(() => view.queryTestID("video-mux-picker-item-library-lib-global-aud") !== null, "library audio");
      expect(client!.getQueryData<AssetItem[]>(queryKeys.library.mediaItems("proj-1"))?.length).toBe(2);

      await click(view.byTestID("video-mux-picker-scope-global"));
      expect(view.queryTestID("video-mux-picker-item-library-lib-proj-aud")).toBeNull();
      await click(view.byTestID("video-mux-picker-scope-all"));
      await setInput(view.byTestID("video-mux-picker-search"), "项目库");
      expect(view.queryTestID("video-mux-picker-item-library-lib-proj-aud")).not.toBeNull();
      expect(view.queryTestID("video-mux-picker-item-library-lib-global-aud")).toBeNull();
      await setInput(view.byTestID("video-mux-picker-search"), "");

      // Mutually exclusive inline audition
      const auditionEl = view.byTestID<HTMLAudioElement>("video-mux-picker-audition-audio");
      const auditionMock = installMediaMock(auditionEl, { durationSeconds: 12 });
      await click(view.byTestID("video-mux-picker-audition-library-lib-proj-aud"));
      expect(auditionEl.getAttribute("src")).toBe("/media/lib-lib-proj-aud.wav");
      expect(auditionMock.paused).toBe(false);
      await click(view.byTestID("video-mux-picker-audition-library-lib-global-aud"));
      expect(auditionEl.getAttribute("src")).toBe("/media/lib-lib-global-aud.wav");
      expect(auditionMock.playCalls).toBe(2);

      await click(view.byTestID("video-mux-picker-item-library-lib-global-aud"));
      await waitFor(() => view.byTestID("video-mux-picker").hasAttribute("hidden"), "returned");
      expect(auditionMock.paused).toBe(true);
      expect(view.byTestID("video-mux-selected-audio-name").textContent).toContain("全局背景乐");
      expect(view.byTestID<HTMLButtonElement>("video-mux-align-center").disabled).toBe(true);

      // Header one-step import surfaces error then selects valid import
      await click(view.byTestID("video-mux-choose-audio"));
      chooseSpy.mockResolvedValueOnce("/tmp/fake.wav");
      importSpy.mockRejectedValueOnce(new Error(encodeAppError("media_type_mismatch")));
      await click(view.byTestID("video-mux-picker-import-local"));
      await waitFor(() => view.queryTestID("video-mux-picker-error") !== null, "import error");
      expect(view.byTestID("video-mux-picker-error").textContent).toBe(
        activeMessages().errMediaTypeMismatch(),
      );

      chooseSpy.mockResolvedValueOnce("/tmp/voice.wav");
      importSpy.mockResolvedValueOnce(makeAudioAsset("aud-local-1", "旁白录音.wav", 3000));
      await click(view.byTestID("video-mux-picker-import-local"));
      await waitFor(
        () => view.byTestID("video-mux-selected-audio-name").textContent?.includes("旁白录音.wav") === true,
        "local audio selected",
      );
      await click(view.byTestID("video-mux-confirm"));
      expect(onSubmit).toHaveBeenCalledWith({
        kind: "video_mux_audio",
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-1",
        audioSource: { kind: "project_asset", assetID: "aud-local-1" },
        mode: "mix",
        originalVolumePct: 100,
        audioVolumePct: 100,
        audioOffsetMs: 0,
        durationPolicy: "loop_audio",
      });
      await view.unmount();
    } finally {
      probeSpy.mockRestore();
      stubs.restore();
      chooseSpy.mockRestore();
      importSpy.mockRestore();
    }
  });

  test("supports direct A2 drag offset, policy visuals, Space isolation, loop off, 50ms tail SFX, and unsaved switch guard", async () => {
    const probeSpy = spyOn(Tasks, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const stubs = stubMuxPickerData();
    setPlaybackVolumePct(50);
    const onSubmit = mock(async (_submission: DerivedMediaSubmission) => {
      throw new Error(encodeAppError("video_mux_source_no_audio"));
    });
    try {
      const { view, onClose } = await openVideoWorkbench("mux", {
        withQueryClient: true,
        overrides: { onSubmit },
      });
      await waitFor(() => !view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, "mix ready");

      await click(view.byTestID("video-mux-choose-audio"));
      await waitFor(() => view.queryTestID("video-mux-picker-item-canvas-aud-node-1") !== null, "audio row");
      await click(view.byTestID("video-mux-picker-item-canvas-aud-node-1"));
      await waitFor(
        () => view.byTestID("video-mux-selected-audio-name").textContent?.includes("画布旁白") === true,
        "audio selected",
      );

      const videoMock = installMediaMock(view.byTestID<HTMLVideoElement>("video-mux-video"), {
        durationSeconds: 10,
      });
      const audioMock = installMediaMock(view.byTestID<HTMLAudioElement>("video-mux-audio"), {
        durationSeconds: 3,
      });
      expect(view.byTestID("video-mux-a1-strip").classList.contains("is-muted")).toBe(true);
      await click(view.byTestID("video-mux-mode-mix"));
      expect(view.byTestID("video-mux-a1-strip").classList.contains("is-muted")).toBe(false);
      expect(videoMock.volume).toBeCloseTo(0.25, 6);

      // Direct A2 drag shifts offset by 2000ms while preserving the same DOM node and focus
      mockElementRect(view.byTestID("video-mux-timeline"), 1000, 100);
      const seg0 = view.byTestID("video-mux-audio-seg-0");
      seg0.focus();
      await dispatchMouseDrag(seg0, "pointerdown", 100);
      await dispatchMouseDrag(seg0, "pointermove", 200);
      expect(seg0.isConnected).toBe(true);
      expect(view.byTestID("video-mux-audio-seg-0")).toBe(seg0);
      await dispatchMouseDrag(seg0, "pointermove", 300);
      expect(seg0.isConnected).toBe(true);
      expect(view.byTestID("video-mux-audio-seg-0")).toBe(seg0);
      await dispatchMouseDrag(seg0, "pointerup", 300);
      expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:02.000");

      seg0.focus();
      await pressKey(seg0, "ArrowRight");
      await pressKey(seg0, "ArrowRight");
      expect(seg0.isConnected).toBe(true);
      expect(document.activeElement).toBe(seg0);

      // match_video overflow renders A2 tail slash-cut cue and output end line
      await setInput(view.byTestID("video-mux-offset-input"), "00:08.000");
      expect(view.queryTestID("video-mux-audio-cut")).not.toBeNull();
      expect(view.queryTestID("video-mux-output-end-line")).not.toBeNull();
      await setInput(view.byTestID("video-mux-offset-input"), "00:02.000");

      await click(view.byTestID("video-mux-policy-loop_audio"));
      expect(view.queryTestID("video-mux-audio-cut")).toBeNull();
      expect(view.byTestID("video-mux-audio-seg-1").classList.contains("is-looped")).toBe(true);

      await click(view.byTestID("video-mux-policy-shortest"));
      expect(view.byTestID("video-mux-output-duration").textContent).toBe("00:05.000");
      expect(view.queryTestID("video-mux-video-cut")).not.toBeNull();
      expect(view.queryTestID("video-mux-output-end-line")).not.toBeNull();

      await click(view.byTestID("video-mux-align-center"));
      expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:03.500");

      await pressKey(seg0, " ", { code: "Space" });
      expect(videoMock.paused).toBe(true);
      await pressKey(view.byTestID("video-mux-stage"), " ", { code: "Space" });
      expect(videoMock.paused).toBe(false);
      expect(audioMock.paused).toBe(true);

      await act(async () => videoMock.emitTimeUpdate(4.5));
      expect(audioMock.paused).toBe(false);
      expect(audioMock.currentTime).toBeCloseTo(1.0, 2);

      await click(view.byTestID("video-mux-loop-toggle"));
      await act(async () => videoMock.emitTimeUpdate(6.5));
      expect(videoMock.paused).toBe(true);

      await click(view.byTestID("video-editor-tool-trim"));
      await waitFor(() => view.queryTestID("video-editor-unsaved-dialog") !== null, "unsaved guard");
      await click(view.byTestID("video-editor-unsaved-keep"));

      await pressKey(view.byTestID("video-mux-stage"), "Enter", { ctrlKey: true });
      await waitFor(() => view.queryTestID("video-mux-error") !== null, "submit alert");
      expect(view.byTestID("video-mux-error").textContent).toBe(
        activeMessages().errVideoMuxSourceNoAudio(),
      );

      await click(view.byTestID("video-mux-reset-mix"));
      await click(view.byTestID("video-mux-reset-align"));
      expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:00.000");

      await click(view.byTestID("video-mux-cancel"));
      await waitFor(() => view.queryTestID("video-editor-unsaved-dialog") !== null, "cancel guard");
      await click(view.byTestID("video-editor-unsaved-discard"));
      expect(onClose).toHaveBeenCalledTimes(1);
      await view.unmount();

      // 50ms tail SFX triggers across natural end sequence
      const sfxCanvas = spyOn(Projects, "getCanvas").mockResolvedValue({
        project: makeProject({ id: "proj-1", name: "P" }),
        nodes: [makeCanvasAudioNode("aud-sfx", "aud-sfx-asset", "尾段音效", 50)],
        groups: [],
      });
      const sfx = await openVideoWorkbench("mux", { withQueryClient: true });
      await click(sfx.view.byTestID("video-mux-choose-audio"));
      await waitFor(() => sfx.view.queryTestID("video-mux-picker-item-canvas-aud-sfx") !== null, "sfx item");
      await click(sfx.view.byTestID("video-mux-picker-item-canvas-aud-sfx"));
      await waitFor(
        () => sfx.view.byTestID("video-mux-selected-audio-name").textContent?.includes("尾段音效") === true,
        "sfx selected",
      );
      const sfxVideo = installMediaMock(sfx.view.byTestID<HTMLVideoElement>("video-mux-video"), {
        durationSeconds: 10,
      });
      const sfxAudio = installMediaMock(sfx.view.byTestID<HTMLAudioElement>("video-mux-audio"), {
        durationSeconds: 0.05,
      });
      await click(sfx.view.byTestID("video-mux-align-end"));
      expect(sfx.view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:09.950");
      await click(sfx.view.byTestID("video-mux-play-toggle"));
      await act(async () => sfxVideo.emitTimeUpdate(9.9));
      expect(sfxAudio.playCalls).toBe(0);
      await act(async () => sfxVideo.emitNaturalEnd(true));
      expect(sfxAudio.playCalls).toBeGreaterThanOrEqual(1);
      expect(sfxVideo.currentTime).toBe(0);
      await sfx.view.unmount();
      sfxCanvas.mockRestore();
    } finally {
      probeSpy.mockRestore();
      stubs.restore();
    }
  });
});

describe("VideoEditorModal watermark tool and image picker", () => {
  test("isolates Space on sliders, filters images in 3-tab picker, imports locally in one step, and displays renamed node filenames", async () => {
    const cors = installCorsImageMocks();
    const renamed = makeCanvasNode({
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
        renamed,
        makeImageCanvasNode("n-same", "Logo PNG", "asset-same", "image/png"),
        makeImageCanvasNode("n-webp", "Skip WebP", "asset-webp", "image/webp"),
      ],
      groups: [],
    });
    const projectSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
      makeImageAsset("a-png", "角标一.png", "image/png"),
      makeImageAsset("a-jpg", "印章二.jpg", "image/jpeg"),
      makeImageAsset("a-webp", "不支持.webp", "image/webp"),
    ]);
    const libSpy = spyOn(Library, "listMediaItems").mockResolvedValue([
      makeLibraryItem("l-proj", "项目商标.png", "project", "image"),
      makeLibraryItem("l-glob", "全局印章.png", "global", "image"),
    ]);
    const chooseSpy = spyOn(MediaFiles, "chooseImage").mockResolvedValue("/tmp/local-logo.png");
    const importSpy = spyOn(Assets, "importImageFile").mockResolvedValue(
      makeImageAsset("a-imported", "local-logo.png", "image/png", 160, 80),
    );
    try {
      const { view, client, onClose } = await openVideoWorkbench("watermark", {
        withQueryClient: true,
        width: 1920,
        height: 1080,
      });
      const modal = view.byTestID("video-editor-modal");
      expect(modal.textContent).toContain("V2");
      expect(modal.textContent).toContain("V1");
      expect(view.byTestID<HTMLButtonElement>("video-watermark-confirm").disabled).toBe(true);

      const videoMock = installMediaMock(view.byTestID<HTMLVideoElement>("video-watermark-video"));
      const stage = view.byTestID("video-watermark-stage");
      await click(stage);
      expect(videoMock.playCalls).toBe(1);
      await pressKey(stage, " ", { code: "Space" });
      expect(videoMock.pauseCalls).toBe(1);
      for (const id of ["video-watermark-scale", "video-watermark-opacity"]) {
        const thumb = view.byTestID(id).querySelector<HTMLElement>('[role="slider"], input[type="range"]');
        expect(thumb).not.toBeNull();
        await pressKey(thumb!, " ", { code: "Space" });
      }
      await pressKey(view.byTestID("video-watermark-playhead"), " ", { code: "Space" });
      expect(videoMock.playCalls).toBe(1);

      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-renamed")), "canvas images");
      expect(view.queryTestID("video-watermark-picker-item-canvas-n-webp")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-tab-local")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-audition-audio")).toBeNull();
      expect(client!.getQueryData([...queryKeys.projects.all, "canvas-image-nodes", "proj-1"])).toBeDefined();

      // Renamed node displays original filename; matching name is not duplicated
      expect(view.byTestID("video-watermark-picker-item-canvas-n-renamed").textContent).toContain(
        "raw-brand-mark.png",
      );
      expect(
        view.byTestID("video-watermark-picker-item-canvas-n-same").textContent?.match(/Logo PNG/g)?.length,
      ).toBe(1);

      await click(view.byTestID("video-watermark-picker-tab-project"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-picker-item-project-a-png")), "project PNG");
      expect(view.queryTestID("video-watermark-picker-item-project-a-webp")).toBeNull();
      await setInput(view.byTestID("video-watermark-picker-search"), "印章");
      expect(view.queryTestID("video-watermark-picker-item-project-a-png")).toBeNull();
      expect(view.queryTestID("video-watermark-picker-item-project-a-jpg")).toBeTruthy();

      await setInput(view.byTestID("video-watermark-picker-search"), "");
      await click(view.byTestID("video-watermark-picker-tab-library"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-picker-item-library-l-glob")), "library item");
      await click(view.byTestID("video-watermark-picker-scope-global"));
      expect(view.queryTestID("video-watermark-picker-item-library-l-proj")).toBeNull();

      await pressKey(view.byTestID("video-watermark-picker"), "Escape");
      expect(view.byTestID("video-watermark-picker").hidden).toBe(true);
      expect(onClose).not.toHaveBeenCalled();

      await click(view.byTestID("video-watermark-choose-image"));
      await click(view.byTestID("video-watermark-picker-import-local"));
      await waitFor(() => view.byTestID("video-watermark-picker").hidden === true, "local import returned");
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

  test("drags overlay without toggling playback, supports presets/nudge/resets/validation/Ctrl+Enter, and handles submit failure", async () => {
    const cors = installCorsImageMocks({ naturalWidth: 200, naturalHeight: 100 });
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [makeImageCanvasNode("n-logo", "Brand Logo", "asset-logo", "image/png", 200, 100)],
      groups: [],
    });
    try {
      const { view, onSubmit, onClose } = await openVideoWorkbench("watermark", {
        withQueryClient: true,
        width: 640,
        height: 480,
        durationMs: 5000,
      });
      const stage = view.byTestID("video-watermark-stage");
      const video = view.byTestID<HTMLVideoElement>("video-watermark-video");
      const videoMock = installMediaMock(video, {
        durationSeconds: 5,
        videoWidth: 1024,
        videoHeight: 576,
      });
      mockElementRect(stage, 800, 450);
      await act(async () => video.dispatchEvent(new Event("loadedmetadata")));

      await click(view.byTestID("video-watermark-choose-image"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-picker-item-canvas-n-logo")), "logo ready");
      await click(view.byTestID("video-watermark-picker-item-canvas-n-logo"));
      await waitFor(() => Boolean(view.queryTestID("video-watermark-overlay")), "overlay ready");

      const contentBox = view.byTestID("video-watermark-content-box");
      expect(contentBox.style.width).toBe("800px");
      expect(contentBox.style.height).toBe("450px");

      const overlay = view.byTestID("video-watermark-overlay");
      await dispatchPointer(overlay, "pointerdown", { pointerId: 1, clientX: 700, clientY: 400 });
      await dispatchPointer(overlay, "pointermove", { pointerId: 1, clientX: 540, clientY: 320 });
      await dispatchPointer(overlay, "pointerup", { pointerId: 1, clientX: 540, clientY: 320 });
      await click(stage);
      await click(overlay);
      expect(videoMock.playCalls).toBe(0);

      await click(view.byTestID("video-watermark-preset-center"));
      await pressKey(overlay, "ArrowLeft", { shiftKey: false });
      await pressKey(overlay, "ArrowUp", { shiftKey: true });
      expect(view.byTestID<HTMLInputElement>("video-watermark-pos-x").value).toBe("49");
      expect(view.byTestID<HTMLInputElement>("video-watermark-pos-y").value).toBe("45");

      await setInput(view.byTestID("video-watermark-scale-input"), "35");
      await setInput(view.byTestID("video-watermark-opacity-input"), "60");
      await click(view.byTestID("video-watermark-reset-transform"));
      expect(view.byTestID<HTMLInputElement>("video-watermark-scale-input").value).toBe("20");
      expect(view.byTestID<HTMLInputElement>("video-watermark-opacity-input").value).toBe("60");
      await click(view.byTestID("video-watermark-reset-composite"));
      expect(view.byTestID<HTMLInputElement>("video-watermark-opacity-input").value).toBe("80");

      await click(view.byTestID("video-editor-tool-trim"));
      expect(view.queryTestID("video-editor-unsaved-dialog")).not.toBeNull();
      await click(view.byTestID("video-editor-unsaved-keep"));

      await setInput(view.byTestID("video-watermark-pos-x"), "120");
      expect(view.byTestID<HTMLButtonElement>("video-watermark-confirm").disabled).toBe(true);
      await setInput(view.byTestID("video-watermark-pos-x"), "96");
      await pressKey(stage, "Enter", { ctrlKey: true });
      await waitFor(() => onSubmit.mock.calls.length === 1, "submitted watermark");
      expect(onSubmit).toHaveBeenCalledWith({
        kind: "video_overlay_watermark",
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-1",
        imageSource: { kind: "project_asset", assetID: "asset-logo" },
        scalePct: 20,
        opacityPct: 80,
        positionXPermille: 960,
        positionYPermille: 960,
      });
      await view.unmount();

      // Error handling & Escape lock while submitting
      let rejectSubmit!: (err: Error) => void;
      const failSubmit = mock(() => new Promise<void>((_r, reject) => { rejectSubmit = reject; }));
      const failed = await openVideoWorkbench("watermark", {
        withQueryClient: true,
        overrides: { onSubmit: failSubmit },
      });
      mockElementRect(failed.view.byTestID("video-watermark-stage"), 800, 450);
      await click(failed.view.byTestID("video-watermark-choose-image"));
      await waitFor(() => Boolean(failed.view.queryTestID("video-watermark-picker-item-canvas-n-logo")), "logo");
      await click(failed.view.byTestID("video-watermark-picker-item-canvas-n-logo"));
      await waitFor(() => Boolean(failed.view.queryTestID("video-watermark-overlay")), "overlay");
      await click(failed.view.byTestID("video-watermark-confirm"));
      await pressKey(failed.view.byTestID("video-editor-modal"), "Escape");
      expect(failed.onClose).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => {
        rejectSubmit(new Error(encodeAppError("video_watermark_invalid_params")));
        await flushMicrotasks(2);
      });
      expect(failed.view.byTestID("video-watermark-error").textContent).toBe(
        activeMessages().errVideoWatermarkInvalidParams(),
      );
      await failed.view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
    }
  });

  test("extracts GIF frame-0 PNG, uses probed SAR display dimensions, and ignores stale local imports", async () => {
    const cors = installCorsImageMocks({ naturalWidth: 120, naturalHeight: 120 });
    const canvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1" }),
      nodes: [makeImageCanvasNode("n-gif", "Spin.gif", "asset-gif", "image/gif", 120, 120)],
      groups: [],
    });
    const probeSpy = spyOn(Tasks, "probeVideoAudio").mockResolvedValue({
      has_audio: false,
      display_width: 512,
      display_height: 288,
    });
    const projectSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
      makeImageAsset("asset-sq", "square.png", "image/png", 120, 120),
    ]);
    const libSpy = spyOn(Library, "listMediaItems").mockResolvedValue([
      makeLibraryItem("l-glob", "全局商标.png", "global", "image"),
    ]);
    let chooseSeq = 0;
    const chooseSpy = spyOn(MediaFiles, "chooseImage").mockImplementation(async () => `/tmp/local-${++chooseSeq}.png`);
    let resolveStale!: (asset: Asset) => void;
    let resolveFresh!: (asset: Asset) => void;
    let importSeq = 0;
    const importSpy = spyOn(Assets, "importImageFile").mockImplementation(
      () =>
        new Promise<Asset>((resolve) => {
          importSeq += 1;
          if (importSeq === 1) resolveStale = resolve;
          else resolveFresh = resolve;
        }),
    );

    try {
      // GIF static frame-0 extraction + object URL revocation
      const gifView = await openVideoWorkbench("watermark", { withQueryClient: true });
      mockElementRect(gifView.view.byTestID("video-watermark-stage"), 800, 450);
      await click(gifView.view.byTestID("video-watermark-choose-image"));
      await waitFor(() => Boolean(gifView.view.queryTestID("video-watermark-picker-item-canvas-n-gif")), "gif row");
      await click(gifView.view.byTestID("video-watermark-picker-item-canvas-n-gif"));
      await waitFor(() => Boolean(gifView.view.queryTestID("video-watermark-overlay")), "gif overlay");
      const staticURL = gifView.view.byTestID("video-watermark-overlay").querySelector("img")!.getAttribute("src")!;
      expect(staticURL).toMatch(/^blob:static-png-/);
      expect(cors.drawImageCalls).toBe(1);
      expect(cors.toBlobCalls).toBe(1);
      await gifView.view.unmount();
      expect(cors.revokedURLs).toContain(staticURL);

      // SAR square-pixel display dimensions override coded videoWidth/videoHeight
      const sar = await openVideoWorkbench("watermark", {
        withQueryClient: true,
        width: 360,
        height: 288,
        durationMs: 2000,
      });
      const sarStage = sar.view.byTestID("video-watermark-stage");
      const sarVideo = sar.view.byTestID<HTMLVideoElement>("video-watermark-video");
      mockElementRect(sarStage, 800, 450);
      installMediaMock(sarVideo, { durationSeconds: 2, videoWidth: 360, videoHeight: 288 });
      await act(async () => {
        sarVideo.dispatchEvent(new Event("loadedmetadata"));
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => probeSpy.mock.calls.length >= 1, "SAR probe invoked");
      await click(sar.view.byTestID("video-watermark-choose-image"));
      await click(sar.view.byTestID("video-watermark-picker-tab-project"));
      await waitFor(() => Boolean(sar.view.queryTestID("video-watermark-picker-item-project-asset-sq")), "sq image");
      await click(sar.view.byTestID("video-watermark-picker-item-project-asset-sq"));
      await waitFor(() => Boolean(sar.view.queryTestID("video-watermark-overlay")), "sar overlay");
      await click(sar.view.byTestID("video-watermark-preset-center"));
      const overlay = sar.view.byTestID("video-watermark-overlay");
      expect(sarVideo.style.objectFit).toBe("fill");
      expect(Number.parseFloat(overlay.style.width)).toBeCloseTo((102 / 512) * 100, 2);
      expect(Number.parseFloat(overlay.style.height)).toBeCloseTo((102 / 288) * 100, 2);
      await sar.view.unmount();

      // Stale local import callback ignored after Back + re-entry
      const race = await openVideoWorkbench("watermark", { withQueryClient: true });
      await click(race.view.byTestID("video-watermark-choose-image"));
      await click(race.view.byTestID("video-watermark-picker-import-local"));
      await waitFor(() => importSpy.mock.calls.length === 1, "stale import started");
      await click(race.view.byTestID("video-watermark-picker-back"));
      await click(race.view.byTestID("video-watermark-choose-image"));
      await click(race.view.byTestID("video-watermark-picker-tab-library"));
      await waitFor(() => Boolean(race.view.queryTestID("video-watermark-picker-item-library-l-glob")), "library");

      await act(async () => {
        resolveStale(makeImageAsset("a-stale", "stale.png"));
        await flushMicrotasks(3);
      });
      expect(race.view.byTestID("video-watermark-picker").hidden).toBe(false);
      expect(race.view.byTestID("video-watermark-selected-name").textContent).not.toBe("stale.png");

      await click(race.view.byTestID("video-watermark-picker-import-local"));
      await waitFor(() => importSpy.mock.calls.length === 2, "fresh import started");
      await act(async () => {
        resolveFresh(makeImageAsset("a-fresh", "fresh.png"));
        await flushMicrotasks(3);
      });
      await waitFor(() => race.view.byTestID("video-watermark-picker").hidden === true, "fresh returned");
      expect(race.view.byTestID("video-watermark-selected-name").textContent).toBe("fresh.png");
      await race.view.unmount();
    } finally {
      cors.restore();
      canvasSpy.mockRestore();
      probeSpy.mockRestore();
      projectSpy.mockRestore();
      libSpy.mockRestore();
      chooseSpy.mockRestore();
      importSpy.mockRestore();
    }
  });
});
