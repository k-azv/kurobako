import { act, createRef } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { useReactFlow, type ReactFlowInstance } from "@xyflow/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CANVAS_PASTE_STEP_PX,
  computeVisibleFlowRect,
  createCanvasClipboardState,
  formatPasteSkippedNotice,
  rectsIntersect,
  resolveCanvasPastePlacement,
  resolveCanvasPointPastePlacement,
  unionBounds,
} from "@/features/canvas/canvasClipboard";
import { Canvas, type CanvasHandle } from "@/features/canvas/Canvas";
import { canvasStore } from "@/features/canvas/canvasStore";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type {
  CanvasNode,
  CanvasPastePlacement,
  CopyCanvasSelectionResult,
  PasteCanvasResult,
  Project,
} from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { registerCleanup } from "./setup";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.getSelection()?.removeAllRanges();
  resetLocaleForTest();
});

const emptyTaskView = deriveProjectTaskView([], new Set<string>());

function FlowCapture({ flowRef }: { flowRef: { current: ReactFlowInstance | null } }): null {
  flowRef.current = useReactFlow();
  return null;
}

function makeClipboardEvent(options: { file?: File }): {
  event: Event;
  wasPrevented: () => boolean;
} {
  const files: File[] = options.file ? [options.file] : [];
  const dataTransfer = {
    files,
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
    types: files.length > 0 ? ["Files"] : [],
    getData: () => "",
  };
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    configurable: true,
    value: dataTransfer,
  });
  return {
    event,
    wasPrevented: () => event.defaultPrevented,
  };
}

function installUploadFetch(responseID = "uploaded-node-1") {
  const uploads: Array<{ url: URL; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    uploads.push({ url: new URL(String(input)), body: init?.body });
    return {
      ok: true,
      json: async () => ({ node: { id: responseID } }),
      text: async () => "",
    } as unknown as Response;
  }) as typeof fetch;
  return uploads;
}

function baseNodes(): CanvasNode[] {
  return [
    makeCanvasNode({
      node: makeNode({
        id: "src-img",
        name: "方图",
        type: "image",
        current_asset_id: "asset-img",
        media: makeMediaPreview({ width: 1000, height: 1000, name: "square.png" }),
      }),
      x: 100,
      y: 120,
      width: 224,
      height: 126,
      z_index: 1,
    }),
    makeCanvasNode({
      node: makeNode({
        id: "tgt-text",
        name: "剧本",
        type: "text",
        node_references: [
          { source_node_id: "src-img", source_type: "image", current_asset_id: "asset-img" },
        ],
      }),
      x: 420,
      y: 120,
      width: 224,
      height: 0,
      z_index: 2,
    }),
  ];
}

function pastedNodesFixture(projectID: string, seq = 1): CanvasNode[] {
  const suffix = seq === 1 ? "" : `-${seq}`;
  const imgID = `copy${suffix}-img`;
  const textID = `copy${suffix}-text`;
  return [
    makeCanvasNode({
      node: makeNode({
        id: imgID,
        project_id: projectID,
        name: "方图 副本",
        type: "image",
        current_asset_id: "asset-img",
        media: makeMediaPreview({ width: 1000, height: 1000, name: "square.png" }),
      }),
      x: 136,
      y: 156,
      width: 224,
      height: 126,
      z_index: 3 + seq * 2,
    }),
    makeCanvasNode({
      node: makeNode({
        id: textID,
        project_id: projectID,
        name: "剧本 副本",
        type: "text",
        node_references: [
          { source_node_id: imgID, source_type: "image", current_asset_id: "asset-img" },
        ],
      }),
      x: 456,
      y: 156,
      width: 224,
      height: 0,
      z_index: 4 + seq * 2,
    }),
  ];
}

interface MountClipboardOptions {
  project?: Project;
  nodes?: CanvasNode[];
  nativeToken?: string | "unavailable";
  clipboardMediaPaths?: string[];
  pasteResult?: PasteCanvasResult;
  pasteError?: Error;
  reloadErrorAfterPaste?: Error;
}

