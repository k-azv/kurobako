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

const POSTER_DATA_URL =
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

const baseOverlayParams = {
  item_count: 3,
  font_families: ["Noto Sans CJK SC", "DejaVu Sans"],
  preview_text: "片头标题：夜幕降临",
  source_duration_ms: 5000,
  output_duration_ms: 5000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1920,
  output_height: 1080,
  has_audio: true,
};

function makeOverlayDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-overlay",
    project_id: "proj-overlay",
    operation: "video_overlay_text",
    params_json: JSON.stringify(baseOverlayParams),
    created_at: 64,
    inputs: [
      {
        slot_index: 0,
        role: "source",
        kind: "video",
        name: "镜头二.mp4",
        input_asset_id: "asset-video-src",
        input_blob_id: "blob-video-src",
        removed: false,
      },
    ],
    ...overrides,
  };
}

async function openOverlayViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-overlay",
        source: "project-asset",
        assetID: "asset-overlay",
        kind: "video",
        metadataOpen: true,
        media: videoPreview("镜头二 · 字幕"),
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

describe("MediaViewer video_overlay_text source info", () => {
  test("renders 6 tabular-nums parameter rows, source video row, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeOverlayDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头二.mp4", {
        media_url: "/media/shot2.mp4",
        thumbnail_url: POSTER_DATA_URL,
        has_derivation: false,
      }),
    });
    try {
      const view = await openOverlayViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "video_overlay_text source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("标题与字幕");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("叠加参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-item_count",
        "viewer-parameter-font_families",
        "viewer-parameter-preview_text",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
      ]);
      expect(view.byTestID("viewer-parameter-item_count").textContent).toBe("条目数量3");
      expect(view.byTestID("viewer-parameter-font_families").textContent).toBe(
        "使用字体Noto Sans CJK SC、DejaVu Sans",
      );
      expect(view.byTestID("viewer-parameter-preview_text").textContent).toBe(
        "首条文字片头标题：夜幕降临",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:05.0");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1920×1080");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态已保留");

      const sourceRow = view.byTestID("metadata-input-0");
      expect(sourceRow.querySelector("strong")?.textContent).toBe("镜头二.mp4");
      expect(sourceRow.querySelector("small")?.textContent).toBe("原视频");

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

  test("renders no-audio state, millisecond duration, removed source placeholder, and live locale switching", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeOverlayDerivation({
        params_json: JSON.stringify({
          ...baseOverlayParams,
          item_count: 1,
          font_families: ["Noto Sans CJK SC"],
          output_duration_ms: 4250,
          source_width: 321,
          source_height: 241,
          output_width: 322,
          output_height: 242,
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
        ],
      }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      const view = await openOverlayViewer({ assetID: "asset-overlay-removed" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-parameter-audio_track")),
        "removed overlay source panel ready",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe(
        "输出时长00:04.250",
      );
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸322×242");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态无音轨");

      const removedRow = view.byTestID("metadata-input-removed-0");
      expect(removedRow.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(removedRow.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedRow.querySelector("small")?.textContent).toBe("原视频");

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      expect(view.byTestID("viewer-derivation-operation").textContent).toContain(
        "Titles & Subtitles",
      );
      expect(
        view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent,
      ).toBe("Overlay Parameters");
      expect(view.byTestID("viewer-parameter-item_count").textContent).toBe("Item Count1");
      expect(view.byTestID("viewer-parameter-font_families").textContent).toBe(
        "Fonts UsedNoto Sans CJK SC",
      );
      expect(view.byTestID("viewer-parameter-preview_text").textContent).toBe(
        "First Text片头标题：夜幕降临",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe(
        "Output Duration00:04.250",
      );
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("Output Size322×242");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("Audio TrackNo audio");
      expect(removedRow.querySelector("strong")?.textContent).toBe("Source video");
      expect(removedRow.querySelector("small")?.textContent).toBe("Source video");
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("rejects malformed or inconsistent video_overlay_text params", () => {
    const messages = activeMessages();
    const base = makeOverlayDerivation();
    const invalidPayloads = [
      "{bad",
      "",
      JSON.stringify({ ...baseOverlayParams, item_count: 0 }),
      JSON.stringify({ ...baseOverlayParams, item_count: 51 }),
      JSON.stringify({ ...baseOverlayParams, font_families: [] }),
      JSON.stringify({ ...baseOverlayParams, font_families: ["   "] }),
      JSON.stringify({ ...baseOverlayParams, item_count: 1, font_families: ["A", "B"] }),
      JSON.stringify({ ...baseOverlayParams, preview_text: "   " }),
      JSON.stringify({ ...baseOverlayParams, source_duration_ms: 99 }),
      JSON.stringify({ ...baseOverlayParams, output_duration_ms: 0 }),
      JSON.stringify({ ...baseOverlayParams, output_width: 0 }),
      JSON.stringify({ ...baseOverlayParams, has_audio: "true" }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows({ ...base, params_json: payload }, messages);
      expect(result.ok).toBe(false);
    }
  });
});
