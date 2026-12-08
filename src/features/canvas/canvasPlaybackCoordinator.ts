import type { PlaybackArbitrator } from "@/features/media/mediaPlayback";

export interface CanvasPlaybackArbitrator extends PlaybackArbitrator {
  getPlayingID(): string | null;
  subscribe(listener: () => void): () => void;
}

export class CanvasPlaybackCoordinator implements PlaybackArbitrator, CanvasPlaybackArbitrator {
  private requestedID: string | null = null;
  private playingID: string | null = null;
  private readonly listeners = new Set<() => void>();

  readonly startPlayback = (id: string): void => {
    this.requestedID = id;
    this.publishPlayingID(id);
  };

  readonly reportPlayback = (id: string): void => {
    // <video>/<audio> 的 play 事件异步投递，拒绝已被新播放取代的旧元素回执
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
