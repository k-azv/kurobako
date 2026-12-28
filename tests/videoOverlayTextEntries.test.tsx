import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import type { VideoOverlayTextTarget } from "@/components/shared/videoOverlayText";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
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
  test("canvas NodeActionBar places overlay-text inside Edit dropdown and exempts task lock", async () => {
    setLocaleForTest("zh-Hans");
    const opened: string[] = [];
    const record = makeVideoRecord();
    const videoFlowNode: CanvasFlowNode = {
      id: record.node.id,
      type: "video",
      position: { x: record.x, y: record.y },
      selected: true,
      data: {
        name: record.node.name,
        currentAssetID: record.node.current_asset_id,
        media: record.node.media ?? null,
        taskLocked: true,
        layoutWidth: record.width,
        layoutHeight: record.height,
        revision: 0,
        versionCount: 0,
        selectedVersionID: "",
      },
    } as CanvasFlowNode;

    const view = await render(
      <NodeActionBar
        node={videoFlowNode}
        anchor={{
          nodeID: record.node.id,
          type: "video",
          x: 120,
          y: 120,
          width: 224,
          height: 126,
          right: 344,
          bottom: 246,
          centerX: 232,
          centerY: 183,
          nameTop: 97,
          bottomHudInset: 72,
        }}
        configurationNode={null}
        exportBusy={false}
        onPreview={noop}
        onExport={noop}
        onOpenImageEdit={noop}
        onTrimVideo={noop}
        onSpeedVideo={noop}
        onMuxAudio={noop}
        onOverlayText={(nodeID) => opened.push(nodeID)}
        onWatermarkVideo={noop}
        onFadeAudio={noop}
        onExtractFrame={noop}
        getVideoTimeMs={() => 0}
      />,
    );

    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-overlay-text")),
      "overlay-text action bar item opened",
    );
    const sequence = menuSeq("node-action-bar-edit-menu");
    expect(sequence).toEqual([
      "node-action-bar-trim-video",
      "node-action-bar-speed-video",
      "node-action-bar-mux-audio",
      "separator",
      "node-action-bar-overlay-text",
      "node-action-bar-watermark-video",
    ]);

    const item = view.byTestID("node-action-bar-overlay-text");
    expect(item.getAttribute("aria-disabled")).toBeNull();
    expect(item.textContent).toContain("标题与字幕");
    await click(item);
    expect(opened).toEqual(["vid-1"]);
    await view.unmount();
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

    await click(view.byTestID("viewer-edit-button"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-edit-overlay-text")),
      "viewer edit menu open",
    );
    const editSeq = menuSeq("viewer-edit-menu");
    expect(editSeq).toEqual([
      "viewer-edit-trim-video",
      "viewer-edit-mux-audio",
      "separator",
      "viewer-edit-overlay-text",
    ]);
    await click(view.byTestID("viewer-edit-overlay-text"));
    expect(triggered).toHaveLength(1);
    expect(triggered[0]).toMatchObject({
      sourceNodeID: "vid-1",
      sourceAssetID: v1.output_asset_id,
    });

    // 右键舞台菜单的「编辑」子菜单包含 overlay-text
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-edit")), "stage menu opened");
    const editSubTrigger = view.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-overlay-text")), "submenu opened");
    await click(view.byTestID("viewer-stage-overlay-text"));
    expect(triggered).toHaveLength(2);
    expect(triggered[1]?.sourceAssetID).toBe(v1.output_asset_id);

    // 切到网格视图隐藏入口
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => !view.queryTestID("viewer-edit-button"), "hidden in grid view");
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
      expect(hiddenView.queryTestID("viewer-edit-button")).toBeNull();
      await hiddenView.unmount();
    }
  });
});
