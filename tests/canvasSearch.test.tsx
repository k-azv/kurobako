import { act } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import type { CanvasNode, Node, NodeVersion } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, pressKey, setInput, waitFor, type RenderedView } from "./helpers/dom";
import {
  makeCanvasNode,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const project = makeProject({ name: "画布节点搜索" });

function baseNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({ id: "node-low", name: "雨夜-镜头3", type: "image" }),
      x: 80,
      y: 400,
      z_index: 1,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-other", name: "晴天参考", type: "image" }),
      x: 520,
      y: 400,
      z_index: 2,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-side", name: "雨夜-镜头2", type: "image" }),
      x: 520,
      y: 100,
      z_index: 3,
    }),
    makeCanvasNode({
      node: makeNode({ id: "node-top", name: "雨夜-镜头1", type: "image" }),
      x: 80,
      y: 100,
      z_index: 4,
    }),
  ];
}

interface MountOptions {
  nodes?: CanvasNode[];
  versions?: NodeVersion[];
}

async function mountSearchWorkspace(options: MountOptions = {}) {
  let canvasNodes = options.nodes ?? baseNodes();
  const versions = options.versions ?? [];
  const backend = createWorkspaceBackend({
    project,
    nodes: canvasNodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(canvasNodes) };
      }
      if (method === "Nodes.GetNode") {
        const found = canvasNodes.find((entry) => entry.node.id === String(args[0]))?.node;
        if (!found) throw new Error(`node not found: ${String(args[0])}`);
        return structuredClone(found);
      }
      if (method === "Nodes.RenameNode") {
        const nodeID = String(args[0]);
        const trimmed = String(args[1]).trim();
        let updated: Node | null = null;
        canvasNodes = canvasNodes.map((entry) => {
          if (entry.node.id !== nodeID) return entry;
          updated = { ...entry.node, name: trimmed || "图片节点", name_is_auto: trimmed === "" };
          return { ...entry, node: updated };
        });
        if (!updated) throw new Error(`node not found: ${nodeID}`);
        return structuredClone(updated);
      }
      if (method === "Nodes.ListNodeVersions") return structuredClone(versions);
      return undefined;
    },
  });
  const view = await mountWorkspace({ mygo: backend.mygo, project });
  await waitFor(() => Boolean(document.querySelector(".react-flow__node")), "canvas nodes");
  return {
    view,
    backend,
    replaceNodes: (next: CanvasNode[]) => {
      canvasNodes = next;
    },
    currentNodes: () => canvasNodes,
  };
}

function canvasElement(view: RenderedView): HTMLElement {
  const element = view.container.querySelector<HTMLElement>(".ticket-canvas");
  if (!element) throw new Error("missing canvas");
  return element;
}

function selectedNodeIDs(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected"))
    .map((element) => element.dataset.id ?? "")
    .sort();
}

function nodeAttribute(view: RenderedView, nodeID: string, name: string): string | null {
  return view.container
    .querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeID}"] .canvas-node`)
    ?.getAttribute(name) ?? null;
}

async function pressCtrlF(target: EventTarget): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function renameNodeViaUI(view: RenderedView, nodeID: string, name: string): Promise<void> {
  const label = view.byTestID(`node-name-label-floating-${nodeID}`);
  label.focus();
  await act(async () => {
    label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });
  const editor = view.byTestID<HTMLInputElement>(`node-name-input-floating-${nodeID}`);
  await waitFor(() => document.activeElement === editor, "rename input focus");
  await setInput(editor, name);
  await pressKey(editor, "Enter");
  await waitFor(
    () => view.queryTestID(`node-name-input-floating-${nodeID}`) === null,
    "rename commit",
  );
}

