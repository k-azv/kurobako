import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import type { VideoOverlayTextTarget } from "@/components/shared/videoOverlayText";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, NodeVersion } from "@/mygo";
import { click, pressKey, render, waitFor } from "./helpers/dom";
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

const videoMediaFor = (num: number, durationMs = 10_000) =>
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
  media?: boolean;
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
              duration_ms: 10_000,
              has_metadata: false,
              has_derivation: false,
            }),
    }),
    x: 120,
    y: 80,
    width: 224,
    height: 126,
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

describe("video overlay text dual entry points", () => {
  test("canvas node context menu places overlay-text after mux-audio, exempts task lock, and hides on ineligible nodes", async () => {
    setLocaleForTest("zh-Hans");
    const opened: string[] = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onTrimVideo={noop}
        onMuxAudio={noop}
        onOverlayText={(nodeID) => opened.push(nodeID)}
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

    const sequence = menuSeq("node-context-menu");
    const muxIdx = sequence.indexOf("node-context-mux-audio");
    expect(muxIdx).toBeGreaterThanOrEqual(0);
    expect(sequence[muxIdx + 1]).toBe("node-context-overlay-text");

    const item = view.byTestID("node-context-overlay-text");
    expect(item.getAttribute("aria-disabled")).toBeNull();
    expect(item.textContent).toContain("标题与字幕");
    await click(item);
    expect(opened).toEqual(["vid-1"]);
    await view.unmount();

    const ineligible: CanvasNode[] = [
      makeVideoRecord({ id: "vid-empty", media: false }),
      makeCanvasNode({
        node: makeNode({
          id: "img-1",
          type: "image",
          name: "图",
          current_asset_id: "a-img",
          media: makeMediaPreview({ name: "a.png", media_url: "/media/a.png", mime_type: "image/png" }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "aud-1",
          type: "audio",
          name: "音",
          current_asset_id: "a-aud",
          media: makeMediaPreview({ name: "a.wav", media_url: "/media/a.wav", mime_type: "audio/wav" }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-1", type: "text", name: "文" }),
      }),
    ];

    for (const record of ineligible) {
      const other = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          onTrimVideo={noop}
          onMuxAudio={noop}
          onOverlayText={noop}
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
      expect(other.queryTestID("node-context-overlay-text")).toBeNull();
      await other.unmount();
    }
  });

  test("MediaViewer places overlay-text orb and stage item after mux-audio for history preview version and hides in grid/library/image", async () => {
    setLocaleForTest("zh-Hans");
    const triggered: VideoOverlayTextTarget[] = [];
    const v1 = videoVersionFor(1);
    const v2 = videoVersionFor(2);

    const view = await render(
      <MediaViewer
        value={{
          nodeID: "vid-1",
          assetID: v2.output_asset_id,
          kind: "video",
          media: v2.media!,
          versionID: v1.id,
          selectedVersionID: v2.id,
          versions: [v1, v2],
          taskLocked: true,
        }}
        close={noop}
        exportMedia={noop}
        exportState={{ status: "idle" }}
        onTrimVideo={noop}
        onMuxAudio={noop}
        onOverlayText={(target) => triggered.push(target)}
      />,
    );

    const orbIDs = Array.from(document.querySelectorAll<HTMLElement>(".viewer-stage-orb")).map(
      (el) => el.dataset.testid ?? "",
    );
    const muxOrbIdx = orbIDs.indexOf("viewer-mux-audio-button");
    expect(muxOrbIdx).toBeGreaterThanOrEqual(0);
    expect(orbIDs[muxOrbIdx + 1]).toBe("viewer-overlay-text-button");

    const orb = view.byTestID<HTMLButtonElement>("viewer-overlay-text-button");
    expect(orb.disabled).toBe(false);
    await click(orb);
    expect(triggered).toHaveLength(1);
    expect(triggered[0]).toMatchObject({
      sourceNodeID: "vid-1",
      sourceAssetID: v1.output_asset_id,
    });

    // 右键舞台菜单也包含且紧邻 mux-audio
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-menu")), "stage menu opened");
    const stageIDs = menuSeq("viewer-stage-menu");
    const stageMuxIdx = stageIDs.indexOf("viewer-stage-mux-audio");
    expect(stageMuxIdx).toBeGreaterThanOrEqual(0);
    expect(stageIDs[stageMuxIdx + 1]).toBe("viewer-stage-overlay-text");
    await click(view.byTestID("viewer-stage-overlay-text"));
    expect(triggered).toHaveLength(2);
    expect(triggered[1]?.sourceAssetID).toBe(v1.output_asset_id);

    // 切到网格视图隐藏入口
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => !view.queryTestID("viewer-overlay-text-button"), "hidden in grid view");
    await view.unmount();

    // 资源库独立视频条目与图片视图隐藏入口
    for (const hiddenValue of [
      {
        source: "library-item" as const,
        kind: "video" as const,
        media: videoMediaFor(1),
      },
      {
        nodeID: "img-1",
        assetID: "asset-img-1",
        kind: "image" as const,
        media: makeMediaPreview({ name: "x.png", media_url: "/media/x.png", mime_type: "image/png" }),
      },
    ]) {
      const hiddenView = await render(
        <MediaViewer
          value={hiddenValue}
          close={noop}
          exportMedia={noop}
          exportState={{ status: "idle" }}
          onTrimVideo={noop}
          onMuxAudio={noop}
          onOverlayText={noop}
        />,
      );
      expect(hiddenView.queryTestID("viewer-overlay-text-button")).toBeNull();
      await hiddenView.unmount();
    }
  });
});
