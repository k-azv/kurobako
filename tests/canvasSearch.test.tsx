import { act, useContext } from "react";
import { describe, expect, spyOn, test } from "bun:test";
import { Canvas } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import { PlaybackSuspensionContext } from "@/features/canvas/contexts";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, UndoResult } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import {
  baseNodes,
  canvasElement,
  dispatchNativeInput,
  expectCenteredOn,
  mountSearchWorkspace,
  nodeAttribute,
  panCanvasWithWheel,
  pressCtrlF,
  project,
  renameNodeViaUI,
  selectedNodeIDs,
  viewportOf,
  viewportTransform,
} from "./helpers/canvasSearch";
import {
  click,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
  type RenderedView,
} from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

describe("canvas node search integration", () => {
  test("Ctrl+F and the bottom trigger open the search bar, locate the first spatial match, and hand off focus on close", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    canvas.focus();

    const openEvent = await pressCtrlF(canvas);
    expect(openEvent.defaultPrevented).toBe(true);
    const bar = view.byTestID("canvas-search-bar");
    expect(bar.getAttribute("role")).toBe("search");
    expect(bar.getAttribute("aria-label")).toBe("搜索画布节点和编组");
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    expect(input.type).toBe("text");
    expect(input.getAttribute("placeholder")).toBe("搜索节点或编组");
    expect(document.activeElement).toBe(input);
    expect(view.queryTestID("canvas-search-count")).toBeNull();

    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "first match count",
    );
    await waitFor(
      () => view.queryTestID("canvas-search-status")?.textContent === "第 1 个，共 3 个匹配项",
      "match status",
    );
    expectCenteredOn(view, 80, 100);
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
    expect(trigger.getAttribute("aria-label")).toBe("搜索节点和编组 (Ctrl+F)");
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
    expect(view.queryTestID("canvas-search-status")?.textContent).toBe("没有匹配的节点或编组");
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

  test("IME composition echoes candidate input without locating until compositionend commits", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "晴天");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "pre-composition match",
    );
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expectCenteredOn(view, 520, 400);
    const beforeTransform = viewportTransform(view);
    const beforeViewport = viewportOf(view);

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await dispatchNativeInput(input, "雨夜");
    expect(input.value).toBe("雨夜");
    expect(view.queryTestID("canvas-search-count")?.textContent).toBe("1 / 1");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expect(viewportTransform(view)).toBe(beforeTransform);
    expect(viewportOf(view)).toEqual(beforeViewport);

    await pressKey(input, "Escape");
    expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "晴天");
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    });
    await waitFor(() => input.value === "晴天", "cancelled composition restores committed query");
    expect(view.queryTestID("canvas-search-count")?.textContent).toBe("1 / 1");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expect(viewportTransform(view)).toBe(beforeTransform);
    expect(viewportOf(view)).toEqual(beforeViewport);

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await dispatchNativeInput(input, "雨夜");
    expect(input.value).toBe("雨夜");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expect(viewportTransform(view)).toBe(beforeTransform);
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "雨夜" }));
    });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "committed composition matches",
    );
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expectCenteredOn(view, 80, 100);
    expect(document.activeElement).toBe(input);
  });

  test("passive position refresh during IME composition keeps committed query until compositionend locates", async () => {
    const harness = await mountSearchWorkspace();
    const { view, backend } = harness;
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "晴天");
    await waitFor(() => view.queryTestID("canvas-search-count")?.textContent === "1 / 1", "committed query located");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expectCenteredOn(view, 520, 400);
    const committedTransform = viewportTransform(view);
    await act(async () => { input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    await dispatchNativeInput(input, "雨夜");
    expect(input.value).toBe("雨夜");
    harness.replaceNodes(
      harness.currentNodes().map((entry) => (entry.node.id === "node-low" ? { ...entry, x: 120 } : entry)),
    );
    await act(async () => {
      backend.emit("resourceChanged", { resource: "project", id: project.id, kind: "updated", revision: 4 });
    });
    await waitFor(
      () => canvasStore.getState().nodes.find((node) => node.id === "node-low")?.position.x === 120,
      "passive node position refresh applied",
    );
    expect(view.queryTestID("canvas-search-count")?.textContent).toBe("1 / 1");
    expect(selectedNodeIDs()).toEqual(["node-other"]);
    expect(viewportTransform(view)).toBe(committedTransform);
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "雨夜" }));
    });
    await waitFor(() => view.queryTestID("canvas-search-count")?.textContent === "1 / 3", "composition commit locates");
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expectCenteredOn(view, 80, 100);
    expect(document.activeElement).toBe(input);
  });

  test("Ctrl+F stays isolated from text inputs, inline rename, and blocking dialogs", async () => {
    const { view } = await mountSearchWorkspace();
    const projectName = view.byTestID<HTMLInputElement>("project-name");
    projectName.focus();
    const nameEvent = await pressCtrlF(projectName);
    expect(nameEvent.defaultPrevented).toBe(false);
    expect(view.queryTestID("canvas-search-bar")).toBeNull();
    expect(document.activeElement).toBe(projectName);

    const label = view.byTestID("node-name-label-floating-node-side");
    label.focus();
    await act(async () => {
      label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    const renameInput = view.byTestID<HTMLInputElement>("node-name-input-floating-node-side");
    await waitFor(() => document.activeElement === renameInput, "rename editor focus");
    const renameEvent = await pressCtrlF(renameInput);
    expect(renameEvent.defaultPrevented).toBe(false);
    expect(view.queryTestID("canvas-search-bar")).toBeNull();
    expect(document.activeElement).toBe(renameInput);
    await pressKey(renameInput, "Escape");
    await waitFor(
      () => view.queryTestID("node-name-input-floating-node-side") === null,
      "rename editor closed",
    );

    await click(view.byTestID("toolbar-library"));
    await waitFor(() => Boolean(view.queryTestID("library-modal")), "library modal open");
    const libraryModal = view.byTestID("library-modal");
    const libraryEvent = await pressCtrlF(libraryModal);
    expect(libraryEvent.defaultPrevented).toBe(false);
    expect(view.queryTestID("canvas-search-bar")).toBeNull();
    expect(view.queryTestID("library-modal")).not.toBeNull();
    await pressKey(libraryModal, "Escape");
    await waitFor(() => view.queryTestID("library-modal") === null, "library modal closed");

    await click(view.byTestID("workspace-settings-button"));
    await waitFor(() => Boolean(view.queryTestID("settings-modal")), "settings modal open");
    const settingsModal = view.byTestID("settings-modal");
    await pressCtrlF(settingsModal);
    expect(view.queryTestID("canvas-search-bar")).toBeNull();
    expect(view.queryTestID("settings-modal")).not.toBeNull();
  });

  test("locating a matched node clears a preselected edge in the same selection step", async () => {
    const nodes = baseNodes().map((entry) =>
      entry.node.id === "node-other"
        ? {
            ...entry,
            node: {
              ...entry.node,
              node_references: [
                { source_node_id: "node-low", source_type: "image", current_asset_id: "" },
              ],
            },
          }
        : entry,
    );
    const { view } = await mountSearchWorkspace({ nodes });
    const edgeID = "node-low->node-other";
    await waitFor(
      () => canvasStore.getState().edges.some((edge) => edge.id === edgeID),
      "reconciled canvas edge",
    );
    await act(async () => {
      canvasStore.getState().applyFlowEdgeChanges([{ id: edgeID, type: "select", selected: true }]);
    });
    expect(canvasStore.getState().edges.filter((edge) => edge.selected).map((edge) => edge.id)).toEqual([
      edgeID,
    ]);

    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "first match located",
    );
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(canvasStore.getState().edges.filter((edge) => edge.selected)).toEqual([]);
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

      const nextButton = view.byTestID<HTMLButtonElement>("canvas-search-next");
      nextButton.focus();
      expect(document.activeElement).toBe(nextButton);
      await checkIsolation();

      const prevButton = view.byTestID<HTMLButtonElement>("canvas-search-prev");
      prevButton.focus();
      expect(document.activeElement).toBe(prevButton);
      await checkIsolation();

      expect(view.queryTestID("canvas-search-bar")).not.toBeNull();
      expect(canvas.dataset.canvasTool).toBe("select");
    } finally {
      pauseSpy.mockRestore();
    }
  });

  test("cycles matches with Enter, Shift+Enter, arrows, and buttons while guarding IME composition", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "initial match count",
    );
    const prevButton = view.byTestID<HTMLButtonElement>("canvas-search-prev");
    const nextButton = view.byTestID<HTMLButtonElement>("canvas-search-next");
    expect(prevButton.getAttribute("aria-label")).toBe("上一个匹配 (Shift+Enter)");
    expect(nextButton.getAttribute("aria-label")).toBe("下一个匹配 (Enter)");
    expect(prevButton.tabIndex).toBe(0);
    expect(nextButton.tabIndex).toBe(0);
    expect(prevButton.disabled).toBe(false);
    expect(nextButton.disabled).toBe(false);

    const assertActive = async (nodeID: string, count: string, currentMarkNodeID: string) => {
      await waitFor(
        () => view.queryTestID("canvas-search-count")?.textContent === count,
        `count ${count}`,
      );
      expect(selectedNodeIDs()).toEqual([nodeID]);
      expect(nodeAttribute(view, nodeID, "data-search-match")).toBe("current");
      const activeLabel = view.byTestID(`node-name-label-floating-${currentMarkNodeID}`);
      expect(
        activeLabel.querySelector("mark")?.hasAttribute("data-search-current"),
      ).toBe(true);
    };

    await pressKey(input, "Enter");
    await assertActive("node-side", "2 / 3", "node-side");
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBe("match");
    expect(
      view.byTestID("node-name-label-floating-node-top").querySelector("mark")?.hasAttribute("data-search-current"),
    ).toBe(false);
    expect(document.activeElement).toBe(input);

    await pressKey(input, "Enter");
    await assertActive("node-low", "3 / 3", "node-low");
    await pressKey(input, "Enter");
    await assertActive("node-top", "1 / 3", "node-top");
    await pressKey(input, "Enter", { shiftKey: true });
    await assertActive("node-low", "3 / 3", "node-low");
    await pressKey(input, "ArrowUp");
    await assertActive("node-side", "2 / 3", "node-side");
    await pressKey(input, "ArrowDown");
    await assertActive("node-low", "3 / 3", "node-low");
    await pressKey(input, "ArrowDown");
    await assertActive("node-top", "1 / 3", "node-top");

    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await pressKey(input, "Enter");
    await pressKey(input, "Enter", { shiftKey: true });
    await pressKey(input, "ArrowDown");
    await pressKey(input, "ArrowUp");
    await act(async () => {
      const composingEvent = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      input.dispatchEvent(composingEvent);
      const keyCodeEvent = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(keyCodeEvent, "keyCode", { value: 229 });
      input.dispatchEvent(keyCodeEvent);
    });
    expect(view.queryTestID("canvas-search-count")?.textContent).toBe("1 / 3");
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await pressKey(input, "Enter");
    await assertActive("node-side", "2 / 3", "node-side");

    nextButton.focus();
    expect(document.activeElement).toBe(nextButton);
    await click(nextButton);
    await waitFor(() => document.activeElement === input, "focus stays in input after next click");
    await assertActive("node-low", "3 / 3", "node-low");
    prevButton.focus();
    expect(document.activeElement).toBe(prevButton);
    await click(prevButton);
    await waitFor(() => document.activeElement === input, "focus stays in input after prev click");
    await assertActive("node-side", "2 / 3", "node-side");
  });

  test("single match keeps navigation enabled and recenters after selection changed, while zero matches disable buttons", async () => {
    const { view } = await mountSearchWorkspace();
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "镜头3");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "single match count",
    );
    expectCenteredOn(view, 80, 400);
    const centeredTransform = viewportTransform(view);
    await panCanvasWithWheel(view);
    expect(viewportTransform(view)).not.toBe(centeredTransform);
    expect(selectedNodeIDs()).toEqual(["node-low"]);
    const prevButton = view.byTestID<HTMLButtonElement>("canvas-search-prev");
    const nextButton = view.byTestID<HTMLButtonElement>("canvas-search-next");
    expect(prevButton.disabled).toBe(false);
    expect(nextButton.disabled).toBe(false);

    const otherCard = view.container.querySelector<HTMLElement>(
      '[data-canvas-main-card="node-other"]',
    )!;
    await click(otherCard);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-other",
      "other node selected manually",
    );
    expect(selectedNodeIDs()).toEqual(["node-other"]);

    input.focus();
    await pressKey(input, "Enter");
    await waitFor(() => selectedNodeIDs().join(",") === "node-low", "single match recenters");
    expectCenteredOn(view, 80, 400);
    await waitFor(
      () => view.queryTestID("node-configuration-dock") === null,
      "other node panel closes on recenter",
    );
    expect(view.queryTestID("canvas-search-count")?.textContent).toBe("1 / 1");
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("current");
    expect(document.activeElement).toBe(input);

    await click(otherCard);
    await waitFor(
      () => view.queryTestID("node-configuration-dock")?.dataset.nodeId === "node-other",
      "other node reselected",
    );
    await click(nextButton);
    await waitFor(() => selectedNodeIDs().join(",") === "node-low", "single match button recenters");
    expectCenteredOn(view, 80, 400);
    expect(document.activeElement).toBe(input);

    await setInput(input, "不存在");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "0 / 0",
      "zero match count",
    );
    expect(prevButton.disabled).toBe(true);
    expect(nextButton.disabled).toBe(true);
    const selectedBeforeDisabledClick = selectedNodeIDs();
    await click(nextButton);
    await click(prevButton);
    expect(selectedNodeIDs()).toEqual(selectedBeforeDisabledClick);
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
    expectCenteredOn(view, 80, 100);
    const locatedTransform = viewportTransform(view);
    const locatedViewport = viewportOf(view);

    await renameNodeViaUI(view, "node-side", "晴天-侧");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 2",
      "match removed after rename",
    );
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-side", "data-search-match")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);
    expect(viewportTransform(view)).toBe(locatedTransform);
    expect(viewportOf(view)).toEqual(locatedViewport);

    await renameNodeViaUI(view, "node-top", "晴天-主");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "active node fallback after rename",
    );
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBeNull();
    expect(selectedNodeIDs()).toEqual(["node-top"]);
    expect(document.activeElement).not.toBe(input);
    expect(viewportTransform(view)).toBe(locatedTransform);
    expect(viewportOf(view)).toEqual(locatedViewport);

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
    expect(viewportTransform(view)).toBe(locatedTransform);
    expect(viewportOf(view)).toEqual(locatedViewport);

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
    expect(viewportTransform(view)).toBe(locatedTransform);
    expect(viewportOf(view)).toEqual(locatedViewport);

    await pressKey(window, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "close after passive sync");
    await waitFor(() => document.activeElement === canvas, "focus returns to opener canvas");
  });
});

