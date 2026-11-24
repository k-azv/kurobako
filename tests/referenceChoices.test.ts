import { describe, expect, test } from "bun:test";
import { canvasNodeReferenceChoices } from "../src/components/canvas/referenceChoices";
import type { CanvasNode, MediaPreview } from "../src/mygo";

function canvasNode(
  type: string,
  currentAssetID: string,
  media?: MediaPreview,
): CanvasNode {
  return {
    node: {
      type,
      current_asset_id: currentAssetID,
      media,
    } as CanvasNode["node"],
    x: 0,
    y: 0,
    width: 224,
    height: 126,
    z_index: 0,
  };
}

function preview(name: string): MediaPreview {
  return {
    duration_ms: 0,
    fps: 0,
    name,
    mime_type: "image/png",
    media_url: `/assets/${name}`,
    size_bytes: 1,
    width: 1,
    height: 1,
    has_metadata: false,
  };
}

describe("canvasNodeReferenceChoices", () => {
  const filteringCases: {
    name: string;
    nodes: CanvasNode[];
    expected: string[];
  }[] = [
    {
      name: "keeps non-text nodes with a current asset",
      nodes: [
        canvasNode("image", "image-1", preview("首图")),
        canvasNode("video", "video-1", preview("片段")),
        canvasNode("audio", "audio-1"),
      ],
      expected: ["image-1", "video-1", "audio-1"],
    },
    {
      name: "filters text nodes even when they carry a current asset",
      nodes: [
        canvasNode("text", "text-1", preview("剧本")),
        canvasNode("image", "image-1"),
      ],
      expected: ["image-1"],
    },
    {
      name: "filters nodes without a current asset",
      nodes: [
        canvasNode("image", ""),
        canvasNode("video", "", preview("未生成")),
      ],
      expected: [],
    },
    {
      name: "preserves canvas node order independently of asset identity",
      nodes: [
        canvasNode("video", "video-1"),
        canvasNode("image", "image-1"),
        canvasNode("audio", "audio-1"),
      ],
      expected: ["video-1", "image-1", "audio-1"],
    },
    {
      name: "keeps one entry per canvas node that shares an asset",
      nodes: [
        canvasNode("image", "shared", preview("共享")),
        canvasNode("image", "shared", preview("共享")),
        canvasNode("video", "shared", preview("共享")),
      ],
      expected: ["shared", "shared", "shared"],
    },
  ];

  for (const testCase of filteringCases) {
    test(testCase.name, () => {
      expect(
        canvasNodeReferenceChoices(testCase.nodes).map((choice) => choice.id),
      ).toEqual(testCase.expected);
    });
  }

  test("maps node media into the display choice and falls back to an empty name", () => {
    const media = preview("画布封面");
    const choices = canvasNodeReferenceChoices([
      canvasNode("image", "image-1", media),
      canvasNode("video", "video-1"),
    ]);

    expect(choices).toEqual([
      { id: "image-1", kind: "image", name: "画布封面", media },
      { id: "video-1", kind: "video", name: "", media: undefined },
    ]);
  });
});
