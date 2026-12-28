import { afterEach, describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { VideoTrimTarget } from "@/components/shared/videoTrim";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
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

describe("video trim dual entry points", () => {
  test("canvas NodeActionBar exposes trim-video inside Edit dropdown while slimmed context menu preserves source info", async () => {
    setLocaleForTest("zh-Hans");
    const trimmed: string[] = [];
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
        onTrimVideo={(nodeID) => trimmed.push(nodeID)}
        onSpeedVideo={noop}
        onMuxAudio={noop}
        onOverlayText={noop}
        onWatermarkVideo={noop}
        onFadeAudio={noop}
        onExtractFrame={noop}
        getVideoTimeMs={() => 0}
      />,
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-trim-video")),
      "trim action bar item opened",
    );
    const trimItem = view.byTestID("node-action-bar-trim-video");
    expect(trimItem.textContent).toContain("截取视频片段");
    expect(trimItem.hasAttribute("data-disabled")).toBe(false);
    await click(trimItem);
    expect(trimmed).toEqual(["vid-1"]);
    await view.unmount();

    const derivedView = await render(
      <CanvasContextMenu
        {...menuBaseProps}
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
    expect(derivedView.queryTestID("node-context-trim-video")).toBeNull();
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

    const editBtn = view.byTestID<HTMLButtonElement>("viewer-edit-button");
    expect(editBtn.disabled).toBe(false);
    await click(editBtn);
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-trim-video")), "edit menu open");
    await click(view.byTestID("viewer-edit-trim-video"));
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      media: videoMediaFor(1),
    });

    // Stage context menu submenu item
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
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-trim-video")), "edit submenu open");
    const stageTrim = view.byTestID("viewer-stage-trim-video");
    expect(stageTrim.textContent).toContain("截取视频片段");
    await click(stageTrim);
    expect(requested).toHaveLength(2);
    expect(requested[1]?.sourceAssetID).toBe("asset-v1");

    // Grid view hides edit dropdown
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-edit-button")).toBeNull();
    await view.unmount();

    // Standalone library video hides edit dropdown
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
    expect(standalone.queryTestID("viewer-edit-button")).toBeNull();
    await standalone.unmount();

    // Image hides edit dropdown when only onTrimVideo is passed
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
    expect(imageView.queryTestID("viewer-edit-button")).toBeNull();
    await imageView.unmount();
  });
});
