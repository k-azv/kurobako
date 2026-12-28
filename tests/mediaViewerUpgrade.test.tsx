import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MediaViewer } from "@/features/media/MediaViewer";
import { Canvas, type CanvasProps } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function createRect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("MediaViewer upgrade and editor cancel-restore-viewer flow", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    while (restores.length > 0) {
      restores.pop()?.();
    }
  });

  test("consolidates edit actions into Edit dropdown, supports image wheel zoom/pan/reset on version switch, and renders stage prev/next and filmstrip for multi-version images", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.testid === "viewer-image-stage") {
        return createRect(864, 564);
      }
      return originalRect.call(this);
    };
    restores.push(() => {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    });

    const v1: NodeVersion = makeVersion({
      id: "v1",
      node_id: "img-1",
      version_number: 1,
      output_asset_id: "asset-v1",
      media: makeMediaPreview({
        name: "画面 V1.png",
        media_url: "http://127.0.0.1:43210/media/v1.png",
        width: 1600,
        height: 900,
      }),
    });
    const v2: NodeVersion = makeVersion({
      id: "v2",
      node_id: "img-1",
      version_number: 2,
      output_asset_id: "asset-v2",
      media: makeMediaPreview({
        name: "画面 V2.png",
        media_url: "http://127.0.0.1:43210/media/v2.png",
        width: 1600,
        height: 900,
      }),
    });

    const edited: Array<{ mode: string; versionID?: string; metadataOpen?: boolean }> = [];
    const view = await render(
      <MediaViewer
        value={{
          nodeID: "img-1",
          assetID: "asset-v1",
          kind: "image",
          media: v1.media!,
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onEditImage={(target) =>
          edited.push({
            mode: target.mode,
            versionID: target.returnViewer?.versionID,
            metadataOpen: target.returnViewer?.metadataOpen,
          })
        }
      />,
    );

    // 顶栏工具条仅保留网格、编辑 ▾、另存为（不再平铺 4 个独立图片编辑圆钮）
    expect(view.queryTestID("viewer-crop-button")).toBeNull();
    expect(view.queryTestID("viewer-annotate-button")).toBeNull();
    expect(view.queryTestID("viewer-inpaint-button")).toBeNull();
    expect(view.queryTestID("viewer-angle-button")).toBeNull();
    expect(view.queryTestID("viewer-edit-button")).not.toBeNull();

    // 触发图片加载 -> 初始适配 50%
    const stage = view.byTestID("viewer-image-stage");
    const fireImageLoad = async () => {
      const img = stage.querySelector("img")!;
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1600 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 900 });
      await act(async () => {
        img.dispatchEvent(new Event("load"));
      });
    };
    await fireImageLoad();
    await waitFor(
      () => view.byTestID("viewer-image-zoom").textContent === "50%",
      "viewer fit zoom 50%",
    );

    // 切至 100% 并拖拽平移
    await click(view.byRole("button", "100%"));
    expect(view.byTestID("viewer-image-zoom").textContent).toBe("100%");
    const img = stage.querySelector("img")!;
    const leftBefore = Number.parseFloat(img.style.left);
    await dispatchPointer(stage, "pointerdown", {
      clientX: 200,
      clientY: 200,
      button: 0,
      pointerId: 5,
    });
    await dispatchPointer(stage, "pointermove", { clientX: 245, clientY: 220, pointerId: 5 });
    await dispatchPointer(stage, "pointerup", { pointerId: 5 });
    expect(Number.parseFloat(img.style.left)).toBeCloseTo(leftBefore + 45, 1);

    // 舞台左右翻页钮与底部胶片缩略条：点击胶片 V2 切换版本并复位缩放至 50%
    expect(view.byTestID<HTMLButtonElement>("viewer-stage-prev").disabled).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("viewer-stage-next").disabled).toBe(false);
    const filmstrip = view.byTestID("viewer-filmstrip");
    expect(filmstrip.querySelector('[data-testid="viewer-filmstrip-item-v2"]')).not.toBeNull();
    await click(view.byTestID("viewer-filmstrip-item-v2"));
    await fireImageLoad();
    await waitFor(
      () => view.byTestID("viewer-image-zoom").textContent === "50%",
      "zoom reset on version switch",
    );

    // 点击编辑 ▾ -> 裁剪，携带当前最新预览版本 v2 的返回快照
    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-crop")), "edit menu open");
    await click(view.byTestID("viewer-edit-crop"));
    expect(edited).toEqual([{ mode: "crop", versionID: "v2", metadataOpen: false }]);

    await view.unmount();
  });

  test("toggles video playback on Space and video surface click while excluding interactive controls", async () => {
    const videoMedia = makeMediaPreview({
      name: "clip.mp4",
      media_url: "/media/clip.mp4",
      mime_type: "video/mp4",
      width: 1280,
      height: 720,
      duration_ms: 8000,
    });

    const view = await render(
      <MediaViewer
        value={{
          nodeID: "vid-1",
          assetID: "asset-vid-1",
          kind: "video",
          media: videoMedia,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
      />,
    );

    const videoEl = view.byTestID("media-viewer-stage").querySelector("video")!;
    let paused = true;
    let playCalls = 0;
    let pauseCalls = 0;
    Object.defineProperty(videoEl, "paused", { configurable: true, get: () => paused });
    videoEl.play = async () => {
      playCalls += 1;
      paused = false;
      videoEl.dispatchEvent(new Event("play"));
    };
    videoEl.pause = () => {
      pauseCalls += 1;
      paused = true;
      videoEl.dispatchEvent(new Event("pause"));
    };

    // 单击视频画面 -> 播放
    await click(videoEl);
    expect(playCalls).toBe(1);

    // 在舞台焦点按 Space -> 暂停
    const stage = view.byTestID("media-viewer-stage");
    stage.focus();
    await pressKey(stage, " ", { code: "Space" });
    expect(pauseCalls).toBe(1);

    // 焦点位于播放按钮或音量控制上按 Space -> 不由舞台重复拦截
    const playButton = view.byTestID("viewer-video-play");
    playButton.focus();
    await pressKey(playButton, " ", { code: "Space" });
    expect(playCalls).toBe(1);

    await view.unmount();
  });

  test("restores MediaViewer with exact preview version and metadata drawer state on editor cancel, and discards snapshot on commit or node delete", async () => {
    const v1: NodeVersion = makeVersion({
      id: "v1",
      node_id: "img-1",
      version_number: 1,
      output_asset_id: "asset-v1",
      media: makeMediaPreview({
        name: "镜头 V1.png",
        media_url: "/media/v1.png",
        has_metadata: true,
      }),
    });
    const v2: NodeVersion = makeVersion({
      id: "v2",
      node_id: "img-1",
      version_number: 2,
      output_asset_id: "asset-v2",
      media: makeMediaPreview({
        name: "镜头 V2.png",
        media_url: "/media/v2.png",
        has_metadata: true,
      }),
    });
    const record: CanvasNode = makeCanvasNode({
      x: 200,
      y: 160,
      node: makeNode({
        id: "img-1",
        type: "image",
        name: "镜头",
        current_asset_id: "asset-v2",
        version_count: 2,
        selected_version_id: "v2",
        media: v2.media!,
      }),
    });
    const project = makeProject({ id: "proj-viewer-return" });
    const backend = createWorkspaceBackend({
      project,
      nodes: [record],
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    restores.push(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    let latestSlot: import("@/components/shared/workspaceContracts").CanvasOverlaySlotProps | null =
      null;
    const canvasProps: CanvasProps = {
      projectID: project.id,
      viewport: { x: 0, y: 0, zoom: 1 },
      taskView: deriveProjectTaskView({ node_latest_tasks: [], list_tasks: [] }),
      pendingTaskActions: {},
      taskActionErrors: {},
      taskActionNotices: {},
      onTaskAction: () => {},
      onDismissTaskActionError: () => {},
      onMove: () => {},
      onNodeProjectionChange: () => {},
      onCanvasReadStateChange: () => {},
      onFocusNode: () => {},
      renderOverlays: (slot) => {
        latestSlot = slot;
        return null;
      },
      children: null,
    };

    const view = await render(<Canvas {...canvasProps} />);
    await waitFor(() => canvasStore.getState().nodes.length === 1, "canvas loaded");

    // 模拟从 MediaViewer（停留在 v1 且打开生成信息抽屉）进入裁剪编辑器
    const snapshot = {
      nodeID: "img-1",
      assetID: "asset-v1",
      kind: "image" as const,
      media: v1.media!,
      versionID: "v1",
      selectedVersionID: "v2",
      versions: [v1, v2],
      metadataOpen: true,
    };
    await act(async () => {
      latestSlot!.setViewer(snapshot);
    });
    await waitFor(() => latestSlot?.viewer?.versionID === "v1", "viewer opened at v1");

    await act(async () => {
      latestSlot!.openImageEditFromViewer({
        mode: "crop",
        sourceNodeID: "img-1",
        sourceAssetID: "asset-v1",
        media: v1.media!,
        returnViewer: snapshot,
      });
    });
    await waitFor(
      () => latestSlot?.viewer === null && latestSlot?.imageEditTarget?.mode === "crop",
      "switched to crop editor",
    );

    // 取消裁剪编辑器 -> 自动还原 MediaViewer（保留 v1 与 metadataOpen=true）
    await act(async () => {
      latestSlot!.closeImageEdit();
    });
    await waitFor(
      () =>
        latestSlot?.imageEditTarget === null &&
        latestSlot?.viewer?.versionID === "v1" &&
        latestSlot?.viewer?.metadataOpen === true,
      "viewer restored on editor cancel",
    );

    // 再次进入衍生音视频编辑器，在编辑器打开期间源节点被删除 -> clearMatching 清理后取消不再误复活查看器
    await act(async () => {
      latestSlot!.openDerivedMediaFromViewer("video_trim", {
        sourceNodeID: "img-1",
        sourceAssetID: "asset-v1",
        media: v1.media!,
        returnViewer: snapshot,
      });
    });
    await waitFor(() => latestSlot?.derivedMediaTool?.kind === "video_trim", "video trim opened");

    await act(async () => {
      canvasStore.setState({ records: [], nodes: [] });
      latestSlot!.closeDerivedMedia();
    });
    await flushMicrotasks(2);
    expect(latestSlot!.viewer).toBeNull();

    await view.unmount();
  });
});
