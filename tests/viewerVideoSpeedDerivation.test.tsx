import { type ComponentProps } from "react";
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

const baseSpeedParams = {
  mode: "reverse",
  speed_percent: 200,
  audio_mode: "sync",
  has_audio: true,
  source_duration_ms: 10_000,
  output_duration_ms: 5_000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1920,
  output_height: 1080,
};

function makeSpeedDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-speed",
    project_id: "proj-speed",
    operation: "video_speed",
    params_json: JSON.stringify(baseSpeedParams),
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

async function openSpeedViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-speed",
        source: "project-asset",
        assetID: "asset-speed",
        kind: "video",
        metadataOpen: true,
        media: videoPreview("倒放片段"),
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

describe("MediaViewer video_speed source info", () => {
  test("renders video_speed operation, 6 tabular-nums parameter rows, source video row, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeSpeedDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: POSTER_DATA_URL,
        duration_ms: 10_000,
        has_derivation: false,
      }),
    });
    try {
      const view = await openSpeedViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "video_speed source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("变速与倒放");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("变速与倒放参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-playback_mode",
        "viewer-parameter-speed",
        "viewer-parameter-output_duration",
        "viewer-parameter-source_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
      ]);
      expect(view.byTestID("viewer-parameter-playback_mode").textContent).toBe("播放模式倒放");
      expect(view.byTestID("viewer-parameter-speed").textContent).toBe("播放倍速2×");
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:05.0");
      expect(view.byTestID("viewer-parameter-source_duration").textContent).toBe("源视频时长00:10.0");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1920×1080");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态同步处理");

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

  test("renders 3-state audio track status, all modes in en and zh-Hans, and Tier 2 detached source placeholder", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeSpeedDerivation({
        params_json: JSON.stringify({
          ...baseSpeedParams,
          mode: "ping_pong",
          speed_percent: 50,
          audio_mode: "mute",
          has_audio: false,
          output_duration_ms: 40_000,
        }),
        inputs: [
          {
            slot_index: 0,
            role: "source",
            kind: "video",
            name: "镜头一.mp4",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      setLocaleForTest("en");
      const view = await openSpeedViewer({});
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "en video_speed source info ready",
      );
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Speed & Reverse");
      expect(view.byTestID("viewer-parameter-playback_mode").textContent).toBe(
        "Playback ModePing-Pong",
      );
      expect(view.byTestID("viewer-parameter-speed").textContent).toBe("Speed0.5×");
      expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("Audio TrackMuted");
      const removedRow = view.byTestID("metadata-input-removed-0");
      expect(removedRow.textContent).toContain("镜头一.mp4");
      expect(removedRow.querySelector("small")?.textContent).toBe("Source video");
      await view.unmount();

      // Sync mode without audio stream -> "No audio"
      const noAudio = resolveDerivationParameterRows(
        makeSpeedDerivation({
          params_json: JSON.stringify({
            ...baseSpeedParams,
            mode: "normal",
            speed_percent: 150,
            audio_mode: "sync",
            has_audio: false,
          }),
        }),
        activeMessages(),
      );
      expect(noAudio.ok).toBe(true);
      if (noAudio.ok) {
        expect(noAudio.rows[0]?.value).toBe("Normal");
        expect(noAudio.rows[1]?.value).toBe("1.5×");
        expect(noAudio.rows[5]?.value).toBe("No audio");
      }
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
      setLocaleForTest("zh-Hans");
    }
  });

  test("rejects malformed, inconsistent, or out-of-range video_speed params", () => {
    const messages = activeMessages();
    const invalidPayloads = [
      "{bad",
      JSON.stringify({ ...baseSpeedParams, mode: "invalid" }),
      JSON.stringify({ ...baseSpeedParams, audio_mode: "strip" }),
      JSON.stringify({ ...baseSpeedParams, speed_percent: 24 }),
      JSON.stringify({ ...baseSpeedParams, speed_percent: 401 }),
      JSON.stringify({ ...baseSpeedParams, mode: "normal", speed_percent: 100 }),
      JSON.stringify({ ...baseSpeedParams, audio_mode: "mute", has_audio: true }),
      JSON.stringify({ ...baseSpeedParams, source_duration_ms: 0 }),
      JSON.stringify({ ...baseSpeedParams, output_duration_ms: -1 }),
      JSON.stringify({ ...baseSpeedParams, output_width: 0 }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows(
        makeSpeedDerivation({ params_json: payload }),
        messages,
      );
      expect(result.ok).toBe(false);
    }
  });
});
