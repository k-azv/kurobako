import { afterEach, describe, expect, test } from "bun:test";
import { act, useContext } from "react";
import { menuPointAnchor } from "@/components/ui/menu";
import { VIDEO_FRAME_NOTICE_DURATION_MS } from "@/components/shared/videoFrameExtract";
import { Canvas } from "@/features/canvas/Canvas";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import {
  CanvasConnectionVisibilityContext,
  PlaybackSuspensionContext,
  VersionSelectorContext,
} from "@/features/canvas/contexts";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { formatFrameTimestampTenths } from "@/lib/formatters";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, ExtractVideoFrameNodeRequest } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
});

const noop = () => {};
const anchor = menuPointAnchor(24, 32);

const menuBaseProps = {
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

const makeVideoRecord = (overrides?: {
  id?: string;
  currentAssetID?: string;
  mediaURL?: string;
  hasMetadata?: boolean;
  hasDerivation?: boolean;
  media?: boolean;
}): CanvasNode =>
  makeCanvasNode({
    node: makeNode({
      id: overrides?.id ?? "vid-1",
      type: "video",
      name: "镜头视频",
      type_locked: true,
      current_asset_id: overrides?.currentAssetID ?? "asset-vid-1",
      media:
        overrides?.media === false
          ? undefined
          : makeMediaPreview({
              name: "clip.mp4",
              media_url: overrides?.mediaURL ?? "/media/clip.mp4",
              mime_type: "video/mp4",
              width: 1280,
              height: 720,
              duration_ms: 10000,
              has_metadata: overrides?.hasMetadata ?? false,
              has_derivation: overrides?.hasDerivation ?? false,
            }),
    }),
  });

const menuSeq = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((entry) =>
    entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
  );

describe("video frame extraction timestamp formatter and context submenu", () => {
  test("formats frame timestamps to tenths of a second across locales and clamps invalid values", () => {
    for (const locale of ["en", "zh-Hans"]) {
      setLocaleForTest(locale);
      expect(formatFrameTimestampTenths(0)).toBe("00:00.0");
      expect(formatFrameTimestampTenths(-500)).toBe("00:00.0");
      expect(formatFrameTimestampTenths(Number.NaN)).toBe("00:00.0");
      expect(formatFrameTimestampTenths(Number.POSITIVE_INFINITY)).toBe("00:00.0");
      expect(formatFrameTimestampTenths(2400)).toBe("00:02.4");
      expect(formatFrameTimestampTenths(2499)).toBe("00:02.4");
      expect(formatFrameTimestampTenths(65400)).toBe("01:05.4");
      expect(formatFrameTimestampTenths(3_599_999)).toBe("59:59.9");
      expect(formatFrameTimestampTenths(3_600_000)).toBe("01:00:00.0");
      expect(formatFrameTimestampTenths(3_661_400)).toBe("01:01:01.4");
    }
  });

  test("renders extract-frame submenu directly below preview for ready video nodes even when task-locked, supports keyboard navigation, and hides it for ineligible nodes", async () => {
    setLocaleForTest("zh-Hans");

    const extracted: Array<{ nodeID: string; mode: string }> = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "vid-1",
          selectedIDs: ["vid-1"],
          taskLocked: true,
        }}
        record={makeVideoRecord()}
        extractFrame={{
          getVideoTimeMs: () => 2450,
          onExtractFrame: (nodeID, mode) => {
            extracted.push({ nodeID, mode });
          },
        }}
      />,
    );
    await flushMicrotasks(2);

    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-extract-frame",
      "separator",
      "node-context-copy",
      "node-context-rename",
      "node-context-replace",
      "separator",
      "node-context-save-library",
      "node-context-export",
      "separator",
      "node-context-delete",
    ]);

    const trigger = view.byTestID("node-context-extract-frame");
    expect(trigger.textContent).toContain("提取帧");
    expect(trigger.hasAttribute("data-disabled")).toBe(false);

    // ArrowRight 展开子菜单并聚焦首项，ArrowLeft 收起并把焦点还给触发项
    await act(async () => {
      trigger.focus();
    });
    await pressKey(trigger, "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("node-context-extract-frame-menu")),
      "extract frame submenu opened via ArrowRight",
    );
    expect(view.byTestID("node-context-extract-frame-current").textContent).toContain("提取当前帧");
    expect(view.byTestID("node-context-extract-frame-current-time").textContent).toBe("00:02.4");
    expect(view.byTestID("node-context-extract-frame-first").textContent).toContain("提取首帧");
    expect(view.byTestID("node-context-extract-frame-last").textContent).toContain("提取尾帧");

    await waitFor(
      () => document.activeElement === view.byTestID("node-context-extract-frame-current"),
      "submenu focuses first item",
    );
    await pressKey(document.activeElement!, "ArrowLeft");
    await waitFor(
      () => view.queryTestID("node-context-extract-frame-menu") === null,
      "submenu closed via ArrowLeft",
    );
    await waitFor(() => document.activeElement === trigger, "focus returned to submenu trigger");

    // 再次展开后按 Escape 仅先收起子菜单，保留父菜单
    await pressKey(trigger, "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("node-context-extract-frame-menu")),
      "submenu reopened",
    );
    await waitFor(
      () => document.activeElement === view.byTestID("node-context-extract-frame-current"),
      "submenu refocused first item",
    );
    await pressKey(document.activeElement!, "Escape");
    await waitFor(
      () => view.queryTestID("node-context-extract-frame-menu") === null,
      "submenu closed via Escape",
    );
    expect(view.queryTestID("node-context-menu")).not.toBeNull();

    // 展开并点击「提取尾帧」
    await pressKey(trigger, "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("node-context-extract-frame-last")),
      "submenu open for click",
    );
    await click(view.byTestID("node-context-extract-frame-last"));
    expect(extracted).toEqual([{ nodeID: "vid-1", mode: "last" }]);
    await view.unmount();

    // 空视频、图片、音频、文本节点不显示「提取帧」；抽帧新建图片节点无「保存提示词」仅显示「来源信息」
    const ineligibleRecords: CanvasNode[] = [
      makeVideoRecord({ id: "vid-empty", media: false }),
      makeVideoRecord({ id: "vid-no-asset", currentAssetID: "" }),
      makeVideoRecord({ id: "vid-no-url", mediaURL: "" }),
      makeCanvasNode({
        node: makeNode({
          id: "img-derived",
          type: "image",
          name: "镜头视频 抽帧",
          current_asset_id: "asset-frame-1",
          media: makeMediaPreview({
            name: "clip-frame-00m02s400ms.png",
            media_url: "/media/frame.png",
            mime_type: "image/png",
            has_metadata: false,
            has_derivation: true,
          }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "aud-1",
          type: "audio",
          name: "配音",
          current_asset_id: "asset-aud-1",
          media: makeMediaPreview({
            name: "voice.mp3",
            media_url: "/media/voice.mp3",
            mime_type: "audio/mpeg",
          }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-1", type: "text", name: "剧本", text_body: "第一场" }),
      }),
    ];
    for (const record of ineligibleRecords) {
      const otherView = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          menu={{
            kind: "node",
            anchor,
            returnFocus: null,
            nodeID: record.node.id,
            selectedIDs: [record.node.id],
            taskLocked: false,
          }}
          record={record}
        />,
      );
      await flushMicrotasks(2);
      expect(otherView.queryTestID("node-context-extract-frame")).toBeNull();
      if (record.node.id === "img-derived") {
        expect(otherView.byTestID("node-context-metadata").textContent).toContain("来源信息");
        expect(otherView.queryTestID("node-context-save-prompt")).toBeNull();
      }
      await otherView.unmount();
    }
  });

  test("keeps submenu open along slow diagonal hover, avoids stale sibling-open close inside popup, and closes when idle or leaving aim triangle", async () => {
    setLocaleForTest("zh-Hans");
    const extracted: Array<{ nodeID: string; mode: string }> = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "vid-1",
          selectedIDs: ["vid-1"],
          taskLocked: false,
        }}
        record={makeVideoRecord()}
        extractFrame={{
          getVideoTimeMs: () => 1200,
          onExtractFrame: (nodeID, mode) => {
            extracted.push({ nodeID, mode });
          },
        }}
      />,
    );
    await flushMicrotasks(2);

    const mockRect = (el: Element, left: number, top: number, width: number, height: number) => {
      Object.defineProperty(el, "getBoundingClientRect", {
        configurable: true,
        value: () => new DOMRect(left, top, width, height),
      });
    };
    const emitMove = async (target: EventTarget, clientX: number, clientY: number) => {
      await act(async () => {
        target.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            clientX,
            clientY,
            pointerType: "mouse",
          }),
        );
        target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX, clientY }));
      });
    };
    const emitHoverItem = async (el: Element, clientX: number, clientY: number) => {
      await act(async () => {
        el.dispatchEvent(
          new PointerEvent("pointerenter", {
            bubbles: false,
            clientX,
            clientY,
            pointerType: "mouse",
          }),
        );
        el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX, clientY }));
        el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, clientX, clientY }));
        el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX, clientY }));
      });
      await emitMove(el, clientX, clientY);
    };
    const emitLeave = async (
      el: Element,
      relatedTarget: Element | null,
      clientX: number,
      clientY: number,
    ) => {
      await act(async () => {
        el.dispatchEvent(
          new MouseEvent("mouseleave", {
            bubbles: false,
            relatedTarget,
            clientX,
            clientY,
          }),
        );
        el.dispatchEvent(
          new MouseEvent("mouseout", {
            bubbles: true,
            relatedTarget,
            clientX,
            clientY,
          }),
        );
      });
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const parentPopup = view.byTestID("node-context-menu");
    const preview = view.byTestID("node-context-preview");
    const trigger = view.byTestID("node-context-extract-frame");
    const copy = view.byTestID("node-context-copy");
    mockRect(parentPopup, 40, 32, 184, 300);
    mockRect(preview, 44, 36, 176, 32);
    mockRect(trigger, 44, 70, 176, 32);
    mockRect(copy, 44, 110, 176, 32);

    const openAndMockSubmenu = async () => {
      await emitHoverItem(trigger, 132, 86);
      await waitFor(
        () => Boolean(view.queryTestID("node-context-extract-frame-menu")),
        "submenu opened via hover",
      );
      const submenu = view.byTestID("node-context-extract-frame-menu");
      const last = view.byTestID("node-context-extract-frame-last");
      mockRect(submenu, 226, 66, 184, 110);
      mockRect(view.byTestID("node-context-extract-frame-current"), 230, 70, 176, 32);
      mockRect(view.byTestID("node-context-extract-frame-first"), 230, 104, 176, 32);
      mockRect(last, 230, 138, 176, 32);
      return { submenu, last };
    };

    // 1. Slow diagonal multi-step (> 40ms/step, < 0.1 px/ms) across sibling item and gap into last item stays open and clickable.
    let { last } = await openAndMockSubmenu();
    await emitLeave(trigger, copy, 160, 112);
    await emitHoverItem(copy, 160, 112);
    for (const [target, clientX, clientY] of [
      [copy, 182, 122],
      [copy, 204, 132],
      [parentPopup, 222, 140],
      [last, 240, 150],
    ] as const) {
      await sleep(55);
      await emitMove(target, clientX, clientY);
      expect(view.queryTestID("node-context-extract-frame-menu")).not.toBeNull();
    }
    await emitHoverItem(last, 260, 154);

    // 2. Resting inside submenu popup past Base UI closeDelay (260ms) + aim idle window (320ms) does not close from stale sibling-open.
    await sleep(400);
    expect(view.queryTestID("node-context-extract-frame-menu")).not.toBeNull();
    await click(last);
    expect(extracted).toEqual([{ nodeID: "vid-1", mode: "last" }]);

    // 3. Stopping on a sibling item inside the aim triangle for > 320ms auto-closes cleanly.
    await openAndMockSubmenu();
    await emitLeave(trigger, copy, 160, 112);
    await emitHoverItem(copy, 160, 112);
    expect(view.queryTestID("node-context-extract-frame-menu")).not.toBeNull();
    await waitFor(() => view.queryTestID("node-context-extract-frame-menu") === null, {
      label: "submenu auto-closed after idling inside aim triangle",
      timeoutMs: 800,
    });

    // 4. Leaving upward onto preview (outside aim triangle) closes the submenu.
    await openAndMockSubmenu();
    await emitLeave(trigger, preview, 132, 52);
    await emitHoverItem(preview, 132, 52);
    await waitFor(() => view.queryTestID("node-context-extract-frame-menu") === null, {
      label: "submenu closed when moving outside aim triangle",
      timeoutMs: 800,
    });

    // 5. Escape still closes only the submenu while pointer rests inside it.
    ({ last } = await openAndMockSubmenu());
    await emitLeave(trigger, last, 260, 154);
    await emitHoverItem(last, 260, 154);
    await pressKey(last, "Escape");
    await waitFor(
      () => view.queryTestID("node-context-extract-frame-menu") === null,
      "submenu closed via Escape while hovered",
    );
    expect(view.queryTestID("node-context-menu")).not.toBeNull();
    await view.unmount();
  });
});

