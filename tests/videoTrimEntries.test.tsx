import { afterEach, describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { VideoTrimTarget } from "@/components/shared/videoTrim";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
  canvasStore.getState().reset();
});

const noop = () => {};
const anchor = menuPointAnchor(24, 32);

const menuBaseProps = {
  onClose: noop,
  onAdd: noop,
  onImportLocal: noop,
  onFitView: noop,
  onPreview: noop,
  extractFrame: { onExtractFrame: noop, getVideoTimeMs: () => 0 },
  onCrop: noop,
  onAnnotate: noop,
  onInpaint: noop,
  onAngle: noop,
  onMetadata: noop,
  onReplace: noop,
  onExport: noop,
  onSaveLibrary: noop,
  onSavePrompt: noop,
  onEditText: noop,
  onRename: noop,
  onCopyNodes: noop,
  onPasteAtPoint: noop,
  onDeleteNodes: noop,
  onDeleteSelection: noop,
  onExportSelection: noop,
  onDisconnect: noop,
};

const videoMediaFor = (num: number, durationMs = 12_000) =>
  makeMediaPreview({
    name: `镜头视频 V${num}.mp4`,
    media_url: `/media/video-v${num}.mp4`,
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: durationMs,
    fps: 24,
    size_bytes: 2048,
  });

const videoVersionFor = (num: number): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: "vid-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: videoMediaFor(num),
  });

const makeVideoRecord = (overrides?: {
  id?: string;
  currentAssetID?: string;
  mediaURL?: string;
  hasMetadata?: boolean;
  hasDerivation?: boolean;
  media?: boolean;
  positionX?: number;
  positionY?: number;
  width?: number;
  height?: number;
}): CanvasNode =>
  makeCanvasNode({
    node: makeNode({
      id: overrides?.id ?? "vid-1",
      type: "video",
      name: "镜头视频",
      type_locked: true,
      current_asset_id: overrides?.currentAssetID ?? "asset-vid-1",
      media:
        overrides?.media === false
          ? undefined
          : makeMediaPreview({
              name: "clip.mp4",
              media_url: overrides?.mediaURL ?? "/media/clip.mp4",
              mime_type: "video/mp4",
              width: 1280,
              height: 720,
              duration_ms: 10000,
              has_metadata: overrides?.hasMetadata ?? false,
              has_derivation: overrides?.hasDerivation ?? false,
            }),
    }),
    x: overrides?.positionX ?? 120,
    y: overrides?.positionY ?? 80,
    width: overrides?.width ?? 224,
    height: overrides?.height ?? 126,
    z_index: 1,
  });

const menuSeq = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((entry) =>
    entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
  );

describe("video trim dual entry points", () => {
  test("canvas node context menu places trim-video adjacent to extract-frame, exempts task lock, and hides it on ineligible nodes", async () => {
    setLocaleForTest("zh-Hans");
    const trimmed: string[] = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onTrimVideo={(nodeID) => trimmed.push(nodeID)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "vid-1",
          selectedIDs: ["vid-1"],
          taskLocked: true,
        }}
        record={makeVideoRecord()}
      />,
    );
    await flushMicrotasks(2);

    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-extract-frame",
      "node-context-trim-video",
      "separator",
      "node-context-copy",
      "node-context-rename",
      "node-context-replace",
      "separator",
      "node-context-save-library",
      "node-context-export",
      "separator",
      "node-context-delete",
    ]);

    const trimItem = view.byTestID("node-context-trim-video");
    expect(trimItem.textContent).toContain("截取视频片段");
    expect(trimItem.hasAttribute("data-disabled")).toBe(false);
    await click(trimItem);
    expect(trimmed).toEqual(["vid-1"]);
    await view.unmount();

    const ineligibleRecords: CanvasNode[] = [
      makeVideoRecord({ id: "vid-empty", media: false }),
      makeVideoRecord({ id: "vid-no-asset", currentAssetID: "" }),
      makeVideoRecord({ id: "vid-no-url", mediaURL: "" }),
      makeCanvasNode({
        node: makeNode({
          id: "img-1",
          type: "image",
          name: "静帧",
          current_asset_id: "asset-img-1",
          media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "aud-1",
          type: "audio",
          name: "配音",
          current_asset_id: "asset-aud-1",
          media: makeMediaPreview({
            name: "voice.mp3",
            media_url: "/media/voice.mp3",
            mime_type: "audio/mpeg",
          }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-1", type: "text", name: "剧本", text_body: "第一场" }),
      }),
    ];
    for (const record of ineligibleRecords) {
      const other = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          onTrimVideo={(nodeID) => trimmed.push(nodeID)}
          menu={{
            kind: "node",
            anchor,
            returnFocus: null,
            nodeID: record.node.id,
            selectedIDs: [record.node.id],
            taskLocked: false,
          }}
          record={record}
        />,
      );
      await flushMicrotasks(2);
      expect(other.queryTestID("node-context-trim-video")).toBeNull();
      await other.unmount();
    }

    // Derived video_trim node shows Source Info and hides Save Prompt
    const derivedView = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onTrimVideo={(nodeID) => trimmed.push(nodeID)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "vid-derived",
          selectedIDs: ["vid-derived"],
          taskLocked: false,
        }}
        record={makeVideoRecord({ id: "vid-derived", hasMetadata: false, hasDerivation: true })}
      />,
    );
    await flushMicrotasks(2);
    expect(derivedView.byTestID("node-context-metadata").textContent).toContain("来源信息");
    expect(derivedView.queryTestID("node-context-save-prompt")).toBeNull();
    await derivedView.unmount();
  });

  test("MediaViewer shows trim orb and stage menu item for single canvas video (locking history preview version) and hides them in grid/library/image", async () => {
    const requested: VideoTrimTarget[] = [];
    const base: ComponentProps<typeof MediaViewer>["value"] = {
      nodeID: "vid-1",
      source: "project-asset",
      assetID: "asset-v1",
      kind: "video",
      media: videoMediaFor(1),
      versionID: "v1",
      selectedVersionID: "v2",
      versions: [videoVersionFor(1), videoVersionFor(2)],
      taskLocked: true,
    };

    const view = await render(
      <MediaViewer
        value={base}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onTrimVideo={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);

    const orb = view.byTestID<HTMLButtonElement>("viewer-trim-video-button");
    expect(orb.disabled).toBe(false);
    await click(orb);
    expect(requested).toEqual([
      {
        sourceNodeID: "vid-1",
        sourceAssetID: "asset-v1",
        media: videoMediaFor(1),
      },
    ]);

    // Stage context menu item
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-menu")), "stage menu opened");
    const stageTrim = view.byTestID("viewer-stage-trim-video");
    expect(stageTrim.textContent).toContain("截取视频片段");
    await click(stageTrim);
    expect(requested).toHaveLength(2);
    expect(requested[1]?.sourceAssetID).toBe("asset-v1");

    // Grid view hides trim orb
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-trim-video-button")).toBeNull();
    await view.unmount();

    // Standalone library video hides trim orb
    await cleanupDom();
    const standalone = await render(
      <MediaViewer
        value={{ ...base, nodeID: undefined, versionID: undefined, versions: undefined }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onTrimVideo={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);
    expect(standalone.queryTestID("viewer-trim-video-button")).toBeNull();
    await standalone.unmount();

    // Image hides trim orb
    await cleanupDom();
    const imageView = await render(
      <MediaViewer
        value={{
          ...base,
          kind: "image",
          media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
          versionID: undefined,
          versions: undefined,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onTrimVideo={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);
    expect(imageView.queryTestID("viewer-trim-video-button")).toBeNull();
    await imageView.unmount();
  });
});