async function mountClipboardCanvas(options: MountClipboardOptions = {}) {
  const project = options.project ?? makeProject({ id: "proj-1", name: "复制粘贴测试" });
  let currentNodes = structuredClone(options.nodes ?? baseNodes());
  let nativeToken = options.nativeToken ?? "tok-1";
  let copyCount = 0;
  let pasteCount = 0;
  const pasteCalls: Array<{ projectID: string; token: string; placement: CanvasPastePlacement }> =
    [];
  const copyCalls: Array<{ projectID: string; nodeIDs: string[] }> = [];
  const duplicateCalls: Array<{
    projectID: string;
    nodeIDs: string[];
    offsetX: number;
    offsetY: number;
  }> = [];
  const clearCalls: string[] = [];
  const createMediaCalls: Array<{ projectID: string; path: string; x: number; y: number }> = [];
  const replaceMediaCalls: Array<{ nodeID: string; path: string }> = [];
  let dupSeq = 0;
  let readTokenCalls = 0;
  let readMediaCalls = 0;
  let failNextReload = false;

  const backend = createWorkspaceBackend({
    project,
    nodes: currentNodes,
    handle: async (method, args) => {
      switch (method) {
        case "Projects.GetCanvas":
          if (failNextReload && options.reloadErrorAfterPaste) {
            failNextReload = false;
            throw options.reloadErrorAfterPaste;
          }
          return { project: structuredClone(project), nodes: structuredClone(currentNodes) };
        case "Projects.CopyCanvasSelection": {
          const projectID = String(args[0]);
          const nodeIDs = args[1] as string[];
          copyCalls.push({ projectID, nodeIDs });
          copyCount += 1;
          const token = `tok-${copyCount}`;
          if (nativeToken !== "unavailable") nativeToken = token;
          const result: CopyCanvasSelectionResult = {
            token,
            node_count: nodeIDs.length,
            primary_node_name:
              currentNodes.find((item) => item.node.id === nodeIDs[0])?.node.name ?? "",
            bounds: { x: 100, y: 120, width: 544, height: 224 },
          };
          return result;
        }
        case "Projects.PasteCanvasClipboard": {
          const projectID = String(args[0]);
          const token = String(args[1]);
          const placement = args[2] as CanvasPastePlacement;
          pasteCalls.push({ projectID, token, placement });
          if (options.pasteError) throw options.pasteError;
          pasteCount += 1;
          const result = options.pasteResult ?? {
            nodes: pastedNodesFixture(projectID, pasteCount),
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
          currentNodes = [...currentNodes, ...result.nodes];
          if (options.reloadErrorAfterPaste) failNextReload = true;
          return structuredClone(result);
        }
        case "Projects.DuplicateCanvasSelection": {
          const projectID = String(args[0]);
          const nodeIDs = args[1] as string[];
          const offsetX = Number(args[2]);
          const offsetY = Number(args[3]);
          duplicateCalls.push({ projectID, nodeIDs, offsetX, offsetY });
          dupSeq += 1;
          const result: PasteCanvasResult = {
            nodes: nodeIDs.map((sourceID, index) => {
              const source = currentNodes.find((entry) => entry.node.id === sourceID);
              const baseName = source?.node.name ?? sourceID;
              return makeCanvasNode({
                node: makeNode({
                  id: `dup-${dupSeq}-${sourceID}`,
                  project_id: projectID,
                  name: `${baseName} 副本`,
                  type: source?.node.type ?? "image",
                  current_asset_id: source?.node.current_asset_id ?? "",
                  media: source?.node.media,
                }),
                x: (source?.x ?? 100) + offsetX,
                y: (source?.y ?? 120) + offsetY,
                width: source?.width ?? 224,
                height: source?.height ?? 126,
                z_index: currentNodes.length + index + 1,
              });
            }),
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
          currentNodes = [...currentNodes, ...result.nodes];
          return structuredClone(result);
        }
        case "Projects.ClearCanvasClipboard":
          clearCalls.push(String(args[0]));
          return undefined;
        case "MediaFiles.ReadCanvasClipboardToken":
          readTokenCalls += 1;
          if (nativeToken === "unavailable") {
            throw new Error("unexpected call MediaFiles.ReadCanvasClipboardToken");
          }
          return nativeToken;
        case "MediaFiles.ReadClipboardMedia":
          readMediaCalls += 1;
          return options.clipboardMediaPaths ?? [];
        case "Projects.CreateCanvasNodeFromMediaFile":
          createMediaCalls.push({
            projectID: String(args[0]),
            path: String(args[1]),
            x: Number(args[2]),
            y: Number(args[3]),
          });
          return { node: { id: "external-media-node" } };
        case "Nodes.SetNodeMediaFromFile":
          replaceMediaCalls.push({ nodeID: String(args[0]), path: String(args[1]) });
          return undefined;
        case "Assets.ImageUploadURL":
          return "http://127.0.0.1:4567/upload?token=secret";
        case "Nodes.ListNodeVersions":
          return [];
        default:
          return undefined;
      }
    },
  });

  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = backend.mygo;
  registerCleanup(() => {
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });

  const canvasRef = createRef<CanvasHandle>();
  const flowRef: { current: ReactFlowInstance | null } = { current: null };
  const moves: unknown[] = [];
  const renderCanvas = (activeProjectID: string) => (
    <TooltipProvider>
      <Canvas
        ref={canvasRef}
        projectID={activeProjectID}
        viewport={project.viewport}
        taskView={emptyTaskView}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={(_event, next) => moves.push(next)}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
      >
        <FlowCapture flowRef={flowRef} />
      </Canvas>
    </TooltipProvider>
  );

  const view = await render(renderCanvas(project.id));
  await waitFor(() => Boolean(document.querySelector('[data-id="src-img"]')), "canvas mounted");

  return {
    project,
    view,
    canvasRef,
    flowRef,
    moves,
    pasteCalls,
    copyCalls,
    duplicateCalls,
    clearCalls,
    createMediaCalls,
    replaceMediaCalls,
    getReadTokenCalls: () => readTokenCalls,
    getReadMediaCalls: () => readMediaCalls,
    setNativeToken: (next: string | "unavailable") => {
      nativeToken = next;
    },
    switchProject: async (nextProjectID: string) => {
      await view.rerender(renderCanvas(nextProjectID));
      await flushMicrotasks(4);
    },
  };
}

describe("canvasClipboard pure helpers", () => {
  test("unionBounds, rectsIntersect, and computeVisibleFlowRect handle finite bounds and edge contact", () => {
    expect(unionBounds([])).toBeNull();
    expect(
      unionBounds([
        { x: 100, y: 120, width: 224, height: 224 },
        { x: 400, y: 80, width: 224, height: 150 },
      ]),
    ).toEqual({ x: 100, y: 80, width: 524, height: 264 });

    const left = { x: 0, y: 0, width: 100, height: 100 };
    expect(rectsIntersect(left, { x: 100, y: 0, width: 100, height: 100 })).toBe(false);
    expect(rectsIntersect(left, { x: 99, y: 50, width: 100, height: 100 })).toBe(true);
    expect(computeVisibleFlowRect({ x: -400, y: -200, zoom: 2 }, 1000, 600)).toEqual({
      x: 200,
      y: 100,
      width: 500,
      height: 300,
    });
    expect(computeVisibleFlowRect({ x: 0, y: 0, zoom: 0 }, 1000, 600)).toBeNull();
  });

  test("resolveCanvasPastePlacement alternates intersecting offset and outside-viewport center with anchor resets", () => {
    const initial = createCanvasClipboardState(
      "tok-1",
      { x: 100, y: 100, width: 224, height: 224 },
      { "src-img": { width: 224, height: 224 } },
    );
    const intersecting = { x: 0, y: 0, width: 800, height: 600 };

    const firstOffset = resolveCanvasPastePlacement(initial, intersecting);
    expect(firstOffset.placement).toEqual({
      mode: "offset",
      anchor_x: 0,
      anchor_y: 0,
      offset_x: CANVAS_PASTE_STEP_PX,
      offset_y: CANVAS_PASTE_STEP_PX,
    });

    const secondOffset = resolveCanvasPastePlacement(firstOffset.nextState, intersecting);
    expect(secondOffset.placement.offset_x).toBe(CANVAS_PASTE_STEP_PX * 2);
    expect(secondOffset.placement.offset_y).toBe(CANVAS_PASTE_STEP_PX * 2);

    const awayViewport = { x: 2000, y: 1000, width: 800, height: 600 };
    const firstCenter = resolveCanvasPastePlacement(secondOffset.nextState, awayViewport);
    expect(firstCenter.placement).toEqual({
      mode: "center",
      anchor_x: 2400,
      anchor_y: 1300,
      offset_x: 0,
      offset_y: 0,
      display_sizes: { "src-img": { width: 224, height: 224 } },
    });

    const secondCenter = resolveCanvasPastePlacement(firstCenter.nextState, awayViewport);
    expect(secondCenter.placement.mode).toBe("center");
    expect(secondCenter.placement.offset_x).toBe(CANVAS_PASTE_STEP_PX);
    expect(secondCenter.placement.offset_y).toBe(CANVAS_PASTE_STEP_PX);

    const pannedViewport = { x: 2500, y: 1000, width: 800, height: 600 };
    const afterPan = resolveCanvasPastePlacement(secondCenter.nextState, pannedViewport);
    expect(afterPan.placement.anchor_x).toBe(2900);
    expect(afterPan.placement.offset_x).toBe(0);
    expect(afterPan.placement.offset_y).toBe(0);

    const backToIntersecting = resolveCanvasPastePlacement(afterPan.nextState, intersecting);
    expect(backToIntersecting.placement.mode).toBe("offset");
    expect(backToIntersecting.placement.offset_x).toBe(CANVAS_PASTE_STEP_PX);
  });

  test("resolveCanvasPointPastePlacement centers at right-click point, steps repeated clicks at same spot, and resets on move", () => {
    const initial = createCanvasClipboardState(
      "tok-1",
      { x: 100, y: 100, width: 224, height: 224 },
      { "src-img": { width: 224, height: 224 } },
    );

    const first = resolveCanvasPointPastePlacement(initial, { x: 520, y: 310 });
    expect(first.placement).toEqual({
      mode: "center",
      anchor_x: 520,
      anchor_y: 310,
      offset_x: 0,
      offset_y: 0,
      display_sizes: { "src-img": { width: 224, height: 224 } },
    });

    const second = resolveCanvasPointPastePlacement(first.nextState, { x: 520.2, y: 309.8 });
    expect(second.placement.offset_x).toBe(CANVAS_PASTE_STEP_PX);
    expect(second.placement.offset_y).toBe(CANVAS_PASTE_STEP_PX);

    const moved = resolveCanvasPointPastePlacement(second.nextState, { x: 700, y: 400 });
    expect(moved.placement.anchor_x).toBe(700);
    expect(moved.placement.anchor_y).toBe(400);
    expect(moved.placement.offset_x).toBe(0);
    expect(moved.placement.offset_y).toBe(0);
  });

  test("formatPasteSkippedNotice formats bilingual ICU plurals and omits zero counts", () => {
    setLocaleForTest("en");
    expect(
      formatPasteSkippedNotice({
        skipped_node_count: 0,
        skipped_asset_count: 0,
        skipped_reference_count: 0,
      }),
    ).toBe("");
    expect(
      formatPasteSkippedNotice({
        skipped_node_count: 1,
        skipped_asset_count: 2,
        skipped_reference_count: 1,
      }),
    ).toBe("Pasted; skipped 1 node, 2 assets, and 1 reference");

    setLocaleForTest("zh-Hans");
    expect(
      formatPasteSkippedNotice({
        skipped_node_count: 2,
        skipped_asset_count: 1,
        skipped_reference_count: 3,
      }),
    ).toBe("已粘贴，跳过 2 个节点、1 个素材、3 条引用");
  });
});

describe("canvas copy/paste integration", () => {
  test("copies selected nodes after pre-undo flush, shows concise notice, and aborts on flush failure without deadlocking", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas();
    const events: string[] = [];

    const unregister = canvasStore.getState().registerPreUndoFlush(async () => {
      events.push("flush");
    });
    registerCleanup(unregister);

    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["src-img", "tgt-text"]);
    });

    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 1, "copy called");
    expect(events).toEqual(["flush"]);
    expect(harness.copyCalls[0]).toEqual({
      projectID: "proj-1",
      nodeIDs: ["src-img", "tgt-text"],
    });
    await waitFor(
      () =>
        harness.view.queryTestID("canvas-notice")?.textContent?.includes("已复制 2 个节点") ??
        false,
      "copied notice",
    );

    const unregisterFail = canvasStore.getState().registerPreUndoFlush(async () => {
      throw new Error('kurobako_err:{"code":"read_text_failed"}');
    });
    registerCleanup(unregisterFail);

    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(
      () => Boolean(harness.view.queryTestID("canvas-error")?.textContent),
      "flush error displayed",
    );
    expect(harness.copyCalls).toHaveLength(1);
  });

  test("isolates Ctrl+C from edge-only selection, non-collapsed text selection, rename editor, and search bar", async () => {
    const harness = await mountClipboardCanvas();

    await act(async () => {
      canvasStore.getState().clearSelection();
      canvasStore
        .getState()
        .applyFlowEdgeChanges([{ id: "src-img->tgt-text", type: "select", selected: true }]);
    });
    await pressKey(window, "c", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(harness.copyCalls).toHaveLength(0);

    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });

    const selectable = document.body.appendChild(document.createElement("span"));
    selectable.textContent = "selected spec text";
    registerCleanup(() => selectable.remove());
    const range = document.createRange();
    range.selectNodeContents(selectable);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await pressKey(window, "c", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(harness.copyCalls).toHaveLength(0);
    selection?.removeAllRanges();

    const renameWrapper = document.body.appendChild(document.createElement("div"));
    renameWrapper.className = "node-name-editor";
    registerCleanup(() => renameWrapper.remove());
    await pressKey(renameWrapper, "c", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(harness.copyCalls).toHaveLength(0);

    const searchBar = document.body.appendChild(document.createElement("div"));
    searchBar.className = "canvas-search-bar";
    registerCleanup(() => searchBar.remove());
    await pressKey(searchBar, "c", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(harness.copyCalls).toHaveLength(0);
  });

  test("synchronously extracts DOM media and calls preventDefault before yielding, even if DataTransfer is cleared afterward", async () => {
    const harness = await mountClipboardCanvas();
    const uploads = installUploadFetch("uploaded-clip");
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    const file = new File(["png-bytes"], "shot.png", { type: "image/png" });
    const { event, wasPrevented } = makeClipboardEvent({ file });

    await act(async () => {
      canvasRoot.dispatchEvent(event);
      expect(wasPrevented()).toBe(true);
      const data = (
        event as unknown as { clipboardData: { files: File[]; items: unknown[] } }
      ).clipboardData;
      data.files.length = 0;
      data.items.length = 0;
    });

    await waitFor(() => uploads.length === 1, "dom media uploaded");
    expect(uploads[0]!.url.pathname).toBe("/upload/canvas-node");
    expect(uploads[0]!.body).toBe(file);
  });

  test("arbitrates matching native token over stale DOM media, clears expired token on mismatch, and respects unavailable fallback", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas({
      clipboardMediaPaths: ["/tmp/external.png"],
    });
    const uploads = installUploadFetch("dom-upload");
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;

    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["src-img", "tgt-text"]);
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 1, "copied");

    // 令牌匹配时即使附带 DOM 媒体也优先粘贴画布节点，且不弹出新的纯成功粘贴横幅
    const staleDomEvent = makeClipboardEvent({
      file: new File(["stale"], "stale.png", { type: "image/png" }),
    });
    await act(async () => {
      canvasRoot.dispatchEvent(staleDomEvent.event);
      expect(staleDomEvent.wasPrevented()).toBe(true);
    });
    await waitFor(() => harness.pasteCalls.length === 1, "pasted canvas nodes");
    expect(uploads).toHaveLength(0);
    expect(harness.getReadMediaCalls()).toBe(0);
    expect(harness.view.queryTestID("canvas-notice")?.textContent ?? "").not.toContain("已粘贴");

    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["copy-img", "copy-text"]);
    expect(canvasStore.getState().edges.some((edge) => edge.selected)).toBe(false);

    // 系统剪贴板令牌失效时清除本地过期状态并回落外部媒体粘贴
    harness.setNativeToken("");
    const fallbackEvent = makeClipboardEvent({});
    await act(async () => {
      canvasRoot.dispatchEvent(fallbackEvent.event);
      expect(fallbackEvent.wasPrevented()).toBe(true);
    });
    await waitFor(() => harness.getReadMediaCalls() === 1, "fell back to readClipboardMedia");

    const tokenReadsAfterClear = harness.getReadTokenCalls();
    const secondFallback = makeClipboardEvent({});
    await act(async () => {
      canvasRoot.dispatchEvent(secondFallback.event);
    });
    await waitFor(() => harness.getReadMediaCalls() === 2, "second media paste");
    expect(harness.getReadTokenCalls()).toBe(tokenReadsAfterClear);

    // 无原生剪贴板测试环境：有 DOM 媒体优先贴媒体，无 DOM 媒体回退匹配项目内存令牌
    harness.setNativeToken("unavailable");
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 2, "second copy");

    const domWinEvent = makeClipboardEvent({
      file: new File(["dom-win"], "dom.png", { type: "image/png" }),
    });
    await act(async () => {
      canvasRoot.dispatchEvent(domWinEvent.event);
      expect(domWinEvent.wasPrevented()).toBe(true);
    });
    await waitFor(() => uploads.length === 1, "dom media wins when native clipboard unavailable");

    const tokenFallbackEvent = makeClipboardEvent({});
    await act(async () => {
      canvasRoot.dispatchEvent(tokenFallbackEvent.event);
      expect(tokenFallbackEvent.wasPrevented()).toBe(true);
    });
    await waitFor(() => harness.pasteCalls.length === 2, "local token pastes when no dom media");
  });

  test("freezes true square/auto-height display sizes for center-anchored paste, shows skipped summary, and clears clipboard on project switch", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas({
      pasteResult: {
        nodes: pastedNodesFixture("proj-1"),
        skipped_node_count: 1,
        skipped_asset_count: 1,
        skipped_reference_count: 2,
      },
    });
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    Object.defineProperty(canvasRoot, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
    });

    await act(async () => {
      canvasStore.getState().updateNodes((nodes) =>
        nodes.map((node) =>
          node.id === "tgt-text" ? { ...node, measured: { width: 224, height: 174 } } : node,
        ),
      );
      canvasStore.getState().selectOnlyNodes(["src-img", "tgt-text"]);
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 1, "copy completed");

    await act(async () => {
      await harness.flowRef.current?.setViewport({ x: -3000, y: -2000, zoom: 1 });
    });
    const moveCountBeforePaste = harness.moves.length;

    await act(async () => {
      canvasRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(() => harness.pasteCalls.length === 1, "center-anchored paste sent");
    expect(harness.pasteCalls[0]!.placement).toEqual({
      mode: "center",
      anchor_x: 3400,
      anchor_y: 2300,
      offset_x: 0,
      offset_y: 0,
      display_sizes: {
        "src-img": { width: 224, height: 224 },
        "tgt-text": { width: 224, height: 174 },
      },
    });
    await waitFor(
      () =>
        harness.view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("已粘贴，跳过 1 个节点、1 个素材、2 条引用") ?? false,
      "skipped summary notice",
    );
    expect(harness.moves).toHaveLength(moveCountBeforePaste);

    await harness.switchProject("proj-2");
    expect(harness.clearCalls).toEqual(["proj-1"]);
  });

  test("clears expired clipboard state on clipboard_empty_or_expired and keeps reload failures non-blocking", async () => {
    setLocaleForTest("zh-Hans");
    const expiredHarness = await mountClipboardCanvas({
      pasteError: new Error('kurobako_err:{"code":"clipboard_empty_or_expired"}'),
    });
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => expiredHarness.copyCalls.length === 1, "copied before expiry");
    const expiredRoot = expiredHarness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      expiredRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(
      () =>
        expiredHarness.view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("没有可粘贴的内容") ?? false,
      "expired clipboard notice",
    );
    const readsAfterExpiry = expiredHarness.getReadTokenCalls();
    await act(async () => {
      expiredRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await flushMicrotasks(4);
    expect(expiredHarness.getReadTokenCalls()).toBe(readsAfterExpiry);
    await expiredHarness.view.unmount();

    const reloadFailHarness = await mountClipboardCanvas({
      reloadErrorAfterPaste: new Error('kurobako_err:{"code":"internal_error"}'),
    });
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => reloadFailHarness.copyCalls.length === 1, "copied before reload fail");
    const reloadFailRoot =
      reloadFailHarness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      reloadFailRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(
      () =>
        reloadFailHarness.view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("节点已粘贴，但画布刷新失败") ?? false,
      "reload failure notice",
    );
  });

  test("preserves dock paste isolation, collapses dock on canvas paste, and handles focused/hidden connection visibility", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observers = new Set<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }>();
    globalThis.ResizeObserver = class {
      callback: ResizeObserverCallback;
      targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.add(this);
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {
        this.targets.clear();
        observers.delete(this);
      }
    } as typeof ResizeObserver;
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains("react-flow") || this.classList.contains("ticket-canvas")) {
          return 1280;
        }
        if (this.classList.contains("react-flow__node")) return 224;
        if (this.classList.contains("react-flow__handle")) return 10;
        return typeof originalOffsetWidth?.get === "function"
          ? originalOffsetWidth.get.call(this)
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains("react-flow") || this.classList.contains("ticket-canvas")) {
          return 800;
        }
        if (this.classList.contains("react-flow__node")) return 126;
        if (this.classList.contains("react-flow__handle")) return 10;
        return typeof originalOffsetHeight?.get === "function"
          ? originalOffsetHeight.get.call(this)
          : 0;
      },
    });
    registerCleanup(() => {
      globalThis.ResizeObserver = originalResizeObserver;
      if (originalOffsetWidth) {
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
      }
      if (originalOffsetHeight) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
      }
    });

    const flushObservers = async () => {
      for (let pass = 0; pass < 3; pass += 1) {
        await act(async () => {
          for (const observer of Array.from(observers)) {
            const targets = Array.from(observer.targets);
            if (targets.length === 0) continue;
            observer.callback(
              targets.map((target) => {
                const width = target.classList.contains("react-flow__handle") ? 10 : 224;
                const height = target.classList.contains("react-flow__handle") ? 10 : 126;
                const rect = {
                  x: 0,
                  y: 0,
                  left: 0,
                  top: 0,
                  right: width,
                  bottom: height,
                  width,
                  height,
                  toJSON: () => ({}),
                };
                return {
                  target,
                  contentRect: rect,
                  borderBoxSize: [{ inlineSize: width, blockSize: height }],
                  contentBoxSize: [{ inlineSize: width, blockSize: height }],
                  devicePixelContentBoxSize: [{ inlineSize: width, blockSize: height }],
                } as ResizeObserverEntry;
              }),
              observer as unknown as ResizeObserver,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
    };

    const project = makeProject({ id: "proj-dock", name: "工作区联动" });
    const nodes = baseNodes();
    let currentNodes = structuredClone(nodes);
    let nativeToken = "";
    let pasteSeq = 0;
    const backend = createWorkspaceBackend({
      project,
      nodes,
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return { project: structuredClone(project), nodes: structuredClone(currentNodes) };
        }
        if (method === "Projects.CopyCanvasSelection") {
          nativeToken = "tok-dock";
          return {
            token: "tok-dock",
            node_count: (args[1] as string[]).length,
            primary_node_name: "方图",
            bounds: { x: 100, y: 120, width: 224, height: 224 },
          };
        }
        if (method === "Projects.PasteCanvasClipboard") {
          pasteSeq += 1;
          const suffix = pasteSeq === 1 ? "" : `-${pasteSeq}`;
          const copyImgID = `copy${suffix}-img`;
          const copyTextID = `copy${suffix}-text`;
          const result: PasteCanvasResult = {
            nodes: [
              makeCanvasNode({
                node: makeNode({
                  id: copyImgID,
                  project_id: project.id,
                  name: "方图 副本",
                  type: "image",
                  current_asset_id: "asset-img",
                  media: makeMediaPreview({ width: 1000, height: 1000, name: "square.png" }),
                }),
                x: 136 + pasteSeq * 36,
                y: 156 + pasteSeq * 36,
                width: 224,
                height: 126,
                z_index: 2 + pasteSeq * 2,
              }),
              makeCanvasNode({
                node: makeNode({
                  id: copyTextID,
                  project_id: project.id,
                  name: "剧本 副本",
                  type: "text",
                  node_references: [
                    {
                      source_node_id: copyImgID,
                      source_type: "image",
                      current_asset_id: "asset-img",
                    },
                  ],
                }),
                x: 456 + pasteSeq * 36,
                y: 156 + pasteSeq * 36,
                width: 224,
                height: 0,
                z_index: 3 + pasteSeq * 2,
              }),
            ],
            skipped_node_count: 0,
            skipped_asset_count: 0,
            skipped_reference_count: 0,
          };
          currentNodes = [...currentNodes, ...result.nodes];
          return structuredClone(result);
        }
        if (method === "Projects.ClearCanvasClipboard") return undefined;
        if (method === "MediaFiles.ReadCanvasClipboardToken") return nativeToken;
        if (method === "Nodes.ListNodeVersions") return [];
        return undefined;
      },
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="src-img"]')), "workspace node");
    await flushObservers();
    await click(document.querySelector('[data-id="src-img"]')!);
    await waitFor(() => Boolean(view.queryTestID("node-configuration-dock")), "dock opened");

    const dock = view.byTestID("node-configuration-dock");
    await pressKey(dock, "c", { ctrlKey: true });
    await waitFor(
      () => backend.calls.some((entry) => entry.method === "Projects.CopyCanvasSelection"),
      "copy allowed on non-text dock area",
    );

    const dockPaste = makeClipboardEvent({});
    await act(async () => {
      dock.dispatchEvent(dockPaste.event);
    });
    await flushMicrotasks(4);
    expect(
      backend.calls.filter((entry) => entry.method === "Projects.PasteCanvasClipboard"),
    ).toHaveLength(0);

    // 切到「仅当前节点」并粘贴：收起旧生成面板且不打开新面板，并因新副本自动选中而立即显示其内部连线
    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await click(view.byTestID("canvas-connection-visibility-focused"));
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["src-img", "tgt-text"]);
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Projects.CopyCanvasSelection").length ===
        2,
      "second copy",
    );
    const canvasRoot = view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvasRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Projects.PasteCanvasClipboard").length ===
        1,
      "pasted in focused mode",
    );
    await waitFor(
      () => view.queryTestID("node-configuration-dock") === null,
      "dock collapsed after paste",
    );
    await flushObservers();
    await waitFor(
      () => Boolean(document.querySelector('.react-flow__edge[data-id="copy-img->copy-text"]')),
      "pasted internal edge visible in focused mode",
    );

    // 切到「全部隐藏」后再次粘贴：连线保持隐藏且不触发拖线回显
    await click(view.byTestID("canvas-connection-visibility-trigger"));
    await click(view.byTestID("canvas-connection-visibility-hidden"));
    await act(async () => {
      canvasRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(
      () =>
        backend.calls.filter((entry) => entry.method === "Projects.PasteCanvasClipboard").length ===
        2,
      "pasted in hidden mode",
    );
    await flushObservers();
    expect(document.querySelector('.react-flow__edge[data-id="copy-img->copy-text"]')).toBeNull();
    expect(document.querySelector('.react-flow__edge[data-id="copy-2-img->copy-2-text"]')).toBeNull();
  });

  test("Ctrl+D flushes outside queue, cascades rapidly without deadlocking, and preserves existing clipboard snapshot", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas();
    const events: string[] = [];
    const unregister = canvasStore.getState().registerPreUndoFlush(async () => {
      events.push("flush");
    });
    registerCleanup(unregister);

    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 1, "initial copy");
    const copiedToken = "tok-1";

    // 连续两次 Ctrl+D（含快速连按）应依次级联复制新副本，不覆写剪贴板也不死锁
    const moveCountBeforeDuplicate = harness.moves.length;
    await act(async () => {
      await pressKey(window, "d", { ctrlKey: true });
      await pressKey(window, "d", { ctrlKey: true });
    });
    await waitFor(() => harness.duplicateCalls.length === 2, "two cascading duplicates");
    expect(harness.duplicateCalls).toEqual([
      { projectID: "proj-1", nodeIDs: ["src-img"], offsetX: 36, offsetY: 36 },
      { projectID: "proj-1", nodeIDs: ["dup-1-src-img"], offsetX: 36, offsetY: 36 },
    ]);
    expect(events).toEqual(["flush", "flush", "flush"]);
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["dup-2-dup-1-src-img"]);
    expect(harness.moves).toHaveLength(moveCountBeforeDuplicate);

    // 随后粘贴仍命中之前 Ctrl+C 的快照令牌
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvasRoot.dispatchEvent(makeClipboardEvent({}).event);
    });
    await waitFor(() => harness.pasteCalls.length === 1, "original clipboard still intact");
    expect(harness.pasteCalls[0]!.token).toBe(copiedToken);

    // 仅选中连线时 Ctrl+D 无操作
    await act(async () => {
      canvasStore.getState().clearSelection();
      canvasStore
        .getState()
        .applyFlowEdgeChanges([{ id: "src-img->tgt-text", type: "select", selected: true }]);
    });
    await pressKey(window, "d", { ctrlKey: true });
    await flushMicrotasks(4);
    expect(harness.duplicateCalls).toHaveLength(2);
  });

  test("context menu copy enables locked node, pane paste anchors at click/keyboard center, falls back to createMedia without replacing selected media, and clears expired snapshot", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas({
      clipboardMediaPaths: ["/tmp/external-shot.png"],
    });
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    Object.defineProperty(canvasRoot, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600 }),
    });

    // 复制前：键盘 Shift+F10 打开空白画布菜单，「粘贴」应禁用
    await act(async () => {
      canvasStore.getState().clearSelection();
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu opened");
    expect(harness.view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(true);
    await pressKey(document.body, "Escape");
    await waitFor(() => harness.view.queryTestID("context-paste") === null, "pane menu closed");

    // 选中单节点并打开节点菜单：即使任务锁定也可点击「复制」
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
      canvasStore
        .getState()
        .updateNodes((nodes) =>
          nodes.map((node) =>
            node.id === "src-img" ? { ...node, data: { ...node.data, taskLocked: true } } : node,
          ),
        );
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("node-context-copy")), "node menu opened");
    expect(harness.view.byTestID("node-context-copy").hasAttribute("data-disabled")).toBe(false);
    await click(harness.view.byTestID("node-context-copy"));
    await waitFor(() => harness.copyCalls.length === 1, "copied via node context menu");
    expect(harness.copyCalls[0]).toEqual({ projectID: "proj-1", nodeIDs: ["src-img"] });

    // 清空选区并通过 Shift+F10 打开空白菜单（锚定可见画布中心 500,300）执行「粘贴」
    await act(async () => {
      canvasStore.getState().clearSelection();
      await harness.flowRef.current?.setViewport({ x: -100, y: -50, zoom: 1 });
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu reopened");
    expect(harness.view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(false);
    await click(harness.view.byTestID("context-paste"));
    await waitFor(() => harness.pasteCalls.length === 1, "pasted via pane context menu");
    expect(harness.pasteCalls[0]!.placement).toMatchObject({
      mode: "center",
      anchor_x: 600,
      anchor_y: 350,
      offset_x: 0,
      offset_y: 0,
    });

    // 同一位置再次右键粘贴递增 (+36, +36)
    await act(async () => {
      canvasStore.getState().clearSelection();
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu second time");
    await click(harness.view.byTestID("context-paste"));
    await waitFor(() => harness.pasteCalls.length === 2, "second pane paste");
    expect(harness.pasteCalls[1]!.placement).toMatchObject({
      mode: "center",
      anchor_x: 600,
      anchor_y: 350,
      offset_x: 36,
      offset_y: 36,
    });

    // 令牌被外部媒体覆盖时：即使当前选中了同类型图片节点，也直接在右键坐标新建节点，不替换选中节点，并清除过期令牌态
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    harness.setNativeToken("");
    const pane = canvasRoot.querySelector<HTMLElement>(".react-flow__pane")!;
    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 250, clientY: 180 }),
      );
    });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu for external media");
    await click(harness.view.byTestID("context-paste"));
    await waitFor(() => harness.createMediaCalls.length === 1, "created external media node at click point");
    expect(harness.replaceMediaCalls).toHaveLength(0);
    expect(harness.createMediaCalls[0]).toEqual({
      projectID: "proj-1",
      path: "/tmp/external-shot.png",
      x: 350,
      y: 230,
    });

    // 过期令牌已清除：再次打开空白菜单时「粘贴」应禁用
    await act(async () => {
      canvasStore.getState().clearSelection();
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu after expiry");
    expect(harness.view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(true);
    await pressKey(document.body, "Escape");
    await waitFor(() => harness.view.queryTestID("context-paste") === null, "closed menu");

    // 多选含任务锁定节点时「复制」仍启用；切换项目后快照立即清空，新项目空白菜单「粘贴」禁用
    await act(async () => {
      canvasStore.getState().selectOnlyNodes(["src-img", "tgt-text"]);
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(
      () => Boolean(harness.view.queryTestID("selection-context-copy")),
      "selection menu opened",
    );
    expect(harness.view.byTestID("selection-context-copy").hasAttribute("data-disabled")).toBe(
      false,
    );
    await click(harness.view.byTestID("selection-context-copy"));
    await waitFor(() => harness.copyCalls.length === 2, "copied via selection context menu");
    expect(harness.copyCalls[1]).toEqual({ projectID: "proj-1", nodeIDs: ["src-img", "tgt-text"] });
    await harness.switchProject("proj-2");
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu in new project");
    expect(harness.view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(true);
  });

  test("pane context paste clears expired token and shows empty notice when neither canvas token nor external media exists", async () => {
    setLocaleForTest("zh-Hans");
    const harness = await mountClipboardCanvas({ clipboardMediaPaths: [] });
    const canvasRoot = harness.view.container.querySelector<HTMLElement>(".ticket-canvas")!;
    await act(async () => {
      canvasStore.getState().selectOnlyNode("src-img");
    });
    await pressKey(window, "c", { ctrlKey: true });
    await waitFor(() => harness.copyCalls.length === 1, "copied before external clear");

    harness.setNativeToken("");
    await act(async () => {
      canvasStore.getState().clearSelection();
    });
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu open");
    await click(harness.view.byTestID("context-paste"));
    await waitFor(
      () =>
        harness.view
          .queryTestID("canvas-notice")
          ?.textContent?.includes("没有可粘贴的内容") ?? false,
      "empty notice shown",
    );
    expect(harness.createMediaCalls).toHaveLength(0);
    await pressKey(canvasRoot, "F10", { shiftKey: true });
    await waitFor(() => Boolean(harness.view.queryTestID("context-paste")), "pane menu reopened");
    expect(harness.view.byTestID("context-paste").hasAttribute("data-disabled")).toBe(true);
  });
});