function mountVideoCanvas(options?: {
  existingBlocker?: boolean;
  failExtractCode?: string;
  failReloadCount?: number;
  taskLocked?: boolean;
}) {
  const project = makeProject({ id: "proj-vfx", viewport: { x: 0, y: 0, zoom: 1 } });
  const videoMedia = makeMediaPreview({
    name: "shot.mp4",
    media_url: "/media/shot.mp4",
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: 10000,
    has_metadata: false,
    has_derivation: false,
  });
  const sourceNode = makeCanvasNode({
    node: makeNode({
      id: "vid-1",
      type: "video",
      name: "分镜视频",
      current_asset_id: "asset-vid-1",
      version_count: 1,
      selected_version_id: "v1",
      media: videoMedia,
    }),
    x: 100,
    y: 100,
    width: 224,
    height: 126,
  });
  const nodes: CanvasNode[] = [sourceNode];
  if (options?.existingBlocker) {
    nodes.push(
      makeCanvasNode({
        node: makeNode({
          id: "blocker-1",
          type: "image",
          name: "占位图",
          current_asset_id: "asset-blocker",
          media: makeMediaPreview({
            name: "blocker.png",
            media_url: "/media/blocker.png",
            mime_type: "image/png",
            width: 1280,
            height: 720,
          }),
        }),
        // 恰好占据 vid-1 右侧首个候选位 (100 + 224 + 36 = 360, 100)
        x: 360,
        y: 100,
        width: 224,
        height: 126,
      }),
    );
  }

  let createdSeq = 0;
  let reloadFailRemaining = options?.failReloadCount ?? 0;
  let extractCalls: ExtractVideoFrameNodeRequest[] = [];
  let getCanvasCalls = 0;
  const eventOrder: string[] = [];
  const moveCalls: unknown[] = [];

  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method, args) => {
      if (method === "Projects.GetCanvas") {
        getCanvasCalls += 1;
        if (createdSeq > 0 && reloadFailRemaining > 0) {
          reloadFailRemaining -= 1;
          eventOrder.push("reload-fail");
          throw new Error("canvas reload boom");
        }
        eventOrder.push("reload");
        return { project: structuredClone(project), nodes: structuredClone(nodes), groups: [] };
      }
      if (method === "Projects.SaveCanvasLayouts") {
        eventOrder.push("flush-layout");
        return undefined;
      }
      if (method === "Projects.ExtractVideoFrameNode") {
        const req = args[0] as ExtractVideoFrameNodeRequest;
        extractCalls.push(structuredClone(req));
        eventOrder.push(`extract:${req.mode}`);
        if (options?.failExtractCode) {
          throw new Error(`kurobako_err:${JSON.stringify({ code: options.failExtractCode })}`);
        }
        createdSeq += 1;
        const createdNode = makeCanvasNode({
          node: makeNode({
            id: `frame-${createdSeq}`,
            type: "image",
            name: `分镜视频 抽帧${createdSeq > 1 ? ` ${createdSeq}` : ""}`,
            name_is_auto: true,
            type_locked: true,
            current_asset_id: `asset-frame-${createdSeq}`,
            node_references: [
              {
                source_node_id: req.source_node_id,
                source_type: "video",
                current_asset_id: req.source_asset_id,
                media: videoMedia,
              },
            ],
            media: makeMediaPreview({
              name: `shot-frame-${req.mode}.png`,
              media_url: `/media/frame-${createdSeq}.png`,
              mime_type: "image/png",
              width: 1280,
              height: 720,
              has_metadata: false,
              has_derivation: true,
            }),
          }),
          x: req.position_x,
          y: req.position_y,
          width: 224,
          height: 126,
        });
        nodes.push(structuredClone(createdNode));
        return { node: createdNode, source_node_id: req.source_node_id };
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

  let visibilityApi: React.ContextType<typeof CanvasConnectionVisibilityContext> | null = null;
  let playbackApi: React.ContextType<typeof PlaybackSuspensionContext> | null = null;
  let versionApi: React.ContextType<typeof VersionSelectorContext> | null = null;
  let slot: import("@/components/shared/workspaceContracts").CanvasOverlaySlotProps | null = null;
  const CanvasProbe = () => {
    visibilityApi = useContext(CanvasConnectionVisibilityContext);
    playbackApi = useContext(PlaybackSuspensionContext);
    versionApi = useContext(VersionSelectorContext);
    return null;
  };

  const taskView = options?.taskLocked
    ? {
        ...deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] }),
        lockedNodeIDs: new Set(["vid-1"]),
      }
    : deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] });

  const ready = async () => {
    const view = await render(
      <Canvas
        projectID={project.id}
        viewport={project.viewport}
        taskView={taskView}
        pendingTaskActions={{}}
        taskActionErrors={{}}
        taskActionNotices={{}}
        onTaskAction={() => {}}
        onDismissTaskActionError={() => {}}
        onMove={(_e, next) => moveCalls.push(next)}
        onNodeProjectionChange={() => {}}
        onCanvasReadStateChange={() => {}}
        onFocusNode={() => {}}
        renderOverlays={(nextSlot) => {
          slot = nextSlot;
          return null;
        }}
      >
        <CanvasProbe />
      </Canvas>,
    );
    await waitFor(
      () =>
        Boolean(slot) &&
        Boolean(visibilityApi) &&
        Boolean(playbackApi) &&
        Boolean(versionApi) &&
        Boolean(document.querySelector('.react-flow__node[data-id="vid-1"]')),
      "video canvas ready",
    );
    return view;
  };

  const openVideoContextMenu = async () => {
    const nodeEl = document.querySelector<HTMLElement>('.react-flow__node[data-id="vid-1"]')!;
    const cardEl = nodeEl.querySelector<HTMLElement>('[data-canvas-main-card="vid-1"]') ?? nodeEl;
    await act(async () => {
      cardEl.focus();
    });
    await pressKey(cardEl, "F10", { shiftKey: true });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="node-context-extract-frame"]')),
      "video node context menu open",
    );
  };

  const openExtractSubmenu = async () => {
    await openVideoContextMenu();
    const trigger = document.querySelector<HTMLElement>(
      '[data-testid="node-context-extract-frame"]',
    )!;
    await act(async () => {
      trigger.focus();
    });
    await pressKey(trigger, "ArrowRight");
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="node-context-extract-frame-menu"]')),
      "extract submenu open",
    );
  };

  return {
    extractCalls,
    eventOrder,
    moveCalls,
    getGetCanvasCalls: () => getCanvasCalls,
    getSlot: () => slot!,
    getVisibility: () => visibilityApi!,
    getPlayback: () => playbackApi!,
    getVersion: () => versionApi!,
    ready,
    openExtractSubmenu,
  };
}

