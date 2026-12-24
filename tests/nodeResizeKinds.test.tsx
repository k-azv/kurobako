import { act } from "react";
import { describe, expect, test } from "bun:test";
import { canvasStore } from "@/features/canvas/canvasStore";
import type { Canvas, CanvasNode, NodeLayout, NodeLayoutUpdate, Project, UndoResult } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, dispatchPointer, flushMicrotasks, pressKey, waitFor } from "./helpers/dom";
import {
  makeCanvasNode,
  makeConfig,
  makeMediaPreview,
  makeProject,
  makeTaskSummary,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

async function selectNode(nodeID: string) {
  await act(async () => {
    canvasStore.getState().applyFlowNodeChanges(
      canvasStore.getState().nodes.map((node) => ({
        id: node.id,
        type: "select" as const,
        selected: node.id === nodeID,
      })),
    );
  });
}

describe("video, audio, and text node resize", () => {
  test("VideoNode enables corner aspect-ratio resize, keeps handle clearance, widens version strip, and recomputes height on media/version swap without persisting", async () => {
    const project: Project = makeProject({ id: "resize-video", name: "视频缩放" });
    const wideMedia = makeMediaPreview({
      mime_type: "video/mp4",
      name: "wide.mp4",
      media_url: "/wide.mp4",
      thumbnail_url: "/wide.jpg",
      width: 800,
      height: 400,
      duration_ms: 8000,
    });
    const tallMedia = makeMediaPreview({
      mime_type: "video/mp4",
      name: "tall.mp4",
      media_url: "/tall.mp4",
      thumbnail_url: "/tall.jpg",
      width: 400,
      height: 800,
      duration_ms: 8000,
    });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "vid-1",
          type: "video",
          name: "主视频",
          media: wideMedia,
          version_count: 5,
          selected_version_id: "v5",
        },
        x: 100,
        y: 120,
        width: 224,
        height: 112,
        z_index: 2,
      }),
      makeCanvasNode({
        node: { id: "vid-empty", type: "video", name: "空视频" },
        x: 500,
        y: 120,
        width: 224,
        height: 126,
        z_index: 3,
      }),
    ];
    const versions = [1, 2, 3, 4, 5].map((num) =>
      makeVersion({ id: `v${num}`, version_number: num, media: num === 5 ? wideMedia : tallMedia }),
    );
    const updates: NodeLayoutUpdate[] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        if (method === "Nodes.ListNodeVersions") {
          return versions;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="vid-1"]')), "video mounted");

    // 空视频节点也提供四角等比缩放（16:9）
    await selectNode("vid-empty");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-vid-empty-se")), "empty video handle");
    expect(view.queryTestID("resize-handle-vid-empty-e")).toBeNull();
    const emptyHandlesRoot = view.container.querySelector<HTMLElement>(
      '[data-resize-handles="vid-empty"]',
    )!;
    expect(emptyHandlesRoot.style.getPropertyValue("--resize-corner-outset")).toBe("8px");
    const emptySE = view.byTestID("resize-handle-vid-empty-se");
    await dispatchPointer(emptySE, "pointerdown", { clientX: 724, clientY: 246, pointerId: 1 });
    await dispatchPointer(emptySE, "pointermove", { clientX: 820, clientY: 246, pointerId: 1 });
    await dispatchPointer(emptySE, "pointerup", { clientX: 820, clientY: 246, pointerId: 1 });
    await waitFor(() => updates.length === 1, "empty video committed");
    expect(updates[0]).toEqual({ id: "vid-empty", x: 500, y: 120, width: 320, height: 180 });

    // 有媒体视频节点拖拽右下角放大并展开水平版本条，卡片宽度与版本条容器同步放宽
    await selectNode("vid-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-vid-1-se")), "video handle");
    expect(view.queryTestID("resize-handle-vid-1-w")).toBeNull();
    await click(view.byTestID("version-trigger-vid-1"));
    await waitFor(() => Boolean(view.queryTestID("version-strip-vid-1")), "version strip visible");

    const se = view.byTestID("resize-handle-vid-1-se");
    await dispatchPointer(se, "pointerdown", { clientX: 324, clientY: 232, pointerId: 2 });
    await dispatchPointer(se, "pointermove", { clientX: 500, clientY: 232, pointerId: 2 });
    await dispatchPointer(se, "pointerup", { clientX: 500, clientY: 232, pointerId: 2 });
    await waitFor(() => updates.length === 2, "video resize committed");
    expect(updates[1]).toEqual({ id: "vid-1", x: 100, y: 120, width: 400, height: 200 });

    const article = view.container.querySelector<HTMLElement>('[data-id="vid-1"] .canvas-node')!;
    expect(article.style.width).toBe("400px");
    const versionSelector = view.container.querySelector<HTMLElement>(
      '[data-id="vid-1"] .inline-version-selector',
    )!;
    expect(article.contains(versionSelector)).toBe(true);
    expect(versionSelector.style.width).toBe("");

    // 换素材 / 切换不同比例版本：保留持久化宽度 400，实时按新比例 1:2 重算高度 800，不写库
    const swappedCanvas: Canvas = {
      project,
      groups: [],
      nodes: [
        makeCanvasNode({
          node: {
            id: "vid-1",
            type: "video",
            name: "主视频",
            media: tallMedia,
            version_count: 5,
            selected_version_id: "v4",
          },
          x: 100,
          y: 120,
          width: 400,
          height: 200,
          z_index: 2,
        }),
        nodes[1]!,
      ],
    };
    await act(async () => {
      canvasStore.getState().applySnapshot(swappedCanvas, 10, "vid-1");
    });
    await flushMicrotasks();
    expect(article.style.width).toBe("400px");
    const videoEl = view.container.querySelector<HTMLVideoElement>('[data-id="vid-1"] video')!;
    expect(videoEl.style.aspectRatio).toBe("0.5 / 1");
    expect(updates).toHaveLength(2);

    // 切换比例后再从右下角起拖，应以新比例 (400×800) 平滑起步并锚定左上角
    await dispatchPointer(se, "pointerdown", { clientX: 500, clientY: 920, pointerId: 3 });
    await dispatchPointer(se, "pointermove", { clientX: 400, clientY: 920, pointerId: 3 });
    await dispatchPointer(se, "pointerup", { clientX: 400, clientY: 920, pointerId: 3 });
    await waitFor(() => updates.length === 3, "post-swap resize committed");
    expect(updates[2]).toEqual({ id: "vid-1", x: 100, y: 120, width: 300, height: 600 });
  });

  test("AudioNode exposes only port-clearing side handles, preserves 64 persisted height across playback 64/88, adapts drawer/lip/ghost to full width, and resets idempotently", async () => {
    const project: Project = makeProject({ id: "resize-audio", name: "音频缩放" });
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      name: "长名称环境雨声轨道.mp3",
      media_url: "/rain.mp3",
      duration_ms: 15_000,
      width: 0,
      height: 0,
    });
    const versions = [1, 2].map((num) =>
      makeVersion({ id: `av${num}`, version_number: num, media: audioMedia }),
    );
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "aud-1",
          type: "audio",
          name: "主音频",
          media: audioMedia,
          version_count: 2,
          selected_version_id: "av2",
        },
        x: 100,
        y: 100,
        width: 224,
        height: 64,
        z_index: 4,
      }),
    ];
    const updates: NodeLayoutUpdate[] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        if (method === "Nodes.ListNodeVersions") {
          return versions;
        }
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="aud-1"]')), "audio mounted");

    await selectNode("aud-1");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-aud-1-e")), "audio east handle");
    expect(view.queryTestID("resize-handle-aud-1-w")).not.toBeNull();
    for (const forbidden of ["nw", "ne", "se", "sw", "n", "s"]) {
      expect(view.queryTestID(`resize-handle-aud-1-${forbidden}`)).toBeNull();
    }

    // 左右边热区拆分为上下两段子带避让垂直中点 36px 端口区
    const eastHandle = view.byTestID("resize-handle-aud-1-e");
    const westHandle = view.byTestID("resize-handle-aud-1-w");
    expect(eastHandle.querySelectorAll(".node-resize-edge-band")).toHaveLength(2);
    expect(westHandle.querySelectorAll(".node-resize-edge-band")).toHaveLength(2);

    // 音频版本选择器容器、唇边与抽屉无固定内联宽度，随节点容器宽度自适应
    const article = view.container.querySelector<HTMLElement>('[data-id="aud-1"] .canvas-node')!;
    const selector = view.container.querySelector<HTMLElement>(
      '[data-id="aud-1"] .audio-version-selector',
    )!;
    const lip = view.byTestID("version-trigger-aud-1");
    expect(selector.style.width).toBe("");
    expect(lip.style.width).toBe("");

    await click(lip);
    await waitFor(() => Boolean(view.queryTestID("audio-version-drawer-aud-1")), "audio drawer");
    const drawer = view.byTestID("audio-version-drawer-aud-1");
    expect(article.contains(drawer)).toBe(true);
    expect(drawer.style.width).toBe("");

    // 播放中展开进度条（scrubber 行取消 inert），拖右边放大至 360 后持久化高度仍为 64 且播放态保持
    const audioEl = view.container.querySelector<HTMLAudioElement>('[data-id="aud-1"] audio')!;
    const scrubberRow = view.container.querySelector<HTMLElement>(
      '[data-id="aud-1"] .audio-scrubber-row',
    )!;
    await act(async () => {
      Object.defineProperty(audioEl, "paused", { configurable: true, value: false });
      audioEl.dispatchEvent(new Event("play"));
    });
    expect(scrubberRow.hasAttribute("inert")).toBe(false);

    await dispatchPointer(eastHandle, "pointerdown", { clientX: 324, clientY: 110, pointerId: 4 });
    await dispatchPointer(eastHandle, "pointermove", { clientX: 460, clientY: 150, pointerId: 4 });
    await dispatchPointer(eastHandle, "pointerup", { clientX: 460, clientY: 150, pointerId: 4 });
    await waitFor(() => updates.length === 1, "audio east resize committed");
    expect(updates[0]).toEqual({ id: "aud-1", x: 100, y: 100, width: 360, height: 64 });
    expect(article.style.width).toBe("360px");
    expect(scrubberRow.hasAttribute("inert")).toBe(false);

    // 拖左边收缩至下限 180，锚定右边界 460
    await dispatchPointer(westHandle, "pointerdown", { clientX: 100, clientY: 110, pointerId: 5 });
    await dispatchPointer(westHandle, "pointermove", { clientX: 400, clientY: 110, pointerId: 5 });
    await dispatchPointer(westHandle, "pointerup", { clientX: 400, clientY: 110, pointerId: 5 });
    await waitFor(() => updates.length === 2, "audio west resize committed");
    expect(updates[1]).toEqual({ id: "aud-1", x: 280, y: 100, width: 180, height: 64 });

    // 双击手柄原地保持左上角 (280, 100) 复位 224×64，再次双击幂等
    await act(async () => {
      eastHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => updates.length === 3, "audio reset committed");
    expect(updates[2]).toEqual({ id: "aud-1", x: 280, y: 100, width: 224, height: 64 });

    await act(async () => {
      eastHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updates).toHaveLength(3);
  });

  test("AudioVersionWaveform scales bar count to fill widened audio version drawer tracks", async () => {
    const project: Project = makeProject({ id: "resize-audio-wave", name: "音频波形缩放" });
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      name: "wave.mp3",
      media_url: "/wave.mp3",
      duration_ms: 12_000,
      width: 0,
      height: 0,
    });
    const versions = [1, 2].map((num) =>
      makeVersion({ id: `wv${num}`, version_number: num, media: audioMedia }),
    );
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "aud-wave",
          type: "audio",
          name: "波形音频",
          media: audioMedia,
          version_count: 2,
          selected_version_id: "wv2",
        },
        x: 100,
        y: 100,
        width: 224,
        height: 64,
        z_index: 1,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method): Promise<unknown> => {
        if (method === "Nodes.ListNodeVersions") return versions;
        return undefined;
      },
    });
    const origResizeObserver = globalThis.ResizeObserver;
    const observers = new Set<ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.callback);
      }
    } as unknown as typeof ResizeObserver;

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(
        () => Boolean(view.container.querySelector('[data-id="aud-wave"]')),
        "audio wave mounted",
      );
      await click(view.byTestID("version-trigger-aud-wave"));
      await waitFor(
        () => Boolean(view.queryTestID("audio-version-drawer-aud-wave")),
        "audio wave drawer",
      );

      const wave = view.container.querySelector<HTMLElement>(
        '[data-testid="audio-version-drawer-aud-wave"] .audio-version-wave',
      )!;
      expect(wave.className).toContain("justify-between");
      expect(wave.querySelectorAll("span")).toHaveLength(12);

      let mockWidth = 112;
      Object.defineProperty(wave, "clientWidth", { configurable: true, get: () => mockWidth });
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(wave.querySelectorAll("span")).toHaveLength(28);

      mockWidth = 308;
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(wave.querySelectorAll("span")).toHaveLength(77);
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  test("TextNode exposes 8 handles, starts adaptive drags from measured main-card height without hint pollution, lifts 188px clamp with overflow-only fade, hides handles when editing, and resets to 224x0", async () => {
    const project: Project = makeProject({ id: "resize-text", name: "文本缩放" });
    const longBody = Array.from(
      { length: 12 },
      (_entry, index) => `第 ${index + 1} 段分镜脚本文案内容`,
    ).join("\n\n");
    const lengthTask = makeTaskSummary({
      id: "txt-task-len",
      node_id: "txt-1",
      node_kind: "text",
      status: "succeeded",
      finish_reason: "length",
    });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: { id: "txt-1", type: "text", name: "长脚本", current_asset_id: "" },
        x: 80,
        y: 90,
        width: 224,
        height: 0,
        z_index: 2,
      }),
      makeCanvasNode({
        node: { id: "txt-legacy", type: "text", name: "音频切文本", current_asset_id: "" },
        x: 420,
        y: 90,
        width: 224,
        height: 64,
        z_index: 3,
      }),
    ];
    const updates: NodeLayoutUpdate[] = [];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      tasks: [lengthTask],
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          const next = args[1] as NodeLayoutUpdate;
          updates.push(next);
          return null;
        }
        if (method === "Nodes.GetNode") {
          const nodeID = String(args[0]);
          const found = nodes.find((candidate) => candidate.node.id === nodeID)!;
          return { ...found.node, text_body: longBody };
        }
        return undefined;
      },
    });

    const origResizeObserver = globalThis.ResizeObserver;
    const origIntersectionObserver = globalThis.IntersectionObserver;
    const observers = new Set<ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.callback);
      }
    } as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(view.container.querySelector('[data-id="txt-1"]')), "text mounted");
      await waitFor(() => Boolean(view.queryTestID("text-length-hint")), "length hint visible");
      await waitFor(
        () => Boolean(view.container.querySelector('[data-id="txt-1"] .markdown-preview')),
        "markdown preview loaded",
      );

      // 截断提示条位于主卡外侧且不带固定内联宽度，不污染主卡高度测量
      const hint = view.byTestID("text-length-hint");
      expect(hint.closest("[data-canvas-main-card]")).toBeNull();
      expect(hint.style.width).toBe("");

      // 单选文本显示四角 + 四边热区，左右边热区避让中点端口
      await selectNode("txt-1");
      await waitFor(() => Boolean(view.queryTestID("resize-handle-txt-1-s")), "text south handle");
      for (const handle of ["nw", "ne", "se", "sw", "n", "e", "s", "w"]) {
        expect(view.queryTestID(`resize-handle-txt-1-${handle}`)).not.toBeNull();
      }
      expect(view.byTestID("resize-handle-txt-1-w").querySelectorAll(".node-resize-edge-band")).toHaveLength(2);
      expect(view.byTestID("resize-handle-txt-1-e").querySelectorAll(".node-resize-edge-band")).toHaveLength(2);

      // 自适应态无显式 inline height，预览处于截断态
      const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="txt-1"]')!;
      const preview = view.container.querySelector<HTMLElement>('[data-id="txt-1"] .markdown-preview')!;
      expect(card.style.height).toBe("");
      expect(preview.classList.contains("markdown-preview--clamped")).toBe(true);

      // 模拟实测主卡高 172px（不被提示条污染），从底边起拖向下 128px 应平滑落到 300px
      Object.defineProperty(card, "offsetHeight", { configurable: true, value: 172 });
      const south = view.byTestID("resize-handle-txt-1-s");
      await dispatchPointer(south, "pointerdown", { clientX: 192, clientY: 262, pointerId: 10 });
      await dispatchPointer(south, "pointermove", { clientX: 192, clientY: 390, pointerId: 10 });
      await dispatchPointer(south, "pointerup", { clientX: 192, clientY: 390, pointerId: 10 });
      await waitFor(() => updates.length === 1, "text south resize committed");
      expect(updates[0]).toEqual({ id: "txt-1", x: 80, y: 90, width: 224, height: 300 });

      // 显式高度 >= 126 固定卡片高度并解除截断上限，溢出差值 > 4px 才触发渐隐遮罩
      expect(card.style.height).toBe("300px");
      expect(preview.classList.contains("markdown-preview--clamped")).toBe(false);

      let mockClientHeight = 337;
      Object.defineProperty(preview, "scrollHeight", { configurable: true, get: () => 340 });
      Object.defineProperty(preview, "clientHeight", { configurable: true, get: () => mockClientHeight });
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(preview.classList.contains("markdown-preview--faded")).toBe(false);

      mockClientHeight = 335;
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(preview.classList.contains("markdown-preview--faded")).toBe(true);

      mockClientHeight = 400;
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(preview.classList.contains("markdown-preview--faded")).toBe(false);

      // 双击手柄保持左上角复位为 224×0 自适应，再次双击幂等
      await act(async () => {
        south.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await waitFor(() => updates.length === 2, "text reset committed");
      expect(updates[1]).toEqual({ id: "txt-1", x: 80, y: 90, width: 224, height: 0 });
      await act(async () => {
        south.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(updates).toHaveLength(2);

      // 打开文本编辑器进入隐藏源态时隐藏缩放手柄
      await act(async () => {
        card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await waitFor(
        () => view.container.querySelector('[data-id="txt-1"] .is-editor-source') !== null,
        "editor source hidden",
      );
      expect(view.queryTestID("resize-handle-txt-1-se")).toBeNull();

      // 音频 224×64 切文本后拖右边仅改宽，持久化 height 归一为 0（而非非法 64）
      await selectNode("txt-legacy");
      await waitFor(() => Boolean(view.queryTestID("resize-handle-txt-legacy-e")), "legacy east handle");
      const legacyEast = view.byTestID("resize-handle-txt-legacy-e");
      await dispatchPointer(legacyEast, "pointerdown", { clientX: 644, clientY: 120, pointerId: 11 });
      await dispatchPointer(legacyEast, "pointermove", { clientX: 720, clientY: 120, pointerId: 11 });
      await dispatchPointer(legacyEast, "pointerup", { clientX: 720, clientY: 120, pointerId: 11 });
      await waitFor(() => updates.length === 3, "legacy horizontal drag committed");
      expect(updates[2]).toEqual({ id: "txt-legacy", x: 420, y: 90, width: 300, height: 0 });
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
      globalThis.IntersectionObserver = origIntersectionObserver;
    }
  });

  test("cross-type empty audio/image to text preserves layout semantics, supports long text stretch/reset, and interleaves continuous undo/redo", async () => {
    const project: Project = makeProject({ id: "resize-cross-type", name: "跨类型双向恢复" });
    const longBody = Array.from(
      { length: 12 },
      (_entry, index) => `跨类型长正文段落 ${index + 1}`,
    ).join("\n\n");
    type NodeState = { type: "image" | "text"; layout: NodeLayout; body: string };
    const imgState: NodeState = {
      type: "image",
      layout: { id: "n-img", x: 100, y: 100, width: 224, height: 126, z_index: 2 },
      body: "",
    };
    const audioTextNode = makeCanvasNode({
      node: { id: "n-aud-text", type: "text", name: "空音频切文本" },
      x: 450,
      y: 100,
      width: 224,
      height: 64,
      z_index: 3,
    });
    const undoStack: Array<{ kind: "change_node_type" | "resize_node"; state: { type: "image" | "text"; layout: NodeLayout } }> = [];
    const redoStack: Array<{ kind: "change_node_type" | "resize_node"; state: { type: "image" | "text"; layout: NodeLayout } }> = [];
    const layoutUpdates: NodeLayoutUpdate[] = [];
    const makeUndoState = () => ({
      project_id: project.id,
      can_undo: undoStack.length > 0,
      depth: undoStack.length,
      next_kind: undoStack.at(-1)?.kind ?? "",
      can_redo: redoStack.length > 0,
      redo_depth: redoStack.length,
      next_redo_kind: redoStack.at(-1)?.kind ?? "",
    });
    const currentCanvas = (): Canvas => ({
      project,
      groups: [],
      nodes: [
        makeCanvasNode({
          node: { id: "n-img", type: imgState.type, name: "跨类型节点" },
          x: imgState.layout.x,
          y: imgState.layout.y,
          width: imgState.layout.width,
          height: imgState.layout.height,
          z_index: imgState.layout.z_index,
        }),
        audioTextNode,
      ],
    });

    const backend = createWorkspaceBackend({
      project,
      nodes: currentCanvas().nodes,
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.GetCanvas") {
          return currentCanvas();
        }
        if (method === "Projects.GetCanvasLayouts") {
          return [{ ...imgState.layout }];
        }
        if (method === "Projects.UpdateNodeLayout") {
          const next = args[1] as NodeLayoutUpdate;
          layoutUpdates.push(next);
          if (next.id === "n-img") {
            undoStack.push({
              kind: "resize_node",
              state: { type: imgState.type, layout: { ...imgState.layout } },
            });
            redoStack.length = 0;
            imgState.layout = { ...imgState.layout, x: next.x, y: next.y, width: next.width, height: next.height };
          }
          return null;
        }
        if (method === "Nodes.GetNode") {
          const nodeID = String(args[0]);
          if (nodeID === "n-img") {
            return { ...currentCanvas().nodes[0]!.node, text_body: imgState.body };
          }
          return { ...audioTextNode.node, text_body: "" };
        }
        if (method === "Undo.Undo") {
          const entry = undoStack.pop()!;
          redoStack.push({
            kind: entry.kind,
            state: { type: imgState.type, layout: { ...imgState.layout } },
          });
          imgState.type = entry.state.type;
          imgState.layout = { ...entry.state.layout };
          return {
            applied: true,
            kind: entry.kind,
            target_node_id: "n-img",
            opens_config: false,
            state: makeUndoState(),
          } satisfies UndoResult;
        }
        if (method === "Undo.Redo") {
          const entry = redoStack.pop()!;
          undoStack.push({
            kind: entry.kind,
            state: { type: imgState.type, layout: { ...imgState.layout } },
          });
          imgState.type = entry.state.type;
          imgState.layout = { ...entry.state.layout };
          return {
            applied: true,
            kind: entry.kind,
            target_node_id: "n-img",
            opens_config: false,
            state: makeUndoState(),
          } satisfies UndoResult;
        }
        return undefined;
      },
    });

    const origResizeObserver = globalThis.ResizeObserver;
    const origIntersectionObserver = globalThis.IntersectionObserver;
    const observers = new Set<ResizeObserverCallback>();
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.callback);
      }
    } as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(view.container.querySelector('[data-id="n-img"]')), "mounted");

      // 空音频 224×64 切文本已呈自适应，双击复位幂等（零写入）
      await selectNode("n-aud-text");
      await waitFor(() => Boolean(view.queryTestID("resize-handle-n-aud-text-s")), "aud-text handle");
      const audTextCard = view.container.querySelector<HTMLElement>(
        '[data-canvas-main-card="n-aud-text"]',
      )!;
      expect(audTextCard.style.height).toBe("");
      await act(async () => {
        view
          .byTestID("resize-handle-n-aud-text-s")
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(layoutUpdates).toHaveLength(0);

      // 空图片 224×126 切为文本并输入长正文：不改写布局记录，按固定 126px 渲染
      undoStack.push({
        kind: "change_node_type",
        state: { type: "image", layout: { ...imgState.layout } },
      });
      imgState.type = "text";
      imgState.body = longBody;
      await act(async () => {
        canvasStore.getState().applySnapshot(currentCanvas(), 5, "n-img");
      });
      await waitFor(
        () => Boolean(view.container.querySelector('[data-id="n-img"] .markdown-preview')),
        "switched text preview loaded",
      );
      const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="n-img"]')!;
      const preview = view.container.querySelector<HTMLElement>('[data-id="n-img"] .markdown-preview')!;
      expect(card.style.height).toBe("126px");
      expect(preview.classList.contains("markdown-preview--clamped")).toBe(false);

      Object.defineProperty(preview, "scrollHeight", { configurable: true, get: () => 260 });
      Object.defineProperty(preview, "clientHeight", { configurable: true, get: () => 94 });
      await act(async () => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(preview.classList.contains("markdown-preview--faded")).toBe(true);

      // 拖底边拉伸至 300px，再双击复位为 224×0 自适应
      await selectNode("n-img");
      await waitFor(() => Boolean(view.queryTestID("resize-handle-n-img-s")), "n-img south handle");
      const south = view.byTestID("resize-handle-n-img-s");
      await dispatchPointer(south, "pointerdown", { clientX: 200, clientY: 226, pointerId: 21 });
      await dispatchPointer(south, "pointermove", { clientX: 200, clientY: 400, pointerId: 21 });
      await dispatchPointer(south, "pointerup", { clientX: 200, clientY: 400, pointerId: 21 });
      await waitFor(() => layoutUpdates.length === 1, "stretch committed");
      expect(layoutUpdates[0]).toEqual({ id: "n-img", x: 100, y: 100, width: 224, height: 300 });
      expect(card.style.height).toBe("300px");

      await act(async () => {
        south.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await waitFor(() => layoutUpdates.length === 2, "reset committed");
      expect(layoutUpdates[1]).toEqual({ id: "n-img", x: 100, y: 100, width: 224, height: 0 });
      expect(card.style.height).toBe("");

      // 连续 3 步撤销：224×0 -> 224×300 -> text 224×126 -> image 224×126
      await pressKey(window, "z", { ctrlKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.height === 300, "undo reset");
      expect(card.style.height).toBe("300px");

      await pressKey(window, "z", { ctrlKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.height === 126, "undo stretch");
      expect(card.style.height).toBe("126px");

      await pressKey(window, "z", { ctrlKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.node.type === "image", "undo type");

      // 连续 3 步重做：image -> text 224×126 -> 224×300 -> 224×0
      await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.node.type === "text", "redo type");
      expect(
        view.container.querySelector<HTMLElement>('[data-canvas-main-card="n-img"]')?.style.height,
      ).toBe("126px");

      await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.height === 300, "redo stretch");
      expect(
        view.container.querySelector<HTMLElement>('[data-canvas-main-card="n-img"]')?.style.height,
      ).toBe("300px");

      await pressKey(window, "Z", { ctrlKey: true, shiftKey: true });
      await waitFor(() => canvasStore.getState().records[0]?.height === 0, "redo reset");
      expect(
        view.container.querySelector<HTMLElement>('[data-canvas-main-card="n-img"]')?.style.height,
      ).toBe("");
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
      globalThis.IntersectionObserver = origIntersectionObserver;
    }
  });

  test("scales --resize-corner-outset on ultra-wide nodes so 12px corner handles never overlap the 28px center port hit area", async () => {
    const project: Project = makeProject({ id: "resize-corner-outset", name: "超宽图角点避让" });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: {
          id: "wide-16",
          type: "image",
          name: "10比1超宽图",
          media: makeMediaPreview({ width: 1600, height: 160 }),
        },
        x: 60,
        y: 80,
        width: 160,
        height: 16,
        z_index: 1,
      }),
      makeCanvasNode({
        node: {
          id: "wide-10",
          type: "image",
          name: "16比1极宽图",
          media: makeMediaPreview({ width: 1600, height: 100 }),
        },
        x: 320,
        y: 80,
        width: 160,
        height: 10,
        z_index: 2,
      }),
      makeCanvasNode({
        node: {
          id: "normal-112",
          type: "image",
          name: "常规图",
          media: makeMediaPreview({ width: 800, height: 400 }),
        },
        x: 580,
        y: 80,
        width: 224,
        height: 112,
        z_index: 3,
      }),
    ];
    const backend = createWorkspaceBackend({ project, nodes });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="normal-112"]')), "mounted");

    const cases = [
      { id: "wide-16", height: 16, expectedOutset: 18 },
      { id: "wide-10", height: 10, expectedOutset: 21 },
      { id: "normal-112", height: 112, expectedOutset: 8 },
    ];
    for (const tc of cases) {
      await selectNode(tc.id);
      await waitFor(() => Boolean(view.queryTestID(`resize-handle-${tc.id}-se`)), `${tc.id} handles`);
      const handlesRoot = view.container.querySelector<HTMLElement>(
        `[data-resize-handles="${tc.id}"]`,
      )!;
      const raw = handlesRoot.style.getPropertyValue("--resize-corner-outset");
      expect(raw).toBe(`${tc.expectedOutset}px`);
      const outset = Number.parseFloat(raw);
      // 顶部角点区间 [-T, -T+12] 与底部角点区间 [h+T-12, h+T] 均不得侵入端口热区 [h/2-14, h/2+14]
      expect(-outset + 12).toBeLessThanOrEqual(tc.height / 2 - 14);
      expect(tc.height + outset - 12).toBeGreaterThanOrEqual(tc.height / 2 + 14);
    }
  });

  test("cancels active resize cleanly when empty video or audio node swaps to player subtree on task completion", async () => {
    const project: Project = makeProject({ id: "resize-media-swap-unmount", name: "播放器切换卸载" });
    const updates: NodeLayoutUpdate[] = [];
    const videoMedia = makeMediaPreview({
      mime_type: "video/mp4",
      name: "done.mp4",
      media_url: "/done.mp4",
      thumbnail_url: "/done.jpg",
      width: 800,
      height: 400,
      duration_ms: 4000,
    });
    const audioMedia = makeMediaPreview({
      mime_type: "audio/mpeg",
      name: "done.mp3",
      media_url: "/done.mp3",
      duration_ms: 5000,
      width: 0,
      height: 0,
    });
    const nodes: CanvasNode[] = [
      makeCanvasNode({
        node: { id: "vid-empty", type: "video", name: "待生成视频" },
        x: 60,
        y: 80,
        width: 224,
        height: 126,
        z_index: 1,
      }),
      makeCanvasNode({
        node: { id: "aud-empty", type: "audio", name: "待生成音频" },
        x: 420,
        y: 80,
        width: 224,
        height: 64,
        z_index: 2,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes,
      configs: { "vid-empty": makeConfig(), "aud-empty": makeConfig() },
      handle: async (method, args): Promise<unknown> => {
        if (method === "Projects.UpdateNodeLayout") {
          updates.push(args[1] as NodeLayoutUpdate);
          return null;
        }
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(view.container.querySelector('[data-id="aud-empty"]')), "mounted");

    // 1) 空视频节点拖拽中完成生成，切换为 VideoPlayer 子树卸载旧手柄
    const vidCard = view.container.querySelector<HTMLElement>('[data-canvas-main-card="vid-empty"]')!;
    await act(async () => {
      vidCard.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await selectNode("vid-empty");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-vid-empty-se")), "vid handle");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "vid-empty",
      "vid dock",
    );
    const oldVidHandle = view.byTestID("resize-handle-vid-empty-se");
    await dispatchPointer(oldVidHandle, "pointerdown", { clientX: 284, clientY: 206, pointerId: 91 });
    await dispatchPointer(oldVidHandle, "pointermove", { clientX: 384, clientY: 206, pointerId: 91 });
    expect(
      canvasStore.getState().nodes.find((node) => node.id === "vid-empty")?.data.layoutWidth,
    ).toBe(324);
    expect(view.byTestID("node-configuration-dock").dataset.suspended).toBe("true");

    const vidDoneCanvas: Canvas = {
      project,
      groups: [],
      nodes: [
        makeCanvasNode({
          node: { id: "vid-empty", type: "video", name: "待生成视频", media: videoMedia },
          x: 60,
          y: 80,
          width: 224,
          height: 126,
          z_index: 1,
        }),
        nodes[1]!,
      ],
    };
    await act(async () => {
      canvasStore.getState().applySnapshot(vidDoneCanvas, 10, "vid-empty");
    });
    await waitFor(
      () => Boolean(view.container.querySelector('[data-id="vid-empty"] video')),
      "video player mounted",
    );
    expect(
      canvasStore.getState().nodes.find((node) => node.id === "vid-empty")?.data.layoutWidth,
    ).toBe(224);
    expect(view.byTestID("node-configuration-dock").dataset.suspended).not.toBe("true");
    await dispatchPointer(oldVidHandle, "pointerup", { clientX: 384, clientY: 206, pointerId: 91 });
    expect(updates).toHaveLength(0);

    // 2) 空音频节点拖拽中完成生成，切换为 AudioPlayer 子树卸载旧手柄
    const audCard = view.container.querySelector<HTMLElement>('[data-canvas-main-card="aud-empty"]')!;
    await act(async () => {
      audCard.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await selectNode("aud-empty");
    await waitFor(() => Boolean(view.queryTestID("resize-handle-aud-empty-e")), "aud handle");
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "aud-empty",
      "aud dock",
    );
    const oldAudHandle = view.byTestID("resize-handle-aud-empty-e");
    await dispatchPointer(oldAudHandle, "pointerdown", { clientX: 644, clientY: 100, pointerId: 92 });
    await dispatchPointer(oldAudHandle, "pointermove", { clientX: 744, clientY: 100, pointerId: 92 });
    expect(
      canvasStore.getState().nodes.find((node) => node.id === "aud-empty")?.data.layoutWidth,
    ).toBe(324);
    expect(view.byTestID("node-configuration-dock").dataset.suspended).toBe("true");

    const audDoneCanvas: Canvas = {
      project,
      groups: [],
      nodes: [
        vidDoneCanvas.nodes[0]!,
        makeCanvasNode({
          node: { id: "aud-empty", type: "audio", name: "待生成音频", media: audioMedia },
          x: 420,
          y: 80,
          width: 224,
          height: 64,
          z_index: 2,
        }),
      ],
    };
    await act(async () => {
      canvasStore.getState().applySnapshot(audDoneCanvas, 11, "aud-empty");
    });
    await waitFor(
      () => Boolean(view.container.querySelector('[data-id="aud-empty"] audio')),
      "audio player mounted",
    );
    expect(
      canvasStore.getState().nodes.find((node) => node.id === "aud-empty")?.data.layoutWidth,
    ).toBe(224);
    expect(view.byTestID("node-configuration-dock").dataset.suspended).not.toBe("true");
    await dispatchPointer(oldAudHandle, "pointerup", { clientX: 744, clientY: 100, pointerId: 92 });
    expect(updates).toHaveLength(0);
  });
});
