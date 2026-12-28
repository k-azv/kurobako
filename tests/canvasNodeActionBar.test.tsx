import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { Canvas, type CanvasProps } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function makeMediaNode(options: {
  id: string;
  type: "image" | "video" | "audio";
  x: number;
  y: number;
  hasMedia?: boolean;
}): CanvasNode {
  let ext = "png";
  let mime = "image/png";
  if (options.type === "video") {
    ext = "mp4";
    mime = "video/mp4";
  } else if (options.type === "audio") {
    ext = "mp3";
    mime = "audio/mpeg";
  }
  return makeCanvasNode({
    x: options.x,
    y: options.y,
    node: makeNode({
      id: options.id,
      type: options.type,
      name: `${options.id}-name`,
      type_locked: true,
      current_asset_id: options.hasMedia === false ? "" : `asset-${options.id}`,
      media:
        options.hasMedia === false
          ? undefined
          : makeMediaPreview({
              name: `${options.id}.${ext}`,
              media_url: `/media/${options.id}.${ext}`,
              mime_type: mime,
              width: options.type === "audio" ? 0 : 1280,
              height: options.type === "audio" ? 0 : 720,
              duration_ms: options.type === "image" ? 0 : 10000,
              has_metadata: true,
            }),
    }),
  });
}

