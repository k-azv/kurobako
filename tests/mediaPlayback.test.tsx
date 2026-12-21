import { describe, expect, test } from "bun:test";
import { MediaScrubber } from "@/components/shared/MediaScrubber";
import { formatByteSize, formatDuration } from "@/lib/formatters";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  droppedMediaFromDataTransfer,
  fileNameFromPath,
  hasDraggedFiles,
  mediaElementErrorMessage,
  mediaKindFromPath,
  mediaPlaybackErrorMessage,
  parseFileUriList,
} from "@/lib/mediaAssets";
import {
  createMediaPlaybackController,
  type MediaElementLike,
  type MediaPlaybackErrorFormatters,
  type PlaybackMode,
} from "@/lib/mediaPlayback";
import { dispatchPointer, flushMicrotasks, render } from "./helpers/dom";

const dt = (init: { types?: string[]; files?: File[]; uriList?: string }) =>
  ({
    types: init.types ?? [],
    files: init.files ?? [],
    items: [],
    getData: (fmt: string) => (fmt === "text/uri-list" ? (init.uriList ?? "") : ""),
  }) as unknown as DataTransfer;

class FakeMedia implements MediaElementLike {
  paused = true;
  currentTime = 0;
  duration = 60;
  error: unknown = null;
  playCalls = 0;
  pauseCalls = 0;
  playResult: () => Promise<void> = () => Promise.resolve();
  play() {
    return ((this.playCalls += 1), this.playResult());
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

const mediaErr = { code: 3, message: "decode" };
const formatters: MediaPlaybackErrorFormatters = {
  formatPlaybackError: (err, fb) => `${fb}:${err instanceof Error ? err.message : String(err)}`,
  formatElementError: (err, fb) => `${fb}:${(err as { message?: string })?.message ?? String(err)}`,
  isAbortError: (err) => err instanceof Error && err.name === "AbortError",
};
const abortErr = () => Object.assign(new Error("request aborted"), { name: "AbortError" });
const coordinated = (events: string[], id = "node-a"): PlaybackMode => ({
  kind: "coordinated",
  id,
  arbitrator: {
    startPlayback: (target) => events.push(`start:${target}`),
    reportPlayback: (target) => events.push(`report:${target}`),
    finishPlayback: (target) => events.push(`finish:${target}`),
  },
});
const ctrl = (
  el: FakeMedia | null = new FakeMedia(),
  mode: PlaybackMode = { kind: "standalone" },
  getFailureMessage?: () => string,
) =>
  createMediaPlaybackController({
    getElement: () => el,
    mode,
    initialDurationSeconds: 30,
    failureMessage: "播放失败",
    getFailureMessage,
    formatters,
  });

describe("mediaAssets and MediaScrubber", () => {
  test("maps path extensions, recognizes dragged files, parses URI lists, and resolves dropped media", () => {
    const extMap: Array<[string | undefined, string[]]> = [
      ["image", ["avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"]],
      ["video", ["mkv", "mov", "mp4", "webm"]],
      ["audio", ["flac", "m4a", "mp3", "ogg", "opus", "wav"]],
      [undefined, ["txt"]],
    ];
    for (const [expected, exts] of extMap)
      for (const ext of exts)
        expect(mediaKindFromPath(`/tmp/file.${ext.toUpperCase()}`)).toBe(expected);

    expect(hasDraggedFiles(null)).toBe(false);
    for (const type of ["Files", "text/uri-list", "application/x-moz-file"])
      expect(hasDraggedFiles(dt({ types: [type] }))).toBe(true);
    expect(hasDraggedFiles(dt({ types: ["text/plain"] }))).toBe(false);

    const raw =
      "# exported\r\n\r\nfile:///tmp/%E4%B8%AD%E6%96%87%20frame%2B1%25%23.png\r\nfile://localhost/tmp/local%20take.flac\r\nhttps://example.com/remote.png\r\nfile://fileserver/share/remote.png\r\nfile:///tmp/100%.png\r\nfile:///tmp/notes.txt";
    expect(parseFileUriList(raw)).toEqual([
      "/tmp/中文 frame+1%#.png",
      "/tmp/local take.flac",
      "/tmp/100%.png",
      "/tmp/notes.txt",
    ]);

    const drop = (uriList: string, files: File[] = [], types = ["text/uri-list"]) =>
      droppedMediaFromDataTransfer(dt({ types, files, uriList }));
    const dropPath = drop(
      "file:///tmp/notes.txt\nfile:///tmp/%E5%8F%82%E8%80%83%20+%25.png\nfile:///tmp/other.mp4",
    );
    expect(dropPath).toEqual({
      kind: "path",
      path: "/tmp/参考 +%.png",
      mediaKind: "image",
      name: "参考 +%.png",
    });
    expect(fileNameFromPath("/tmp/archive\\frame.jpg")).toBe("frame.jpg");

    const file = new File([new Uint8Array([1, 2, 3])], "drop.webp", { type: "image/webp" });
    expect(drop("file:///tmp/ignored.png", [file], ["Files", "text/uri-list"])).toEqual({
      kind: "file",
      file,
      name: "drop.webp",
    });
    expect(drop("file:///tmp/notes.txt\nhttps://example.com/a.png")).toBeUndefined();
  });

  test("scrubber ignores non-primary pointer presses and seeks on primary press", async () => {
    const seeks: number[] = [];
    const view = await render(
      <MediaScrubber value={20} max={100} label="进度" onSeek={(val) => seeks.push(val)} />,
    );
    const control = view.container.querySelector<HTMLElement>(".media-scrubber-control")!;
    control.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
    const pointer = (type: string, button: number, buttons: number, pointerId: number) =>
      dispatchPointer(control, type, { button, buttons, clientX: 75, pointerId });

    await pointer("pointerdown", 2, 2, 9);
    await pointer("pointerup", 2, 0, 9);
    expect(seeks).toEqual([]);
    await pointer("pointerdown", 0, 1, 10);
    expect(seeks).toEqual([75]);
  });

  test("localizes media error suffixes and delegates byte and duration formatting", () => {
    try {
      setLocaleForTest("en");
      expect(mediaElementErrorMessage({ code: 2 } as MediaError, "Video failed")).toBe(
        "Video failed: Media network error",
      );
      expect(mediaPlaybackErrorMessage(new DOMException("x", "NotAllowedError"), "Audio")).toBe(
        "Audio: Playback permission denied",
      );
      expect(formatByteSize(1024 * 1.5)).toBe("1.5 KB");
      expect(formatDuration(65000)).toBe("1:05");

      setLocaleForTest("zh-Hans");
      expect(mediaElementErrorMessage({ code: 2 } as MediaError, "Video failed")).toBe(
        "Video failed：媒体网络加载失败",
      );
      expect(mediaPlaybackErrorMessage(new DOMException("x", "AbortError"), "Audio")).toBe(
        "Audio：媒体加载已中止",
      );
      expect(formatByteSize(1024 * 1.5)).toBe("1.5 KB");
      expect(formatDuration(65000)).toBe("1:05");
    } finally {
      resetLocaleForTest();
    }
  });
});

describe("mediaPlayback snapshots, controls, and events", () => {
  test("keeps snapshot stable, handles missing element, and reads latest failure message", () => {
    const stable = ctrl();
    const initial = stable.snapshot;
    const changes: number[] = [];
    stable.subscribe(() => changes.push(stable.snapshot.position));
    stable.setError("");
    stable.seek(0);
    expect(stable.snapshot).toBe(initial);
    expect(changes).toEqual([]);
    stable.setError("播放失败");
    stable.setError("播放失败");
    expect(stable.snapshot).not.toBe(initial);
    expect(changes).toEqual([0]);

    const missing = ctrl(null);
    expect(() => missing.toggle()).not.toThrow();
    missing.seek(12);
    expect(missing.snapshot.position).toBe(12);
    missing.reset(45);
    expect(missing.snapshot).toEqual({ paused: true, position: 0, duration: 45, error: "" });

    const el = new FakeMedia();
    let msg = "首次失败";
    el.error = mediaErr;
    const dyn = ctrl(el, { kind: "standalone" }, () => msg);
    dyn.handlers.onError({ currentTarget: el });
    expect(dyn.snapshot.error).toBe("首次失败:decode");
    msg = "后续失败";
    dyn.handlers.onError({ currentTarget: el });
    expect(dyn.snapshot.error).toBe("后续失败:decode");
  });

  test("plays, clears errors, pauses, seeks, resets, and validates metadata/events", async () => {
    const events: string[] = [];
    const el = new FakeMedia();
    const co = ctrl(el, coordinated(events));
    co.setError("旧错误");
    el.playResult = () => (events.push("play"), (el.paused = false), Promise.resolve());

    co.toggle();
    expect(events).toEqual(["start:node-a", "play"]);
    await flushMicrotasks();
    expect(el.playCalls).toBe(1);
    expect(co.snapshot.error).toBe("");

    co.handlers.onPlay();
    expect(co.snapshot.paused).toBe(false);
    el.currentTime = 7.25;
    co.handlers.onTimeUpdate({ currentTarget: el });
    expect(co.snapshot.position).toBe(7.25);

    co.toggle();
    expect(el.pauseCalls).toBe(1);
    co.handlers.onPause();
    expect(co.snapshot.paused).toBe(true);

    co.seek(18.5);
    expect(el.currentTime).toBe(18.5);
    el.error = mediaErr;
    co.handlers.onError({ currentTarget: el });
    expect(co.snapshot).toMatchObject({ paused: true, error: "播放失败:decode" });
    co.handlers.onEnded();
    const fin = "finish:node-a";
    expect(events).toEqual(["start:node-a", "play", "report:node-a", fin, fin, fin, fin]);

    el.paused = false;
    co.reset(42);
    co.handlers.onEmptied();
    expect(el.pauseCalls).toBe(2);
    expect(co.snapshot).toEqual({ paused: true, position: 0, duration: 42, error: "" });
    expect(events.slice(-2)).toEqual([fin, fin]);

    for (const [dur, expected] of [
      [Number.POSITIVE_INFINITY, 42],
      [0, 42],
      [12.5, 12.5],
    ] as const) {
      co.setError("失败");
      el.duration = dur;
      co.handlers.onLoadedMetadata({ currentTarget: el });
      expect(co.snapshot).toMatchObject({ duration: expected, error: "" });
    }
  });

  test("handles coordinated and standalone play rejections", async () => {
    const cases: Array<[boolean, Error, boolean, string, string[]]> = [
      [true, abortErr(), true, "", ["start:node-a", "finish:node-a"]],
      [true, new Error("denied"), false, "播放失败:denied", ["start:node-a", "finish:node-a"]],
      [false, abortErr(), false, "播放失败:request aborted", []],
    ];
    for (const [coord, err, release, error, expectedEvents] of cases) {
      const recorded: string[] = [];
      const el = new FakeMedia();
      el.playResult = () => (release ? (el.paused = false) : undefined, Promise.reject(err));
      const co = ctrl(el, coord ? coordinated(recorded) : { kind: "standalone" });
      co.toggle();
      if (release) el.paused = true;
      await flushMicrotasks();
      expect(co.snapshot).toMatchObject({ paused: true, error });
      expect(recorded).toEqual(expectedEvents);
    }
  });
});
