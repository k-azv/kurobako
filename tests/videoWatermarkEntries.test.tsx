import { describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { VideoWatermarkTarget } from "@/components/shared/videoWatermark";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { MediaViewer } from "@/features/media/MediaViewer";
import type { NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const videoMedia = (name = "镜头一.mp4", url = "/media/v1.mp4") =>
  makeMediaPreview({
    name,
    media_url: url,
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: 4000,
    has_metadata: false,
    has_derivation: false,
  });

async function renderNodeActionBar(
  type: "video" | "image" | "audio",
  withMedia: boolean,
  taskLocked = false,
) {
  await cleanupDom();
  const opened: string[] = [];
  const node: CanvasFlowNode = {
    id: `node-${type}`,
    type,
    position: { x: 120, y: 120 },
    selected: true,
    data: {
      name: `节点-${type}`,
      currentAssetID: withMedia ? `asset-${type}` : "",
      media: withMedia ? videoMedia() : null,
      taskLocked,
      layoutWidth: 224,
      layoutHeight: 126,
      revision: 0,
      versionCount: 0,
      selectedVersionID: "",
    },
  } as CanvasFlowNode;
  const view = await render(
    <NodeActionBar
      node={node}
      anchor={{
        nodeID: node.id,
        type,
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
      onPreview={() => {}}
      onExport={() => {}}
      onOpenImageEdit={() => {}}
      onTrimVideo={() => {}}
      onSpeedVideo={() => {}}
      onMuxAudio={() => {}}
      onOverlayText={() => {}}
      onWatermarkVideo={(id) => opened.push(id)}
      onFadeAudio={() => {}}
      onExtractFrame={() => {}}
      getVideoTimeMs={() => 0}
    />,
  );
  await flushMicrotasks(2);
  return { view, opened };
}

async function renderViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const requested: VideoWatermarkTarget[] = [];
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "node-v1",
        source: "project-asset",
        assetID: "asset-v2",
        kind: "video",
        media: videoMedia("V2", "/media/v2.mp4"),
        ...value,
      }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      onMuxAudio={() => {}}
      onWatermarkVideo={(target) => requested.push(target)}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return { view, requested };
}

describe("video_overlay_watermark entries", () => {
  test("canvas NodeActionBar shows watermark inside Edit dropdown only on ready video nodes (exempt from task lock)", async () => {
    const ready = await renderNodeActionBar("video", true, true);
    await click(ready.view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(ready.view.queryTestID("node-action-bar-watermark-video")),
      "watermark item visible",
    );
    await click(ready.view.byTestID("node-action-bar-watermark-video"));
    expect(ready.opened).toEqual(["node-video"]);
    await ready.view.unmount();

    for (const [type, hasMedia] of [
      ["image", true],
      ["audio", true],
    ] as const) {
      const other = await renderNodeActionBar(type, hasMedia, false);
      await click(other.view.byTestID("node-action-bar-edit"));
      await waitFor(
        () => Boolean(other.view.queryTestID("node-action-bar-edit-menu")),
        "other edit menu open",
      );
      expect(other.view.queryTestID("node-action-bar-watermark-video")).toBeNull();
      await other.view.unmount();
    }
  });

  test("viewer exposes toolbar & stage menu entry for single canvas video including historical versions, hidden in grid and library", async () => {
    const v1: NodeVersion = makeVersion({
      id: "ver-1",
      node_id: "node-v1",
      version_number: 1,
      output_asset_id: "asset-v1",
      media: videoMedia("V1", "/media/v1.mp4"),
    });
    const v2: NodeVersion = makeVersion({
      id: "ver-2",
      node_id: "node-v1",
      version_number: 2,
      output_asset_id: "asset-v2",
      media: videoMedia("V2", "/media/v2.mp4"),
    });
    const { view, requested } = await renderViewer({
      versionID: "ver-1",
      selectedVersionID: "ver-2",
      versions: [v1, v2],
      taskLocked: true,
    });
    await click(view.byTestID("viewer-edit-button"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-edit-watermark-video")),
      "viewer edit watermark visible",
    );
    await click(view.byTestID("viewer-edit-watermark-video"));
    expect(requested).toHaveLength(1);
    expect(requested[0]?.sourceNodeID).toBe("node-v1");
    expect(requested[0]?.sourceAssetID).toBe("asset-v1");
    expect(requested[0]?.media.name).toBe("V1");

    // Open stage context menu -> Edit submenu -> watermark
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 200,
          clientY: 200,
        }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-edit")),
      "stage menu edit trigger visible",
    );
    const editSubTrigger = view.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-watermark-video")),
      "stage menu watermark item visible",
    );
    await click(view.byTestID("viewer-stage-watermark-video"));
    expect(requested).toHaveLength(2);

    // Switch to grid view: edit dropdown hides
    await click(view.byTestID("viewer-grid-toggle"));
    expect(view.queryTestID("viewer-edit-button")).toBeNull();
    await view.unmount();

    // Library standalone video (no nodeID): hidden
    const standalone = await renderViewer({ nodeID: undefined, source: "library-item" });
    expect(standalone.view.queryTestID("viewer-edit-button")).toBeNull();
    await standalone.view.unmount();
  });
});
