import { expect, test } from "bun:test";
import type { MediaPreview } from "@/mygo";
import {
  projectCanvasNodes,
  sameCanvasNodeProjections,
} from "@/features/canvas/canvasNodeProjection";

function mediaPreview(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: "http://127.0.0.1:41000/media/scene.png",
    size_bytes: 2048,
    width: 640,
    height: 360,
    has_metadata: false,
  };
}

test("projects the live canvas into identity data keyed by node ID", () => {
  const media = mediaPreview("雨夜街道.png");
  const projection = projectCanvasNodes([
    { id: "node-scene", type: "image", data: { name: "雨夜街道", media } },
    { id: "node-empty", type: "video", data: { name: "镜头 03" } },
  ]);

  expect(projection.size).toBe(2);
  expect(projection.get("node-scene")).toEqual({
    name: "雨夜街道",
    kind: "image",
    media,
  });
  expect(projection.get("node-empty")).toEqual({
    name: "镜头 03",
    kind: "video",
    media: null,
  });
});

test("keeps the previous projection while only canvas geometry changes", () => {
  const previous = projectCanvasNodes([
    { id: "node-scene", type: "image", data: { name: "雨夜街道", media: mediaPreview("场景.png") } },
  ]);
  const afterDrag = projectCanvasNodes([
    { id: "node-scene", type: "image", data: { name: "雨夜街道", media: mediaPreview("场景.png") } },
  ]);
  const renamed = projectCanvasNodes([
    { id: "node-scene", type: "image", data: { name: "站台远景", media: mediaPreview("场景.png") } },
  ]);

  expect(sameCanvasNodeProjections(previous, afterDrag)).toBe(true);
  expect(sameCanvasNodeProjections(previous, renamed)).toBe(false);
});
