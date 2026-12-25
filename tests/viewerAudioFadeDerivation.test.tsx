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

const audioPreview = (
  name: string,
  overrides: Partial<ReturnType<typeof makeMediaPreview>> = {},
) =>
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

const baseFadeParams = {
  fade_in_ms: 1500,
  fade_out_ms: 0,
  curve: "tri",
  source_duration_ms: 8000,
  output_duration_ms: 8000,
  output_format: "flac",
};

function makeFadeDerivation(overrides: Partial<AssetDerivation> = {}): AssetDerivation {
  return {
    asset_id: "asset-fade",
    project_id: "proj-fade",
    operation: "audio_fade",
    params_json: JSON.stringify(baseFadeParams),
    created_at: 50,
    inputs: [
      {
        slot_index: 0,
        role: "source",
        kind: "audio",
        name: "旁白母带.flac",
        input_asset_id: "asset-audio-src",
        input_blob_id: "blob-audio-src",
        removed: false,
      },
    ],
    ...overrides,
  };
}

async function openFadeViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-fade",
        source: "project-asset",
        assetID: "asset-fade",
        kind: "audio",
        metadataOpen: true,
        media: audioPreview("旁白淡入淡出"),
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

describe("MediaViewer audio_fade source info", () => {
  test("renders audio_fade operation, 4 tabular-nums parameter rows with None for zero side, Source audio label, and hides AI controls", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(makeFadeDerivation());
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-audio-src": audioPreview("旁白母带.flac", {
        media_url: "/media/master.flac",
        mime_type: "audio/flac",
        has_derivation: false,
      }),
    });
    try {
      const view = await openFadeViewer(
        {},
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-derivation-operation")),
        "audio_fade source info ready",
      );
      const panel = view.byTestID("viewer-metadata-panel");
      expect(panel.querySelector("header span")?.textContent).toBe("来源信息");
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("音频淡入淡出");

      const table = panel.querySelector("table");
      expect(table?.className).toContain("tabular-nums");
      expect(table?.querySelector("caption")?.textContent).toBe("淡入淡出参数");
      const rows = Array.from(table?.querySelectorAll("tbody tr") ?? []);
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "viewer-parameter-fade_in",
        "viewer-parameter-fade_out",
        "viewer-parameter-audio_duration",
        "viewer-parameter-output_format",
      ]);
      expect(view.byTestID("viewer-parameter-fade_in").textContent).toBe("淡入时长00:01.5");
      expect(view.byTestID("viewer-parameter-fade_out").textContent).toBe("淡出时长无");
      expect(view.byTestID("viewer-parameter-audio_duration").textContent).toBe("音频时长00:08.0");
      expect(view.byTestID("viewer-parameter-output_format").textContent).toBe("输出格式FLAC");

      const sourceRow = view.byTestID("metadata-input-0");
      expect(sourceRow.querySelector("strong")?.textContent).toBe("旁白母带.flac");
      expect(sourceRow.querySelector("small.font-mono")?.textContent).toBe("原音频");
      expect(sourceRow.querySelector(".media-asset-icon small")).toBeNull();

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

  test("renders millisecond durations, Tier 2 removed audio placeholder, and live locale switching", async () => {
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(
      makeFadeDerivation({
        params_json: JSON.stringify({
          ...baseFadeParams,
          fade_in_ms: 0,
          fade_out_ms: 1250,
          output_duration_ms: 8125,
          output_format: "ogg",
        }),
        inputs: [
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
      }),
    );
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({});
    try {
      const view = await openFadeViewer({ assetID: "asset-fade-removed" });
      await waitFor(
        () => Boolean(view.queryTestID("viewer-parameter-output_format")),
        "removed audio fade panel ready",
      );
      expect(view.byTestID("viewer-parameter-fade_in").textContent).toBe("淡入时长无");
      expect(view.byTestID("viewer-parameter-fade_out").textContent).toBe("淡出时长00:01.250");
      expect(view.byTestID("viewer-parameter-audio_duration").textContent).toBe(
        "音频时长00:08.125",
      );
      expect(view.byTestID("viewer-parameter-output_format").textContent).toBe("输出格式OGG");

      const removedRow = view.byTestID("metadata-input-removed-0");
      expect(removedRow.querySelector("strong")?.textContent).toBe("原音频素材");
      expect(removedRow.querySelector("em")?.textContent).toBe("已移除（不可用）");
      expect(removedRow.querySelector("small")?.textContent).toBe("原音频");

      await act(async () => {
        setLocaleForTest("en");
      });
      await flushMicrotasks(2);

      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("Audio Fade");
      expect(view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent).toBe(
        "Fade Parameters",
      );
      expect(view.byTestID("viewer-parameter-fade_in").textContent).toBe("Fade InNone");
      expect(view.byTestID("viewer-parameter-fade_out").textContent).toBe("Fade Out00:01.250");
      expect(view.byTestID("viewer-parameter-audio_duration").textContent).toBe(
        "Audio Duration00:08.125",
      );
      expect(view.byTestID("viewer-parameter-output_format").textContent).toBe("Output FormatOGG");
      expect(removedRow.querySelector("strong")?.textContent).toBe("Source audio");
      expect(removedRow.querySelector("small")?.textContent).toBe("Source audio");
      await view.unmount();
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });

  test("rejects malformed, inconsistent, or out-of-range audio_fade params", () => {
    const messages = activeMessages();
    const base = makeFadeDerivation();
    const invalidPayloads = [
      "{bad",
      "",
      JSON.stringify({ ...baseFadeParams, fade_in_ms: -1 }),
      JSON.stringify({ ...baseFadeParams, fade_in_ms: 0, fade_out_ms: 0 }),
      JSON.stringify({ ...baseFadeParams, fade_in_ms: 50 }),
      JSON.stringify({ ...baseFadeParams, fade_out_ms: 99 }),
      JSON.stringify({ ...baseFadeParams, fade_in_ms: 5000, fade_out_ms: 4000 }),
      JSON.stringify({ ...baseFadeParams, curve: "exp" }),
      JSON.stringify({ ...baseFadeParams, source_duration_ms: 80 }),
      JSON.stringify({ ...baseFadeParams, output_duration_ms: 0 }),
      JSON.stringify({ ...baseFadeParams, output_format: "aac" }),
    ];
    for (const payload of invalidPayloads) {
      const result = resolveDerivationParameterRows({ ...base, params_json: payload }, messages);
      expect(result.ok).toBe(false);
    }
  });
});