describe("Canvas Node Action Bar and slimmed node context menu", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    while (restores.length > 0) {
      restores.pop()?.();
    }
  });

  test("shows unified Node Action Bar for ready video, image, and audio nodes, hides on ineligible states, isolates Delete/Escape, and strips media edits from node right-click menu", async () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 860 });
    restores.push(() => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    });

    const records: CanvasNode[] = [
      makeMediaNode({ id: "vid-1", type: "video", x: 320, y: 180 }),
      makeMediaNode({ id: "img-1", type: "image", x: 640, y: 180 }),
      makeMediaNode({ id: "aud-1", type: "audio", x: 920, y: 180 }),
      makeMediaNode({ id: "img-empty", type: "image", x: 320, y: 460, hasMedia: false }),
      makeCanvasNode({
        x: 640,
        y: 460,
        node: makeNode({ id: "txt-1", type: "text", name: "剧本" }),
      }),
    ];

    const project = makeProject({ id: "proj-action-bar" });
    const backend = createWorkspaceBackend({
      project,
      nodes: records,
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    restores.push(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const baseCanvasProps = (): CanvasProps => ({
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
      children: null,
    });

    let openedDerivedKind = "";
    let openedImageMode = "";
    const view = await render(
      <Canvas
        {...baseCanvasProps()}
        renderOverlays={(slot) => {
          if (slot.derivedMediaTool) openedDerivedKind = slot.derivedMediaTool.kind;
          if (slot.imageEditTarget) openedImageMode = slot.imageEditTarget.mode;
          return null;
        }}
      />,
    );

    await waitFor(
      () => canvasStore.getState().nodes.length === records.length,
      "canvas nodes loaded",
    );

    // 1. 单选视频节点（生成面板未打开）：显示编辑 ▾ + 提取帧 ▾ + 预览 + 另存为，无 ··· 按钮
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-1");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "vid-1",
      "video action bar shown",
    );

    expect(view.queryTestID("node-action-bar-edit")).not.toBeNull();
    expect(view.queryTestID("node-action-bar-extract-frame")).not.toBeNull();
    expect(view.queryTestID("node-action-bar-preview")).not.toBeNull();
    expect(view.queryTestID("node-action-bar-export")).not.toBeNull();
    expect(view.queryTestID("node-action-bar-more")).toBeNull();

    // 打开编辑下拉不得卸载操作条，且包含 5 项 + 1 条分隔线，不含生造分组标题
    const editTrigger = view.byTestID("node-action-bar-edit");
    await click(editTrigger);
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-edit-menu")),
      "video edit dropdown opened",
    );
    expect(view.queryTestID("node-action-bar")).not.toBeNull();
    const videoMenuSeq = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="node-action-bar-edit-menu"] [role="menuitem"], [data-testid="node-action-bar-edit-menu"] [role="separator"]',
      ),
    ).map((entry) =>
      entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
    );
    expect(videoMenuSeq).toEqual([
      "node-action-bar-trim-video",
      "node-action-bar-speed-video",
      "node-action-bar-mux-audio",
      "separator",
      "node-action-bar-overlay-text",
      "node-action-bar-watermark-video",
    ]);

    // 按 Escape 关闭下拉并把焦点归还触发器，不删除节点
    await pressKey(document.activeElement ?? editTrigger, "Escape");
    await waitFor(
      () => view.queryTestID("node-action-bar-edit-menu") === null,
      "video edit dropdown closed",
    );
    await flushMicrotasks(2);

    // 焦点位于操作条内按 Delete/Backspace 不误删节点
    editTrigger.focus();
    await pressKey(editTrigger, "Backspace");
    await flushMicrotasks(2);
    expect(canvasStore.getState().nodes.some((node) => node.id === "vid-1")).toBe(true);

    // 点击视频编辑项可触发现有衍生编辑器回调
    await click(editTrigger);
    await waitFor(() => Boolean(view.queryTestID("node-action-bar-trim-video")), "trim visible");
    await click(view.byTestID("node-action-bar-trim-video"));
    await waitFor(() => openedDerivedKind === "video_trim", "video trim opened");

    // 2. 单选图片节点：编辑 ▾ 包含 4 项 + 分隔线，无提取帧
    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-1");
    });
    // 关闭上一步打开的 derivedMedia 之前，因为 renderOverlays 没渲染真实模态，直接切回可测其他节点
    await view.unmount();

    // 独立验证图片、音频、空节点、文本、多选、抓手模式及右键菜单清场
    const view2 = await render(
      <Canvas
        {...baseCanvasProps()}
        renderOverlays={(slot) => {
          if (slot.imageEditTarget) openedImageMode = slot.imageEditTarget.mode;
          return null;
        }}
      />,
    );
    await waitFor(
      () => canvasStore.getState().nodes.length === records.length,
      "canvas2 nodes loaded",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-1");
    });
    await waitFor(
      () => view2.queryTestID("node-action-bar")?.dataset.nodeId === "img-1",
      "image action bar shown",
    );
    expect(view2.queryTestID("node-action-bar-extract-frame")).toBeNull();
    await click(view2.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view2.queryTestID("node-action-bar-edit-menu")),
      "image edit dropdown opened",
    );
    const imageMenuSeq = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="node-action-bar-edit-menu"] [role="menuitem"], [data-testid="node-action-bar-edit-menu"] [role="separator"]',
      ),
    ).map((entry) =>
      entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
    );
    expect(imageMenuSeq).toEqual([
      "node-action-bar-crop",
      "node-action-bar-annotate",
      "separator",
      "node-action-bar-inpaint",
      "node-action-bar-angle",
    ]);
    await click(view2.byTestID("node-action-bar-crop"));
    await waitFor(() => openedImageMode === "crop", "image crop opened");

    // 3. 音频节点：编辑 ▾ 包含音频淡入淡出
    await view2.unmount();
    const view3 = await render(<Canvas {...baseCanvasProps()} />);
    await waitFor(
      () => canvasStore.getState().nodes.length === records.length,
      "canvas3 nodes loaded",
    );

    await act(async () => {
      canvasStore.getState().selectOnlyNode("aud-1");
    });
    await waitFor(
      () => view3.queryTestID("node-action-bar")?.dataset.nodeId === "aud-1",
      "audio action bar shown",
    );
    await click(view3.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view3.queryTestID("node-action-bar-fade-audio")),
      "audio fade menu item shown",
    );
    await pressKey(document.activeElement ?? view3.byTestID("node-action-bar-edit"), "Escape");
    await waitFor(
      () => view3.queryTestID("node-action-bar-edit-menu") === null,
      "audio edit menu closed",
    );

    // 4. 空节点、文本节点、多选、抓手模式隐藏操作条
    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-empty");
    });
    await waitFor(() => view3.queryTestID("node-action-bar") === null, "hidden on empty media");

    await act(async () => {
      canvasStore.getState().selectOnlyNode("txt-1");
    });
    await waitFor(() => view3.queryTestID("node-action-bar") === null, "hidden on text node");

    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-1");
    });
    await waitFor(
      () => view3.queryTestID("node-action-bar")?.dataset.nodeId === "vid-1",
      "shown again for video",
    );

    await act(async () => {
      canvasStore.getState().setToolMode("hand");
    });
    await waitFor(() => view3.queryTestID("node-action-bar") === null, "hidden in hand mode");

    await act(async () => {
      canvasStore.getState().setToolMode("select");
      canvasStore.setState({
        nodes: canvasStore.getState().nodes.map((node) => ({
          ...node,
          selected: node.id === "vid-1" || node.id === "img-1",
        })),
      });
    });
    await waitFor(() => view3.queryTestID("node-action-bar") === null, "hidden on multi-select");

    // 5. 视频节点右键菜单已清场：不含媒体编辑或抽帧条目
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-1");
    });
    await waitFor(
      () => view3.queryTestID("node-action-bar")?.dataset.nodeId === "vid-1",
      "video selected for context menu",
    );
    const canvasRoot = view3.container.querySelector<HTMLElement>(".ticket-canvas")!;
    canvasRoot.focus();
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view3.queryTestID("node-context-menu")), "node context menu open");
    expect(view3.queryTestID("node-action-bar")).toBeNull();
    expect(view3.queryTestID("node-context-preview")).not.toBeNull();
    expect(view3.queryTestID("node-context-delete")).not.toBeNull();
    expect(view3.queryTestID("node-context-extract-frame")).toBeNull();
    expect(view3.queryTestID("node-context-trim-video")).toBeNull();
    expect(view3.queryTestID("node-context-speed-video")).toBeNull();
    expect(view3.queryTestID("node-context-mux-audio")).toBeNull();
    expect(view3.queryTestID("node-context-overlay-text")).toBeNull();
    expect(view3.queryTestID("node-context-watermark-video")).toBeNull();

    await view3.unmount();
  });

  test("keeps Node Action Bar visible when NodeConfiguration is placed below, hides when placed above or viewport, and clamps to safe margins", async () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 860 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 560 });
    restores.push(() => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    });

    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.classList.contains("ticket-canvas")) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 860,
          bottom: 560,
          width: 860,
          height: 560,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    };
    restores.push(() => {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    });

    const nodeBelow = makeMediaNode({ id: "img-below", type: "image", x: 10, y: 80 });
    const nodeAbove = makeMediaNode({ id: "img-above", type: "image", x: 300, y: 380 });
    const nodeViewport = makeMediaNode({ id: "img-viewport", type: "image", x: 560, y: 240 });

    const project = makeProject({ id: "proj-layout" });
    const backend = createWorkspaceBackend({
      project,
      nodes: [nodeBelow, nodeAbove, nodeViewport],
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = backend.mygo;
    restores.push(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    let openConfig: ((id: string | null) => void) | null = null;
    const view = await render(
      <Canvas
        projectID={project.id}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        taskView={deriveProjectTaskView({ node_latest_tasks: [], list_tasks: [] })}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={() => {}}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
        renderOverlays={(slot) => {
          openConfig = slot.setConfigurationNode;
          return null;
        }}
      >
        {null}
      </Canvas>,
    );

    await waitFor(() => canvasStore.getState().nodes.length === 3, "layout nodes loaded");

    // 1. 节点靠左且在顶部附近（y=80, bottom=206 -> below 可用 270px >= 220px -> placement="below"）
    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-below");
      openConfig?.("img-below");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "img-below",
      "action bar visible when config is below",
    );
    const bar = view.byTestID("node-action-bar");
    expect(Number.parseFloat(bar.style.top)).toBeGreaterThanOrEqual(68);
    expect(Number.parseFloat(bar.style.left)).toBeGreaterThanOrEqual(76);

    // 2. 节点靠底（y=380, bottom=506 -> below 不足，above=277px >= 220px -> placement="above" -> 隐藏）
    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-above");
      openConfig?.("img-above");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar") === null,
      "action bar hidden when config flips above",
    );

    // 3. 节点居中短视口（y=240, bottom=366 -> below=110px < 220, above=137px < 220 -> placement="viewport" -> 隐藏）
    await act(async () => {
      canvasStore.getState().selectOnlyNode("img-viewport");
      openConfig?.("img-viewport");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar") === null,
      "action bar hidden when config uses viewport fallback",
    );

    // 关闭生成面板后，viewport 位置的单选节点立即恢复显示操作条
    await act(async () => {
      openConfig?.(null);
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "img-viewport",
      "action bar restored after closing config",
    );

    await view.unmount();
  });
});
