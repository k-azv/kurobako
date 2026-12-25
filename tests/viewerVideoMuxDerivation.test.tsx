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

const baseMuxParams = {
  mode: "replace",
  original_volume_pct: 0,
  audio_volume_pct: 80,
  audio_offset_ms: 1000,
  duration_policy: "match_video",
  source_video_has_audio: true,
  source_video_duration_ms: 5000,
  source_audio_duration_ms: 2500,
  output_duration_ms: 5000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1920,
  output_height: 1080,
};

function makeMuxDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-mux",
    project_id: "proj-mux",
    operation: "video_mux_audio",
    params_json: JSON.stringify(baseMuxParams),
    created_at: 42,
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
        role: "audio",
        kind: "audio",
        name: "旁白.wav",
        input_asset_id: "asset-audio-src",
        input_blob_id: "blob-audio-src",
        removed: false,
      },
    ],
    ...overrides,
  };
}

async function openMuxViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-mux",
        source: "project-asset",
        assetID: "asset-mux",
        kind: "video",
        metadataOpen: true,
        media: videoPreview("合音成片"),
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

describe("MediaViewer video_mux_audio source info", () => {
  test("replace mode hides original volume row, renders dual source rows, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeMuxDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: POSTER_DATA_URL,
        has_derivation: false,
      }),
      "asset-audio-src": makeMediaPreview({
        name: "旁白.wav",
        media_url: "/media/voice.wav",
        mime_type: "audio/wav",
        duration_ms: 2500,
        has_metadata: false,
        has_derivation: false,
      }),
    });
    try {
      const view = await openMuxViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "video_mux_audio source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("合入音轨");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("合音参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-mux_mode",
        "viewer-parameter-audio_volume",
        "viewer-parameter-audio_offset",
        "viewer-parameter-duration_policy",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
      ]);
      expect(view.queryTestID("viewer-parameter-original_volume")).toBeNull();
      expect(view.byTestID("viewer-parameter-mux_mode").textContent).toBe("混音模式替换原声");
      expect(view.byTestID("viewer-parameter-audio_volume").textContent).toBe("新音轨音量80%");
      expect(view.byTestID("viewer-parameter-audio_offset").textContent).toBe("起始偏移00:01.0");
      expect(view.byTestID("viewer-parameter-duration_policy").textContent).toBe(
        "时长策略匹配视频时长",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:05.0");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1920×1080");

      const videoRow = view.byTestID("metadata-input-0");
      expect(videoRow.querySelector("strong")?.textContent).toBe("镜头一.mp4");
      expect(videoRow.querySelector("small")?.textContent).toBe("原视频");
      const audioRow = view.byTestID("metadata-input-1");
      expect(audioRow.querySelector("strong")?.textContent).toBe("旁白.wav");
      expect(audioRow.querySelector("small")?.textContent).toBe("合入音轨");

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

  test("mix mode shows original volume, removed placeholders, and live locale switching", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeMuxDerivation({
        params_json: JSON.stringify({
          ...baseMuxParams,
          mode: "mix",
          original_volume_pct: 60,
          audio_volume_pct: 90,
          audio_offset_ms: 250,
          duration_policy: "shortest",
          output_duration_ms: 2750,
          source_width: 1280,
          source_height: 720,
          output_width: 1280,
          output_height: 720,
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
            role: "audio",
            kind: "audio",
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
      const view = await openMuxViewer({ assetID: "asset-mux-mix" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-parameter-original_volume")),
        "mix panel ready",
      );
      expect(view.byTestID("viewer-parameter-mux_mode").textContent).toBe("混音模式与原声混合");
      expect(view.byTestID("viewer-parameter-original_volume").textContent).toBe("原声音量60%");
      expect(view.byTestID("viewer-parameter-audio_volume").textContent).toBe("新音轨音量90%");
      expect(view.byTestID("viewer-parameter-audio_offset").textContent).toBe("起始偏移00:00.250");
      expect(view.byTestID("viewer-parameter-duration_policy").textContent).toBe(
        "时长策略按较短一方裁剪",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:02.750");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1280×720");

      const removedVideo = view.byTestID("metadata-input-removed-0");
      expect(removedVideo.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(removedVideo.querySelector("small")?.textContent).toBe("原视频");
      const removedAudio = view.byTestID("metadata-input-removed-1");
      expect(removedAudio.querySelector("strong")?.textContent).toBe("音频素材");
      expect(removedAudio.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedAudio.querySelector("small")?.textContent).toBe("合入音轨");

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Mux Audio");
      expect(view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent).toBe(
        "Audio Mix Parameters",
      );
      expect(view.byTestID("viewer-parameter-mux_mode").textContent).toBe(
        "Mix ModeMix with original audio",
      );
      expect(view.byTestID("viewer-parameter-original_volume").textContent).toBe("Original Volume60%");
      expect(view.byTestID("viewer-parameter-audio_volume").textContent).toBe("New Audio Volume90%");
      expect(view.byTestID("viewer-parameter-audio_offset").textContent).toBe(
        "Start Offset00:00.250",
      );
      expect(view.byTestID("viewer-parameter-duration_policy").textContent).toBe(
        "Duration PolicyTrim to shorter",
      );
      expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe(
        "Output Duration00:02.750",
      );
      expect(removedAudio.querySelector("strong")?.textContent).toBe("Audio asset");
      expect(removedAudio.querySelector("small")?.textContent).toBe("Audio Track");
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("supports loop_audio label and rejects malformed or inconsistent video_mux_audio params", () => {
    const messages = activeMessages();
    const base = makeMuxDerivation();
    const loopResult = resolveDerivationParameterRows(
      {
        ...base,
        params_json: JSON.stringify({ ...baseMuxParams, duration_policy: "loop_audio" }),
      },
      messages,
    );
    expect(loopResult.ok).toBe(true);
    if (loopResult.ok) {
      expect(loopResult.rows.find((row) => row.key === "duration_policy")?.value).toBe(
        "循环铺满视频",
      );
    }

    const invalidPayloads = [
      "{bad",
      "",
      JSON.stringify({ ...baseMuxParams, mode: "duck" }),
      JSON.stringify({ ...baseMuxParams, duration_policy: "freeze" }),
      JSON.stringify({ ...baseMuxParams, audio_volume_pct: 0 }),
      JSON.stringify({ ...baseMuxParams, mode: "mix", original_volume_pct: 0, audio_volume_pct: 0 }),
      JSON.stringify({ ...baseMuxParams, mode: "mix", original_volume_pct: 50, source_video_has_audio: false }),
      JSON.stringify({ ...baseMuxParams, audio_offset_ms: 4950 }),
      JSON.stringify({ ...baseMuxParams, output_duration_ms: 50 }),
      JSON.stringify({ ...baseMuxParams, output_width: 0 }),
      JSON.stringify({ ...baseMuxParams, audio_volume_pct: 101 }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows({ ...base, params_json: payload }, messages);
      expect(result.ok).toBe(false);
    }
  });
});
