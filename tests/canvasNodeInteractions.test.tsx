import { act } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { ConfigOverwriteDialog } from "@/components/shared/ConfigOverwriteDialog";
import { CanvasToolbar } from "@/features/canvas/CanvasToolbar";
import {
  TextDocumentContext,
  VersionSelectorContext,
  type ExpandedVersionStoreState,
} from "@/features/canvas/contexts";
import { AudioNode } from "@/features/canvas/nodes/AudioNode";
import { ImageNode } from "@/features/canvas/nodes/ImageNode";
import { TextNode } from "@/features/canvas/nodes/TextNode";
import { VideoNode } from "@/features/canvas/nodes/VideoNode";
import { TextEditor } from "@/features/canvas/TextEditor";
import { Nodes, type CanvasNode, type Project } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeProject, makeVersion } from "./helpers/factories";

describe("canvas nodes and focus handoff regressions", () => {
  test("canvas text card disables in-card selection while library text previews stay selectable", async () => {
    const libraryView = await render(<MarkdownPreview source="剧本正文" />);
    expect(libraryView.container.querySelector(".markdown-preview")!.className).toContain(
      "select-text",
    );
    await libraryView.unmount();

    const view = await render(
      <ReactFlowProvider>
        <TextDocumentContext
          value={{ body: () => "剧本正文", change: () => {}, flush: () => {}, revision: () => 1 }}
        >
          <TextNode id="text-1" data={{ name: "文本 1" }} />
        </TextDocumentContext>
      </ReactFlowProvider>,
    );

    const preview = view.container.querySelector<HTMLElement>(".markdown-preview")!;
    expect(preview.textContent).toContain("剧本正文");
    expect(preview.className).toContain("select-none");
    expect(preview.className).not.toContain("select-text");
    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="text-1"]')!;
    expect(card.className).not.toContain("cursor-text");
  });

  test("AudioNode sets inert on paused scrubber and returns focus to play button on pause", async () => {
    const media = makeMediaPreview({
      mime_type: "audio/mpeg",
      name: "雨声.mp3",
      media_url: "/rain.mp3",
      duration_ms: 15_000,
    });
    const view = await render(
      <ReactFlowProvider>
        <AudioNode
          id="audio-1"
          data={{
            media,
            name: "音频 1",
            versionCount: 1,
            selectedVersionID: "v1",
          }}
        />
      </ReactFlowProvider>,
    );

    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="audio-1"]')!;
    const playBtn = view.byTestID<HTMLButtonElement>("audio-play-audio-1");
    const audioEl = view.container.querySelector<HTMLAudioElement>("audio")!;
    const scrubberRow = view.container.querySelector<HTMLElement>(".audio-scrubber-row")!;
    const slider = view.container.querySelector<HTMLElement>('input[type="range"]')!;

    expect(playBtn.className).toContain("transition-[background,scale]");
    expect(scrubberRow.hasAttribute("inert")).toBe(true);
    expect(card.className).not.toContain("is-expanded");

    await act(async () => {
      Object.defineProperty(audioEl, "paused", { configurable: true, value: false });
      audioEl.dispatchEvent(new Event("play"));
    });
    expect(scrubberRow.hasAttribute("inert")).toBe(false);
    expect(card.className).toContain("h-[88px]");
    expect(card.className).not.toContain("is-expanded");

    await act(async () => {
      slider.focus();
    });
    expect(document.activeElement).toBe(slider);

    await act(async () => {
      Object.defineProperty(audioEl, "paused", { configurable: true, value: true });
      audioEl.dispatchEvent(new Event("pause"));
    });
    expect(scrubberRow.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(playBtn);
  });

  test("VideoNode uses edge scrubber and swaps exclusively with multi-version controls on playback", async () => {
    const media = makeMediaPreview({
      mime_type: "video/mp4",
      name: "镜头.mp4",
      media_url: "/shot.mp4",
      thumbnail_url: "/shot-poster.jpg",
      duration_ms: 8000,
      width: 640,
      height: 360,
    });
    const versions = [
      makeVersion({ id: "v1", version_number: 1, media }),
      makeVersion({ id: "v2", version_number: 2, media }),
    ];
    const listSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const expandedStore = createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null }));
    const noopAsync = async () => ({
      status: "applied" as const,
      message: "",
    });
    try {
      const view = await render(
        <ReactFlowProvider>
          <VersionSelectorContext
            value={{
              expandedStore,
              setExpandedNodeID: (next) => {
                if (expandedStore.getState().expandedNodeID !== next) {
                  expandedStore.setState({ expandedNodeID: next });
                }
              },
              onRequestSwitchVersion: async () => ({ apply: null }),
              onPreviewVersionConfig: async () => ({
                basis: { revision: 0, wire_signature: "[]" },
                preview: null,
              }),
              onApplyVersionConfig: noopAsync,
              onDeleteVersion: async () => ({ remaining: [], collapsed: true }),
              onRetryVersionConfig: noopAsync,
              onRetryVersionCanvasReload: noopAsync,
              onOpenVersionViewer: () => {},
              onVersionListChange: () => {},
              onAudioDrawerResize: () => {},
            }}
          >
            <VideoNode
              id="video-1"
              data={{
                media,
                name: "视频 1",
                versionCount: 2,
                selectedVersionID: "v2",
              }}
            />
          </VersionSelectorContext>
        </ReactFlowProvider>,
      );

      const playBtn = view.byTestID<HTMLButtonElement>("video-play-video-1");
      expect(playBtn.className).toContain("transition-[background,scale,opacity]");
      expect(playBtn.className).not.toContain("opacity-0");
      expect(view.queryTestID("version-trigger-video-1")).not.toBeNull();
      expect(view.container.querySelector(".video-inline-scrubber")).toBeNull();

      // 展开版本条并把焦点移入其中，随后开始播放应自动收起版本条、交还焦点并独占贴底细线进度条
      await click(view.byTestID("version-trigger-video-1"));
      await waitFor(() => Boolean(view.queryTestID("version-strip-video-1")), "video version strip");
      const collapseBtn = view.byTestID<HTMLButtonElement>("version-collapse-video-1");
      await act(async () => {
        collapseBtn.focus();
      });
      expect(document.activeElement).toBe(collapseBtn);

      const videoEl = view.container.querySelector<HTMLVideoElement>("video")!;
      expect(videoEl.getAttribute("poster")).toBe("/shot-poster.jpg");
      await act(async () => {
        Object.defineProperty(videoEl, "paused", { configurable: true, value: false });
        videoEl.dispatchEvent(new Event("play"));
      });
      await flushMicrotasks();

      expect(expandedStore.getState().expandedNodeID).toBeNull();
      expect(document.activeElement).toBe(playBtn);
      expect(playBtn.className).toContain("opacity-0");
      expect(playBtn.className).toContain("group-hover/video:opacity-100");
      expect(playBtn.className).toContain("focus:opacity-100");
      expect(view.container.querySelector(".video-node-card .inline-version-selector")).toBeNull();
      expect(view.queryTestID("version-strip-video-1")).toBeNull();
      expect(view.queryTestID("version-trigger-video-1")).toBeNull();

      const scrubberWrap = view.container.querySelector<HTMLElement>(
        ".video-node-card .video-inline-scrubber",
      )!;
      expect(scrubberWrap).not.toBeNull();
      expect(scrubberWrap.className).toContain("inset-x-0");
      expect(scrubberWrap.className).toContain("bottom-0");
      expect(scrubberWrap.className).not.toContain("w-[142px]");
      expect(scrubberWrap.className).not.toContain("rounded-pill");
      expect(scrubberWrap.querySelector(".media-scrubber--edge")).not.toBeNull();

      // 暂停后隐藏进度条并恢复折叠态多版本叠片（不自动重新展开版本条）
      await act(async () => {
        Object.defineProperty(videoEl, "paused", { configurable: true, value: true });
        videoEl.dispatchEvent(new Event("pause"));
      });
      expect(view.container.querySelector(".video-inline-scrubber")).toBeNull();
      expect(view.queryTestID("version-trigger-video-1")).not.toBeNull();
      expect(view.queryTestID("version-strip-video-1")).toBeNull();

      const nodesCss = readFileSync(join(import.meta.dir, "../src/styles/nodes.css"), "utf8");
      expect(nodesCss).not.toContain(".video-node-card:has(.inline-version-selector)");
      expect(nodesCss).not.toContain(".video-node-card:has(.version-strip)");
      expect(nodesCss).not.toContain("bottom: 46px;");
      const uiCss = readFileSync(join(import.meta.dir, "../src/styles/ui-primitives.css"), "utf8");
      expect(uiCss).toContain(".media-scrubber--edge .media-scrubber-track");
    } finally {
      listSpy.mockRestore();
    }
  });

  test("ImageNode renders darkroom fallback on load error and clears error when URL changes", async () => {
    const origObserver = globalThis.IntersectionObserver;
    class ImmediateObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    globalThis.IntersectionObserver = ImmediateObserver as unknown as typeof IntersectionObserver;
    try {
      const okDataURL = "data:image/png;base64,iVBORw0KGgo=";
      const broken = makeMediaPreview({
        name: "破图.png",
        media_url: okDataURL,
        thumbnail_url: okDataURL,
      });
      const view = await render(
        <ReactFlowProvider>
          <ImageNode
            id="image-1"
            data={{ media: broken, name: "图片 1", versionCount: 1, selectedVersionID: "v1" }}
          />
        </ReactFlowProvider>,
      );

      const img = view.container.querySelector<HTMLImageElement>("img")!;
      expect(img.getAttribute("src")).toBe(okDataURL);
      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });
      expect(view.container.querySelector("img")).toBeNull();
      expect(view.queryTestID("image-node-fallback")).not.toBeNull();

      const recoveredURL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
      const recovered = makeMediaPreview({
        name: "恢复.png",
        media_url: recoveredURL,
        thumbnail_url: recoveredURL,
      });
      await view.rerender(
        <ReactFlowProvider>
          <ImageNode
            id="image-1"
            data={{ media: recovered, name: "图片 1", versionCount: 1, selectedVersionID: "v1" }}
          />
        </ReactFlowProvider>,
      );
      expect(view.queryTestID("image-node-fallback")).toBeNull();
      expect(view.container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(
        recoveredURL,
      );
    } finally {
      globalThis.IntersectionObserver = origObserver;
    }
  });

  test("TextEditor, CanvasToolbar, and ConfigOverwriteDialog preserve scale/transform overrides", async () => {
    const toolbarView = await render(
      <CanvasToolbar onAdd={() => {}} onImport={() => {}} onOpenLibrary={() => {}} />,
    );
    expect(toolbarView.byTestID("toolbar-add").className).toContain(
      "transition-[background,color,scale]",
    );
    await toolbarView.unmount();

    const editorView = await render(
      <TextEditor
        nodeID="text-1"
        initialBody="正文"
        sourceRect={null}
        onChange={() => {}}
        onFlush={() => {}}
        onClose={() => {}}
      />,
    );
    expect(editorView.byTestID("close-text-editor").className).toContain(
      "transition-[background,border-color,scale]",
    );
    await editorView.unmount();

    const dialogView = await render(
      <ConfigOverwriteDialog
        preview={{
          sourceLabel: "版本 V2",
          beforeModel: {
            providerID: "p1",
            providerLabel: "A",
            modelID: "m1",
            modelLabel: "M1",
            inputMode: "text-to-image",
            inputModeLabel: "文生图",
          },
          afterModel: {
            providerID: "p1",
            providerLabel: "A",
            modelID: "m1",
            modelLabel: "M1",
            inputMode: "text-to-image",
            inputModeLabel: "文生图",
          },
          modelChanged: false,
          promptBefore: "a",
          promptAfter: "b",
          promptChanged: true,
          changedParameterKeys: [],
          preservedWireCount: 0,
          skipped: [],
          replaced: [],
          added: [],
        }}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogView.byTestID("config-overwrite-confirm").className).toContain(
      "hover:not-disabled:transform-none!",
    );
  });

  test("onboarding focus handoff stops retrying and never steals focus once user tabs away", async () => {
    const project = makeProject({ name: "空画布" });
    let canvasNodes: CanvasNode[] = [];
    const backend = createWorkspaceBackend({
      project,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return { project, nodes: structuredClone(canvasNodes) } satisfies {
            project: Project;
            nodes: CanvasNode[];
          };
        }
        if (method === "Projects.CreateCanvasNode") {
          const created = makeCanvasNode({
            node: { id: "node-1", project_id: project.id, type: String(args[1]), name: "文本 1" },
          });
          canvasNodes = [created];
          return structuredClone(created);
        }
        return undefined;
      },
    });

    const origFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
      // 模拟首帧节点尚未完成 ResizeObserver 测量时被浏览器忽略 focus()
      if (this.dataset.canvasMainCard === "node-1") return;
      return origFocus.call(this, options);
    };

    try {
      const view = await mountWorkspace({ mygo: backend.mygo, project });
      await waitFor(() => Boolean(view.queryTestID("empty-canvas-guide")), "empty canvas guide");

      await click(view.byTestID("empty-canvas-add"));
      await waitFor(() => Boolean(view.queryTestID("add-text")), "create menu");
      await click(view.byTestID("add-text"));
      await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "created node");
      await waitFor(
        () => document.activeElement?.classList.contains("ticket-canvas") ?? false,
        "canvas fallback focus",
      );

      const toolbarLib = view.byTestID<HTMLButtonElement>("toolbar-library");
      await act(async () => {
        toolbarLib.focus();
      });
      expect(document.activeElement).toBe(toolbarLib);

      HTMLElement.prototype.focus = origFocus;
      for (let idx = 0; idx < 12; idx++) {
        await act(
          async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
        );
      }
      await flushMicrotasks();
      expect(document.activeElement).toBe(toolbarLib);
    } finally {
      HTMLElement.prototype.focus = origFocus;
    }
  });
});
