import { describe, expect, test } from "bun:test";
import {
  canvasNodeReferenceChoices,
  filterReferenceChoices,
  type ReferenceAssetChoice,
} from "@/features/configuration/referenceChoices";
import type { CanvasNode, MediaPreview } from "@/mygo";

function canvasNode(
  nodeID: string,
  type: string,
  currentAssetID: string,
  media?: MediaPreview,
  name = "",
): CanvasNode {
  return {
    node: {
      id: nodeID,
      type,
      name,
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
        canvasNode("node-image", "image", "image-1", preview("首图")),
        canvasNode("node-video", "video", "video-1", preview("片段")),
        canvasNode("node-audio", "audio", "audio-1"),
      ],
      expected: ["image-1", "video-1", "audio-1"],
    },
    {
      name: "filters text nodes even when they carry a current asset",
      nodes: [
        canvasNode("node-text", "text", "text-1", preview("剧本")),
        canvasNode("node-image", "image", "image-1"),
      ],
      expected: ["image-1"],
    },
    {
      name: "filters nodes without a current asset",
      nodes: [
        canvasNode("node-empty-image", "image", ""),
        canvasNode("node-empty-video", "video", "", preview("未生成")),
      ],
      expected: [],
    },
    {
      name: "preserves canvas node order independently of asset identity",
      nodes: [
        canvasNode("node-video", "video", "video-1"),
        canvasNode("node-image", "image", "image-1"),
        canvasNode("node-audio", "audio", "audio-1"),
      ],
      expected: ["video-1", "image-1", "audio-1"],
    },
    {
      name: "keeps one entry per canvas node that shares an asset",
      nodes: [
        canvasNode("node-a", "image", "shared", preview("共享"), "镜头 A"),
        canvasNode("node-b", "image", "shared", preview("共享"), "镜头 B"),
        canvasNode("node-c", "video", "shared", preview("共享"), "镜头 C"),
      ],
      expected: ["shared", "shared", "shared"],
    },
  ];

  for (const testCase of filteringCases) {
    test(testCase.name, () => {
      expect(
        canvasNodeReferenceChoices(testCase.nodes).map((choice) => choice.assetID),
      ).toEqual(testCase.expected);
    });
  }

  test("keeps node and asset identity separate in the display choice", () => {
    const media = preview("画布封面");
    const choices = canvasNodeReferenceChoices([
      canvasNode("node-image", "image", "image-1", media, "镜头 A"),
      canvasNode("node-video", "video", "video-1", undefined, ""),
    ]);

    expect(choices).toEqual([
      {
        nodeID: "node-image",
        assetID: "image-1",
        kind: "image",
        name: "镜头 A",
        assetName: "画布封面",
        media,
      },
      {
        nodeID: "node-video",
        assetID: "video-1",
        kind: "video",
        name: "video-1",
        media: undefined,
      },
    ]);
  });

  test("keeps two nodes sharing one asset distinguishable by node id", () => {
    const choices = canvasNodeReferenceChoices([
      canvasNode("node-a", "image", "shared", preview("共享"), "镜头 A"),
      canvasNode("node-b", "image", "shared", preview("共享"), "镜头 B"),
    ]);

    expect(choices.map((choice) => ({ nodeID: choice.nodeID, assetID: choice.assetID }))).toEqual([
      { nodeID: "node-a", assetID: "shared" },
      { nodeID: "node-b", assetID: "shared" },
    ]);
  });
});

describe("reference choice search", () => {
  const choices: ReferenceAssetChoice[] = [
    {
      nodeID: "node-a",
      assetID: "asset-a",
      kind: "image",
      name: "雨夜街道",
      assetName: "image.png",
      media: preview("image.png"),
    },
    {
      nodeID: "node-b",
      assetID: "asset-b",
      kind: "image",
      name: "站台",
      assetName: "雨夜素材.png",
      media: preview("雨夜素材.png"),
    },
  ];

  test("matches node names before underlying asset names and ignores case", () => {
    expect(filterReferenceChoices(choices, "雨夜").map((choice) => choice.nodeID)).toEqual([
      "node-a",
      "node-b",
    ]);
    expect(filterReferenceChoices(choices, "IMAGE").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
  });

  test("re-searches with a renamed node without losing the asset name fallback", () => {
    const renamed = choices.map((choice) =>
      choice.nodeID === "node-a" ? { ...choice, name: "黎明街道" } : choice,
    );

    expect(filterReferenceChoices(renamed, "雨夜街道")).toEqual([]);
    expect(filterReferenceChoices(renamed, "黎明").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
    expect(filterReferenceChoices(renamed, "image.png").map((choice) => choice.nodeID)).toEqual([
      "node-a",
    ]);
  });

  test("returns every candidate for a blank query", () => {
    expect(filterReferenceChoices(choices, "   ")).toEqual(choices);
  });
});
