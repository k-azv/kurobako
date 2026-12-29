import { act, type ComponentProps } from "react";
import { mock } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setPlaybackVolumePct, togglePlaybackMuted } from "@/components/shared/playbackVolume";
import type { DerivedMediaSubmission } from "@/components/shared/workspaceContracts";
import { VideoEditorModal } from "@/features/video-editor/VideoEditorModal";
import type { VideoEditorTool } from "@/features/video-editor/videoEditorTools";
import { flushMicrotasks, render } from "./dom";
import { makeMediaPreview } from "./factories";

export function resetPlaybackVolumeForTest() {
  setPlaybackVolumePct(50);
  if (globalThis.localStorage?.getItem("kurobako.playback-volume")?.includes('"muted":true')) {
    togglePlaybackMuted();
  }
}

function makeWorkbenchQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: "always" },
      mutations: { retry: false, networkMode: "always" },
    },
  });
}

export interface MediaMockOptions {
  readonly durationSeconds?: number;
  readonly readyState?: number;
  readonly videoWidth?: number;
  readonly videoHeight?: number;
}

export function installMediaMock(element: HTMLMediaElement, options: MediaMockOptions = {}) {
  const durationSeconds = options.durationSeconds ?? 10;
  let paused = true;
  let ended = false;
  let seeking = false;
  let currentTime = 0;
  let playbackRate = 1;
  let volume = element.volume;
  let muted = element.muted;
  let readyState = options.readyState ?? 2;
  let videoWidth = options.videoWidth ?? 1280;
  let videoHeight = options.videoHeight ?? 720;
  let playCalls = 0;
  let pauseCalls = 0;
  const seekLog: number[] = [];

  Object.defineProperties(element, {
    duration: { configurable: true, get: () => durationSeconds },
    paused: { configurable: true, get: () => paused },
    ended: { configurable: true, get: () => ended },
    seeking: { configurable: true, get: () => seeking },
    readyState: { configurable: true, get: () => readyState },
    videoWidth: { configurable: true, get: () => videoWidth },
    videoHeight: { configurable: true, get: () => videoHeight },
    playbackRate: {
      configurable: true,
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value;
      },
    },
    volume: {
      configurable: true,
      get: () => volume,
      set: (value: number) => {
        volume = value;
      },
    },
    muted: {
      configurable: true,
      get: () => muted,
      set: (value: boolean) => {
        muted = value;
      },
    },
    currentTime: {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
        ended = false;
        seekLog.push(Math.round(value * 1000));
      },
    },
    play: {
      configurable: true,
      value: () => {
        playCalls += 1;
        paused = false;
        ended = false;
        element.dispatchEvent(new Event("play"));
        return Promise.resolve();
      },
    },
    pause: {
      configurable: true,
      value: () => {
        pauseCalls += 1;
        paused = true;
        element.dispatchEvent(new Event("pause"));
      },
    },
    load: {
      configurable: true,
      value: () => {},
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
    setSeeking(value: boolean) {
      seeking = value;
    },
    setReadyState(value: number) {
      readyState = value;
    },
    emitTimeUpdate(seconds: number) {
      currentTime = seconds;
      element.dispatchEvent(new Event("timeupdate"));
    },
    emitSeeked(seconds?: number) {
      if (seconds !== undefined) currentTime = seconds;
      seeking = false;
      element.dispatchEvent(new Event("seeked"));
    },
    emitLoadedMetadata() {
      element.dispatchEvent(new Event("loadedmetadata"));
    },
    emitDurationChange() {
      element.dispatchEvent(new Event("durationchange"));
    },
    emitNaturalEnd(withLeadingTimeUpdate = false) {
      currentTime = durationSeconds;
      paused = true;
      ended = true;
      if (withLeadingTimeUpdate) element.dispatchEvent(new Event("timeupdate"));
      element.dispatchEvent(new Event("pause"));
      element.dispatchEvent(new Event("ended"));
    },
    emitEnded() {
      element.dispatchEvent(new Event("ended"));
    },
  };
}

export function installRafMock() {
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
      for (const callback of pending) callback(timestamp);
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

export function mockElementRect(
  element: HTMLElement,
  width: number,
  height: number,
  left = 0,
  top = 0,
) {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(left, top, width, height),
  });
}

export async function dispatchPointerEvent(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY = 20,
  pointerId = 1,
) {
  await act(async () => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        button: 0,
        clientX,
        clientY,
        pointerId,
      }),
    );
  });
}

export async function openVideoWorkbench(
  initialTool: VideoEditorTool,
  options: {
    durationMs?: number;
    videoDurationMs?: number;
    width?: number;
    height?: number;
    sourceAssetID?: string;
    withQueryClient?: boolean;
    overrides?: Partial<ComponentProps<typeof VideoEditorModal>>;
  } = {},
) {
  const onClose = mock(() => {});
  const onSubmit = mock(async (_submission: DerivedMediaSubmission) => {});
  const modal = (
    <VideoEditorModal
      open
      projectID="proj-1"
      sourceNodeID="vid-1"
      sourceAssetID={options.sourceAssetID ?? "asset-1"}
      media={makeMediaPreview({
        name: "镜头一.mp4",
        media_url: "/media/shot.mp4",
        mime_type: "video/mp4",
        width: options.width ?? 1280,
        height: options.height ?? 720,
        duration_ms: options.durationMs ?? 10_000,
        video_duration_ms: options.videoDurationMs,
      })}
      initialTool={initialTool}
      onClose={onClose}
      onSubmit={onSubmit}
      {...options.overrides}
    />
  );
  const client = options.withQueryClient ? makeWorkbenchQueryClient() : undefined;
  const view = await render(
    client ? <QueryClientProvider client={client}>{modal}</QueryClientProvider> : modal,
  );
  await flushMicrotasks(client ? 3 : 2);
  return { view, client, onClose, onSubmit };
}
