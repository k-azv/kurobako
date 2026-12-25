import { act, type ComponentProps } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resolveDerivationParameterRows } from "@/features/media/mediaViewerDerivation";
import { formatFrameTimestampMillis } from "@/lib/formatters";
import { activeMessages, setLocaleForTest } from "@/lib/i18n";
import { Assets, type AssetDerivation } from "@/mygo";
import { cleanupDom, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeMediaPreview } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const POSTER_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8xQAAAAASUVORK5CYII=";

const framePreview = (
  name: string,
  overrides: Partial<ReturnType<typeof makeMediaPreview>> = {},
) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.png`,
    mime_type: "image/png",
    size_bytes: 2048,
    width: 1080,
    height: 1920,
    has_metadata: false,
    has_derivation: true,
    ...overrides,
  });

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
    duration_ms: 65000,
    has_metadata: false,
    has_derivation: false,
    ...overrides,
  });

const baseFrameParams = {
  mode: "current",
  timestamp_ms: 2400,
  duration_ms: 65000,
  source_width: 1920,
  source_height: 1080,
  output_width: 1080,
  output_height: 1920,
};

function makeFrameDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-frame",
    project_id: "proj-frame",
    operation: "video_extract_frame",
    params_json: JSON.stringify(baseFrameParams),
    created_at: 30,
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

async function openDerivationViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-frame",
        source: "project-asset",
        assetID: "asset-frame",
        kind: "image",
        metadataOpen: true,
        media: framePreview("抽帧结果"),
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

describe("formatFrameTimestampMillis", () => {
  test("formats fixed millisecond precision with mm:ss.SSS and hh:mm:ss.SSS past one hour", () => {
    for (const locale of ["zh-Hans", "en"]) {
      setLocaleForTest(locale);
      expect(formatFrameTimestampMillis(0)).toBe("00:00.000");
      expect(formatFrameTimestampMillis(2400)).toBe("00:02.400");
      expect(formatFrameTimestampMillis(59999)).toBe("00:59.999");
      expect(formatFrameTimestampMillis(3_600_000)).toBe("01:00:00.000");
      expect(formatFrameTimestampMillis(3_723_456)).toBe("01:02:03.456");
      expect(formatFrameTimestampMillis(-100)).toBe("00:00.000");
      expect(formatFrameTimestampMillis(Number.NaN)).toBe("00:00.000");
    }
  });
});

describe("MediaViewer video_extract_frame source info", () => {
  test("renders video_extract_frame operation, 5 tabular-nums parameter rows for current mode, and no AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeFrameDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: POSTER_DATA_URL,
      }),
    });
    try {
      const view = await openDerivationViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "derivation panel ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").querySelector("span")?.textContent).toBe(
        "处理方式",
      );
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("视频抽帧");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("抽帧参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-frame_mode",
        "viewer-parameter-timestamp_ms",
        "viewer-parameter-output_size",
        "viewer-parameter-source_video_size",
        "viewer-parameter-source_duration",
      ]);
      expect(view.byTestID("viewer-parameter-frame_mode").textContent).toBe("抽帧方式当前帧");
      expect(view.byTestID("viewer-parameter-timestamp_ms").textContent).toBe(
        "提取时间点00:02.400",
      );
      expect(view.byTestID("viewer-parameter-output_size").textContent).toBe("输出尺寸1080×1920");
      expect(view.byTestID("viewer-parameter-source_video_size").textContent).toBe(
        "源视频尺寸1920×1080",
      );
      expect(view.byTestID("viewer-parameter-source_duration").textContent).toBe("源视频时长1:05");

      expect(view.queryTestID("viewer-metadata-model")).toBeNull();
      expect(view.queryTestID("viewer-metadata-provider")).toBeNull();
      expect(view.queryTestID("viewer-metadata-mode")).toBeNull();
      expect(view.queryTestID("viewer-metadata-prompt")).toBeNull();
      expect(view.queryTestID("viewer-copy-prompt")).toBeNull();
      expect(view.queryTestID("viewer-raw-info")).toBeNull();
      expect(view.queryTestID("viewer-apply-config")).toBeNull();
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("distinguishes video source visuals, fallback name, role label, and Tier 2 removed placeholder without regressing image sources", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeFrameDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-video-src": videoPreview("镜头一.mp4", {
        media_url: "/media/shot1.mp4",
        thumbnail_url: POSTER_DATA_URL,
      }),
    });
    try {
      const posterView = await openDerivationViewer({});
      await waitFor(
        () => Boolean(posterView.queryTestID("metadata-input-0")?.querySelector("img")),
        "video poster row",
      );
      const posterRow = posterView.byTestID("metadata-input-0");
      expect(posterRow.querySelector("img")?.getAttribute("src")).toBe(POSTER_DATA_URL);
      expect(posterRow.querySelector("strong")?.textContent).toBe("镜头一.mp4");
      expect(posterRow.querySelector("small")?.textContent).toBe("原视频");
      await posterView.unmount();

      derivSpy.mockResolvedValueOnce(
        makeFrameDerivation({
          inputs: [
            {
              slot_index: 0,
              role: "source",
              kind: "video",
              name: "",
              input_asset_id: "asset-video-noposter",
              input_blob_id: "blob-video-noposter",
              removed: false,
            },
          ],
        }),
      );
      previewSpy.mockResolvedValueOnce({
        "asset-video-noposter": videoPreview("", {
          media_url: "/media/shot1.mp4",
          thumbnail_url: undefined,
        }),
      });
      const fallbackView = await openDerivationViewer({});
      await waitFor(
        () => Boolean(fallbackView.queryTestID("metadata-input-0")?.querySelector("video")),
        "video fallback row",
      );
      const fallbackRow = fallbackView.byTestID("metadata-input-0");
      expect(fallbackRow.querySelector("video")?.getAttribute("src")).toBe("/media/shot1.mp4");
      expect(fallbackRow.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(fallbackRow.querySelector("small")?.textContent).toBe("原视频");
      await fallbackView.unmount();

      derivSpy.mockResolvedValueOnce(
        makeFrameDerivation({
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
      const removedView = await openDerivationViewer({});
      await waitFor(
        () => Boolean(removedView.queryTestID("metadata-input-removed-0")),
        "removed video source row",
      );
      const removedRow = removedView.byTestID("metadata-input-removed-0");
      expect(removedRow.querySelector("img")).toBeNull();
      expect(removedRow.querySelector("video")).toBeNull();
      expect(removedRow.querySelector("svg")).not.toBeNull();
      expect(removedRow.querySelector("strong")?.textContent).toBe("原视频素材");
      expect(removedRow.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedRow.querySelector("small")?.textContent).toBe("原视频");
      await removedView.unmount();

      derivSpy.mockResolvedValueOnce({
        asset_id: "asset-crop",
        project_id: "proj-frame",
        operation: "image_crop",
        params_json: JSON.stringify({
          x: 0,
          y: 0,
          width: 640,
          height: 360,
          source_width: 1280,
          source_height: 720,
          aspect_ratio: "free",
        }),
        created_at: 31,
        inputs: [
          {
            slot_index: 0,
            role: "source",
            kind: "image",
            name: "",
            input_asset_id: "asset-img-src",
            input_blob_id: "blob-img-src",
            removed: false,
          },
        ],
      });
      previewSpy.mockResolvedValueOnce({
        "asset-img-src": framePreview("", { media_url: POSTER_DATA_URL, has_derivation: false }),
      });
      const imageView = await openDerivationViewer({ assetID: "asset-crop" });
      await waitFor(
        () => Boolean(imageView.queryTestID("metadata-input-0")?.querySelector("img")),
        "image source row",
      );
      const imageRow = imageView.byTestID("metadata-input-0");
      expect(imageRow.querySelector("img")?.getAttribute("src")).toBe(POSTER_DATA_URL);
      expect(imageRow.querySelector("strong")?.textContent).toBe("原图素材");
      expect(imageRow.querySelector("small")?.textContent).toBe("原图");
      await imageView.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("renders first and last modes and re-renders all derivation labels on live locale switch", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeFrameDerivation({
        params_json: JSON.stringify({
          ...baseFrameParams,
          mode: "first",
          timestamp_ms: 0,
        }),
      }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      const firstView = await openDerivationViewer({ assetID: "asset-frame-first" });
      await waitFor(
        () => Boolean(firstView.queryTestID("viewer-parameter-frame_mode")),
        "first mode panel ready",
      );
      expect(firstView.byTestID("viewer-parameter-frame_mode").textContent).toBe("抽帧方式首帧");
      expect(firstView.byTestID("viewer-parameter-timestamp_ms").textContent).toBe(
        "提取时间点00:00.000",
      );
      await firstView.unmount();

      derivSpy.mockResolvedValueOnce(
        makeFrameDerivation({
          asset_id: "asset-frame-last",
          params_json: JSON.stringify({
            ...baseFrameParams,
            mode: "last",
            timestamp_ms: 3_723_456,
            duration_ms: 3_724_000,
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
      const lastView = await openDerivationViewer({ assetID: "asset-frame-last" });
      await waitFor(
        () => Boolean(lastView.queryTestID("viewer-parameter-frame_mode")),
        "last mode panel ready",
      );
      expect(lastView.byTestID("viewer-parameter-frame_mode").textContent).toBe("抽帧方式尾帧");
      expect(lastView.byTestID("viewer-parameter-timestamp_ms").textContent).toBe(
        "提取时间点01:02:03.456",
      );
      expect(lastView.byTestID("viewer-parameter-source_duration").textContent).toBe(
        "源视频时长1:02:04",
      );

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      const panel = lastView.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("Source Info");
      expect(lastView.byTestID("viewer-derivation-operation").querySelector("span")?.textContent).toBe(
        "Operation",
      );
      expect(lastView.byTestID("viewer-derivation-operation").textContent).toContain(
        "Extract Video Frame",
      );
      expect(panel.querySelector("table caption")?.textContent).toBe("Frame Extraction Parameters");
      expect(lastView.byTestID("viewer-parameter-frame_mode").textContent).toBe(
        "Frame ModeLast Frame",
      );
      expect(lastView.byTestID("viewer-parameter-timestamp_ms").textContent).toBe(
        "Timestamp01:02:03.456",
      );
      expect(lastView.byTestID("viewer-parameter-output_size").textContent).toBe(
        "Output Size1080×1920",
      );
      expect(lastView.byTestID("viewer-parameter-source_video_size").textContent).toBe(
        "Source Video Size1920×1080",
      );
      expect(lastView.byTestID("viewer-parameter-source_duration").textContent).toBe(
        "Source Duration1:02:04",
      );
      const removedRow = lastView.byTestID("metadata-input-removed-0");
      expect(removedRow.querySelector("strong")?.textContent).toBe("Source video");
      expect(removedRow.querySelector("em")?.textContent).toBe("Removed (unavailable)");
      expect(removedRow.querySelector("small")?.textContent).toBe("Source video");
      await lastView.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("shows parameter parse error alert for invalid, missing, or out-of-range video_extract_frame params", async () => {
    const messages = activeMessages();
    const derivation = makeFrameDerivation();
    const invalidPayloads: string[] = [
      "{bad json",
      "",
      JSON.stringify({ ...baseFrameParams, mode: "middle" }),
      JSON.stringify({ ...baseFrameParams, duration_ms: 0 }),
      JSON.stringify({ ...baseFrameParams, timestamp_ms: -1 }),
      JSON.stringify({ ...baseFrameParams, timestamp_ms: 65001 }),
      JSON.stringify({ ...baseFrameParams, mode: "first", timestamp_ms: 100 }),
      JSON.stringify({ ...baseFrameParams, source_width: 0 }),
      JSON.stringify({ ...baseFrameParams, source_height: 1080.5 }),
      JSON.stringify({ ...baseFrameParams, output_width: undefined }),
      JSON.stringify({ ...baseFrameParams, output_height: -1920 }),
    ];
    for (const badJSON of invalidPayloads) {
      expect(resolveDerivationParameterRows({ ...derivation, params_json: badJSON }, messages)).toEqual(
        { ok: false, message: messages.viewerMetaParamsParseError() },
      );
    }

    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeFrameDerivation({ asset_id: "asset-frame-bad", params_json: "{bad json" }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      const view = await openDerivationViewer({ assetID: "asset-frame-bad" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-params-error")),
        "invalid params error alert",
      );
      const alert = view.byTestID("viewer-params-error");
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toBe(messages.viewerMetaParamsParseError());
      expect(view.byTestID("viewer-metadata-panel").querySelector("table")).toBeNull();
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });
});
