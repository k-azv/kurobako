export interface PlaybackArbitrator {
  startPlayback(id: string): void;
  reportPlayback(id: string): void;
  finishPlayback(id: string): void;
}

export type PlaybackMode =
  | { readonly kind: "standalone" }
  | {
      readonly kind: "coordinated";
      readonly id: string;
      readonly arbitrator: PlaybackArbitrator;
    };

export interface MediaElementLike {
  readonly paused: boolean;
  currentTime: number;
  readonly duration: number;
  readonly error: unknown;
  play(): Promise<void>;
  pause(): void;
}

export interface MediaPlaybackSnapshot {
  readonly paused: boolean;
  readonly position: number;
  readonly duration: number;
  readonly error: string;
}

export interface MediaPlaybackErrorFormatters {
  readonly formatPlaybackError: (error: unknown, fallback: string) => string;
  readonly formatElementError: (error: unknown, fallback: string) => string;
  readonly isAbortError: (error: unknown) => boolean;
}

export interface MediaPlaybackEvent {
  readonly currentTarget: MediaElementLike;
}

export interface MediaPlaybackHandlers {
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onEnded: () => void;
  readonly onError: (event: MediaPlaybackEvent) => void;
  readonly onTimeUpdate: (event: MediaPlaybackEvent) => void;
  readonly onLoadedMetadata: (event: MediaPlaybackEvent) => void;
  readonly onEmptied: () => void;
}

export interface MediaPlaybackController {
  readonly snapshot: MediaPlaybackSnapshot;
  readonly handlers: MediaPlaybackHandlers;
  subscribe(listener: () => void): () => void;
  reset(durationSeconds: number): void;
  toggle(): void;
  seek(value: number): void;
  setError(message: string): void;
}

export interface MediaPlaybackControllerOptions {
  readonly getElement: () => MediaElementLike | null;
  readonly mode: PlaybackMode;
  readonly initialDurationSeconds: number;
  readonly failureMessage: string;
  readonly getFailureMessage?: () => string;
  readonly formatters: MediaPlaybackErrorFormatters;
}

interface SnapshotPatch {
  readonly paused?: boolean;
  readonly position?: number;
  readonly duration?: number;
  readonly error?: string;
}

interface PlaybackSnapshotStore {
  getSnapshot(): MediaPlaybackSnapshot;
  subscribe(listener: () => void): () => void;
  update(patch: SnapshotPatch): void;
}

type SnapshotUpdater = (patch: SnapshotPatch) => void;

function createPlaybackSnapshotStore(initialDurationSeconds: number): PlaybackSnapshotStore {
  let snapshot: MediaPlaybackSnapshot = {
    paused: true,
    position: 0,
    duration: initialDurationSeconds,
    error: "",
  };
  const listeners = new Set<() => void>();

  const update = (patch: SnapshotPatch): void => {
    const paused = patch.paused ?? snapshot.paused;
    const position = patch.position ?? snapshot.position;
    const duration = patch.duration ?? snapshot.duration;
    const error = patch.error ?? snapshot.error;
    if (
      paused === snapshot.paused &&
      position === snapshot.position &&
      duration === snapshot.duration &&
      error === snapshot.error
    ) {
      return;
    }
    snapshot = { paused, position, duration, error };
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update,
  };
}

function finishCoordinatedPlayback(mode: PlaybackMode): void {
  if (mode.kind === "coordinated") {
    mode.arbitrator.finishPlayback(mode.id);
  }
}

function failureMessage(options: MediaPlaybackControllerOptions): string {
  return options.getFailureMessage?.() ?? options.failureMessage;
}

function createMediaPlaybackHandlers(
  options: MediaPlaybackControllerOptions,
  updateSnapshot: SnapshotUpdater,
): MediaPlaybackHandlers {
  return {
    onPlay: () => {
      updateSnapshot({ paused: false, error: "" });
      if (options.mode.kind === "coordinated") {
        options.mode.arbitrator.reportPlayback(options.mode.id);
      }
    },
    onPause: () => {
      updateSnapshot({ paused: true });
      finishCoordinatedPlayback(options.mode);
    },
    onEnded: () => {
      updateSnapshot({ paused: true });
      finishCoordinatedPlayback(options.mode);
    },
    onError: (event) => {
      updateSnapshot({
        paused: true,
        error: options.formatters.formatElementError(
          event.currentTarget.error,
          failureMessage(options),
        ),
      });
      finishCoordinatedPlayback(options.mode);
    },
    onTimeUpdate: (event) => {
      updateSnapshot({ position: event.currentTarget.currentTime });
    },
    onLoadedMetadata: (event) => {
      const next = event.currentTarget.duration;
      if (Number.isFinite(next) && next > 0) {
        updateSnapshot({ duration: next, error: "" });
        return;
      }
      updateSnapshot({ error: "" });
    },
    onEmptied: () => {
      updateSnapshot({ position: 0, paused: true });
      finishCoordinatedPlayback(options.mode);
    },
  };
}

export function createMediaPlaybackController(
  options: MediaPlaybackControllerOptions,
): MediaPlaybackController {
  const snapshotStore = createPlaybackSnapshotStore(options.initialDurationSeconds);
  const updateSnapshot = snapshotStore.update;

  const reset = (durationSeconds: number): void => {
    options.getElement()?.pause();
    updateSnapshot({
      paused: true,
      position: 0,
      duration: durationSeconds,
      error: "",
    });
    finishCoordinatedPlayback(options.mode);
  };

  const toggle = (): void => {
    const element = options.getElement();
    if (!element) return;
    if (!element.paused) {
      element.pause();
      finishCoordinatedPlayback(options.mode);
      return;
    }
    if (options.mode.kind === "coordinated") {
      options.mode.arbitrator.startPlayback(options.mode.id);
    }
    void element.play().then(
      () => {
        updateSnapshot({ error: "" });
      },
      (cause: unknown) => {
        if (options.mode.kind === "coordinated") {
          options.mode.arbitrator.finishPlayback(options.mode.id);
          if (options.formatters.isAbortError(cause)) {
            updateSnapshot({ paused: element.paused });
            return;
          }
        }
        updateSnapshot({
          paused: true,
          error: options.formatters.formatPlaybackError(cause, failureMessage(options)),
        });
      },
    );
  };

  const seek = (value: number): void => {
    const element = options.getElement();
    if (element) element.currentTime = value;
    updateSnapshot({ position: value });
  };

  const setError = (message: string): void => {
    updateSnapshot({ error: message });
  };

  const handlers = createMediaPlaybackHandlers(options, updateSnapshot);

  return {
    get snapshot() {
      return snapshotStore.getSnapshot();
    },
    handlers,
    subscribe: snapshotStore.subscribe,
    reset,
    toggle,
    seek,
    setError,
  };
}