describe("canvas node search integration", () => {
  test("Ctrl+F and the bottom trigger open the search bar, locate the first spatial match, and hand off focus on close", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    canvas.focus();

    const openEvent = await pressCtrlF(canvas);
    expect(openEvent.defaultPrevented).toBe(true);
    const bar = view.byTestID("canvas-search-bar");
    expect(bar.getAttribute("role")).toBe("search");
    expect(bar.getAttribute("aria-label")).toBe("搜索画布节点");
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    expect(input.type).toBe("text");
    expect(input.getAttribute("placeholder")).toBe("搜索节点名称");
    expect(document.activeElement).toBe(input);
    expect(view.queryTestID("canvas-search-count")).toBeNull();

    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "first match count",
    );
    await waitFor(
      () => view.queryTestID("canvas-search-status")?.textContent === "第 1 个，共 3 个匹配节点",
      "match status",
    );
    expect(canvas.getAttribute("data-search-active")).toBe("true");
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-side", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "node-other", "data-search-match")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).toBe(input);
    expect(view.queryTestID("node-configuration-dock")).toBeNull();

    const topLabel = view.byTestID("node-name-label-floating-node-top");
    expect(topLabel.textContent).toBe("雨夜-镜头1");
    expect(topLabel.getAttribute("title")).toBe("雨夜-镜头1");
    const topMarks = topLabel.querySelectorAll<HTMLElement>("mark.node-name-search-mark");
    expect(topMarks.length).toBe(1);
    expect(topMarks[0]!.textContent).toBe("雨夜");
    expect(topMarks[0]!.dataset.searchCurrent).toBe("true");
    const sideMark = view.byTestID("node-name-label-floating-node-side").querySelector("mark");
    expect(sideMark?.textContent).toBe("雨夜");
    expect(sideMark?.hasAttribute("data-search-current")).toBe(false);

    input.setSelectionRange(0, 0);
    const refocusEvent = await pressCtrlF(input);
    expect(refocusEvent.defaultPrevented).toBe(true);
    await waitFor(
      () => input.selectionStart === 0 && input.selectionEnd === 2,
      "select all existing query",
    );

    await pressKey(input, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "Escape closes search");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-top",
      "focus handed to located card",
    );
    expect(canvas.hasAttribute("data-search-active")).toBe(false);
    expect(view.container.querySelector("[data-search-match]")).toBeNull();
    expect(view.container.querySelector(".node-name-search-mark")).toBeNull();

    const trigger = view.byTestID<HTMLButtonElement>("canvas-search-trigger");
    expect(trigger.getAttribute("aria-label")).toBe("搜索节点 (Ctrl+F)");
    trigger.focus();
    await click(trigger);
    await waitFor(() => Boolean(view.queryTestID("canvas-search-bar")), "trigger opens search");
    expect(document.activeElement).toBe(view.byTestID("canvas-search-input"));
    await pressKey(view.byTestID("canvas-search-input"), "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "close without locating");
    await waitFor(() => document.activeElement === trigger, "focus restored to opener trigger");

    await click(trigger);
    await waitFor(() => Boolean(view.queryTestID("canvas-search-bar")), "reopen search");
    const reopenedInput = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(reopenedInput, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "reopened match count",
    );
    await click(view.byTestID("canvas-search-close"));
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "close button closes search");
    await waitFor(
      () => document.activeElement?.getAttribute("data-canvas-main-card") === "node-top",
      "close button hands off focus",
    );
    expect(canvas.hasAttribute("data-search-active")).toBe(false);
  });

  test("whitespace and zero-match queries suppress counts, preserve selection, and restore canvas focus", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    const otherCard = view.container.querySelector<HTMLElement>(
      '[data-canvas-main-card="node-other"]',
    )!;
    await click(otherCard);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-other",
      "opening other config panel",
    );
    expect(selectedNodeIDs()).toEqual(["node-other"]);

    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "   ");
    expect(view.queryTestID("canvas-search-count")).toBeNull();
    expect(canvas.hasAttribute("data-search-active")).toBe(false);
    expect(selectedNodeIDs()).toEqual(["node-other"]);

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await pressKey(input, "Escape");
    expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });

    await setInput(input, "不存在");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "0 / 0",
      "zero match count",
    );
    expect(view.queryTestID("canvas-search-status")?.textContent).toBe("没有匹配的节点");
    expect(view.container.querySelector("[data-search-match]")).toBeNull();
    expect(canvas.getAttribute("data-search-active")).toBe("true");
    expect(selectedNodeIDs()).toEqual(["node-other"]);

    await pressKey(input, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "zero match close");
    await waitFor(() => document.activeElement === canvas, "canvas focus restored");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expect(view.queryTestID("node-configuration-dock")?.dataset.nodeId).toBe("node-other");
    expect(canvas.hasAttribute("data-search-active")).toBe(false);
  });

  test("search input and close button block canvas shortcuts and pause canvas media", async () => {
    const mediaNodes = [
      makeCanvasNode({
        node: makeNode({
          id: "video-1",
          name: "雨夜视频",
          type: "video",
          media: makeMediaPreview({
            name: "clip.mp4",
            mime_type: "video/mp4",
            media_url: "/clip.mp4",
          }),
        }),
        x: 80,
        y: 80,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({ id: "other-1", name: "晴天卡片", type: "image" }),
        x: 420,
        y: 80,
        z_index: 2,
      }),
    ];
    const { view, backend } = await mountSearchWorkspace({ nodes: mediaNodes });
    const canvas = canvasElement(view);
    const pauseSpy = spyOn(HTMLMediaElement.prototype, "pause");
    pauseSpy.mockClear();
    try {
      await pressCtrlF(window);
      const input = view.byTestID<HTMLInputElement>("canvas-search-input");
      expect(document.activeElement).toBe(input);
      await waitFor(() => pauseSpy.mock.calls.length > 0, "search focus pauses media");

      await setInput(input, "雨夜");
      await waitFor(
        () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
        "media node match",
      );
      expect(selectedNodeIDs()).toEqual(["video-1"]);

      const checkIsolation = async () => {
        const callsBefore = backend.calls.length;
        const keys: Array<[string, KeyboardEventInit]> = [
          ["v", {}],
          ["h", {}],
          [" ", {}],
          ["Delete", {}],
          ["Backspace", {}],
          ["z", { ctrlKey: true }],
        ];
        for (const [key, init] of keys) {
          await pressKey(document.activeElement ?? window, key, init);
        }
        expect(canvas.dataset.canvasTool).toBe("select");
        expect(selectedNodeIDs()).toEqual(["video-1"]);
        expect(document.querySelectorAll(".react-flow__node").length).toBe(2);
        expect(
          backend.calls.slice(callsBefore).some((call) => call.method === "Undo.Undo"),
        ).toBe(false);
      };

      input.focus();
      await checkIsolation();

      const closeButton = view.byTestID<HTMLButtonElement>("canvas-search-close");
      closeButton.focus();
      expect(document.activeElement).toBe(closeButton);
      await checkIsolation();
      expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
      expect(canvas.dataset.canvasTool).toBe("select");
    } finally {
      pauseSpy.mockRestore();
    }
  });

  test("locating closes other nodes' generation panel and version selector without opening new panels", async () => {
    const versions = [
      makeVersion({ id: "v1", version_number: 1, media: makeMediaPreview({ media_url: "/1.png" }) }),
      makeVersion({ id: "v2", version_number: 2, media: makeMediaPreview({ media_url: "/2.png" }) }),
    ];
    const nodes = baseNodes().map((entry) =>
      entry.node.id === "node-other"
        ? {
            ...entry,
            node: {
              ...entry.node,
              version_count: 2,
              selected_version_id: "v2",
              media: makeMediaPreview({ media_url: "/2.png", thumbnail_url: "/2.png" }),
            },
          }
        : entry,
    );
    const { view } = await mountSearchWorkspace({ nodes, versions });
    const canvas = canvasElement(view);

    const otherCard = view.container.querySelector<HTMLElement>(
      '[data-canvas-main-card="node-other"]',
    )!;
    await click(otherCard);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-other",
      "other config panel open",
    );
    await click(view.byTestID("version-trigger-node-other"));
    await waitFor(() => Boolean(view.queryTestID("version-strip-node-other")), "version strip open");

    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "search locates match",
    );
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(view.queryTestID("version-strip-node-other")).toBeNull();
    expect(view.queryTestID("node-configuration-dock")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).toBe(input);
  });

  test("rename, add, and delete refresh matches passively without stealing focus or changing selection", async () => {
    const harness = await mountSearchWorkspace();
    const { view, backend } = harness;
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "initial matches",
    );
    expect(selectedNodeIDs()).toEqual(["node-top"]);

    await renameNodeViaUI(view, "node-side", "晴天-侧");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 2",
      "match removed after rename",
    );
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-side", "data-search-match")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);

    await renameNodeViaUI(view, "node-top", "晴天-主");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "active node fallback after rename",
    );
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);

    const added = makeCanvasNode({
      node: makeNode({ id: "node-new", name: "雨夜-新", type: "image" }),
      x: 80,
      y: 0,
      z_index: 5,
    });
    harness.replaceNodes([...harness.currentNodes(), added]);
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "project",
        id: project.id,
        kind: "updated",
        revision: 5,
      });
    });
    await waitFor(
      () => Boolean(view.container.querySelector('[data-id="node-new"]')),
      "new node rendered",
    );
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "2 / 2",
      "match added passively",
    );
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-new", "data-search-match")).toBe("match");
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);

    harness.replaceNodes(harness.currentNodes().filter((entry) => entry.node.id !== "node-low"));
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "node",
        id: "node-low",
        kind: "deleted",
        revision: 6,
      });
    });
    await waitFor(
      () => !view.container.querySelector('[data-id="node-low"]'),
      "deleted node removed",
    );
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "fallback after deletion",
    );
    expect(nodeAttribute(view, "node-new", "data-search-match")).toBe("current");
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);

    await pressKey(window, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "close after passive sync");
    await waitFor(() => document.activeElement === canvas, "focus returns to opener canvas");
  });
});
