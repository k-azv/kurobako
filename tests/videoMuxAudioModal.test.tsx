import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, useRef, useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@/api/queries";
import { setPlaybackVolumePct, togglePlaybackMuted } from "@/components/shared/playbackVolume";
import {
  VIDEO_MUX_NOTICE_DURATION_MS,
  type VideoMuxCommitInput,
  type VideoMuxTarget,
} from "@/components/shared/videoMux";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasVideoMux } from "@/features/canvas/useCanvasVideoMux";
import { MediaViewer } from "@/features/media/MediaViewer";
import { VideoMuxAudioModal } from "@/features/video-editor/VideoMuxAudioModal";
import { encodeAppError } from "@/lib/errorMessages";
import { activeMessages, resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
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
  type NodeVersion,
  type SubmitVideoMuxAudioRequest,
  type VideoAudioProbeResult,
} from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import { makeAsset, makeCanvasNode, makeMediaPreview, makeNode, makeProject, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
  canvasStore.getState().reset();
  setPlaybackVolumePct(50);
  if (globalThis.localStorage?.getItem("kurobako.playback-volume")?.includes('"muted":true')) {
    togglePlaybackMuted();
  }
});

function installMediaMock(element: HTMLMediaElement, durationSeconds = 10) {
  let paused = true;
  let ended = false;
  let currentTime = 0;
  let volume = element.volume;
  let muted = element.muted;
  let playCalls = 0;
  let pauseCalls = 0;
  const seekLog: number[] = [];

  Object.defineProperty(element, "duration", {
    configurable: true,
    get: () => durationSeconds,
  });
  Object.defineProperty(element, "paused", {
    configurable: true,
    get: () => paused,
  });
  Object.defineProperty(element, "ended", {
    configurable: true,
    get: () => ended,
  });
  Object.defineProperty(element, "volume", {
    configurable: true,
    get: () => volume,
    set: (next: number) => {
      volume = next;
    },
  });
  Object.defineProperty(element, "muted", {
    configurable: true,
    get: () => muted,
    set: (next: boolean) => {
      muted = next;
    },
  });
  Object.defineProperty(element, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value;
      ended = false;
      seekLog.push(Math.round(value * 1000));
    },
  });
  Object.defineProperty(element, "play", {
    configurable: true,
    value: () => {
      playCalls += 1;
      paused = false;
      ended = false;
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
  Object.defineProperty(element, "load", {
    configurable: true,
    value: () => {},
  });

  return {
    get paused() {
      return paused;
    },
    get currentTime() {
      return currentTime;
    },
    get volume() {
      return volume;
    },
    get muted() {
      return muted;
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
      element.dispatchEvent(new Event("timeupdate"));
    },
    emitNaturalEnd(withLeadingTimeUpdate = false) {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      if (withLeadingTimeUpdate) {
        element.dispatchEvent(new Event("timeupdate"));
      }
      element.dispatchEvent(new Event("pause"));
      element.dispatchEvent(new Event("ended"));
    },
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: "always" },
      mutations: { retry: false, networkMode: "always" },
    },
  });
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

function makeAudioLibraryItem(
  id: string,
  name: string,
  scope: "project" | "global",
  durationMs: number,
): AssetItem {
  return {
    id,
    scope,
    ...(scope === "project" ? { project_id: "proj-1" } : {}),
    kind: "audio",
    name,
    blob_id: `blob-${id}`,
    media: makeMediaPreview({
      name,
      mime_type: "audio/wav",
      media_url: `/media/lib-${id}.wav`,
      duration_ms: durationMs,
      width: 0,
      height: 0,
      has_metadata: false,
    }),
    created_at: 1,
    updated_at: 1,
  };
}

function makeCanvasAudioNode(id: string, assetID: string, name: string, durationMs: number) {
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

function stubPickerData() {
  const getCanvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
    project: makeProject({ id: "proj-1", name: "P" }),
    nodes: [
      makeCanvasAudioNode("aud-node-1", "aud-canvas-1", "画布旁白", 3000),
      makeCanvasNode({
        node: makeNode({
          id: "aud-node-empty",
          type: "audio",
          name: "空音频",
          current_asset_id: "",
        }),
      }),
    ],
    groups: [],
  });
  const listAssetsSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([
    makeAudioAsset("aud-proj-1", "项目音效", 2000),
    makeAsset({ id: "img-proj-1", kind: "image", name: "静帧.png", media_url: "/media/img.png" }),
  ]);
  const listLibrarySpy = spyOn(Library, "listMediaItems").mockResolvedValue([
    makeAudioLibraryItem("lib-proj-aud", "项目库配乐", "project", 4000),
    makeAudioLibraryItem("lib-global-aud", "全局背景乐", "global", 12000),
  ]);
  return { getCanvasSpy, listAssetsSpy, listLibrarySpy };
}

