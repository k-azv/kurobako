import { act, type MouseEvent as ReactMouseEvent } from "react";
import { describe, expect, test } from "bun:test";
import { handleNodeClick, handleNodeDoubleClick } from "@/features/canvas/canvasSurface";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, dispatchPointer, pressKey, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeProject } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
const project = makeProject({ name: "画布工具模式" });
const nodeRecord = makeCanvasNode({ node: { id: "node-1", name: "镜头 1", type: "image" } });
const flowNode = {
  id: "node-1",
  type: "image",
  position: { x: 100, y: 100 },
  data: {
    name: "镜头 1",
    currentAssetID: "",
    media: null,
    layoutWidth: 224,
    layoutHeight: 126,
    versionCount: 0,
    selectedVersionID: "",
    revision: 0,
    taskLocked: false,
    displayTask: null,
  },
} as CanvasFlowNode;

async function mountCanvas() {
  const backend = createWorkspaceBackend({ project, nodes: [nodeRecord] });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector('[data-id="node-1"]')), "canvas node");
  return view;
}

function canvasElement(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>(".ticket-canvas");
  if (!element) throw new Error("missing canvas");
  return element;
}

function pressWindowKey(key: string, options: KeyboardEventInit = {}): Promise<void> {
  return pressKey(window, key, options);
}

async function releaseWindowKey(key: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key }));
  });
}

