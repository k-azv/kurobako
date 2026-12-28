import { act, type ComponentProps } from "react";
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { setLocaleForTest } from "@/lib/i18n";
import { Assets, type NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, render } from "./helpers/dom";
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

describe("MediaViewer angle entries", () => {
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
});
