import { describe, expect, test } from "bun:test";
import {
  createMediaPlaybackController,
  type MediaElementLike,
  type MediaPlaybackErrorFormatters,
  type MediaPlaybackHandlers,
  type PlaybackArbitrator,
  type PlaybackMode,
} from "@/features/media/mediaPlayback";

class FakeMediaElement implements MediaElementLike {
  paused = true;
  currentTime = 0;
  duration = 60;
  error: unknown = null;
  playCalls = 0;
  pauseCalls = 0;
  playResult: () => Promise<void> = () => Promise.resolve();

  play(): Promise<void> {
    this.playCalls += 1;
    return this.playResult();
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

const formatters: MediaPlaybackErrorFormatters = {
  formatPlaybackError: (error, fallback) => `${fallback}:${errorMessage(error)}`,
  formatElementError: (error, fallback) => `${fallback}:${errorMessage(error)}`,
  isAbortError: (error) => error instanceof Error && error.name === "AbortError",
};

function abortError(): Error {
  const error = new Error("request aborted");
  error.name = "AbortError";
  return error;
}

function createArbitrator(events: string[]): PlaybackArbitrator {
  return {
    startPlayback(id) {
      events.push(`start:${id}`);
    },
    reportPlayback(id) {
      events.push(`report:${id}`);
    },
    finishPlayback(id) {
      events.push(`finish:${id}`);
    },
  };
}

function coordinatedMode(events: string[], id = "node-a"): PlaybackMode {
  return { kind: "coordinated", id, arbitrator: createArbitrator(events) };
}

function createController({
  element = new FakeMediaElement(),
  mode = { kind: "standalone" } as PlaybackMode,
  initialDurationSeconds = 30,
}: {
  element?: FakeMediaElement | null;
  mode?: PlaybackMode;
  initialDurationSeconds?: number;
} = {}) {
  return createMediaPlaybackController({
    getElement: () => element,
    mode,
    initialDurationSeconds,
    failureMessage: "播放失败",
    formatters,
  });
}

async function settlePromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function eventFor(element: FakeMediaElement) {
  return { currentTarget: element };
}

describe("media playback snapshots and controls", () => {
  test("keeps the snapshot reference stable and notifies only on field changes", () => {
    const controller = createController();
    const initial = controller.snapshot;
    const notifications: number[] = [];
    controller.subscribe(() => {
      notifications.push(controller.snapshot.position);
    });

    controller.setError("");
    controller.seek(0);
    expect(controller.snapshot).toBe(initial);
    expect(notifications).toEqual([]);

    controller.setError("播放失败");
    controller.setError("播放失败");
    expect(controller.snapshot).not.toBe(initial);
    expect(notifications).toEqual([0]);
  });

  test("handles a missing media element safely", () => {
    const controller = createController({ element: null });

    expect(() => controller.toggle()).not.toThrow();
    controller.seek(12);
    expect(controller.snapshot.position).toBe(12);
    controller.reset(45);
    expect(controller.snapshot).toEqual({
      paused: true,
      position: 0,
      duration: 45,
      error: "",
    });
  });

  test("reads the latest failure message without recreating the controller", () => {
    const element = new FakeMediaElement();
    let latestMessage = "首次失败";
    element.error = { code: 3, message: "decode" };
    const controller = createMediaPlaybackController({
      getElement: () => element,
      mode: { kind: "standalone" },
      initialDurationSeconds: 30,
      failureMessage: "初始失败",
      getFailureMessage: () => latestMessage,
      formatters,
    });

    controller.handlers.onError(eventFor(element));
    expect(controller.snapshot.error).toBe("首次失败:decode");

    latestMessage = "后续失败";
    controller.handlers.onError(eventFor(element));
    expect(controller.snapshot.error).toBe("后续失败:decode");
  });

  test("plays, clears errors, pauses, seeks, and resets", async () => {
    const element = new FakeMediaElement();
    const controller = createController({ element });
    controller.setError("旧错误");
    element.playResult = () => {
      element.paused = false;
      return Promise.resolve();
    };

    controller.toggle();
    await settlePromises();
    expect(element.playCalls).toBe(1);
    expect(controller.snapshot.error).toBe("");

    controller.handlers.onPlay();
    expect(controller.snapshot.paused).toBe(false);

    controller.toggle();
    expect(element.pauseCalls).toBe(1);
    controller.handlers.onPause();
    expect(controller.snapshot.paused).toBe(true);

    controller.seek(18.5);
    expect(element.currentTime).toBe(18.5);
    expect(controller.snapshot.position).toBe(18.5);

    element.paused = false;
    controller.setError("失败");
    controller.reset(90);
    expect(element.pauseCalls).toBe(2);
    expect(controller.snapshot).toEqual({
      paused: true,
      position: 0,
      duration: 90,
      error: "",
    });
  });
});

describe("media playback coordinated mode", () => {
  test("starts before play and reports or finishes on the matching lifecycle events", async () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    const mode = coordinatedMode(events);
    const controller = createController({ element, mode });
    element.playResult = () => {
      events.push("play");
      element.paused = false;
      return Promise.resolve();
    };

    controller.toggle();
    expect(events).toEqual(["start:node-a", "play"]);
    await settlePromises();
    expect(controller.snapshot.error).toBe("");

    controller.handlers.onPlay();
    controller.handlers.onPause();
    controller.handlers.onPlay();
    controller.handlers.onEnded();
    expect(events).toEqual([
      "start:node-a",
      "play",
      "report:node-a",
      "finish:node-a",
      "report:node-a",
      "finish:node-a",
    ]);
  });

  test("finishes coordinated playback when toggling a playing element off", () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    element.paused = false;
    const controller = createController({
      element,
      mode: coordinatedMode(events),
    });

    controller.toggle();
    expect(element.pauseCalls).toBe(1);
    expect(events).toEqual(["finish:node-a"]);
  });

  test("finishes on reset and emptied", () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    const controller = createController({
      element,
      mode: coordinatedMode(events),
    });

    controller.reset(42);
    controller.handlers.onEmptied();
    expect(events).toEqual(["finish:node-a", "finish:node-a"]);
    expect(element.pauseCalls).toBe(1);
  });