async function openMuxModal(
  overrides: Partial<ComponentProps<typeof VideoMuxAudioModal>> = {},
  client = makeQueryClient(),
) {
  const onClose = mock(() => {});
  const onSubmit = mock(
    async (_input: Omit<VideoMuxCommitInput, "sourceNodeID" | "sourceAssetID">) => {},
  );
  const view = await render(
    <QueryClientProvider client={client}>
      <VideoMuxAudioModal
        open
        projectID="proj-1"
        sourceAssetID="vid-asset-1"
        sourceURL="/media/shot.mp4"
        sourceName="镜头一.mp4"
        videoDurationMs={10000}
        onClose={onClose}
        onSubmit={onSubmit}
        {...overrides}
      />
    </QueryClientProvider>,
  );
  await flushMicrotasks(3);
  return { view, client, onClose, onSubmit };
}

describe("VideoMuxAudioModal", () => {
  test("probes source audio per session: disables mix while probing, locks replace on silent videos, and supports non-blocking retry on failure", async () => {
    let resolveSilent!: (result: VideoAudioProbeResult) => void;
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSilent = resolve;
        }),
    );

    const first = await openMuxModal();
    const mixBtn = first.view.byTestID<HTMLButtonElement>("video-mux-mode-mix");
    expect(mixBtn.disabled).toBe(true);
    expect(first.view.queryTestID("video-mux-probe-pending")).not.toBeNull();

    await act(async () => {
      resolveSilent({ has_audio: false });
      await Promise.resolve();
    });
    await waitFor(() => first.view.queryTestID("video-mux-source-no-audio") !== null, {
      label: "silent hint",
    });
    expect(first.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled).toBe(true);
    expect(first.view.byTestID("video-mux-mode-replace").getAttribute("aria-pressed")).toBe("true");
    await first.view.unmount();

    probeSpy
      .mockRejectedValueOnce(new Error(encodeAppError("local_transcode_failed")))
      .mockResolvedValueOnce({ has_audio: true });

    const second = await openMuxModal({ sourceAssetID: "vid-asset-2" });
    await waitFor(() => second.view.queryTestID("video-mux-probe-retry") !== null, {
      label: "probe retry",
    });
    expect(second.view.byTestID<HTMLButtonElement>("video-mux-mode-replace").disabled).toBe(false);
    expect(second.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled).toBe(true);

    await click(second.view.byTestID("video-mux-probe-retry"));
    await waitFor(() => !second.view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, {
      label: "mix unlocked after retry",
    });
    expect(probeSpy).toHaveBeenCalledTimes(3);
    await second.view.unmount();
    probeSpy.mockRestore();
  });

  test("switches in-place across 4 audio sources, preserves cache shapes, auditions exclusively without selecting, stops on exit, and handles local import", async () => {
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const stubs = stubPickerData();
    const chooseSpy = spyOn(MediaFiles, "chooseAudio");
    const importSpy = spyOn(Assets, "importAudioFile");

    const { view, client, onSubmit } = await openMuxModal();
    // Adjust compatible settings before choosing audio to ensure they survive picker round-trip
    await waitFor(() => !view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, {
      label: "mix enabled",
    });
    await click(view.byTestID("video-mux-mode-mix"));
    await click(view.byTestID("video-mux-policy-loop_audio"));

    await click(view.byTestID("video-mux-choose-audio"));
    await waitFor(() => view.queryTestID("video-mux-picker") !== null, { label: "picker open" });

    // Canvas tab loads ready audio nodes under non-colliding key
    await waitFor(() => view.queryTestID("video-mux-picker-item-canvas-aud-node-1") !== null, {
      label: "canvas audio row",
    });
    expect(view.queryTestID("video-mux-picker-item-canvas-aud-node-empty")).toBeNull();
    expect(client.getQueryData([...queryKeys.projects.all, "canvas-audio-nodes", "proj-1"])).toBeDefined();

    // Project tab keeps Asset[] shape on shared key
    await click(view.byTestID("video-mux-picker-tab-project"));
    await waitFor(() => view.queryTestID("video-mux-picker-item-project-aud-proj-1") !== null, {
      label: "project audio row",
    });
    const cachedAssets = client.getQueryData<Asset[]>(queryKeys.library.projectAssets("proj-1"));
    expect(Array.isArray(cachedAssets)).toBe(true);
    expect(cachedAssets?.length).toBe(2);

    // Library tab filters by scope & search and keeps AssetItem[] shape on shared key
    await click(view.byTestID("video-mux-picker-tab-library"));
    await waitFor(() => view.queryTestID("video-mux-picker-item-library-lib-global-aud") !== null, {
      label: "library audio row",
    });
    const cachedLib = client.getQueryData<AssetItem[]>(queryKeys.library.mediaItems("proj-1"));
    expect(Array.isArray(cachedLib)).toBe(true);
    expect(cachedLib?.length).toBe(2);

    await click(view.byTestID("video-mux-picker-scope-global"));
    expect(view.queryTestID("video-mux-picker-item-library-lib-proj-aud")).toBeNull();
    expect(view.queryTestID("video-mux-picker-item-library-lib-global-aud")).not.toBeNull();

    await click(view.byTestID("video-mux-picker-scope-all"));
    await setInput(view.byTestID("video-mux-picker-search"), "项目库");
    expect(view.queryTestID("video-mux-picker-item-library-lib-proj-aud")).not.toBeNull();
    expect(view.queryTestID("video-mux-picker-item-library-lib-global-aud")).toBeNull();
    await setInput(view.byTestID("video-mux-picker-search"), "");

    // Mutually exclusive inline audition does NOT select or close picker, and stops on back
    const auditionEl = view.byTestID<HTMLAudioElement>("video-mux-picker-audition-audio");
    const auditionMock = installMediaMock(auditionEl, 12);
    await click(view.byTestID("video-mux-picker-audition-library-lib-proj-aud"));
    expect(auditionEl.getAttribute("src")).toBe("/media/lib-lib-proj-aud.wav");
    expect(auditionMock.paused).toBe(false);
    expect(view.queryTestID("video-mux-picker")).not.toBeNull();

    await click(view.byTestID("video-mux-picker-audition-library-lib-global-aud"));
    expect(auditionEl.getAttribute("src")).toBe("/media/lib-lib-global-aud.wav");
    expect(auditionMock.playCalls).toBe(2);
    expect(view.queryTestID("video-mux-picker")).not.toBeNull();

    // Selecting library item stops audition, writes zero assets, returns to main, preserves settings
    await click(view.byTestID("video-mux-picker-item-library-lib-global-aud"));
    await waitFor(() => view.queryTestID("video-mux-picker")?.hasAttribute("hidden") ?? true, {
      label: "returned to main",
    });
    expect(auditionMock.paused).toBe(true);
    expect(importSpy).not.toHaveBeenCalled();
    expect(view.byTestID("video-mux-selected-audio-name").textContent).toContain("全局背景乐");
    expect(view.byTestID("video-mux-mode-mix").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("video-mux-policy-loop_audio").getAttribute("aria-pressed")).toBe("true");
    // Audio (12s) >= Video (10s): Center and End quick-align buttons are disabled
    expect(view.byTestID<HTMLButtonElement>("video-mux-align-center").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("video-mux-align-end").disabled).toBe(true);

    // Local file tab: wrong file type shows inline alert and stays in picker; valid import selects and returns
    await click(view.byTestID("video-mux-choose-audio"));
    await click(view.byTestID("video-mux-picker-tab-local"));
    chooseSpy.mockResolvedValueOnce("/tmp/fake.wav");
    importSpy.mockRejectedValueOnce(new Error(encodeAppError("media_type_mismatch")));
    await click(view.byTestID("video-mux-picker-choose-local"));
    await waitFor(() => view.queryTestID("video-mux-picker-error") !== null, {
      label: "import error",
    });
    expect(view.byTestID("video-mux-picker-error").getAttribute("role")).toBe("alert");
    expect(view.byTestID("video-mux-picker-error").textContent).toBe(
      activeMessages().errMediaTypeMismatch(),
    );

    chooseSpy.mockResolvedValueOnce("/tmp/voice.wav");
    importSpy.mockResolvedValueOnce(makeAudioAsset("aud-local-1", "旁白录音.wav", 3000));
    await click(view.byTestID("video-mux-picker-choose-local"));
    await waitFor(
      () => view.queryTestID("video-mux-selected-audio-name")?.textContent?.includes("旁白录音.wav") === true,
      { label: "local audio selected" },
    );

    // Submit local asset passes project_asset source
    await click(view.byTestID("video-mux-confirm"));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      audioSource: { kind: "project_asset", assetID: "aud-local-1" },
      mode: "mix",
      originalVolumePct: 100,
      audioVolumePct: 100,
      audioOffsetMs: 0,
      durationPolicy: "loop_audio",
    });

    await view.unmount();
    probeSpy.mockRestore();
    stubs.getCanvasSpy.mockRestore();
    stubs.listAssetsSpy.mockRestore();
    stubs.listLibrarySpy.mockRestore();
    chooseSpy.mockRestore();
    importSpy.mockRestore();
  });

  test("syncs dual-track preview gain/mute/offset/shortest/Space and isolates overlay undo; surfaces submit error alert", async () => {
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const stubs = stubPickerData();
    setPlaybackVolumePct(50); // quadratic gain = 0.25

    const onSubmit = mock(async () => {
      throw new Error(encodeAppError("video_mux_source_no_audio"));
    });
    const { view } = await openMuxModal({ videoDurationMs: 10000, onSubmit });
    await waitFor(() => !view.byTestID<HTMLButtonElement>("video-mux-mode-mix").disabled, {
      label: "mix ready",
    });

    // Pick 3s canvas audio
    await click(view.byTestID("video-mux-choose-audio"));
    await waitFor(() => view.queryTestID("video-mux-picker-item-canvas-aud-node-1") !== null, {
      label: "canvas item ready",
    });
    await click(view.byTestID("video-mux-picker-item-canvas-aud-node-1"));
    await waitFor(
      () => view.queryTestID("video-mux-selected-audio-name")?.textContent?.includes("画布旁白") === true,
      { label: "canvas audio selected" },
    );

    const videoEl = view.byTestID<HTMLVideoElement>("video-mux-video");
    const audioEl = view.byTestID<HTMLAudioElement>("video-mux-audio");
    const videoMock = installMediaMock(videoEl, 10);
    const audioMock = installMediaMock(audioEl, 3);

    // Replace mode mutes source video; global 50% (0.25) * audio 100% = 0.25
    expect(videoMock.muted).toBe(true);
    expect(audioMock.muted).toBe(false);
    expect(audioMock.volume).toBeCloseTo(0.25, 6);

    // Switch to mix and align to center (3.5s) -> shortest gives output 6.5s
    await click(view.byTestID("video-mux-mode-mix"));
    expect(videoMock.muted).toBe(false);
    expect(videoMock.volume).toBeCloseTo(0.25, 6);

    await click(view.byTestID("video-mux-align-center"));
    expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:03.500");

    await click(view.byTestID("video-mux-policy-shortest"));
    expect(view.byTestID("video-mux-output-duration").textContent).toContain("00:06.500");

    // Space outside input starts video, but keeps audio paused in pre-offset silence region (0s < 3.5s)
    await pressKey(view.byTestID("video-mux-stage"), " ", { code: "Space" });
    expect(videoMock.paused).toBe(false);
    expect(audioMock.paused).toBe(true);

    // Advancing inside audio region starts audio at elapsed time (4.5s - 3.5s = 1.0s)
    await act(async () => {
      videoMock.emitTimeUpdate(4.5);
    });
    expect(audioMock.paused).toBe(false);
    expect(audioMock.currentTime).toBeCloseTo(1.0, 2);

    // Reaching shortest effective end (6.5s) wraps video back to 0 and pauses audio in silence region
    await act(async () => {
      videoMock.emitTimeUpdate(6.5);
    });
    expect(videoMock.currentTime).toBeCloseTo(0, 2);
    expect(audioMock.paused).toBe(true);

    // Space inside offset input does NOT toggle playback
    const offsetInput = view.byTestID<HTMLInputElement>("video-mux-offset-input");
    await pressKey(offsetInput, " ", { code: "Space" });
    expect(videoMock.paused).toBe(false);

    // Ctrl+Z inside modal is isolated from propagating outward
    let parentUndoSawEvent = false;
    const onParentKey = () => {
      parentUndoSawEvent = true;
    };
    window.addEventListener("keydown", onParentKey);
    await pressKey(view.byTestID("video-mux-stage"), "z", { ctrlKey: true });
    window.removeEventListener("keydown", onParentKey);
    expect(parentUndoSawEvent).toBe(false);

    // Submit failure renders localized role="alert" in place
    await click(view.byTestID("video-mux-confirm"));
    await waitFor(() => view.queryTestID("video-mux-error") !== null, { label: "submit alert" });
    expect(view.byTestID("video-mux-error").getAttribute("role")).toBe("alert");
    expect(view.byTestID("video-mux-error").textContent).toBe(
      activeMessages().errVideoMuxSourceNoAudio(),
    );

    await view.unmount();
    probeSpy.mockRestore();
    stubs.getCanvasSpy.mockRestore();
    stubs.listAssetsSpy.mockRestore();
    stubs.listLibrarySpy.mockRestore();
  });

  test("keys canvas audio rows by node id, pauses audition on direct unmount, and ignores late play rejection after fast A->B switch", async () => {
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const getCanvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1", name: "P" }),
      nodes: [
        makeCanvasAudioNode("aud-node-a", "shared-audio-asset", "旁白 A", 2000),
        makeCanvasAudioNode("aud-node-b", "shared-audio-asset", "旁白 B", 2000),
      ],
      groups: [],
    });
    const listAssetsSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([]);
    const listLibrarySpy = spyOn(Library, "listMediaItems").mockResolvedValue([]);

    const { view } = await openMuxModal();
    await click(view.byTestID("video-mux-choose-audio"));
    await waitFor(() => view.queryTestID("video-mux-picker-item-canvas-aud-node-b") !== null, {
      label: "both shared-asset canvas audio nodes visible",
    });

    const auditionEl = view.byTestID<HTMLAudioElement>("video-mux-picker-audition-audio");
    const auditionMock = installMediaMock(auditionEl, 2);
    let rejectFirstPlay!: (reason?: unknown) => void;
    let attempt = 0;
    Object.defineProperty(auditionEl, "play", {
      configurable: true,
      value: () => {
        attempt += 1;
        Object.defineProperty(auditionEl, "paused", { configurable: true, get: () => false });
        if (attempt === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectFirstPlay = reject;
          });
        }
        return Promise.resolve();
      },
    });

    await click(view.byTestID("video-mux-picker-audition-canvas-aud-node-a"));
    expect(view.byTestID("video-mux-picker-audition-canvas-aud-node-a").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("video-mux-picker-audition-canvas-aud-node-b").getAttribute("aria-pressed")).toBe("false");

    await click(view.byTestID("video-mux-picker-audition-canvas-aud-node-b"));
    expect(view.byTestID("video-mux-picker-audition-canvas-aud-node-a").getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("video-mux-picker-audition-canvas-aud-node-b").getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      rejectFirstPlay(new Error("aborted stale play A"));
      await Promise.resolve();
    });
    expect(view.byTestID("video-mux-picker-audition-canvas-aud-node-b").getAttribute("aria-pressed")).toBe("true");
    expect(view.queryTestID("video-mux-picker-error")).toBeNull();

    // Direct unmount while auditioning pauses and clears src even after React clears refs
    let pausedOnUnmount = false;
    Object.defineProperty(auditionEl, "pause", {
      configurable: true,
      value: () => {
        pausedOnUnmount = true;
        Object.defineProperty(auditionEl, "paused", { configurable: true, get: () => true });
      },
    });
    await view.unmount();
    expect(pausedOnUnmount).toBe(true);
    expect(auditionEl.hasAttribute("src")).toBe(false);
    expect(auditionMock.playCalls).toBe(0);

    probeSpy.mockRestore();
    getCanvasSpy.mockRestore();
    listAssetsSpy.mockRestore();
    listLibrarySpy.mockRestore();
  });

  async function openMuxWithSingleCanvasAudio(nodeID: string, assetID: string, name: string, durationMs: number) {
    const probeSpy = spyOn(MediaJobs, "probeVideoAudio").mockResolvedValue({ has_audio: true });
    const getCanvasSpy = spyOn(Projects, "getCanvas").mockResolvedValue({
      project: makeProject({ id: "proj-1", name: "P" }),
      nodes: [makeCanvasAudioNode(nodeID, assetID, name, durationMs)],
      groups: [],
    });
    const listAssetsSpy = spyOn(Assets, "listProjectAssets").mockResolvedValue([]);
    const listLibrarySpy = spyOn(Library, "listMediaItems").mockResolvedValue([]);
    const { view } = await openMuxModal({ videoDurationMs: 10000 });
    await click(view.byTestID("video-mux-choose-audio"));
    await waitFor(() => view.queryTestID(`video-mux-picker-item-canvas-${nodeID}`) !== null, {
      label: `${name} row ready`,
    });
    await click(view.byTestID(`video-mux-picker-item-canvas-${nodeID}`));
    await waitFor(
      () => view.queryTestID("video-mux-selected-audio-name")?.textContent?.includes(name) === true,
      { label: `${name} selected` },
    );
    const videoMock = installMediaMock(view.byTestID<HTMLVideoElement>("video-mux-video"), 10);
    const audioMock = installMediaMock(view.byTestID<HTMLAudioElement>("video-mux-audio"), durationMs / 1000);
    const teardown = async () => {
      await view.unmount();
      probeSpy.mockRestore();
      getCanvasSpy.mockRestore();
      listAssetsSpy.mockRestore();
      listLibrarySpy.mockRestore();
    };
    return { view, videoMock, audioMock, teardown };
  }

  test("triggers 50ms tail SFX across frame jump and wraps shortest playback without overshooting output duration", async () => {
    const { view, videoMock, audioMock, teardown } = await openMuxWithSingleCanvasAudio(
      "aud-sfx-node",
      "aud-sfx-asset",
      "尾段音效",
      50,
    );
    const videoEl = view.byTestID<HTMLVideoElement>("video-mux-video");

    const rafCallbacks: FrameRequestCallback[] = [];
    const origRAF = window.requestAnimationFrame;
    const origCAF = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    window.cancelAnimationFrame = () => {};

    try {
      await click(view.byTestID("video-mux-align-end"));
      expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:09.950");

      await click(view.byTestID("video-mux-play-toggle"));
      expect(videoMock.paused).toBe(false);
      expect(audioMock.paused).toBe(true);

      await act(async () => {
        videoMock.emitTimeUpdate(9.9);
      });
      expect(audioMock.playCalls).toBe(0);

      // Simulate frame jump straight over [9950ms, 10000ms) tail SFX window
      await act(async () => {
        videoEl.currentTime = 10.02;
        const cb = rafCallbacks.shift();
        cb?.(16);
      });
      expect(audioMock.playCalls).toBe(1);
      expect(audioMock.paused).toBe(false);
      expect(videoMock.currentTime).toBe(0);

      // Shortest policy with 50ms SFX at 5000ms (output = 5050ms) wraps cleanly without overshooting
      await click(view.byTestID("video-mux-play-toggle"));
      await setInput(view.byTestID("video-mux-offset-input"), "00:05.000");
      await click(view.byTestID("video-mux-policy-shortest"));
      expect(view.byTestID("video-mux-output-duration").textContent).toContain("00:05.050");

      const callsBeforeShortest = audioMock.playCalls;
      await click(view.byTestID("video-mux-play-toggle"));
      await act(async () => {
        videoMock.emitTimeUpdate(4.9);
      });
      await act(async () => {
        videoMock.emitTimeUpdate(5.25);
      });
      expect(audioMock.playCalls).toBe(callsBeforeShortest + 1);
      expect(videoMock.currentTime).toBe(0);
      expect(view.byTestID("video-mux-playhead-clock").textContent).toContain("00:00.000 / 00:05.050");
    } finally {
      window.requestAnimationFrame = origRAF;
      window.cancelAnimationFrame = origCAF;
      await teardown();
    }
  });

  test("triggers 50ms tail SFX on natural end when trailing timeupdate arrives with paused and ended true", async () => {
    const { view, videoMock, audioMock, teardown } = await openMuxWithSingleCanvasAudio(
      "aud-sfx-nat",
      "aud-sfx-nat-asset",
      "尾段音效",
      50,
    );
    try {
      await click(view.byTestID("video-mux-align-end"));
      expect(view.byTestID<HTMLInputElement>("video-mux-offset-input").value).toBe("00:09.950");

      await click(view.byTestID("video-mux-play-toggle"));
      await act(async () => {
        videoMock.emitTimeUpdate(9.9);
      });
      expect(audioMock.playCalls).toBe(0);

      // 真实自然结束序列：9.900s -> 10.000s timeupdate(paused=true, ended=true) -> pause(ended=true) -> ended
      await act(async () => {
        videoMock.emitNaturalEnd(true);
      });
      expect(audioMock.playCalls).toBeGreaterThanOrEqual(1);
      expect(audioMock.paused).toBe(false);
      expect(videoMock.currentTime).toBe(0);
      expect(view.byTestID("video-mux-playhead-clock").textContent).toContain("00:00.000 / 00:10.000");
    } finally {
      await teardown();
    }
  });

  test("caps long audio one-shot playback so it pauses in the silence region after wrapping in match_video mode", async () => {
    const { view, videoMock, audioMock, teardown } = await openMuxWithSingleCanvasAudio(
      "aud-long-node",
      "aud-long-asset",
      "长背景乐",
      30000,
    );
    try {
      await click(view.byTestID("video-mux-policy-match_video"));
      await setInput(view.byTestID("video-mux-offset-input"), "00:09.900");
      expect(view.byTestID("video-mux-output-duration").textContent).toContain("00:10.000");

      await click(view.byTestID("video-mux-play-toggle"));
      await act(async () => {
        videoMock.emitTimeUpdate(9.85);
      });
      expect(audioMock.playCalls).toBe(0);

      await act(async () => {
        videoMock.emitTimeUpdate(10.05);
      });
      expect(videoMock.currentTime).toBe(0);
      expect(audioMock.playCalls).toBe(1);
      expect(audioMock.paused).toBe(false);

      // 下一轮进入静音区且超出 100ms 有界窗口后必须自动暂停
      await act(async () => {
        videoMock.emitTimeUpdate(0.2);
      });
      expect(audioMock.paused).toBe(true);
    } finally {
      await teardown();
    }
  });
});

