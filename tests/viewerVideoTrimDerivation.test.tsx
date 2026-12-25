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
    duration_ms: 3000,
    has_metadata: false,
    has_derivation: true,
    ...overrides,
  });

const baseTrimParams = {
  start_ms: 2000,
  end_ms: 5000,
  clip_duration_ms: 3000,
  source_duration_ms: 12000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1920,
  output_height: 1080,
  has_audio: true,
};

function makeTrimDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-trim",
    project_id: "proj-trim",
    operation: "video_trim",
    params_json: JSON.stringify(baseTrimParams),
    created_at: 40,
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
    ],
    ...overrides,
  };
}

async function openTrimViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-trim",
        source: "project-asset",
        assetID: "asset-trim",
        kind: "video",
        metadataOpen: true,
        media: videoPreview("截取片段"),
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

describe("MediaViewer video_trim source info", () => {
  test("renders video_trim operation, 5 tabular-nums parameter rows, source video row, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeTrimDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: POSTER_DATA_URL,
        duration_ms: 12000,
        has_derivation: false,
      }),
    });
    try {
      const view = await openTrimViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "video_trim source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("截取视频片段");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("截取参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-trim_range",
        "viewer-parameter-clip_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-source_duration",
        "viewer-parameter-audio_track",
      ]);
      expect(view.byTestID("viewer-parameter-trim_range").textContent).toBe(
        "截取区间00:02.0 – 00:05.0",
      );
      expect(view.byTestID("viewer-parameter-clip_duration").textContent).toBe("片段时长00:03.0");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1920×1080");
      expect(view.byTestID("viewer-parameter-source_duration").textContent).toBe("源视频时长00:12.0");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态已保留");

      const sourceRow = view.byTestID("metadata-input-0");
      expect(sourceRow.querySelector("strong")?.textContent).toBe("镜头一.mp4");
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

  test("renders no-audio state, millisecond intervals, Tier 2 removed placeholder, and live locale switching", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeTrimDerivation({
        params_json: JSON.stringify({
          ...baseTrimParams,
          start_ms: 1250,
          end_ms: 4800,
          clip_duration_ms: 3550,
          source_duration_ms: 12250,
          output_width: 322,
          output_height: 242,
          source_width: 321,
          source_height: 241,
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
      const view = await openTrimViewer({ assetID: "asset-trim-noaudio" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-parameter-audio_track")),
        "no-audio panel ready",
      );
      expect(view.byTestID("viewer-parameter-trim_range").textContent).toBe(
        "截取区间00:01.250 – 00:04.800",
      );
      expect(view.byTestID("viewer-parameter-clip_duration").textContent).toBe("片段时长00:03.550");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸322×242");
      expect(view.byTestID("viewer-parameter-source_duration").textContent).toBe(
        "源视频时长00:12.250",
      );
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态无音轨");

      const removedRow = view.byTestID("metadata-input-removed-0");
      expect(removedRow.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(removedRow.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedRow.querySelector("small")?.textContent).toBe("原视频");

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Trim Video");
      expect(view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent).toBe(
        "Trim Parameters",
      );
      expect(view.byTestID("viewer-parameter-trim_range").textContent).toBe(
        "Trim Range00:01.250 – 00:04.800",
      );
      expect(view.byTestID("viewer-parameter-clip_duration").textContent).toBe(
        "Clip Duration00:03.550",
      );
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

  test("rejects malformed, inconsistent, or out-of-range video_trim params", () => {
    const messages = activeMessages();
    const base = makeTrimDerivation();
    const invalidPayloads = [
      "{bad",
      "",
      JSON.stringify({ ...baseTrimParams, start_ms: -1 }),
      JSON.stringify({ ...baseTrimParams, end_ms: 2000, clip_duration_ms: 0 }),
      JSON.stringify({ ...baseTrimParams, end_ms: 13000, clip_duration_ms: 11000 }),
      JSON.stringify({ ...baseTrimParams, clip_duration_ms: 2500 }),
      JSON.stringify({ ...baseTrimParams, start_ms: 2000, end_ms: 2050, clip_duration_ms: 50 }),
      JSON.stringify({ ...baseTrimParams, output_width: 0 }),
      JSON.stringify({ ...baseTrimParams, has_audio: "yes" }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows({ ...base, params_json: payload }, messages);
      expect(result.ok).toBe(false);
    }
  });
});
