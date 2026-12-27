import { act } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import { TooltipProvider } from "@/components/ui/tooltip";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu, selectionMenuDeleteLabel } from "@/features/canvas/CanvasContextMenu";
import { CanvasMinimap } from "@/features/canvas/CanvasMinimap";
import { CanvasSearchBar } from "@/features/canvas/CanvasSearchBar";
import { CanvasToolbar, EmptyCanvasGuide } from "@/features/canvas/CanvasToolbar";
import { CanvasViewControls } from "@/features/canvas/CanvasViewControls";
import {
  CanvasMinimapContext,
  CanvasSearchContext,
  createIdleCanvasSearchState,
  type CanvasMinimapStoreState,
  type CanvasSearchStoreState,
} from "@/features/canvas/contexts";
import { AudioNode } from "@/features/canvas/nodes/AudioNode";
import { ImageNode } from "@/features/canvas/nodes/ImageNode";
import { VideoNode } from "@/features/canvas/nodes/VideoNode";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, MediaPreview } from "@/mygo";
import { click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode } from "./helpers/factories";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const CJK = /[一-鿿]/;
const noop = () => {};

async function switchLocale(locale: "en" | "zh-Hans"): Promise<void> {
  await act(async () => {
    setLocaleForTest(locale);
  });
}

function expectText(node: Element | null, ...fragments: string[]): void {
  const text = node?.textContent ?? "";
  for (const fragment of fragments) expect(text).toContain(fragment);
}

function expectAttr(node: Element | null, name: string, value: string): void {
  expect(node?.getAttribute(name)).toBe(value);
}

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