describe("canvas video mux entry", () => {
  test("places mux-audio after trim-video, exempts task lock, hides on ineligible nodes, and submits mutually exclusive audio source", async () => {
    setLocaleForTest("zh-Hans");
    const noop = () => {};
    const muxed: string[] = [];
    const videoRecord: CanvasNode = makeCanvasNode({
      node: makeNode({
        id: "vid-1",
        type: "video",
        name: "镜头视频",
        current_asset_id: "asset-vid-1",
        media: makeMediaPreview({
          name: "clip.mp4",
          media_url: "/media/clip.mp4",
          mime_type: "video/mp4",
          duration_ms: 10000,
        }),
      }),
      x: 120,
      y: 80,
      width: 224,
      height: 126,
    });

    const renderMenu = async (
      record: CanvasNode,
      taskLocked: boolean,
      onMuxAudio: (nodeID: string) => void,
    ) => {
      const rendered = await render(
        <CanvasContextMenu
          menu={{
            kind: "node",
            anchor: menuPointAnchor(24, 32),
            returnFocus: null,
            nodeID: record.node.id,
            selectedIDs: [record.node.id],
            taskLocked,
          }}
          record={record}
          onClose={noop}
          onAdd={noop}
          onImportLocal={noop}
          onFitView={noop}
          onPreview={noop}
          extractFrame={{ onExtractFrame: noop, getVideoTimeMs: () => 0 }}
          onTrimVideo={noop}
          onMuxAudio={onMuxAudio}
          onCrop={noop}
          onAnnotate={noop}
          onInpaint={noop}
          onAngle={noop}
          onMetadata={noop}
          onReplace={noop}
          onExport={noop}
          onSaveLibrary={noop}
          onSavePrompt={noop}
          onEditText={noop}
          onRename={noop}
          onCopyNodes={noop}
          onPasteAtPoint={noop}
          onDeleteNodes={noop}
          onDeleteSelection={noop}
          onExportSelection={noop}
          onDisconnect={noop}
        />,
      );
      await flushMicrotasks(2);
      return rendered;
    };

    const menuView = await renderMenu(videoRecord, true, (nodeID) => muxed.push(nodeID));

    const sequence = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="node-context-menu"] [role="menuitem"]',
      ),
    ).map((el) => el.dataset.testid ?? "");
    const trimIdx = sequence.indexOf("node-context-trim-video");
    expect(trimIdx).toBeGreaterThanOrEqual(0);
    expect(sequence[trimIdx + 1]).toBe("node-context-mux-audio");
    const muxItem = menuView.byTestID("node-context-mux-audio");
    expect(muxItem.hasAttribute("data-disabled")).toBe(false);
    await click(muxItem);
    expect(muxed).toEqual(["vid-1"]);
    await menuView.unmount();

    const ineligible: CanvasNode[] = [
      makeCanvasNode({
        node: makeNode({ id: "vid-empty", type: "video", current_asset_id: "asset-v", media: undefined }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "img-1",
          type: "image",
          current_asset_id: "asset-i",
          media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
        }),
      }),
    ];
    for (const candidate of ineligible) {
      const other = await renderMenu(candidate, false, noop);
      expect(other.queryTestID("node-context-mux-audio")).toBeNull();
      await other.unmount();
    }

    const submitSpy = spyOn(MediaJobs, "submitVideoMuxAudio").mockResolvedValue({
      id: "job-1",
      project_id: "proj-1",
      operation: "video_mux_audio",
      status: "queued",
      progress: 0,
      source_node_id: "vid-1",
      source_node_name: "镜头视频",
      source_node_kind: "video",
      created_at: 1,
      updated_at: 1,
    } as JobSummary);
    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [videoRecord],
        groups: [],
      },
      1,
    );

    const events: string[] = [];
    const notices: Array<{ text: string; durationMs?: number }> = [];
    const latestTarget: { current: VideoMuxTarget | null } = { current: null };
    let commitRef!: (input: VideoMuxCommitInput) => Promise<void>;
    let openRef!: (nodeID: string) => void;
    let openFromViewerRef!: (target: VideoMuxTarget) => void;

    function Harness() {
      const [target, setTarget] = useState<VideoMuxTarget | null>(null);
      const flowRef = useRef(null);
      latestTarget.current = target;
      const controller = useCanvasVideoMux({
        projectID: "proj-1",
        target,
        setTarget: (next) => {
          events.push("setTarget");
          setTarget(next);
        },
        flow: flowRef,
        setConfigurationNode: noop,
        closeEditing: noop,
        closeViewer: () => {
          events.push("closeViewer");
        },
        showNotice: (text, _target, options) => notices.push({ text, durationMs: options?.durationMs }),
        handoffFocusToNodeCard: noop,
      });
      openRef = controller.openFromNode;
      openFromViewerRef = controller.openFromViewer;
      commitRef = controller.commit;
      return null;
    }

    const harness = await render(<Harness />);
    events.length = 0;
    await act(async () =>
      openFromViewerRef({
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-history-v1",
        media: videoRecord.node.media!,
      }),
    );
    expect(events.slice(0, 2)).toEqual(["closeViewer", "setTarget"]);
    expect(latestTarget.current?.sourceAssetID).toBe("asset-history-v1");

    await act(async () => openRef("vid-1"));
    expect(latestTarget.current).not.toBeNull();

    await act(async () => {
      await commitRef({
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-vid-1",
        audioSource: { kind: "library_item", libraryItemID: "lib-global-aud" },
        mode: "mix",
        originalVolumePct: 80,
        audioVolumePct: 60,
        audioOffsetMs: 500,
        durationPolicy: "shortest",
      });
    });

    expect(submitSpy).toHaveBeenCalledTimes(1);
    const req = submitSpy.mock.calls[0]![0] as SubmitVideoMuxAudioRequest;
    expect(req.audio_library_item_id).toBe("lib-global-aud");
    expect(req.audio_asset_id).toBeUndefined();
    expect(req.source_bounds.valid).toBe(true);
    expect(latestTarget.current).toBeNull();
    expect(notices[0]?.durationMs).toBe(VIDEO_MUX_NOTICE_DURATION_MS);
    expect(notices[0]?.text).toBe(activeMessages().canvasVideoMuxQueued("镜头视频"));

    await harness.unmount();
    submitSpy.mockRestore();
  });

  test("MediaViewer places mux-audio orb and stage item after trim-video for single canvas video (locking history preview version) and hides them in grid/library/image", async () => {
    setLocaleForTest("zh-Hans");
    const videoMedia = (num: number) =>
      makeMediaPreview({
        name: `镜头视频 V${num}.mp4`,
        media_url: `/media/video-v${num}.mp4`,
        mime_type: "video/mp4",
        width: 1280,
        height: 720,
        duration_ms: 12_000,
        fps: 24,
        size_bytes: 2048,
      });
    const videoVersion = (num: number): NodeVersion =>
      makeVersion({
        id: `v${num}`,
        node_id: "vid-1",
        version_number: num,
        output_asset_id: `asset-v${num}`,
        created_at: num,
        media: videoMedia(num),
      });

    const requested: VideoMuxTarget[] = [];
    const base: ComponentProps<typeof MediaViewer>["value"] = {
      nodeID: "vid-1",
      source: "project-asset",
      assetID: "asset-v1",
      kind: "video",
      media: videoMedia(1),
      versionID: "v1",
      selectedVersionID: "v2",
      versions: [videoVersion(1), videoVersion(2)],
      taskLocked: true,
    };

    const view = await render(
      <MediaViewer
        value={base}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onTrimVideo={() => {}}
        onMuxAudio={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);

    const orbIDs = Array.from(
      view.byTestID("viewer-stage-tools").querySelectorAll<HTMLElement>("button[data-testid]"),
    ).map((el) => el.dataset.testid ?? "");
    const trimOrbIdx = orbIDs.indexOf("viewer-trim-video-button");
    expect(trimOrbIdx).toBeGreaterThanOrEqual(0);
    expect(orbIDs[trimOrbIdx + 1]).toBe("viewer-mux-audio-button");

    const muxOrb = view.byTestID<HTMLButtonElement>("viewer-mux-audio-button");
    expect(muxOrb.disabled).toBe(false);
    await click(muxOrb);
    expect(requested).toEqual([
      {
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-v1",
        media: videoMedia(1),
      },
    ]);

    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-menu")), "stage menu opened");
    const stageIDs = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="viewer-stage-menu"] [role="menuitem"]'),
    ).map((el) => el.dataset.testid ?? "");
    const stageTrimIdx = stageIDs.indexOf("viewer-stage-trim-video");
    expect(stageTrimIdx).toBeGreaterThanOrEqual(0);
    expect(stageIDs[stageTrimIdx + 1]).toBe("viewer-stage-mux-audio");
    const stageMux = view.byTestID("viewer-stage-mux-audio");
    expect(stageMux.textContent).toContain("合入音轨");
    await click(stageMux);
    expect(requested).toHaveLength(2);
    expect(requested[1]?.sourceAssetID).toBe("asset-v1");

    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-mux-audio-button")).toBeNull();
    await view.unmount();

    const hiddenValues: Array<ComponentProps<typeof MediaViewer>["value"]> = [
      { ...base, nodeID: undefined, versionID: undefined, versions: undefined },
      { ...base, assetID: "", versionID: undefined, versions: undefined },
      {
        ...base,
        kind: "image",
        media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
        versionID: undefined,
        versions: undefined,
      },
    ];
    for (const value of hiddenValues) {
      await cleanupDom();
      const hiddenView = await render(
        <MediaViewer
          value={value}
          close={() => {}}
          exportMedia={() => {}}
          exportState={{ status: "idle" }}
          onMuxAudio={(target) => requested.push(target)}
        />,
      );
      await flushMicrotasks(2);
      expect(hiddenView.queryTestID("viewer-mux-audio-button")).toBeNull();
      await hiddenView.unmount();
    }
  });
});
