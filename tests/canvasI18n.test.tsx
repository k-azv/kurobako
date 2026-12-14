import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu, selectionMenuDeleteLabel } from "@/features/canvas/CanvasContextMenu";
import { CanvasToolbar, EmptyCanvasGuide } from "@/features/canvas/CanvasToolbar";
import { CanvasViewControls } from "@/features/canvas/CanvasViewControls";
import { AudioNode } from "@/features/canvas/nodes/AudioNode";
import { ImageNode } from "@/features/canvas/nodes/ImageNode";
import { VideoNode } from "@/features/canvas/nodes/VideoNode";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode } from "@/mygo";
import { click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode } from "./helpers/factories";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const noop = () => {};

function mediaNode(hasMetadata: boolean): CanvasNode {
  return makeCanvasNode({
    node: makeNode({
      id: "node-a",
      type: "image",
      name: "雨夜街道",
      name_is_auto: false,
      media: makeMediaPreview({
        name: "镜头.png",
        media_url: "/media/镜头.png",
        has_metadata: hasMetadata,
      }),
    }),
  });
}

describe("canvas chrome bilingual rendering", () => {
  test("toolbar, onboarding guide, and view controls follow runtime locale switches", async () => {
    setLocaleForTest("en");
    const toolbar = await render(
      <CanvasToolbar onAdd={noop} onImport={noop} onOpenLibrary={noop} />,
    );
    expect(toolbar.byTestID("toolbar-add").getAttribute("aria-label")).toBe("Add Node");
    expect(toolbar.byTestID("toolbar-add").getAttribute("title")).toBe("Add Node");
    expect(toolbar.byTestID("toolbar-library").getAttribute("aria-label")).toBe("Library");
    expect(toolbar.byTestID("toolbar-import").getAttribute("aria-label")).toBe(
      "Import Local Media",
    );
    await click(toolbar.byTestID("toolbar-add"));
    await waitFor(() => Boolean(toolbar.queryTestID("add-text")), "create popover");
    expect(toolbar.queryTestID("add-text")?.textContent).toContain("Text");
    expect(toolbar.queryTestID("add-image")?.textContent).toContain("Image");
    expect(document.body.textContent).toContain("New Node");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(toolbar.byTestID("toolbar-add").getAttribute("aria-label")).toBe("添加节点");
    expect(toolbar.byTestID("toolbar-library").getAttribute("title")).toBe("资源库");
    expect(toolbar.byTestID("toolbar-import").getAttribute("title")).toBe("导入本地媒体");
    expect(toolbar.queryTestID("add-text")?.textContent).toContain("文本");
    expect(document.body.textContent).toContain("新建节点");
    await toolbar.unmount();

    await act(async () => {
      setLocaleForTest("en");
    });
    const guide = await render(<EmptyCanvasGuide onAdd={noop} onImport={noop} />);
    expect(guide.byTestID("empty-canvas-guide").getAttribute("aria-label")).toBe(
      "Get started on empty canvas",
    );
    expect(guide.byTestID("empty-canvas-add").textContent).toContain("Add Node");
    expect(guide.byTestID("empty-canvas-import").textContent).toContain("Import Local Media");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(guide.byTestID("empty-canvas-add").textContent).toContain("添加节点");
    expect(guide.byTestID("empty-canvas-import").textContent).toContain("导入本地媒体");
    await guide.unmount();

    const controls = await render(
      <ReactFlowProvider>
        <CanvasViewControls onRegisterViewportSync={noop} />
      </ReactFlowProvider>,
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(controls.byTestID("canvas-tool-select").getAttribute("aria-label")).toBe(
      "Select tool (V)",
    );
    expect(controls.byTestID("canvas-tool-select").getAttribute("title")).toBe("Select (V)");
    expect(controls.byTestID("canvas-tool-hand").getAttribute("title")).toBe("Hand (H)");
    expect(controls.byTestID("zoom-out").getAttribute("title")).toBe("Zoom out");
    expect(controls.byTestID("zoom-level").getAttribute("aria-label")).toBe("Reset to 100%");
    expect(controls.byTestID("zoom-in").getAttribute("aria-label")).toBe("Zoom in");
    expect(controls.byTestID("zoom-fit").getAttribute("title")).toBe("Fit view");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(controls.byTestID("canvas-tool-select").getAttribute("title")).toBe("选择 (V)");
    expect(controls.byTestID("canvas-tool-hand").getAttribute("title")).toBe("抓手 (H)");
    expect(controls.byTestID("zoom-out").getAttribute("title")).toBe("缩小");
    expect(controls.byTestID("zoom-fit").getAttribute("aria-label")).toBe("适应画布");
  });

  test("context menu items and selection delete labels switch languages while open", async () => {
    setLocaleForTest("en");
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: ["a", "b"],
        edges: [{ id: "e", source: "c", target: "d" }],
      }),
    ).toBe("Delete 2 nodes and 1 link");
    expect(selectionMenuDeleteLabel({ nodeIDs: ["a"], edges: [] })).toBe("Delete 1 node");
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: [],
        edges: [
          { id: "e1", source: "c", target: "d" },
          { id: "e2", source: "e", target: "f" },
        ],
      }),
    ).toBe("Delete 2 links");

    const anchor = menuPointAnchor(12, 18);
    const baseProps = {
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
      onDeleteNodes: noop,
      onDeleteSelection: noop,
      onDisconnect: noop,
    };

    const paneView = await render(
      <CanvasContextMenu
        {...baseProps}
        menu={{ kind: "pane", anchor, returnFocus: null, clientX: 12, clientY: 18 }}
      />,
    );
    await flushMicrotasks(2);
    expect(paneView.byTestID("canvas-context-menu").getAttribute("aria-label")).toBe(
      "Canvas menu",
    );
    expect(paneView.byTestID("context-add-text").textContent).toContain("Text");
    expect(paneView.byTestID("context-import-media").textContent).toContain("Import Local Media");
    expect(paneView.byTestID("context-fit-view").textContent).toContain("Fit view");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(paneView.byTestID("canvas-context-menu").getAttribute("aria-label")).toBe("画布菜单");
    expect(paneView.byTestID("context-add-text").textContent).toContain("文本");
    expect(paneView.byTestID("context-import-media").textContent).toContain("导入本地媒体");
    expect(paneView.byTestID("context-fit-view").textContent).toContain("适应画布");
    await paneView.unmount();

    const nodeView = await render(
      <CanvasContextMenu
        {...baseProps}
        record={mediaNode(true)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "node-a",
          selectedIDs: ["node-a"],
          taskLocked: false,
        }}
      />,
    );
    await flushMicrotasks(2);
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(nodeView.byTestID("node-context-preview").textContent).toContain("Preview");
    expect(nodeView.byTestID("node-context-metadata").textContent).toContain("Generation Info");
    expect(nodeView.byTestID("node-context-rename").textContent).toContain("Rename");
    expect(nodeView.byTestID("node-context-replace").textContent).toContain("Replace Local Media");
    expect(nodeView.byTestID("node-context-save-prompt").textContent).toContain("Save Prompt");
    expect(nodeView.byTestID("node-context-save-library").textContent).toContain("Save to Library");
    expect(nodeView.byTestID("node-context-export").textContent).toContain("Save As");
    expect(nodeView.byTestID("node-context-delete").textContent).toContain("Delete Node");
    await nodeView.unmount();

    const selectionView = await render(
      <CanvasContextMenu
        {...baseProps}
        menu={{
          kind: "selection",
          anchor,
          returnFocus: null,
          nodeIDs: ["a", "b"],
          edges: [{ id: "e", source: "c", target: "d" }],
          taskLocked: false,
        }}
      />,
    );
    await flushMicrotasks(2);
    expect(selectionView.byTestID("selection-context-delete").textContent).toContain(
      "Delete 2 nodes and 1 link",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(selectionView.byTestID("selection-context-delete").textContent).toContain(
      "删除 2 个节点、1 条连线",
    );
    await selectionView.unmount();

    const edgeView = await render(
      <CanvasContextMenu
        {...baseProps}
        menu={{
          kind: "edge",
          anchor,
          returnFocus: null,
          edgeID: "e",
          source: "a",
          target: "b",
        }}
      />,
    );
    await flushMicrotasks(2);
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(edgeView.byTestID("edge-context-disconnect").textContent).toContain("Disconnect Link");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(edgeView.byTestID("edge-context-disconnect").textContent).toContain("断开连线");
  });

  test("node cards localize placeholders, playback labels, and connection handles", async () => {
    setLocaleForTest("en");
    const view = await render(
      <TooltipProvider>
        <ReactFlowProvider>
          <ImageNode
            id="image-empty"
            data={{ name: "Image 1", versionCount: 1, selectedVersionID: "v1" }}
          />
          <ImageNode
            id="image-media"
            data={{
              name: "Image 2",
              media: makeMediaPreview({ name: "", width: 160, height: 90 }),
              versionCount: 1,
              selectedVersionID: "v1",
            }}
          />
          <VideoNode
            id="video-1"
            data={{
              name: "Video 1",
              media: makeMediaPreview({
                name: "clip.mp4",
                mime_type: "video/mp4",
                media_url: "/clip.mp4",
                width: 640,
                height: 360,
                duration_ms: 8000,
              }),
              versionCount: 1,
              selectedVersionID: "v1",
            }}
          />
          <AudioNode
            id="audio-1"
            data={{
              name: "Audio 1",
              media: makeMediaPreview({
                name: "",
                mime_type: "audio/mpeg",
                media_url: "/voice.mp3",
                duration_ms: 5000,
              }),
              versionCount: 1,
              selectedVersionID: "v1",
            }}
          />
        </ReactFlowProvider>
      </TooltipProvider>,
    );

    expect(view.container.querySelector('[aria-label="Import Image"]')).not.toBeNull();
    expect(view.container.textContent).toContain("Image preview");
    expect(view.container.querySelector('[aria-label="Input connection"]')).not.toBeNull();
    expect(view.container.querySelector('[aria-label="Output connection"]')).not.toBeNull();
    const videoPlay = view.byTestID<HTMLButtonElement>("video-play-video-1");
    expect(videoPlay.getAttribute("aria-label")).toBe("Play video");
    const audioPlay = view.byTestID<HTMLButtonElement>("audio-play-audio-1");
    expect(audioPlay.getAttribute("aria-label")).toBe("Play audio");
    expect(view.container.textContent).toContain("Audio content");
    expect(view.container.querySelector('[role="slider"]')?.getAttribute("aria-label")).toBe(
      "Audio progress",
    );

    const video = view.container.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      video.dispatchEvent(new Event("play"));
    });
    await waitFor(
      () =>
        Array.from(view.container.querySelectorAll<HTMLElement>('[role="slider"]')).some(
          (slider) => slider.getAttribute("aria-label") === "Video progress",
        ),
      "video scrubber label",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(view.container.querySelector('[aria-label="导入图片"]')).not.toBeNull();
    expect(view.container.textContent).toContain("图片预览");
    expect(view.container.querySelector('[aria-label="输入连接"]')).not.toBeNull();
    expect(view.container.querySelector('[aria-label="输出连接"]')).not.toBeNull();
    expect(videoPlay.getAttribute("aria-label")).toBe("暂停视频");
    expect(audioPlay.getAttribute("aria-label")).toBe("播放音频");
    expect(view.container.textContent).toContain("音频内容");
    expect(view.container.querySelector('[aria-label="音频进度"]')).not.toBeNull();
    expect(view.container.querySelector('[aria-label="视频进度"]')).not.toBeNull();
    // 用户数据节点名不随界面语言切换
    expect(view.container.querySelector('[data-testid="node-name-label-floating-image-empty"]')?.textContent).toBe(
      "Image 1",
    );
  });
});
