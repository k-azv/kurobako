import { act, type ComponentProps } from "react";
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { DerivedImageEditTarget } from "@/components/shared/workspaceContracts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { setLocaleForTest } from "@/lib/i18n";
import { Assets, type NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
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
      expect(toolIDs).toEqual(["viewer-grid-toggle", "viewer-edit-button", "另存为"]);
      const editBtn = view.byTestID<HTMLButtonElement>("viewer-edit-button");
      expect(editBtn.disabled).toBe(false);
      await click(editBtn);
      await waitFor(() => Boolean(view.queryTestID("viewer-edit-angle")), "edit menu opened");
      const editMenuIDs = Array.from(
        view.byTestID("viewer-edit-menu").querySelectorAll('[role="menuitem"]'),
      ).map((item) => item.getAttribute("data-testid"));
      expect(editMenuIDs).toEqual([
        "viewer-edit-crop",
        "viewer-edit-annotate",
        "viewer-edit-inpaint",
        "viewer-edit-angle",
      ]);
      const expectedTarget = {
        mode: "angle" as const,
        sourceNodeID: "node-src",
        sourceAssetID: "asset-v1",
        media: v1.media!,
      };
      await click(view.byTestID("viewer-edit-angle"));
      expect(targets).toHaveLength(1);
      expect(targets[0]).toMatchObject(expectedTarget);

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
      await waitFor(() => Boolean(view.queryTestID("viewer-stage-edit")), "stage menu open");
      const editSubTrigger = view.byTestID("viewer-stage-edit");
      await act(async () => {
        editSubTrigger.focus();
      });
      await pressKey(editSubTrigger, "ArrowRight");
      await waitFor(() => Boolean(view.queryTestID("viewer-stage-angle")), "edit submenu open");
      const submenuIDs = Array.from(
        view.byTestID("viewer-stage-edit-menu").querySelectorAll('[role="menuitem"]'),
      ).map((item) => item.getAttribute("data-testid"));
      expect(submenuIDs).toEqual([
        "viewer-stage-crop",
        "viewer-stage-annotate",
        "viewer-stage-inpaint",
        "viewer-stage-angle",
      ]);
      const stageAngle = view.byTestID("viewer-stage-angle");
      expect(stageAngle.textContent).toContain("改变视角");
      expect(stageAngle.hasAttribute("data-disabled")).toBe(false);
      await click(stageAngle);
      expect(targets).toHaveLength(2);
      expect(targets[1]).toMatchObject(expectedTarget);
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
      expect(gridView.queryTestID("viewer-edit-button")).toBeNull();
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
        expect(otherView.queryTestID("viewer-edit-button")).toBeNull();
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
        expect(otherView.queryTestID("viewer-stage-edit")).toBeNull();
        await otherView.unmount();
      }
    } finally {
      metaSpy.mockRestore();
      derivSpy.mockRestore();
    }
  });
});
