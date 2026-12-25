import { act, type ComponentProps } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resolveDerivationParameterRows } from "@/features/media/mediaViewerDerivation";
import { activeMessages, setLocaleForTest } from "@/lib/i18n";
import { Assets, type AssetDerivation } from "@/mygo";
import { cleanupDom, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeMediaPreview } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8xQAAAAASUVORK5CYII=";

const videoPreview = (
  name: string,
  overrides: Partial<ReturnType<typeof makeMediaPreview>> = {},
) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.mp4`,
    mime_type: "video/mp4",
    size_bytes: 65536,
    width: 1920,
    height: 1080,
    duration_ms: 5000,
    has_metadata: false,
    has_derivation: true,
    ...overrides,
  });

const baseWatermarkParams = {
  scale_pct: 20,
  opacity_pct: 80,
  position_x_permille: 960,
  position_y_permille: 960,
  source_duration_ms: 5000,
  output_duration_ms: 5000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1920,
  output_height: 1080,
  watermark_width: 200,
  watermark_height: 100,
  rendered_width: 384,
  rendered_height: 192,
  offset_x: 1475,
  offset_y: 852,
  has_audio: true,
};

function makeWatermarkDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-wm",
    project_id: "proj-wm",
    operation: "video_overlay_watermark",
    params_json: JSON.stringify(baseWatermarkParams),
    created_at: 84,
    inputs: [
      {
        slot_index: 0,
        role: "source",
        kind: "video",
        name: "镜头一.mp4",
        input_asset_id: "asset-video-src",
        input_blob_id: "blob-video-src",
        removed: false,
      },
      {
        slot_index: 1,
        role: "watermark",
        kind: "image",
        name: "品牌角标.png",
        input_asset_id: "asset-img-wm",
        input_blob_id: "blob-img-wm",
        removed: false,
      },
    ],
    ...overrides,
  };
}

async function openWatermarkViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-wm",
        source: "project-asset",
        assetID: "asset-wm",
        kind: "video",
        metadataOpen: true,
        media: videoPreview("镜头一 · 水印"),
        ...value,
      }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}

describe("MediaViewer video_overlay_watermark source info", () => {
  test("renders 6 tabular-nums watermark rows with preset position, dual sources, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeWatermarkDerivation(),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: PNG_DATA_URL,
        has_derivation: false,
      }),
      "asset-img-wm": makeMediaPreview({
        name: "品牌角标.png",
        media_url: "/media/logo.png",
        thumbnail_url: PNG_DATA_URL,
        mime_type: "image/png",
        width: 200,
        height: 100,
        has_metadata: false,
        has_derivation: false,
      }),
    });
    try {
      const view = await openWatermarkViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "video_overlay_watermark source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("图片水印");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("水印参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-position",
        "viewer-parameter-scale",
        "viewer-parameter-opacity",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
      ]);
      expect(view.byTestID("viewer-parameter-position").textContent).toBe(
        "水印位置右下（96%, 96%）",
      );
      expect(view.byTestID("viewer-parameter-scale").textContent).toBe("水印大小20%");
      expect(view.byTestID("viewer-parameter-opacity").textContent).toBe("不透明度80%");
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:05.0");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1920×1080");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态已保留");

      const videoRow = view.byTestID("metadata-input-0");
      expect(videoRow.querySelector("strong")?.textContent).toBe("镜头一.mp4");
      expect(videoRow.querySelector("small")?.textContent).toBe("原视频");
      const wmRow = view.byTestID("metadata-input-1");
      expect(wmRow.querySelector("strong")?.textContent).toBe("品牌角标.png");
      expect(wmRow.querySelector("small")?.textContent).toBe("水印图片");

      expect(view.queryTestID("viewer-metadata-model")).toBeNull();
      expect(view.queryTestID("viewer-apply-config")).toBeNull();
      expect(view.queryTestID("viewer-raw-info")).toBeNull();
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("formats custom position, removed placeholders, no audio, and live locale switching", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeWatermarkDerivation({
        params_json: JSON.stringify({
          ...baseWatermarkParams,
          position_x_permille: 300,
          position_y_permille: 455,
          scale_pct: 35,
          opacity_pct: 60,
          output_duration_ms: 2750,
          source_duration_ms: 2750,
          has_audio: false,
        }),
        inputs: [
          {
            slot_index: 0,
            role: "source",
            kind: "video",
            name: "",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
          {
            slot_index: 1,
            role: "watermark",
            kind: "image",
            name: "",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      const view = await openWatermarkViewer({ assetID: "asset-wm-custom" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-parameter-position")),
        "custom watermark panel ready",
      );
      expect(view.byTestID("viewer-parameter-position").textContent).toBe("水印位置X 30%, Y 45.5%");
      expect(view.byTestID("viewer-parameter-scale").textContent).toBe("水印大小35%");
      expect(view.byTestID("viewer-parameter-opacity").textContent).toBe("不透明度60%");
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe(
        "输出时长00:02.750",
      );
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态无音轨");

      const removedVideo = view.byTestID("metadata-input-removed-0");
      expect(removedVideo.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(removedVideo.querySelector("small")?.textContent).toBe("原视频");
      const removedWm = view.byTestID("metadata-input-removed-1");
      expect(removedWm.querySelector("strong")?.textContent).toBe("水印图片素材");
      expect(removedWm.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedWm.querySelector("small")?.textContent).toBe("水印图片");

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Image Watermark");
      expect(view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent).toBe(
        "Watermark Parameters",
      );
      expect(view.byTestID("viewer-parameter-position").textContent).toBe("PositionX 30%, Y 45.5%");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("Audio TrackNo audio");
      expect(removedWm.querySelector("strong")?.textContent).toBe("Watermark image");
      expect(removedWm.querySelector("small")?.textContent).toBe("Watermark image");
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("rejects malformed or out-of-range video_overlay_watermark params", () => {
    const messages = activeMessages();
    const base = makeWatermarkDerivation();
    const invalidPayloads = [
      "{bad",
      "",
      JSON.stringify({ ...baseWatermarkParams, scale_pct: 4 }),
      JSON.stringify({ ...baseWatermarkParams, scale_pct: 101 }),
      JSON.stringify({ ...baseWatermarkParams, opacity_pct: 9 }),
      JSON.stringify({ ...baseWatermarkParams, opacity_pct: 101 }),
      JSON.stringify({ ...baseWatermarkParams, position_x_permille: -1 }),
      JSON.stringify({ ...baseWatermarkParams, position_y_permille: 1001 }),
      JSON.stringify({ ...baseWatermarkParams, source_duration_ms: 50 }),
      JSON.stringify({ ...baseWatermarkParams, output_duration_ms: 50 }),
      JSON.stringify({ ...baseWatermarkParams, output_width: 0 }),
      JSON.stringify({ ...baseWatermarkParams, rendered_width: 1921 }),
      JSON.stringify({ ...baseWatermarkParams, offset_x: 1600, rendered_width: 384 }),
      JSON.stringify({ ...baseWatermarkParams, offset_y: -1 }),
      JSON.stringify({ ...baseWatermarkParams, has_audio: "yes" }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows({ ...base, params_json: payload }, messages);
      expect(result.ok).toBe(false);
    }
  });
});