const menuProps = {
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

const anchor = menuPointAnchor(12, 18);
const nodeData = (name: string, media?: MediaPreview) => ({
  name,
  media,
  versionCount: 1,
  selectedVersionID: "v1",
});

describe("canvas chrome bilingual rendering", () => {
  test("toolbar, onboarding guide, and view controls follow runtime locale switches", async () => {
    setLocaleForTest("en");
    const toolbar = await render(
      <TooltipProvider>
        <CanvasToolbar onAdd={noop} onImport={noop} onOpenLibrary={noop} onOpenBatchExport={noop} />
      </TooltipProvider>,
    );
    expectAttr(toolbar.byTestID("toolbar-add"), "aria-label", "Add Node");
    expectAttr(toolbar.byTestID("toolbar-export"), "aria-label", "Export Outputs");
    await click(toolbar.byTestID("toolbar-add"));
    await waitFor(() => Boolean(toolbar.queryTestID("add-text")), "create popover");
    expectText(toolbar.queryTestID("add-text"), "Text");
    expectText(document.body, "New Node");
    expect(document.body.textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expectAttr(toolbar.byTestID("toolbar-add"), "aria-label", "添加节点");
    expectAttr(toolbar.byTestID("toolbar-library"), "aria-label", "资源库");
    expectAttr(toolbar.byTestID("toolbar-import"), "aria-label", "导入本地媒体");
    expectAttr(toolbar.byTestID("toolbar-export"), "aria-label", "导出成果");
    expectText(toolbar.queryTestID("add-text"), "文本");
    expectText(document.body, "新建节点");
    await toolbar.unmount();
    await switchLocale("en");
    const guide = await render(<EmptyCanvasGuide onAdd={noop} onImport={noop} />);
    expectAttr(guide.byTestID("empty-canvas-guide"), "aria-label", "Get started on empty canvas");
    expectText(guide.byTestID("empty-canvas-add"), "Add Node");
    await switchLocale("zh-Hans");
    expectText(guide.byTestID("empty-canvas-add"), "添加节点");
    expectText(guide.byTestID("empty-canvas-import"), "导入本地媒体");
    await guide.unmount();
    const controls = await render(
      <TooltipProvider>
        <ReactFlowProvider>
          <CanvasViewControls onRegisterViewportSync={noop} />
        </ReactFlowProvider>
      </TooltipProvider>,
    );
    await switchLocale("en");
    expectAttr(controls.byTestID("canvas-tool-select"), "aria-label", "Select tool (V)");
    expectAttr(controls.byTestID("zoom-out"), "aria-label", "Zoom out");
    expectAttr(controls.byTestID("zoom-level"), "aria-label", "Reset to 100%");
    expectAttr(controls.byTestID("zoom-fit"), "aria-label", "Fit view");
    expectAttr(
      controls.byTestID("canvas-search-trigger"),
      "aria-label",
      "Search nodes and groups (Ctrl+F)",
    );
    expectAttr(
      controls.byTestID("canvas-connection-visibility-trigger"),
      "aria-label",
      "Connections: Show all",
    );
    expectAttr(controls.byTestID("canvas-minimap-toggle"), "aria-label", "Toggle minimap");
    expectAttr(controls.byTestID("canvas-minimap-toggle"), "aria-pressed", "true");
    await click(controls.byTestID("canvas-connection-visibility-trigger"));
    await waitFor(
      () => Boolean(controls.queryTestID("canvas-connection-visibility-menu")),
      "standalone connection visibility menu",
    );
    expectText(controls.byTestID("canvas-connection-visibility-all"), "Show all");
    expectText(controls.byTestID("canvas-connection-visibility-focused"), "Current node only");
    expectText(controls.byTestID("canvas-connection-visibility-hidden"), "Hide all");
    expectAttr(controls.byTestID("canvas-connection-visibility-all"), "aria-checked", "true");
    await switchLocale("zh-Hans");
    expectAttr(controls.byTestID("canvas-tool-select"), "aria-label", "选择工具 (V)");
    expectAttr(controls.byTestID("canvas-tool-hand"), "aria-label", "抓手工具 (H)");
    expectAttr(controls.byTestID("zoom-out"), "aria-label", "缩小");
    expectAttr(controls.byTestID("zoom-fit"), "aria-label", "适应画布");
    expectAttr(controls.byTestID("canvas-search-trigger"), "aria-label", "搜索节点和编组 (Ctrl+F)");
    expectAttr(
      controls.byTestID("canvas-connection-visibility-trigger"),
      "aria-label",
      "连线显示：全部显示",
    );
    expectAttr(controls.byTestID("canvas-minimap-toggle"), "aria-label", "显示或隐藏小地图");
    expectText(controls.byTestID("canvas-connection-visibility-all"), "全部显示");
    expectText(controls.byTestID("canvas-connection-visibility-focused"), "仅当前节点");
    expectText(controls.byTestID("canvas-connection-visibility-hidden"), "全部隐藏");
  });

  test("canvas minimap corner collapse button localizes its accessible label", async () => {
    setLocaleForTest("en");
    const store = createStore<CanvasMinimapStoreState>(() => ({ open: true, dragging: false }));
    const view = await render(
      <ReactFlowProvider>
        <CanvasMinimapContext
          value={{
            store,
            toggle: noop,
            collapse: noop,
            setDragging: noop,
            registerCancelDrag: () => noop,
          }}
        >
          <CanvasMinimap />
        </CanvasMinimapContext>
      </ReactFlowProvider>,
    );
    const region = view.byTestID("canvas-minimap");
    const collapse = view.byTestID("canvas-minimap-collapse");
    expectAttr(region, "aria-label", "Canvas minimap");
    expectAttr(collapse, "aria-label", "Hide minimap");
    expectAttr(collapse, "title", "Hide minimap");
    expect(region.textContent).toBe("");
    await switchLocale("zh-Hans");
    expectAttr(region, "aria-label", "画布小地图");
    expectAttr(collapse, "aria-label", "收起小地图");
    expectAttr(collapse, "title", "收起小地图");
    expect(region.textContent).toBe("");
  });

  test("canvas search bar follows runtime locale switches", async () => {
    setLocaleForTest("en");
    const store = createStore<CanvasSearchStoreState>(() => ({
      ...createIdleCanvasSearchState(),
      open: true,
      query: "rain",
      normalizedQuery: "rain",
      matches: [{ kind: "node", id: "node-a", ranges: [{ start: 0, end: 4 }] }],
      rangesByNodeID: new Map([["node-a", [{ start: 0, end: 4 }]]]),
      rangesByGroupID: new Map(),
      activeTarget: { kind: "node", id: "node-a" },
    }));
    const noop = () => {};
    const search = await render(
      <CanvasSearchContext
        value={{
          store,
          openSearch: noop,
          closeSearch: noop,
          setQuery: noop,
          stepMatch: noop,
          setComposing: noop,
          isComposing: () => false,
        }}
      >
        <CanvasSearchBar />
      </CanvasSearchContext>,
    );
    expectAttr(
      search.byTestID("canvas-search-bar"),
      "aria-label",
      "Search canvas nodes and groups",
    );
    expectAttr(search.byTestID("canvas-search-input"), "aria-label", "Search node and group names");
    expectAttr(search.byTestID("canvas-search-input"), "placeholder", "Search nodes or groups");
    expectAttr(search.byTestID("canvas-search-close"), "aria-label", "Close search");
    expectAttr(search.byTestID("canvas-search-prev"), "aria-label", "Previous match (Shift+Enter)");
    expectAttr(search.byTestID("canvas-search-next"), "aria-label", "Next match (Enter)");
    expect(search.byTestID<HTMLButtonElement>("canvas-search-prev").disabled).toBe(false);
    expect(search.byTestID<HTMLButtonElement>("canvas-search-next").disabled).toBe(false);
    expectText(search.byTestID("canvas-search-count"), "1 / 1");
    expectText(search.byTestID("canvas-search-status"), "1 of 1 matches");

    await switchLocale("zh-Hans");
    expectAttr(search.byTestID("canvas-search-bar"), "aria-label", "搜索画布节点和编组");
    expectAttr(search.byTestID("canvas-search-input"), "aria-label", "搜索节点和编组名称");
    expectAttr(search.byTestID("canvas-search-input"), "placeholder", "搜索节点或编组");
    expectAttr(search.byTestID("canvas-search-close"), "aria-label", "关闭搜索");
    expectAttr(search.byTestID("canvas-search-prev"), "aria-label", "上一个匹配 (Shift+Enter)");
    expectAttr(search.byTestID("canvas-search-next"), "aria-label", "下一个匹配 (Enter)");
    expectText(search.byTestID("canvas-search-status"), "第 1 个，共 1 个匹配项");

    await act(async () => {
      store.setState({
        query: "missing",
        normalizedQuery: "missing",
        matches: [],
        rangesByNodeID: new Map(),
        rangesByGroupID: new Map(),
        activeTarget: null,
      });
    });
    expectText(search.byTestID("canvas-search-count"), "0 / 0");
    expectText(search.byTestID("canvas-search-status"), "没有匹配的节点或编组");
    expect(search.byTestID<HTMLButtonElement>("canvas-search-prev").disabled).toBe(true);
    expect(search.byTestID<HTMLButtonElement>("canvas-search-next").disabled).toBe(true);
    await switchLocale("en");
    expectText(search.byTestID("canvas-search-count"), "0 / 0");
    expectText(search.byTestID("canvas-search-status"), "No matching nodes or groups");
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
    const paneView = await render(
      <CanvasContextMenu
        {...menuProps}
        menu={{ kind: "pane", anchor, returnFocus: null, clientX: 12, clientY: 18 }}
      />,
    );
    await flushMicrotasks(2);
    expectAttr(paneView.byTestID("canvas-context-menu"), "aria-label", "Canvas menu");
    expectText(paneView.byTestID("context-add-text"), "Text");
    expectText(paneView.byTestID("context-paste"), "Paste");
    expectText(paneView.byTestID("context-fit-view"), "Fit view");
    await switchLocale("zh-Hans");
    expectAttr(paneView.byTestID("canvas-context-menu"), "aria-label", "画布菜单");
    expectText(paneView.byTestID("context-add-text"), "文本");
    expectText(paneView.byTestID("context-paste"), "粘贴");
    expectText(paneView.byTestID("context-fit-view"), "适应画布");
    await paneView.unmount();
    const nodeView = await render(
      <CanvasContextMenu
        {...menuProps}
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
    await switchLocale("en");
    for (const [id, label] of [
      ["node-context-preview", "Preview"],
      ["node-context-metadata", "Generation Info"],
      ["node-context-copy", "Copy"],
      ["node-context-replace", "Replace Local Media"],
      ["node-context-save-prompt", "Save Prompt"],
      ["node-context-save-library", "Save to Library"],
      ["node-context-export", "Save As"],
      ["node-context-delete", "Delete Node"],
    ] as const) {
      expectText(nodeView.byTestID(id), label);
    }
    await nodeView.unmount();
    const selectionView = await render(
      <CanvasContextMenu
        {...menuProps}
        menu={{
          kind: "selection",
          anchor,
          returnFocus: null,
          nodeIDs: ["a", "b"],
          edges: [{ id: "e", source: "c", target: "d" }],
          taskLocked: false,
          canExport: true,
        }}
      />,
    );
    await flushMicrotasks(2);
    expectText(selectionView.byTestID("selection-context-copy"), "Copy");
    expectText(selectionView.byTestID("selection-context-export"), "Export Selected Outputs...");
    expectText(selectionView.byTestID("selection-context-delete"), "Delete 2 nodes and 1 link");
    await switchLocale("zh-Hans");
    expectText(selectionView.byTestID("selection-context-copy"), "复制");
    expectText(selectionView.byTestID("selection-context-export"), "导出选中成果…");
    expectText(selectionView.byTestID("selection-context-delete"), "删除 2 个节点、1 条连线");
    await selectionView.unmount();
    const edgeView = await render(
      <CanvasContextMenu
        {...menuProps}
        menu={{ kind: "edge", anchor, returnFocus: null, edgeID: "e", source: "a", target: "b" }}
      />,
    );
    await flushMicrotasks(2);
    await switchLocale("en");
    expectText(edgeView.byTestID("edge-context-disconnect"), "Disconnect Link");
    await switchLocale("zh-Hans");
    expectText(edgeView.byTestID("edge-context-disconnect"), "断开连线");
  });

  test("node cards localize placeholders, playback labels, and connection handles", async () => {
    setLocaleForTest("en");
    const view = await render(
      <TooltipProvider>
        <ReactFlowProvider>
          <ImageNode id="image-empty" data={nodeData("Image 1")} />
          <ImageNode
            id="image-media"
            data={nodeData("Image 2", makeMediaPreview({ name: "", width: 160, height: 90 }))}
          />
          <VideoNode
            id="video-1"
            data={nodeData(
              "Video 1",
              makeMediaPreview({
                name: "clip.mp4",
                mime_type: "video/mp4",
                media_url: "/clip.mp4",
                width: 640,
                height: 360,
                duration_ms: 8000,
              }),
            )}
          />
          <AudioNode
            id="audio-1"
            data={nodeData(
              "Audio 1",
              makeMediaPreview({
                name: "",
                mime_type: "audio/mpeg",
                media_url: "/voice.mp3",
                duration_ms: 5000,
              }),
            )}
          />
        </ReactFlowProvider>
      </TooltipProvider>,
    );
    expect(view.container.querySelector('[aria-label="Import Image"]')).not.toBeNull();
    expectText(view.container, "Image preview", "Audio content");
    expect(view.container.querySelector('[aria-label="Input connection"]')).not.toBeNull();
    const videoPlay = view.byTestID<HTMLButtonElement>("video-play-video-1");
    expectAttr(videoPlay, "aria-label", "Play video");
    const audioPlay = view.byTestID<HTMLButtonElement>("audio-play-audio-1");
    expectAttr(audioPlay, "aria-label", "Play audio");
    expectAttr(view.container.querySelector('input[type="range"]'), "aria-label", "Audio progress");
    expect(view.container.textContent).not.toMatch(CJK);
    const video = view.container.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      video.dispatchEvent(new Event("play"));
    });
    await waitFor(
      () =>
        Array.from(view.container.querySelectorAll<HTMLElement>('input[type="range"]')).some(
          (slider) => slider.getAttribute("aria-label") === "Video progress",
        ),
      "video scrubber label",
    );
    await switchLocale("zh-Hans");
    expect(view.container.querySelector('[aria-label="导入图片"]')).not.toBeNull();
    expectText(view.container, "图片预览", "音频内容");
    expect(view.container.querySelector('[aria-label="输入连接"]')).not.toBeNull();
    expect(view.container.querySelector('[aria-label="输出连接"]')).not.toBeNull();
    expectAttr(videoPlay, "aria-label", "暂停视频");
    expectAttr(audioPlay, "aria-label", "播放音频");
    expect(view.container.querySelector('[aria-label="视频进度"]')).not.toBeNull();
    expect(
      view.container.querySelector('[data-testid="node-name-label-floating-image-empty"]')
        ?.textContent,
    ).toBe("Image 1");
  });
});
