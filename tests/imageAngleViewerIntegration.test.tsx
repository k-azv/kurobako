import { act, type ComponentProps } from "react";
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resolveDerivationParameterRows } from "@/features/media/mediaViewerDerivation";
import { activeMessages, setLocaleForTest } from "@/lib/i18n";
import { Assets, type AssetDerivation, type NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const imagePreview = (name: string, overrides: Partial<ReturnType<typeof makeMediaPreview>> = {}) =>
  makeMediaPreview({
    name,
    media_url: `/media/${encodeURIComponent(name)}.png`,
    mime_type: "image/png",
    size_bytes: 2048,
    width: 1280,
    height: 720,
    has_metadata: false,
    has_derivation: false,
    ...overrides,
  });

const angleVersion = (id: string, num: number, name = `版本${num}`): NodeVersion =>
  makeVersion({
    id,
    version_number: num,
    output_asset_id: `asset-${id}`,
    created_at: num,
    media: imagePreview(name, { media_url: `/media/${id}.png` }),
  });

async function openAngleViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-src",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "image",
        media: imagePreview("原图"),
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

describe("MediaViewer angle entries and image_angle source info", () => {
  test("shows angle orb and stage menu item next to annotate for canvas image nodes including historical quick preview and task-locked, and hides them for library items, non-images, and grid mode", async () => {
    setLocaleForTest("zh-Hans");
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(null);
    try {
      const targets: DerivedImageEditTarget[] = [];
      const onEditImage = mock((target: DerivedImageEditTarget) => {
        targets.push(target);
      });
      const v1 = angleVersion("v1", 1);
      const v2 = angleVersion("v2", 2);
      const view = await openAngleViewer(
        {
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
          media: v1.media!,
          taskLocked: true,
        },
        { onEditImage },
      );
      const toolIDs = Array.from(
        view.byTestID("viewer-stage-tools").querySelectorAll("button"),
      ).map((button) => button.getAttribute("data-testid") ?? button.getAttribute("aria-label"));
      expect(toolIDs).toEqual([
        "viewer-grid-toggle",
        "viewer-crop-button",
        "viewer-annotate-button",
        "viewer-inpaint-button",
        "viewer-angle-button",
        "另存为",
      ]);
      const angleOrb = view.byTestID<HTMLButtonElement>("viewer-angle-button");
      expect(angleOrb.disabled).toBe(false);
      expect(angleOrb.className).toContain("viewer-stage-orb");
      expect(angleOrb.getAttribute("aria-label")).toBe("改变视角");
      const expectedTarget = {
        mode: "angle" as const,
        sourceNodeID: "node-src",
        sourceAssetID: "asset-v1",
        media: v1.media!,
      };
      await click(angleOrb);
      expect(targets).toEqual([expectedTarget]);

      await act(async () => {
        view.byTestID("media-viewer-stage").dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 40,
          }),
        );
      });
      await flushMicrotasks(2);
      const menuIDs = Array.from(
        view.byTestID("viewer-stage-menu").querySelectorAll('[role="menuitem"]'),
      ).map((item) => item.getAttribute("data-testid"));
      expect(menuIDs).toEqual([
        "viewer-stage-export",
        "viewer-stage-crop",
        "viewer-stage-annotate",
        "viewer-stage-inpaint",
        "viewer-stage-angle",
      ]);
      const stageAngle = view.byTestID("viewer-stage-angle");
      expect(stageAngle.textContent).toContain("改变视角");
      expect(stageAngle.hasAttribute("data-disabled")).toBe(false);
      await click(stageAngle);
      expect(targets).toEqual([expectedTarget, expectedTarget]);
      await view.unmount();

      const gridView = await openAngleViewer(
        {
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
          media: v1.media!,
        },
        { onEditImage },
      );
      await click(gridView.byTestID("viewer-grid-toggle"));
      await flushMicrotasks(2);
      expect(gridView.queryTestID("viewer-angle-button")).toBeNull();
      await gridView.unmount();

      for (const ineligible of [
        {
          nodeID: undefined,
          source: "library-item" as const,
          blobID: "blob-1",
          assetID: undefined,
        },
        { nodeID: undefined, source: "project-asset" as const, assetID: "asset-only" },
        { kind: "video" as const, media: imagePreview("vid", { mime_type: "video/mp4" }) },
        { kind: "audio" as const, media: imagePreview("aud", { mime_type: "audio/mpeg" }) },
      ]) {
        const otherView = await openAngleViewer(ineligible, { onEditImage });
        expect(otherView.queryTestID("viewer-angle-button")).toBeNull();
        await act(async () => {
          otherView.byTestID("media-viewer-stage").dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 40,
              clientY: 40,
            }),
          );
        });
        await flushMicrotasks(2);
        expect(otherView.queryTestID("viewer-stage-angle")).toBeNull();
        await otherView.unmount();
      }
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
    }
  });

  test("renders image_angle source info with angle rows, frozen model snapshot, actual output size, resolution, selectable extra prompt and removed source placeholder, without AI controls", async () => {
    setLocaleForTest("zh-Hans");
    const baseParams = {
      azimuth: 45,
      elevation: -20,
      distance: "wide",
      extra_prompt: "保留红色外套\n补全背面细节",
      provider_id: "provider-minimax",
      provider_name: "MiniMax 官方",
      model_id: "MiniMax-H3-Image",
      model_display_name: "MiniMax H3 Image",
      resolution: "2K",
      source_width: 1280,
      source_height: 720,
    };
    const activeDerivation: AssetDerivation = {
      asset_id: "asset-angle",
      project_id: "proj-angle",
      operation: "image_angle",
      params_json: JSON.stringify(baseParams),
      created_at: 20,
      inputs: [
        {
          slot_index: 0,
          role: "source",
          kind: "image",
          name: "分镜原图.png",
          input_asset_id: "asset-origin",
          input_blob_id: "blob-origin",
          removed: false,
        },
      ],
    };
    const metaSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const derivSpy = spyOn(Assets, "getAssetDerivation").mockResolvedValue(activeDerivation);
    const previewSpy = spyOn(Assets, "getMediaPreviews").mockResolvedValue({
      "asset-origin": imagePreview("分镜原图", { media_url: "/media/origin.png" }),
    });
    try {
      const view = await openAngleViewer(
        {
          assetID: "asset-angle",
          metadataOpen: true,
          versionID: "v1",
          selectedVersionID: "v1",
          media: imagePreview("视角结果", {
            width: 640,
            height: 960,
            has_metadata: false,
            has_derivation: true,
          }),
        },
        { onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
      );
      await waitFor(
        () => Boolean(view.queryTestID("viewer-metadata-panel")),
        "angle drawer opened",
      );
      expect(view.byTestID("viewer-metadata-panel").querySelector("header span")?.textContent).toBe(
        "来源信息",
      );
      expect(view.byTestID("viewer-derivation-operation").textContent).toContain("改变观察角度");
      expect(
        view.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent,
      ).toBe("视角参数");
      expect(view.byTestID("viewer-parameter-azimuth").textContent).toContain("水平角度");
      expect(view.byTestID("viewer-parameter-azimuth").textContent).toContain("右转 45°");
      expect(view.byTestID("viewer-parameter-elevation").textContent).toContain("俯仰角度");
      expect(view.byTestID("viewer-parameter-elevation").textContent).toContain("仰拍 20°");
      expect(view.byTestID("viewer-parameter-distance").textContent).toContain("镜头景别");
      expect(view.byTestID("viewer-parameter-distance").textContent).toContain("远景");
      expect(view.byTestID("viewer-parameter-model").textContent).toContain("使用模型");
      expect(view.byTestID("viewer-parameter-model").textContent).toContain(
        "MiniMax H3 Image · MiniMax 官方",
      );
      expect(view.byTestID("viewer-parameter-output_size").textContent).toContain("输出尺寸");
      expect(view.byTestID("viewer-parameter-output_size").textContent).toContain("640×960");
      expect(view.byTestID("viewer-parameter-output_size").textContent).not.toContain("1280×720");
      expect(view.byTestID("viewer-parameter-resolution").textContent).toContain("分辨率档位");
      expect(view.byTestID("viewer-parameter-resolution").textContent).toContain("2K");
      const extra = view.byTestID("viewer-derivation-extra-prompt");
      expect(extra.textContent).toContain("保留红色外套");
      expect(extra.textContent).toContain("补全背面细节");
      expect(extra.className).toContain("select-text");
      expect(view.byTestID("metadata-input-0").textContent).toContain("分镜原图.png");
      expect(view.queryTestID("viewer-apply-config")).toBeNull();
      expect(view.queryTestID("viewer-metadata-model")).toBeNull();
      expect(view.queryTestID("viewer-metadata-prompt")).toBeNull();
      expect(view.queryTestID("viewer-copy-prompt")).toBeNull();
      await view.unmount();

      setLocaleForTest("en");
      derivSpy.mockResolvedValueOnce({
        ...activeDerivation,
        params_json: JSON.stringify({
          ...baseParams,
          azimuth: -30,
          elevation: 0,
          distance: "original",
          extra_prompt: "Keep the coat",
          provider_name: "MiniMax Official",
          model_display_name: "",
          resolution: "4K",
        }),
      });
      const enView = await openAngleViewer({
        assetID: "asset-angle",
        metadataOpen: true,
        media: imagePreview("Angle Result", {
          width: 1024,
          height: 1024,
          has_metadata: false,
          has_derivation: true,
        }),
      });
      await waitFor(() => Boolean(enView.queryTestID("viewer-metadata-panel")), "en angle drawer");
      expect(enView.byTestID("viewer-derivation-operation").textContent).toContain(
        "Change Viewing Angle",
      );
      expect(
        enView.byTestID("viewer-metadata-panel").querySelector("table caption")?.textContent,
      ).toBe("Angle Parameters");
      expect(enView.byTestID("viewer-parameter-azimuth").textContent).toContain("Left 30°");
      expect(enView.byTestID("viewer-parameter-elevation").textContent).toContain("Eye level 0°");
      expect(enView.byTestID("viewer-parameter-distance").textContent).toContain(
        "Keep original framing",
      );
      expect(enView.byTestID("viewer-parameter-model").textContent).toContain(
        "MiniMax-H3-Image · MiniMax Official",
      );
      expect(enView.byTestID("viewer-parameter-output_size").textContent).toContain("1024×1024");
      expect(enView.byTestID("viewer-parameter-resolution").textContent).toContain("4K");
      expect(enView.byTestID("viewer-derivation-extra-prompt").textContent).toContain(
        "Keep the coat",
      );
      await enView.unmount();
      setLocaleForTest("zh-Hans");

      derivSpy.mockResolvedValueOnce({
        ...activeDerivation,
        inputs: [
          {
            slot_index: 0,
            role: "source",
            kind: "image",
            name: "已删除原图.png",
            input_asset_id: "",
            input_blob_id: "",
            removed: true,
          },
        ],
      });
      const removedView = await openAngleViewer({
        assetID: "asset-angle",
        metadataOpen: true,
        media: imagePreview("视角结果", {
          width: 640,
          height: 960,
          has_metadata: false,
          has_derivation: true,
        }),
      });
      await waitFor(
        () => Boolean(removedView.queryTestID("metadata-input-removed-0")),
        "removed source placeholder",
      );
      expect(removedView.byTestID("metadata-input-removed-0").textContent).toContain("已移除");
      expect(removedView.byTestID("viewer-parameter-azimuth").textContent).toContain("右转 45°");
      await removedView.unmount();

      const messages = activeMessages();
      const badValues: Array<Record<string, unknown>> = [
        { ...baseParams, azimuth: 181 },
        { ...baseParams, elevation: -61 },
        { ...baseParams, distance: "macro" },
        { ...baseParams, extra_prompt: 123 },
        { ...baseParams, provider_name: "" },
        { ...baseParams, model_id: "" },
        { ...baseParams, resolution: "8K" },
        { ...baseParams, azimuth: 4.5 },
        { ...baseParams, elevation: "30" },
      ];
      for (const badParams of badValues) {
        const result = resolveDerivationParameterRows(
          { ...activeDerivation, params_json: JSON.stringify(badParams) },
          messages,
          { width: 640, height: 960 },
        );
        expect(result).toEqual({ ok: false, message: messages.viewerMetaParamsParseError() });
      }
      expect(
        resolveDerivationParameterRows({ ...activeDerivation, params_json: "{bad json" }, messages),
      ).toEqual({ ok: false, message: messages.viewerMetaParamsParseError() });
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
      previewSpy.mockRestore();
    }
  });
});