async function dragNodeCard(view: RenderedView, nodeID: string, dx: number, dy: number): Promise<void> {
  const card = view.container.querySelector<HTMLElement>(`[data-canvas-main-card="${nodeID}"]`);
  if (!card) throw new Error(`missing card ${nodeID}`);
  const flow = view.container.querySelector<HTMLElement>(".react-flow");
  if (!flow) throw new Error("missing flow container");
  // Happy-DOM 零尺寸容器会触发 React Flow 边缘自动平移，按桌面宽高提供真实容器边界以隔离节点拖拽对视口的影响
  flow.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  const startX = 100;
  const startY = 100;
  const fireMouse = async (
    type: "mousedown" | "mousemove" | "mouseup",
    clientX: number,
    clientY: number,
  ) => {
    await act(async () => {
      const target: EventTarget = type === "mousedown" ? card : window;
      target.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: type === "mouseup" ? 0 : 1,
          clientX,
          clientY,
        }),
      );
    });
  };
  await fireMouse("mousedown", startX, startY);
  // React Flow 首次越过阈值的移动只建立拖动原点，第二次移动才产生实际位移
  const kickX = dx === 0 ? 0 : Math.sign(dx) * 8;
  const kickY = dy === 0 ? 0 : Math.sign(dy) * 8;
  await fireMouse("mousemove", startX + kickX, startY + kickY);
  await fireMouse("mousemove", startX + kickX + dx, startY + kickY + dy);
  await fireMouse("mouseup", startX + kickX + dx, startY + kickY + dy);
  await flushMicrotasks();
}

