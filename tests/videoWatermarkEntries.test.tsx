import { describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { menuPointAnchor } from "@/components/ui/menu";
import type { VideoWatermarkTarget } from "@/components/shared/videoWatermark";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { MediaViewer } from "@/features/media/MediaViewer";
import type { NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeVersion } from "./helpers/factories";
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

async function renderNodeMenu(
  type: "video" | "image" | "audio" | "text",
  withMedia: boolean,
  taskLocked = false,
) {
  await cleanupDom();
  const opened: string[] = [];
  const node = makeNode({
    id: `node-${type}`,
    project_id: "proj-1",
    type,
    name: `节点-${type}`,
    current_asset_id: withMedia ? `asset-${type}` : "",
    media: withMedia ? videoMedia() : undefined,
  });
  const record = makeCanvasNode({ node });
  const view = await render(
    <CanvasContextMenu
      menu={{
        kind: "node",
        anchor: menuPointAnchor(120, 120),
        returnFocus: null,
        nodeID: node.id,
        selectedIDs: [node.id],
        taskLocked,
      }}
      record={record}
      onClose={() => {}}
      onAdd={() => {}}
      onImportLocal={() => {}}
      onFitView={() => {}}
      onPreview={() => {}}
      extractFrame={{ onExtractFrame: () => {}, getVideoTimeMs: () => 0 }}
      onMuxAudio={() => {}}
      onWatermarkVideo={(id) => opened.push(id)}
      onCrop={() => {}}
      onAnnotate={() => {}}
      onInpaint={() => {}}
      onAngle={() => {}}
      onMetadata={() => {}}
      onReplace={() => {}}
      onExport={() => {}}
      onSaveLibrary={() => {}}
      onSavePrompt={() => {}}
      onEditText={() => {}}
      onRename={() => {}}
      onCopyNodes={() => {}}
      onPasteAtPoint={() => {}}
      onDeleteNodes={() => {}}
      onDeleteSelection={() => {}}
      onExportSelection={() => {}}
      onDisconnect={() => {}}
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
  test("canvas node menu shows watermark right after mux only on ready video nodes (exempt from task lock)", async () => {
    const ready = await renderNodeMenu("video", true, true);
    const items = Array.from(ready.view.container.ownerDocument.querySelectorAll("[data-testid]")).map(
      (el) => el.getAttribute("data-testid"),
    );
    const muxIdx = items.indexOf("node-context-mux-audio");
    const wmIdx = items.indexOf("node-context-watermark-video");
    expect(muxIdx).toBeGreaterThanOrEqual(0);
    expect(wmIdx).toBe(muxIdx + 1);
    await click(ready.view.byTestID("node-context-watermark-video"));
    expect(ready.opened).toEqual(["node-video"]);
    await ready.view.unmount();

    for (const [type, hasMedia] of [
      ["video", false],
      ["image", true],
      ["audio", true],
      ["text", false],
    ] as const) {
      const other = await renderNodeMenu(type, hasMedia, false);
      expect(other.view.queryTestID("node-context-watermark-video")).toBeNull();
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
    expect(view.byTestID("viewer-watermark-video-button")).toBeTruthy();
    await click(view.byTestID("viewer-watermark-video-button"));
    expect(requested).toHaveLength(1);
    expect(requested[0]?.sourceNodeID).toBe("node-v1");
    expect(requested[0]?.sourceAssetID).toBe("asset-v1");
    expect(requested[0]?.media.name).toBe("V1");

    // Open stage context menu and verify item present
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
      () => Boolean(view.queryTestID("viewer-stage-watermark-video")),
      "stage menu watermark item visible",
    );
    await click(view.byTestID("viewer-stage-watermark-video"));
    expect(requested).toHaveLength(2);

    // Switch to grid view: watermark toolbar button hides
    await click(view.byTestID("viewer-grid-toggle"));
    expect(view.queryTestID("viewer-watermark-video-button")).toBeNull();
    await view.unmount();

    // Library standalone video (no nodeID): hidden
    const standalone = await renderViewer({ nodeID: undefined, source: "library-item" });
    expect(standalone.view.queryTestID("viewer-watermark-video-button")).toBeNull();
    await standalone.view.unmount();
  });
});
