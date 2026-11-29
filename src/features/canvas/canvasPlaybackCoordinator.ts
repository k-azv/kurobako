import type { PlaybackArbitrator } from "@/features/media/mediaPlayback";

export interface CanvasPlaybackArbitrator extends PlaybackArbitrator {
  getPlayingID(): string | null;
  subscribe(listener: () => void): () => void;
}

export class CanvasPlaybackCoordinator implements PlaybackArbitrator, CanvasPlaybackArbitrator {
  private requestedID: string | null = null;
  private playingID: string | null = null;
  private readonly listeners = new Set<() => void>();

  // requestedID changes synchronously with the latest start; playingID tracks
  // the element that owns playback. A late play event from a superseded element
  // must not reclaim ownership.
  readonly startPlayback = (id: string): void => {
    this.requestedID = id;
    this.publishPlayingID(id);
  };

  readonly reportPlayback = (id: string): void => {
    // <video>/<audio> play events are delivered asynchronously. If another
    // element started in the meantime, this report is stale.
    if (this.requestedID !== id) return;
    this.publishPlayingID(id);
  };

  readonly finishPlayback = (id: string): void => {
    if (this.requestedID === id) this.requestedID = null;
    if (this.playingID === id) this.publishPlayingID(null);
  };

  readonly getPlayingID = (): string | null => this.playingID;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publishPlayingID(id: string | null): void {
    if (this.playingID === id) return;
    this.playingID = id;
    for (const listener of this.listeners) listener();
  }
}
