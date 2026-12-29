import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resolveDerivationParameterRows } from "@/features/media/mediaViewerDerivation";
import { activeMessages, setLocaleForTest } from "@/lib/i18n";
import { Assets, type AssetDerivation, type MediaPreview } from "@/mygo";
import { cleanupDom, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeMediaPreview } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8xQAAAAASUVORK5CYII=";

afterEach(async () => {
  await cleanupDom();
  setLocaleForTest("zh-Hans");
});

const videoPreview = (name: string, overrides: Partial<MediaPreview> = {}) =>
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

const audioPreview = (name: string, overrides: Partial<MediaPreview> = {}) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.wav`,
    mime_type: "audio/wav",
    size_bytes: 32768,
    width: 0,
    height: 0,
    duration_ms: 8000,
    has_metadata: false,
    has_derivation: true,
    ...overrides,
  });

const videoSourceInput = (name = "镜头一.mp4", removed = false) => ({
  slot_index: 0,
  role: "source",
  kind: "video" as const,
  name,
  input_asset_id: removed ? "" : "asset-video-src",
  input_blob_id: removed ? "" : "blob-video-src",
  removed,
});

function makeDerivation(
  operation: AssetDerivation["operation"],
  params: Record<string, unknown>,
  inputs: AssetDerivation["inputs"] = [videoSourceInput()],
): AssetDerivation {
  return {
    asset_id: `asset-${operation}`,
    project_id: "proj-deriv",
    operation,
    params_json: JSON.stringify(params),
    created_at: 40,
    inputs,
  };
}

async function withMockedAssets(
  derivation: AssetDerivation,
  previews: Record<string, MediaPreview>,
  run: () => Promise<void>,
) {
  const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
  const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(derivation);
  const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue(previews);
  try {
    await run();
  } finally {
    metaSpy.mockRestore();
    derivSpy.mockRestore();
    previewSpy.mockRestore();
  }
}

async function openDerivationViewer(
  kind: "video" | "audio",
  assetID: string,
  media: MediaPreview,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: `node-${assetID}`,
        source: "project-asset",
        assetID,
        kind,
        metadataOpen: true,
        media,
      }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  await waitFor(
    () => Boolean(view.queryTestID("viewer-derivation-operation")),
    `${assetID} source info ready`,
  );
  return view;
}

function assertNoAIControls(view: Awaited<ReturnType<typeof render>>) {
  expect(view.queryTestID("viewer-metadata-model")).toBeNull();
  expect(view.queryTestID("viewer-apply-config")).toBeNull();
  expect(view.queryTestID("viewer-raw-info")).toBeNull();
}

function assertParameterRows(
  view: Awaited<ReturnType<typeof render>>,
  expectedCaption: string,
  expectedRows: Array<[string, string]>,
) {
  const panel = view.byTestID("viewer-metadata-panel");
  const table = panel.querySelector("table");
  expect(table?.className).toContain("tabular-nums");
  expect(table?.querySelector("caption")?.textContent).toBe(expectedCaption);
  const actualIDs = Array.from(table?.querySelectorAll("tbody tr") ?? []).map((row) =>
    row.getAttribute("data-testid"),
  );
  expect(actualIDs).toEqual(expectedRows.map(([id]) => `viewer-parameter-${id}`));
  for (const [id, text] of expectedRows) {
    expect(view.byTestID(`viewer-parameter-${id}`).textContent).toBe(text);
  }
}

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

const baseOverlayTextParams = {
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

const baseFadeParams = {
  fade_in_ms: 1500,
  fade_out_ms: 0,
  curve: "tri",
  source_duration_ms: 8000,
  output_duration_ms: 8000,
  output_format: "flac",
};

describe("MediaViewer derived media source info", () => {
  test("video_trim renders 5 rows, hides AI controls, handles removed/no-audio state, and switches locale live", async () => {
    await withMockedAssets(
      makeDerivation("video_trim", baseTrimParams),
      {
        "asset-video-src": videoPreview("镜头一.mp4", {
          media_url: "/media/shot1.mp4",
          thumbnail_url: PNG_DATA_URL,
          duration_ms: 12000,
          has_derivation: false,
        }),
      },
      async () => {
        const view = await openDerivationViewer("video", "asset-trim", videoPreview("截取片段"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("截取视频片段");
        assertParameterRows(view, "截取参数", [
          ["trim_range", "截取区间00:02.0 – 00:05.0"],
          ["clip_duration", "片段时长00:03.0"],
          ["output_size", "输出尺寸1920×1080"],
          ["source_duration", "源视频时长00:12.0"],
          ["audio_track", "音轨状态已保留"],
        ]);
        expect(view.byTestID("metadata-input-0").querySelector("strong")?.textContent).toBe(
          "镜头一.mp4",
        );
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "video_trim",
        {
          ...baseTrimParams,
          start_ms: 1250,
          end_ms: 4800,
          clip_duration_ms: 3550,
          source_duration_ms: 12250,
          output_width: 322,
          output_height: 242,
          has_audio: false,
        },
        [videoSourceInput("", true)],
      ),
      {},
      async () => {
        const view = await openDerivationViewer("video", "asset-trim-noaudio", videoPreview("无声片段"));
        assertParameterRows(view, "截取参数", [
          ["trim_range", "截取区间00:01.250 – 00:04.800"],
          ["clip_duration", "片段时长00:03.550"],
          ["output_size", "输出尺寸322×242"],
          ["source_duration", "源视频时长00:12.250"],
          ["audio_track", "音轨状态无音轨"],
        ]);
        const removed = view.byTestID("metadata-input-removed-0");
        expect(removed.querySelector("strong")?.textContent).toBe("原视频素材");
        await act(async () => setLocaleForTest("en"));
        await flushMicrotasks(2);
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Trim Video");
        expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("Audio TrackNo audio");
        expect(removed.querySelector("small")?.textContent).toBe("Source video");
        await view.unmount();
      },
    );
  });

  test("video_speed renders 6 rows, 3-state audio status, detached source, and en/zh-Hans labels", async () => {
    await withMockedAssets(
      makeDerivation("video_speed", baseSpeedParams),
      {
        "asset-video-src": videoPreview("镜头一.mp4", {
          thumbnail_url: PNG_DATA_URL,
          duration_ms: 10_000,
          has_derivation: false,
        }),
      },
      async () => {
        const view = await openDerivationViewer("video", "asset-speed", videoPreview("倒放片段"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("变速与倒放");
        assertParameterRows(view, "变速与倒放参数", [
          ["playback_mode", "播放模式倒放"],
          ["speed", "播放倍速2×"],
          ["output_duration", "输出时长00:05.0"],
          ["source_duration", "源视频时长00:10.0"],
          ["output_size", "输出尺寸1920×1080"],
          ["audio_track", "音轨状态同步处理"],
        ]);
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "video_speed",
        {
          ...baseSpeedParams,
          mode: "ping_pong",
          speed_percent: 50,
          audio_mode: "mute",
          has_audio: false,
          output_duration_ms: 40_000,
        },
        [videoSourceInput("镜头一.mp4", true)],
      ),
      {},
      async () => {
        setLocaleForTest("en");
        const view = await openDerivationViewer("video", "asset-speed-en", videoPreview("PingPong"));
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Speed & Reverse");
        expect(view.byTestID("viewer-parameter-playback_mode").textContent).toBe(
          "Playback ModePing-Pong",
        );
        expect(view.byTestID("viewer-parameter-speed").textContent).toBe("Speed0.5×");
        expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("Audio TrackMuted");
        await view.unmount();
      },
    );

    setLocaleForTest("zh-Hans");
    const noAudio = resolveDerivationParameterRows(
      makeDerivation("video_speed", {
        ...baseSpeedParams,
        mode: "normal",
        speed_percent: 150,
        audio_mode: "sync",
        has_audio: false,
      }),
      activeMessages(),
    );
    expect(noAudio.ok).toBe(true);
    if (noAudio.ok) {
      expect(noAudio.rows[0]?.value).toBe("正放");
      expect(noAudio.rows[1]?.value).toBe("1.5×");
      expect(noAudio.rows[5]?.value).toBe("无音轨");
    }
  });

  test("video_mux_audio hides original volume in replace mode, shows mix/loop_audio, and localizes dual sources", async () => {
    await withMockedAssets(
      makeDerivation("video_mux_audio", baseMuxParams, [
        videoSourceInput(),
        {
          slot_index: 1,
          role: "audio",
          kind: "audio",
          name: "旁白.wav",
          input_asset_id: "asset-audio-src",
          input_blob_id: "blob-audio-src",
          removed: false,
        },
      ]),
      {
        "asset-video-src": videoPreview("镜头一.mp4", { thumbnail_url: PNG_DATA_URL, has_derivation: false }),
        "asset-audio-src": audioPreview("旁白.wav", { duration_ms: 2500, has_derivation: false }),
      },
      async () => {
        const view = await openDerivationViewer("video", "asset-mux", videoPreview("合音成片"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("合入音轨");
        assertParameterRows(view, "合音参数", [
          ["mux_mode", "混音模式替换原声"],
          ["audio_volume", "新音轨音量80%"],
          ["audio_offset", "起始偏移00:01.0"],
          ["duration_policy", "时长策略匹配视频时长"],
          ["output_duration", "输出时长00:05.0"],
          ["output_size", "输出尺寸1920×1080"],
        ]);
        expect(view.queryTestID("viewer-parameter-original_volume")).toBeNull();
        expect(view.byTestID("metadata-input-1").querySelector("small")?.textContent).toBe("合入音轨");
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "video_mux_audio",
        {
          ...baseMuxParams,
          mode: "mix",
          original_volume_pct: 60,
          audio_volume_pct: 90,
          audio_offset_ms: 250,
          duration_policy: "shortest",
          output_duration_ms: 2750,
        },
        [
          videoSourceInput("", true),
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
      ),
      {},
      async () => {
        const view = await openDerivationViewer("video", "asset-mux-mix", videoPreview("混音成片"));
        expect(view.byTestID("viewer-parameter-mux_mode").textContent).toBe("混音模式与原声混合");
        expect(view.byTestID("viewer-parameter-original_volume").textContent).toBe("原声音量60%");
        expect(view.byTestID("viewer-parameter-duration_policy").textContent).toBe(
          "时长策略按较短一方裁剪",
        );
        await act(async () => setLocaleForTest("en"));
        await flushMicrotasks(2);
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Mux Audio");
        expect(view.byTestID("viewer-parameter-original_volume").textContent).toBe("Original Volume60%");
        expect(view.byTestID("metadata-input-removed-1").querySelector("small")?.textContent).toBe(
          "Audio Track",
        );
        await view.unmount();
      },
    );

    setLocaleForTest("zh-Hans");
    const loopResult = resolveDerivationParameterRows(
      makeDerivation("video_mux_audio", { ...baseMuxParams, duration_policy: "loop_audio" }),
      activeMessages(),
    );
    expect(loopResult.ok).toBe(true);
    if (loopResult.ok) {
      expect(loopResult.rows.find((row) => row.key === "duration_policy")?.value).toBe(
        "循环铺满视频",
      );
    }
  });

  test("video_overlay_text renders 6 rows, handles removed/no-audio state, and switches locale live", async () => {
    await withMockedAssets(
      makeDerivation("video_overlay_text", baseOverlayTextParams),
      {
        "asset-video-src": videoPreview("镜头二.mp4", { thumbnail_url: PNG_DATA_URL, has_derivation: false }),
      },
      async () => {
        const view = await openDerivationViewer("video", "asset-text", videoPreview("镜头二 · 字幕"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("标题与字幕");
        assertParameterRows(view, "叠加参数", [
          ["item_count", "条目数量3"],
          ["font_families", "使用字体Noto Sans CJK SC、DejaVu Sans"],
          ["preview_text", "首条文字片头标题：夜幕降临"],
          ["output_duration", "输出时长00:05.0"],
          ["output_size", "输出尺寸1920×1080"],
          ["audio_track", "音轨状态已保留"],
        ]);
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "video_overlay_text",
        {
          ...baseOverlayTextParams,
          item_count: 1,
          font_families: ["Noto Sans CJK SC"],
          output_duration_ms: 4250,
          output_width: 322,
          output_height: 242,
          has_audio: false,
        },
        [videoSourceInput("", true)],
      ),
      {},
      async () => {
        const view = await openDerivationViewer("video", "asset-text-removed", videoPreview("字幕"));
        expect(view.byTestID("viewer-parameter-output_duration").textContent).toBe("输出时长00:04.250");
        expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态无音轨");
        await act(async () => setLocaleForTest("en"));
        await flushMicrotasks(2);
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain(
          "Titles & Subtitles",
        );
        expect(view.byTestID("viewer-parameter-preview_text").textContent).toBe(
          "First Text片头标题：夜幕降临",
        );
        await view.unmount();
      },
    );
  });

  test("video_overlay_watermark renders preset and custom positions, dual sources, and switches locale live", async () => {
    await withMockedAssets(
      makeDerivation("video_overlay_watermark", baseWatermarkParams, [
        videoSourceInput(),
        {
          slot_index: 1,
          role: "watermark",
          kind: "image",
          name: "品牌角标.png",
          input_asset_id: "asset-img-wm",
          input_blob_id: "blob-img-wm",
          removed: false,
        },
      ]),
      {
        "asset-video-src": videoPreview("镜头一.mp4", { thumbnail_url: PNG_DATA_URL, has_derivation: false }),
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
      },
      async () => {
        const view = await openDerivationViewer("video", "asset-wm", videoPreview("镜头一 · 水印"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("图片水印");
        assertParameterRows(view, "水印参数", [
          ["position", "水印位置右下（96%, 96%）"],
          ["scale", "水印大小20%"],
          ["opacity", "不透明度80%"],
          ["output_duration", "输出时长00:05.0"],
          ["output_size", "输出尺寸1920×1080"],
          ["audio_track", "音轨状态已保留"],
        ]);
        expect(view.byTestID("metadata-input-1").querySelector("small")?.textContent).toBe("水印图片");
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "video_overlay_watermark",
        {
          ...baseWatermarkParams,
          position_x_permille: 300,
          position_y_permille: 455,
          scale_pct: 35,
          opacity_pct: 60,
          output_duration_ms: 2750,
          source_duration_ms: 2750,
          has_audio: false,
        },
        [
          videoSourceInput("", true),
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
      ),
      {},
      async () => {
        const view = await openDerivationViewer("video", "asset-wm-custom", videoPreview("自定义水印"));
        expect(view.byTestID("viewer-parameter-position").textContent).toBe("水印位置X 30%, Y 45.5%");
        expect(view.byTestID("viewer-parameter-audio_track").textContent).toBe("音轨状态无音轨");
        await act(async () => setLocaleForTest("en"));
        await flushMicrotasks(2);
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Image Watermark");
        expect(view.byTestID("viewer-parameter-position").textContent).toBe("PositionX 30%, Y 45.5%");
        expect(view.byTestID("metadata-input-removed-1").querySelector("small")?.textContent).toBe(
          "Watermark image",
        );
        await view.unmount();
      },
    );
  });

  test("audio_fade renders 4 rows with None for zero side, Source audio label, and switches locale live", async () => {
    await withMockedAssets(
      makeDerivation("audio_fade", baseFadeParams, [
        {
          slot_index: 0,
          role: "source",
          kind: "audio",
          name: "旁白母带.flac",
          input_asset_id: "asset-audio-src",
          input_blob_id: "blob-audio-src",
          removed: false,
        },
      ]),
      {
        "asset-audio-src": audioPreview("旁白母带.flac", {
          mime_type: "audio/flac",
          has_derivation: false,
        }),
      },
      async () => {
        const view = await openDerivationViewer("audio", "asset-fade", audioPreview("旁白淡入淡出"), {
          onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
        });
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("音频淡入淡出");
        assertParameterRows(view, "淡入淡出参数", [
          ["fade_in", "淡入时长00:01.5"],
          ["fade_out", "淡出时长无"],
          ["audio_duration", "音频时长00:08.0"],
          ["output_format", "输出格式FLAC"],
        ]);
        const sourceRow = view.byTestID("metadata-input-0");
        expect(sourceRow.querySelector("small.font-mono")?.textContent).toBe("原音频");
        expect(sourceRow.querySelector(".media-asset-icon small")).toBeNull();
        assertNoAIControls(view);
        await view.unmount();
      },
    );

    await withMockedAssets(
      makeDerivation(
        "audio_fade",
        {
          ...baseFadeParams,
          fade_in_ms: 0,
          fade_out_ms: 1250,
          output_duration_ms: 8125,
          output_format: "ogg",
        },
        [
          {
            slot_index: 0,
            role: "source",
            kind: "audio",
            name: "",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      ),
      {},
      async () => {
        const view = await openDerivationViewer("audio", "asset-fade-removed", audioPreview("淡出音频"));
        expect(view.byTestID("viewer-parameter-fade_in").textContent).toBe("淡入时长无");
        expect(view.byTestID("viewer-parameter-fade_out").textContent).toBe("淡出时长00:01.250");
        await act(async () => setLocaleForTest("en"));
        await flushMicrotasks(2);
        expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Audio Fade");
        expect(view.byTestID("viewer-parameter-fade_in").textContent).toBe("Fade InNone");
        expect(view.byTestID("metadata-input-removed-0").querySelector("small")?.textContent).toBe(
          "Source audio",
        );
        await view.unmount();
      },
    );
  });

  test("rejects malformed, inconsistent, or out-of-range params_json across all six operations", () => {
    const messages = activeMessages();
    const cases: Array<[AssetDerivation["operation"], Record<string, unknown>, string[]]> = [
      [
        "video_trim",
        baseTrimParams,
        [
          "{bad",
          "",
          JSON.stringify({ ...baseTrimParams, start_ms: -1 }),
          JSON.stringify({ ...baseTrimParams, end_ms: 2000, clip_duration_ms: 0 }),
          JSON.stringify({ ...baseTrimParams, end_ms: 13000, clip_duration_ms: 11000 }),
          JSON.stringify({ ...baseTrimParams, clip_duration_ms: 2500 }),
          JSON.stringify({ ...baseTrimParams, start_ms: 2000, end_ms: 2050, clip_duration_ms: 50 }),
          JSON.stringify({ ...baseTrimParams, output_width: 0 }),
          JSON.stringify({ ...baseTrimParams, has_audio: "yes" }),
        ],
      ],
      [
        "video_speed",
        baseSpeedParams,
        [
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
        ],
      ],
      [
        "video_mux_audio",
        baseMuxParams,
        [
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
        ],
      ],
      [
        "video_overlay_text",
        baseOverlayTextParams,
        [
          "{bad",
          "",
          JSON.stringify({ ...baseOverlayTextParams, item_count: 0 }),
          JSON.stringify({ ...baseOverlayTextParams, item_count: 51 }),
          JSON.stringify({ ...baseOverlayTextParams, font_families: [] }),
          JSON.stringify({ ...baseOverlayTextParams, font_families: ["   "] }),
          JSON.stringify({ ...baseOverlayTextParams, item_count: 1, font_families: ["A", "B"] }),
          JSON.stringify({ ...baseOverlayTextParams, preview_text: "   " }),
          JSON.stringify({ ...baseOverlayTextParams, output_duration_ms: 0 }),
          JSON.stringify({ ...baseOverlayTextParams, has_audio: "true" }),
        ],
      ],
      [
        "video_overlay_watermark",
        baseWatermarkParams,
        [
          "{bad",
          "",
          JSON.stringify({ ...baseWatermarkParams, scale_pct: 4 }),
          JSON.stringify({ ...baseWatermarkParams, scale_pct: 101 }),
          JSON.stringify({ ...baseWatermarkParams, opacity_pct: 9 }),
          JSON.stringify({ ...baseWatermarkParams, opacity_pct: 101 }),
          JSON.stringify({ ...baseWatermarkParams, position_x_permille: -1 }),
          JSON.stringify({ ...baseWatermarkParams, position_y_permille: 1001 }),
          JSON.stringify({ ...baseWatermarkParams, rendered_width: 1921 }),
          JSON.stringify({ ...baseWatermarkParams, offset_x: 1600, rendered_width: 384 }),
          JSON.stringify({ ...baseWatermarkParams, has_audio: "yes" }),
        ],
      ],
      [
        "audio_fade",
        baseFadeParams,
        [
          "{bad",
          "",
          JSON.stringify({ ...baseFadeParams, fade_in_ms: -1 }),
          JSON.stringify({ ...baseFadeParams, fade_in_ms: 0, fade_out_ms: 0 }),
          JSON.stringify({ ...baseFadeParams, fade_in_ms: 50 }),
          JSON.stringify({ ...baseFadeParams, fade_out_ms: 99 }),
          JSON.stringify({ ...baseFadeParams, fade_in_ms: 5000, fade_out_ms: 4000 }),
          JSON.stringify({ ...baseFadeParams, curve: "exp" }),
          JSON.stringify({ ...baseFadeParams, source_duration_ms: 80 }),
          JSON.stringify({ ...baseFadeParams, output_format: "aac" }),
        ],
      ],
    ];
    for (const [operation, params, invalidPayloads] of cases) {
      const base = makeDerivation(operation, params);
      for (const payload of invalidPayloads) {
        expect(resolveDerivationParameterRows({ ...base, params_json: payload }, messages).ok).toBe(
          false,
        );
      }
    }
  });
});