describe("Canvas inline video time reading and frame extraction integration", () => {
  test("reads unplayed 0ms and live paused currentTime from VideoNode without adding card controls, pauses defensively on current-frame click, and unregisters on unmount", async () => {
    setLocaleForTest("zh-Hans");
    const harness = mountVideoCanvas({ taskLocked: true });
    const view = await harness.ready();

    // 小卡本体严禁新增任何抽帧控件
    const card = view.byTestID("video-play-vid-1").closest("[data-canvas-main-card]")!;
    expect(card.textContent).not.toContain("提取帧");
    expect(card.querySelector('[data-testid*="extract"]')).toBeNull();

    // 未播放过：默认启用且时间码为 00:00.0，提交 timestamp_ms = 0
    expect(harness.getPlayback().readVideoPosition("vid-1")).toBe(0);
    await harness.openExtractSubmenu();
    expect(view.byTestID("node-context-extract-frame-current-time").textContent).toBe("00:00.0");
    await click(view.byTestID("node-context-extract-frame-current"));
    await waitFor(() => harness.extractCalls.length === 1, "first unplayed extract sent");
    expect(harness.extractCalls[0]).toMatchObject({
      project_id: "proj-vfx",
      source_node_id: "vid-1",
      source_asset_id: "asset-vid-1",
      mode: "current",
      timestamp_ms: 0,
    });

    // 模拟内联 <video> 播放到 2.46s；点击「提取当前帧」时防御性调用 pause() 并提交精确 2460ms
    const videoEl = document.querySelector<HTMLVideoElement>(
      '.react-flow__node[data-id="vid-1"] video',
    )!;
    let pauseCount = 0;
    let liveTime = 2.46;
    Object.defineProperty(videoEl, "currentTime", {
      configurable: true,
      get: () => liveTime,
    });
    videoEl.pause = () => {
      pauseCount += 1;
      // 确认 pause 之后再读取时间也能拿到锁定帧
      liveTime = 2.46;
    };
    await harness.openExtractSubmenu();
    expect(view.byTestID("node-context-extract-frame-current-time").textContent).toBe("00:02.4");
    const pausesBeforeClick = pauseCount;
    await click(view.byTestID("node-context-extract-frame-current"));
    await waitFor(() => harness.extractCalls.length === 2, "paused current frame extract sent");
    expect(pauseCount).toBeGreaterThan(pausesBeforeClick);
    expect(harness.extractCalls[1]).toMatchObject({
      mode: "current",
      timestamp_ms: 2460,
    });

    await view.unmount();
    expect(harness.getPlayback().readVideoPosition("vid-1")).toBe(0);
  });

  test("places consecutive frame nodes at non-overlapping right-side slots, selects new node without moving camera, honors connection visibility echo, and updates clickable notice across locales", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    const harness = mountVideoCanvas({ existingBlocker: true });
    const view = await harness.ready();

    // 预先打开原生成面板与版本选择器，并在 focused 模式下抽首帧：避开 blocker (360, 100, 224x126) 落到 (360, 250)
    await act(async () => {
      harness.getSlot().setConfigurationNode("vid-1");
      harness.getVersion().setExpandedNodeID("vid-1");
      harness.getVisibility().setMode("focused");
    });
    const movesBefore = harness.moveCalls.length;
    await harness.openExtractSubmenu();
    await click(view.byTestID("node-context-extract-frame-first"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "first extract notice shown");

    expect(harness.extractCalls[0]).toMatchObject({
      mode: "first",
      timestamp_ms: 0,
      position_x: 360,
      position_y: 250,
    });
    expect(harness.moveCalls.length).toBe(movesBefore);
    expect(harness.getSlot().configurationNode).toBeNull();
    expect(harness.getVersion().expandedStore.getState().expandedNodeID).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["frame-1"]);
    expect(canvasStore.getState().edges.some((edge) => edge.id === "vid-1->frame-1")).toBe(true);
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);
    await waitFor(
      () =>
        document.activeElement ===
        document.querySelector('[data-canvas-main-card="frame-1"]'),
      "focus handed off to newly created frame node card",
    );

    // 轻提示为可点击按钮并随界面语言实时重渲染
    const notice = view.byTestID("canvas-notice");
    expect(notice.tagName).toBe("BUTTON");
    expect(notice.textContent).toBe("已创建抽帧节点「分镜视频 抽帧」");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("canvas-notice").textContent).toBe('Created frame node "分镜视频 抽帧"');
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    await click(view.byTestID("canvas-notice"));
    await flushMicrotasks(2);
    expect(view.queryTestID("canvas-notice")).toBeNull();

    // 第二次在 hidden 模式下抽尾帧：自动避开 frame-1 (360, 250) 落到 (360, 400)，触发 1200ms + 150ms 回显
    await act(async () => {
      harness.getVisibility().setMode("hidden");
    });
    await harness.openExtractSubmenu();
    await click(view.byTestID("node-context-extract-frame-last"));
    await waitFor(() => harness.extractCalls.length === 2, "second extract completed");
    await flushMicrotasks(3);
    expect(harness.extractCalls[1]).toMatchObject({
      mode: "last",
      timestamp_ms: 0,
      position_x: 360,
      position_y: 400,
    });
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-2"),
    ).toEqual({ stage: "holding" });
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-2"),
    ).toEqual({ stage: "fading" });
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-2"),
    ).toBeUndefined();

    // 第三次在 all 模式下再抽首帧：正常可见无只读回显，落到 (360, 550)
    await act(async () => {
      harness.getVisibility().setMode("all");
    });
    await harness.openExtractSubmenu();
    await click(view.byTestID("node-context-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 3, "third extract completed");
    await flushMicrotasks(3);
    expect(harness.extractCalls[2]).toMatchObject({
      position_x: 360,
      position_y: 550,
    });
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);
    expect(view.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS - 100);
    expect(view.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(200);
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("routes extraction failure to canvas-error and keeps reload failure as persistent clickable retry notice that recovers selection and edge echo", async () => {
    setLocaleForTest("zh-Hans");
    const failHarness = mountVideoCanvas({ failExtractCode: "invalid_video_frame_timestamp" });
    const failView = await failHarness.ready();

    await failHarness.openExtractSubmenu();
    await click(failView.byTestID("node-context-extract-frame-first"));
    await waitFor(() => Boolean(failView.queryTestID("canvas-error")), "extract error shown");
    expect(failView.queryTestID("canvas-notice")).toBeNull();
    expect(failView.byTestID("canvas-error").textContent).toBeTruthy();
    await failView.unmount();

    // 后端写入成功但随后画布刷新失败：在节点尚未进入快照时仍为持久化可点击重试按钮
    const clock = installFakeClock(150);
    const reloadHarness = mountVideoCanvas({ failReloadCount: 1 });
    const reloadView = await reloadHarness.ready();
    await act(async () => {
      reloadHarness.getVisibility().setMode("hidden");
    });

    await reloadHarness.openExtractSubmenu();
    await click(reloadView.byTestID("node-context-extract-frame-first"));
    await waitFor(
      () => Boolean(reloadView.queryTestID("canvas-notice")),
      "reload failure notice shown",
    );
    const retryButton = reloadView.byTestID("canvas-notice");
    expect(retryButton.tagName).toBe("BUTTON");
    expect(retryButton.textContent).toContain("已创建抽帧节点「分镜视频 抽帧」");
    expect(retryButton.textContent).toContain("画布刷新失败");
    expect(
      canvasStore.getState().nodes.some((node) => node.id === "frame-1"),
    ).toBe(false);

    // 超过常规自动消失时长后仍保持可见，且切换语言实时重渲染重试提示文案
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS + 1000);
    expect(reloadView.queryTestID("canvas-notice")).not.toBeNull();
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(reloadView.byTestID("canvas-notice").textContent).toContain(
      'Created frame node "分镜视频 抽帧", but canvas refresh failed',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });

    // 点击重试按钮后重新读取画布、单选新节点、补发隐藏态成线回显并切换为可点击定位轻提示
    const callsBeforeRetry = reloadHarness.getGetCanvasCalls();
    await click(reloadView.byTestID("canvas-notice"));
    await waitFor(
      () =>
        reloadHarness.getGetCanvasCalls() > callsBeforeRetry &&
        canvasStore.getState().nodes.some((node) => node.id === "frame-1"),
      "retry reloaded canvas with new node",
    );
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["frame-1"]);
    expect(
      reloadHarness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-1"),
    ).toEqual({ stage: "holding" });
    expect(reloadView.byTestID("canvas-notice").tagName).toBe("BUTTON");
    expect(reloadView.byTestID("canvas-notice").textContent).toBe(
      "已创建抽帧节点「分镜视频 抽帧」",
    );
  });
});