describe("canvas tool modes", () => {
  test("defaults to select and switches through toolbar and keyboard shortcuts", async () => {
    const view = await mountCanvas();
    const canvas = canvasElement(view.container);
    expect(canvas.dataset.canvasTool).toBe("select");
    expect(view.byTestID("canvas-tool-select").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("canvas-tool-hand").getAttribute("aria-pressed")).toBe("false");
    expect(view.byTestID("canvas-tool-select").textContent?.trim()).toBe("");
    expect(view.byTestID("canvas-tool-hand").textContent?.trim()).toBe("");
    expect(view.byTestID("canvas-tool-select").getAttribute("aria-label")).toBe("选择工具 (V)");
    expect(view.byTestID("canvas-tool-hand").getAttribute("aria-label")).toBe("抓手工具 (H)");
    expect(view.byTestID("canvas-tool-select").className).toContain("bg-interactive-strong");
    expect(view.byTestID("canvas-tool-select").className).not.toContain("bg-transparent");
    expect(view.byTestID("canvas-tool-hand").className).toContain("bg-transparent");

    await pressWindowKey("h");
    await waitFor(() => canvas.dataset.canvasTool === "hand", "hand shortcut");
    expect(view.byTestID("canvas-tool-hand").getAttribute("aria-pressed")).toBe("true");
    expect(view.byTestID("canvas-tool-hand").className).toContain("bg-interactive-strong");
    expect(view.byTestID("canvas-tool-hand").className).not.toContain("bg-transparent");
    expect(view.byTestID("canvas-tool-select").className).toContain("bg-transparent");

    await pressWindowKey("v");
    await waitFor(() => canvas.dataset.canvasTool === "select", "select shortcut");

    await click(view.byTestID("canvas-tool-hand"));
    await waitFor(() => canvas.dataset.canvasTool === "hand", "hand button");
    await click(view.byTestID("canvas-tool-select"));
    await waitFor(() => canvas.dataset.canvasTool === "select", "select button");
  });

  test("Space is a spring-loaded hand and blur restores select", async () => {
    const view = await mountCanvas();
    const canvas = canvasElement(view.container);

    await pressWindowKey(" ");
    await waitFor(() => canvas.dataset.canvasTool === "hand", "space quasimode on");
    await releaseWindowKey(" ");
    await waitFor(() => canvas.dataset.canvasTool === "select", "space quasimode off");

    await pressWindowKey(" ");
    await waitFor(() => canvas.dataset.canvasTool === "hand", "space quasimode before blur");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => canvas.dataset.canvasTool === "select", "blur restores select");
  });

  test("text inputs and playback controls keep their Space and tool keys", async () => {
    const view = await mountCanvas();
    const canvas = canvasElement(view.container);
    const input = view.byTestID<HTMLInputElement>("project-name");
    await act(async () => input.focus());

    await pressKey(input, "h");
    await pressKey(input, "v");
    await pressKey(input, " ");
    expect(canvas.dataset.canvasTool).toBe("select");

    const video = document.createElement("video");
    video.tabIndex = 0;
    document.body.appendChild(video);
    await act(async () => video.focus());
    await pressKey(video, " ");
    expect(canvas.dataset.canvasTool).toBe("select");
    video.remove();
  });

  test("real audio and video play buttons block V, H, and Space tool shortcuts", async () => {
    const mediaNodes = [
      makeCanvasNode({
        node: {
          id: "video-1",
          name: "视频卡",
          type: "video",
          media: makeMediaPreview({ name: "clip.mp4", media_url: "/clip.mp4" }),
        },
        x: 80,
        y: 120,
      }),
      makeCanvasNode({
        node: {
          id: "audio-1",
          name: "音频卡",
          type: "audio",
          media: makeMediaPreview({ name: "voice.mp3", media_url: "/voice.mp3" }),
        },
        x: 380,
        y: 120,
      }),
    ];
    const backend = createWorkspaceBackend({
      project,
      nodes: mediaNodes,
      handle: async (method) => (method === "Nodes.ListNodeVersions" ? [] : undefined),
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(view.queryTestID("video-play-video-1") && view.queryTestID("audio-play-audio-1")),
      "media play buttons",
    );
    const canvas = canvasElement(view.container);

    for (const button of [
      view.byTestID("video-play-video-1"),
      view.byTestID("audio-play-audio-1"),
    ]) {
      await act(async () => button.focus());
      await pressKey(button, "h");
      await pressKey(button, "v");
      await pressKey(button, " ");
      expect(canvas.dataset.canvasTool).toBe("select");
    }
  });

  test("hand mode guards node clicks and double clicks from opening node surfaces", async () => {
    const view = await mountCanvas();
    const canvas = canvasElement(view.container);
    await pressWindowKey("h");
    await waitFor(() => canvas.dataset.canvasTool === "hand", "hand mode");

    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="node-1"]')!;
    await click(card);
    await act(async () => {
      card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(view.queryTestID("text-editor-window")).toBeNull();
    expect(document.querySelector("[data-testid=media-viewer]")).toBeNull();
  });

  test("select mode still opens the generation panel and blank press closes it", async () => {
    const view = await mountCanvas();
    const card = view.container.querySelector<HTMLElement>('[data-canvas-main-card="node-1"]')!;
    await click(card);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-1",
      "generation panel",
    );

    const pane = document.querySelector<HTMLElement>(".react-flow__pane")!;
    await dispatchPointer(pane, "pointerdown", { button: 0, buttons: 1 });
    await waitFor(() => view.queryTestID("node-configuration-dock") === null, "panel closes on press");
  });

  test("node click helpers ignore hand mode", () => {
    const opened: string[] = [];
    const input = {
      getExpandedVersionNodeID: () => null,
      setExpandedVersionNodeID: () => {},
      openTextEditor: () => {},
      openViewer: () => {},
      configurationNode: null,
      setConfigurationNode: () => {},
      openConfigurationNode: (nodeID: string) => opened.push(nodeID),
      scheduleAnchor: () => {},
      toolMode: "hand" as const,
      nodesRef: { current: [flowNode] },
      selectOnlyNode: () => {},
    };
    const event = {
      detail: 1,
      target: document.createElement("div"),
    } as unknown as ReactMouseEvent<Element>;

    handleNodeClick(input, event, flowNode);
    handleNodeDoubleClick(input, event, flowNode);
    expect(opened).toEqual([]);

    handleNodeClick({ ...input, toolMode: "select" }, event, flowNode);
    expect(opened).toEqual(["node-1"]);
  });
});