  test("silences AbortError after releasing the request and reads the captured element", async () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    element.playResult = () => {
      element.paused = false;
      return Promise.reject(abortError());
    };
    const controller = createController({
      element,
      mode: coordinatedMode(events),
    });

    controller.toggle();
    expect(events).toEqual(["start:node-a"]);
    element.paused = true;
    await settlePromises();

    expect(events).toEqual(["start:node-a", "finish:node-a"]);
    expect(controller.snapshot.paused).toBe(true);
    expect(controller.snapshot.error).toBe("");
  });

  test("reports ordinary coordinated play rejections", async () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    element.playResult = () => Promise.reject(new Error("denied"));
    const controller = createController({
      element,
      mode: coordinatedMode(events),
    });

    controller.toggle();
    await settlePromises();

    expect(events).toEqual(["start:node-a", "finish:node-a"]);
    expect(controller.snapshot.paused).toBe(true);
    expect(controller.snapshot.error).toBe("播放失败:denied");
  });
});

describe("media playback standalone mode", () => {
  test("does not coordinate and preserves AbortError in the error state", async () => {
    const element = new FakeMediaElement();
    element.playResult = () => Promise.reject(abortError());
    const controller = createController({ element });

    controller.toggle();
    await settlePromises();

    expect(controller.snapshot.paused).toBe(true);
    expect(controller.snapshot.error).toBe("播放失败:request aborted");
  });
});

describe("media playback event handlers", () => {
  test("maps play, pause, ended, error, and time updates into the snapshot", () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    const mode = coordinatedMode(events);
    const controller = createController({ element, mode });
    const handlers: MediaPlaybackHandlers = controller.handlers;
    controller.setError("旧错误");

    handlers.onPlay();
    expect(controller.snapshot).toEqual({
      paused: false,
      position: 0,
      duration: 30,
      error: "",
    });

    element.currentTime = 7.25;
    handlers.onTimeUpdate(eventFor(element));
    expect(controller.snapshot.position).toBe(7.25);

    element.error = { code: 3, message: "decode" };
    handlers.onError(eventFor(element));
    expect(controller.snapshot.paused).toBe(true);
    expect(controller.snapshot.error).toBe("播放失败:decode");

    handlers.onEnded();
    expect(events).toEqual(["report:node-a", "finish:node-a", "finish:node-a"]);
  });

  test("clears metadata errors and only accepts finite positive durations", () => {
    const element = new FakeMediaElement();
    const controller = createController({ element, initialDurationSeconds: 30 });

    controller.setError("旧错误");
    element.duration = Number.POSITIVE_INFINITY;
    controller.handlers.onLoadedMetadata(eventFor(element));
    expect(controller.snapshot.duration).toBe(30);
    expect(controller.snapshot.error).toBe("");

    controller.setError("再次失败");
    element.duration = 0;
    controller.handlers.onLoadedMetadata(eventFor(element));
    expect(controller.snapshot.duration).toBe(30);
    expect(controller.snapshot.error).toBe("");

    controller.setError("再次失败");
    element.duration = 12.5;
    controller.handlers.onLoadedMetadata(eventFor(element));
    expect(controller.snapshot.duration).toBe(12.5);
    expect(controller.snapshot.error).toBe("");
  });

  test("resets position and completion state on emptied", () => {
    const events: string[] = [];
    const element = new FakeMediaElement();
    const controller = createController({
      element,
      mode: coordinatedMode(events),
    });
    controller.handlers.onPlay();
    controller.seek(19);

    controller.handlers.onEmptied();
    expect(controller.snapshot.position).toBe(0);
    expect(controller.snapshot.paused).toBe(true);
    expect(events).toEqual(["report:node-a", "finish:node-a"]);
  });
});
