import { describe, expect, test } from "bun:test";
import { CanvasPlaybackCoordinator } from "@/features/canvas/canvasPlaybackCoordinator";

describe("CanvasPlaybackCoordinator", () => {
  test("publishes a synchronous request and notifies only when the playing ID changes", () => {
    const coordinator = new CanvasPlaybackCoordinator();
    const published: Array<string | null> = [];
    const unsubscribe = coordinator.subscribe(() => {
      published.push(coordinator.getPlayingID());
    });

    coordinator.startPlayback("node-a");
    expect(coordinator.getPlayingID()).toBe("node-a");

    coordinator.reportPlayback("node-a");
    coordinator.startPlayback("node-a");
    coordinator.finishPlayback("node-b");
    expect(published).toEqual(["node-a"]);

    coordinator.finishPlayback("node-a");
    expect(coordinator.getPlayingID()).toBeNull();
    expect(published).toEqual(["node-a", null]);

    coordinator.finishPlayback("node-a");
    unsubscribe();
    coordinator.startPlayback("node-b");
    expect(published).toEqual(["node-a", null]);
  });

  test("ignores delayed reports after another ID takes ownership or the request finishes", () => {
    const coordinator = new CanvasPlaybackCoordinator();
    coordinator.startPlayback("node-a");
    coordinator.startPlayback("node-b");

    coordinator.reportPlayback("node-a");
    expect(coordinator.getPlayingID()).toBe("node-b");

    coordinator.finishPlayback("node-a");
    expect(coordinator.getPlayingID()).toBe("node-b");

    coordinator.finishPlayback("node-b");
    coordinator.reportPlayback("node-b");
    expect(coordinator.getPlayingID()).toBeNull();
  });

  test("releases only the matching request and playing IDs", () => {
    const coordinator = new CanvasPlaybackCoordinator();
    const notifications: Array<string | null> = [];
    coordinator.subscribe(() => {
      notifications.push(coordinator.getPlayingID());
    });

    coordinator.startPlayback("node-a");
    coordinator.finishPlayback("node-a");
    coordinator.reportPlayback("node-a");

    expect(coordinator.getPlayingID()).toBeNull();
    expect(notifications).toEqual(["node-a", null]);
  });

  test("keeps independent canvas coordinators isolated", () => {
    const first = new CanvasPlaybackCoordinator();
    const second = new CanvasPlaybackCoordinator();

    first.startPlayback("node-a");
    second.startPlayback("node-b");
    first.finishPlayback("node-a");

    expect(first.getPlayingID()).toBeNull();
    expect(second.getPlayingID()).toBe("node-b");
  });

  test("exposes stable command and subscription references", () => {
    const coordinator = new CanvasPlaybackCoordinator();

    expect(coordinator.startPlayback).toBe(coordinator.startPlayback);
    expect(coordinator.reportPlayback).toBe(coordinator.reportPlayback);
    expect(coordinator.finishPlayback).toBe(coordinator.finishPlayback);
    expect(coordinator.getPlayingID).toBe(coordinator.getPlayingID);
    expect(coordinator.subscribe).toBe(coordinator.subscribe);
  });

  test("arbitrates audio version tracks against their owning node in both directions", () => {
    const coordinator = new CanvasPlaybackCoordinator();
    const nodeID = "node-audio";
    const versionID = `${nodeID}:version:v1`;

    coordinator.startPlayback(nodeID);
    coordinator.startPlayback(versionID);
    expect(coordinator.getPlayingID()).toBe(versionID);

    coordinator.finishPlayback(versionID);
    expect(coordinator.getPlayingID()).toBeNull();

    coordinator.startPlayback(nodeID);
    coordinator.finishPlayback(versionID);
    expect(coordinator.getPlayingID()).toBe(nodeID);

    coordinator.startPlayback(versionID);
    coordinator.finishPlayback(nodeID);
    expect(coordinator.getPlayingID()).toBe(versionID);
  });
});