function PlaybackContextProbe({
  onRender,
  contexts,
}: {
  onRender: () => void;
  contexts: unknown[];
}) {
  contexts.push(useContext(PlaybackSuspensionContext));
  onRender();
  return null;
}

async function mountCanvasWithPlaybackProbe(nodes: CanvasNode[]) {
  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        return { project: structuredClone(project), nodes: structuredClone(nodes) };
      }
      if (method === "Nodes.ListNodeVersions") return [];
      if (method === "Nodes.GetNode") {
        const found = nodes.find((entry) => entry.node.id === String(args[0]))?.node;
        if (!found) throw new Error(`node not found: ${String(args[0])}`);
        return structuredClone(found);
      }
      return undefined;
    },
  });
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
  let probeRenders = 0;
  const contexts: unknown[] = [];
  const probe = (
    <PlaybackContextProbe
      onRender={() => {
        probeRenders += 1;
      }}
      contexts={contexts}
    />
  );
  const view = await render(
    <Canvas
      projectID={project.id}
      viewport={project.viewport}
      taskView={deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] })}
      pendingTaskActions={{}}
      taskActionErrors={{}}
      taskActionNotices={{}}
      onTaskAction={() => {}}
      onDismissTaskActionError={() => {}}
      onMove={() => {}}
      onNodeProjectionChange={() => {}}
      onCanvasReadStateChange={() => {}}
      onFocusNode={() => {}}
    >
      {probe}
    </Canvas>,
  );
  await waitFor(
    () => document.querySelectorAll(".react-flow__node").length === nodes.length,
    "probe canvas nodes",
  );
  return { view, probeRenders: () => probeRenders, contexts };
}

describe("canvas node search live sync", () => {
  test("keeps the active match across a spatial drag and steps in restored order right after undo", async () => {
    const originalNodes = baseNodes();
    let undoResult: UndoResult | undefined;
    const harness = await mountSearchWorkspace({
      nodes: originalNodes,
      undoResult: () => undoResult,
    });
    const { view } = harness;
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 3",
      "initial spatial count",
    );
    await pressKey(input, "Enter");
    await waitFor(
      () =>
        view.queryTestID("canvas-search-count")?.textContent === "2 / 3" &&
        selectedNodeIDs().join(",") === "node-side",
      "second match active",
    );
    expect(document.activeElement).toBe(input);
    expectCenteredOn(view, 520, 100);
    const steppedTransform = viewportTransform(view);
    const steppedViewport = viewportOf(view);

    await dragNodeCard(view, "node-side", 0, 360);
    await waitFor(
      () =>
        (harness.currentNodes().find((entry) => entry.node.id === "node-side")?.y ?? 0) > 300,
      "dragged node persisted position",
    );
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "3 / 3",
      "active node keeps identity with updated spatial index",
    );
    expect(selectedNodeIDs()).toEqual(["node-side"]);
    expect(nodeAttribute(view, "node-side", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "node-low", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "node-top", "data-search-match")).toBe("match");
    expect(document.activeElement).toBe(input);
    expect(viewportTransform(view)).toBe(steppedTransform);
    expect(viewportOf(view)).toEqual(steppedViewport);

    undoResult = {
      applied: true,
      kind: "move_nodes",
      target_node_id: "node-side",
      opens_config: false,
      command_id: "cmd-move",
      state: { project_id: project.id, can_undo: false, depth: 0, can_redo: false, redo_depth: 0 },
    };
    harness.replaceNodes(originalNodes);
    canvas.focus();
    await pressKey(canvas, "z", { ctrlKey: true });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "2 / 3",
      "spatial order restored after undo",
    );
    expect(selectedNodeIDs()).toEqual(["node-side"]);
    expect(viewportTransform(view)).toBe(steppedTransform);
    expect(viewportOf(view)).toEqual(steppedViewport);

    input.focus();
    await pressKey(input, "Enter");
    await waitFor(
      () =>
        view.queryTestID("canvas-search-count")?.textContent === "3 / 3" &&
        selectedNodeIDs().join(",") === "node-low",
      "step follows restored order immediately after undo",
    );
    expectCenteredOn(view, 80, 400);
  });

  test("first passive match from zero marks a candidate without stealing focus or handing off focus on close", async () => {
    const harness = await mountSearchWorkspace();
    const { view, backend } = harness;
    const canvas = canvasElement(view);
    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "极光");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "0 / 0",
      "zero matches before passive change",
    );
    expect(view.container.querySelector("[data-search-match]")).toBeNull();
    expect(selectedNodeIDs()).toEqual([]);

    harness.replaceNodes(
      harness.currentNodes().map((entry) =>
        entry.node.id === "node-other"
          ? { ...entry, node: { ...entry.node, name: "极光-参考" } }
          : entry,
      ),
    );
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "node",
        id: "node-other",
        kind: "updated",
        revision: 3,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 1",
      "passive candidate appears from zero",
    );
    expect(nodeAttribute(view, "node-other", "data-search-match")).toBe("current");
    expect(selectedNodeIDs()).toEqual([]);
    expect(document.activeElement).toBe(input);

    await pressKey(input, "Escape");
    await waitFor(() => view.queryTestID("canvas-search-bar") === null, "close passive candidate");
    await waitFor(
      () => document.activeElement === canvas,
      "focus returns to opener instead of unlocated candidate",
    );
  });

  test("search stepping updates matched nodes without re-rendering unrelated audio and video nodes", async () => {
    const mediaNodes = [
      makeCanvasNode({
        node: makeNode({
          id: "video-match",
          name: "雨夜视频",
          type: "video",
          media: makeMediaPreview({
            name: "rain.mp4",
            mime_type: "video/mp4",
            media_url: "/rain.mp4",
            thumbnail_url: "/rain.jpg",
            width: 1600, height: 900,
          }),
        }),
        x: 80,
        y: 80,
        z_index: 1,
      }),
      makeCanvasNode({
        node: makeNode({ id: "image-match", name: "雨夜图片", type: "image" }),
        x: 420,
        y: 80,
        z_index: 2,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "video-other",
          name: "晴天视频",
          type: "video",
          media: makeMediaPreview({
            name: "sun.mp4",
            mime_type: "video/mp4",
            media_url: "/sun.mp4",
            thumbnail_url: "/sun.jpg",
          }),
        }),
        x: 80,
        y: 320,
        z_index: 3,
      }),
      makeCanvasNode({
        node: makeNode({
          id: "audio-other",
          name: "晴天音频",
          type: "audio",
          media: makeMediaPreview({
            name: "sun.wav",
            mime_type: "audio/wav",
            media_url: "/sun.wav",
            duration_ms: 5000,
          }),
        }),
        x: 420,
        y: 320,
        z_index: 4,
      }),
    ];
    const { view, probeRenders, contexts } = await mountCanvasWithPlaybackProbe(mediaNodes);
    const canvas = canvasElement(view);
    const otherVideo = view.container.querySelector<HTMLVideoElement>(
      '[data-id="video-other"] video',
    )!;
    const otherAudio = view.container.querySelector<HTMLAudioElement>(
      '[data-id="audio-other"] audio',
    )!;
    const otherVideoNode = view.container.querySelector('[data-id="video-other"] .canvas-node')!;
    const otherAudioNode = view.container.querySelector('[data-id="audio-other"] .canvas-node')!;
    const baselineRenders = probeRenders();
    expect(baselineRenders).toBeGreaterThan(0);

    canvas.focus();
    await pressCtrlF(canvas);
    const input = view.byTestID<HTMLInputElement>("canvas-search-input");
    await setInput(input, "雨夜");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "1 / 2",
      "two matching media nodes",
    );
    expect(nodeAttribute(view, "video-match", "data-search-match")).toBe("current");
    expect(nodeAttribute(view, "image-match", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "video-other", "data-search-match")).toBeNull();
    expect(nodeAttribute(view, "audio-other", "data-search-match")).toBeNull();
    expect(probeRenders()).toBe(baselineRenders);
    expect(new Set(contexts).size).toBe(1);

    await pressKey(input, "Enter");
    await waitFor(
      () => view.queryTestID("canvas-search-count")?.textContent === "2 / 2",
      "next matching media node",
    );
    expect(nodeAttribute(view, "video-match", "data-search-match")).toBe("match");
    expect(nodeAttribute(view, "image-match", "data-search-match")).toBe("current");
    expect(probeRenders()).toBe(baselineRenders);
    expect(new Set(contexts).size).toBe(1);
    expect(view.container.querySelector('[data-id="video-other"] video')).toBe(otherVideo);
    expect(view.container.querySelector('[data-id="audio-other"] audio')).toBe(otherAudio);
    expect(otherVideo.closest(".canvas-node")).toBe(otherVideoNode);
    expect(otherAudio.closest(".canvas-node")).toBe(otherAudioNode);
  });
});
