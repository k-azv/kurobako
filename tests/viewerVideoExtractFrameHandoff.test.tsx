import { afterEach, describe, expect, test } from "bun:test";
import { act, useContext } from "react";
import { VIDEO_FRAME_NOTICE_DURATION_MS } from "@/components/shared/videoFrameExtract";
import type { CanvasOverlaySlotProps } from "@/components/shared/workspaceContracts";
import { Canvas } from "@/features/canvas/Canvas";
import {
  RECENTLY_CREATED_EDGE_FADE_MS,
  RECENTLY_CREATED_EDGE_HOLD_MS,
} from "@/features/canvas/canvasConnectionFeedback";
import { canvasStore } from "@/features/canvas/canvasStore";
import { CanvasConnectionVisibilityContext } from "@/features/canvas/contexts";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { CanvasNode, ExtractVideoFrameNodeRequest, NodeVersion } from "@/mygo";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { installFakeClock } from "./helpers/fakeTimers";
import { makeCanvasNode, makeMediaPreview, makeNode, makeProject, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

afterEach(() => {
  resetLocaleForTest();
});

const videoMediaFor = (num: number, durationMs = 12_000) =>
  makeMediaPreview({
    name: `视频版本 ${num}.mp4`,
    media_url: `/media/video-v${num}.mp4`,
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: durationMs,
    fps: 24,
    size_bytes: 2048,
  });

const videoVersionFor = (num: number, available = true, durationMs = 12_000): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: "vid-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: available ? videoMediaFor(num, durationMs) : undefined,
  });

function mountVideoViewerHandoffCanvas(options?: {
  versions?: NodeVersion[];
  extraNodes?: CanvasNode[];
  onExtract?: (req: ExtractVideoFrameNodeRequest) => Promise<CanvasNode>;
  onReloadAfterExtract?: (createdCount: number) => Promise<void>;
}) {
  const project = makeProject({ id: "proj-viewer-vfx", viewport: { x: 0, y: 0, zoom: 1 } });
  const versions = options?.versions ?? [videoVersionFor(1), videoVersionFor(2)];
  const sourceNode = makeCanvasNode({
    node: makeNode({
      id: "vid-1",
      type: "video",
      name: "分镜视频",
      current_asset_id: "asset-v2",
      version_count: 2,
      selected_version_id: "v2",
      media: videoMediaFor(2),
    }),
    x: 100,
    y: 100,
    width: 224,
    height: 126,
  });
  const nodes: CanvasNode[] = [sourceNode, ...(options?.extraNodes ?? [])];
  const extractCalls: ExtractVideoFrameNodeRequest[] = [];
  let createdCount = 0;
  let pendingReloadCheck = false;
  let getCanvasCalls = 0;

  const backend = createWorkspaceBackend({
    project,
    nodes,
    handle: async (method, args) => {
      if (method === "Nodes.ListNodeVersions") return structuredClone(versions);
      if (method === "Projects.GetCanvas") {
        getCanvasCalls += 1;
        if (pendingReloadCheck && options?.onReloadAfterExtract) {
          pendingReloadCheck = false;
          await options.onReloadAfterExtract(createdCount);
        }
        return { project: structuredClone(project), nodes: structuredClone(nodes), groups: [] };
      }
      if (method === "Projects.ExtractVideoFrameNode") {
        const req = args[0] as ExtractVideoFrameNodeRequest;
        extractCalls.push(structuredClone(req));
        let createdNode: CanvasNode;
        if (options?.onExtract) {
          createdNode = await options.onExtract(req);
          createdCount += 1;
        } else {
          createdCount += 1;
          createdNode = makeCanvasNode({
            node: makeNode({
              id: `frame-${createdCount}`,
              type: "image",
              name: `分镜视频 抽帧 ${createdCount}`,
              name_is_auto: true,
              type_locked: true,
              current_asset_id: `asset-frame-${createdCount}`,
              node_references: [
                {
                  source_node_id: req.source_node_id,
                  source_type: "video",
                  current_asset_id: req.source_asset_id,
                  media: videoMediaFor(2),
                },
              ],
              media: makeMediaPreview({
                name: `video-frame-${req.mode}-${createdCount}.png`,
                media_url: `/media/frame-${createdCount}.png`,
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
        }
        nodes.push(structuredClone(createdNode));
        pendingReloadCheck = true;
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

  let slot: CanvasOverlaySlotProps | null = null;
  let visibilityApi: React.ContextType<typeof CanvasConnectionVisibilityContext> | null = null;
  const CanvasProbe = () => {
    visibilityApi = useContext(CanvasConnectionVisibilityContext);
    return null;
  };

  const renderCanvas = (projectID = project.id) => (
    <Canvas
      projectID={projectID}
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
      renderOverlays={(nextSlot) => {
        slot = nextSlot;
        return nextSlot.viewer ? (
          <MediaViewer
            value={nextSlot.viewer}
            close={() => nextSlot.setViewer(null)}
            exportMedia={nextSlot.exportViewerMedia}
            exportState={nextSlot.exportState}
            pendingVideoFrameReload={nextSlot.pendingViewerVideoFrameReload}
            onExtractVideoFrame={
              nextSlot.viewer.nodeID
                ? (request) => nextSlot.extractVideoFrameFromViewer(request)
                : undefined
            }
            onRetryVideoFrameReload={nextSlot.retryViewerVideoFrameReload}
          />
        ) : null;
      }}
    >
      <CanvasProbe />
    </Canvas>
  );

  const openViewerInSlot = (versionID = "v1") => {
    const version = versions.find((entry) => entry.id === versionID)!;
    act(() => {
      slot!.setViewer({
        nodeID: "vid-1",
        source: "project-asset",
        assetID: version.output_asset_id,
        kind: "video",
        media: version.media!,
        versionID: version.id,
        selectedVersionID: "v2",
        versions,
      });
    });
  };

  const ready = async () => {
    const view = await render(renderCanvas());
    await waitFor(
      () =>
        Boolean(slot) &&
        Boolean(visibilityApi) &&
        Boolean(document.querySelector('.react-flow__node[data-id="vid-1"]')),
      "canvas ready for viewer video extract handoff",
    );
    return view;
  };

  return {
    extractCalls,
    getGetCanvasCalls: () => getCanvasCalls,
    getSlot: () => slot!,
    getVisibility: () => visibilityApi!,
    renderCanvas,
    openViewerInSlot,
    triggerReloadCheck: () => {
      pendingReloadCheck = true;
    },
    ready,
  };
}

describe("Canvas and MediaViewer video extract-frame handoff and race safety", () => {
  test("staggers consecutive extractions while keeping viewer open and canvas selection untouched, hands off unexpired notice, and reveals session edges only in hidden mode", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    const harness = mountVideoViewerHandoffCanvas();
    const view = await harness.ready();

    // 先在 hidden 模式下打开历史版本 V1（非节点当前选用版本 v2）连续抽取两帧
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-1");
      harness.getVisibility().setMode("hidden");
    });
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "viewer open");

    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "first menu");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-feedback")),
      "first inline success",
    );

    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-last")), "second menu");
    await click(view.byTestID("viewer-extract-frame-last"));
    await waitFor(() => harness.extractCalls.length === 2, "second extraction finished");
    await flushMicrotasks(2);

    // 历史版本 assetID 原样透传，右侧连续无重叠错开落位；打开期间不改画布选区、不弹轻提示、不提前消费隐藏态回显
    expect(harness.extractCalls[0]).toMatchObject({
      source_asset_id: "asset-v1",
      mode: "first",
      position_x: 360,
      position_y: 100,
    });
    expect(harness.extractCalls[1]).toMatchObject({
      source_asset_id: "asset-v1",
      mode: "last",
      position_x: 360,
      position_y: 250,
    });
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["vid-1"]);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);

    // 1000ms 后关闭查看器：交接剩余 ~4000ms 可点击轻提示，且 hidden 态批量补触发两条新建连线回显
    await clock.advance(1000);
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "handoff notice shown");
    expect(view.byTestID("canvas-notice").tagName).toBe("BUTTON");
    expect(view.byTestID("canvas-notice").textContent).toBe("已创建抽帧节点「分镜视频 抽帧 2」");
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-1"),
    ).toEqual({ stage: "holding" });
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-2"),
    ).toEqual({ stage: "holding" });

    // 切换语言实时更新交接轻提示，点击定位并单选 frame-2 且不打开生成面板
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("canvas-notice").textContent).toBe(
      'Created frame node "分镜视频 抽帧 2"',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    await click(view.byTestID("canvas-notice"));
    await flushMicrotasks(2);
    expect(harness.getSlot().configurationNode).toBeNull();
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["frame-2"]);

    // 超过 VIDEO_FRAME_NOTICE_DURATION_MS 后再关闭查看器：轻提示不再交接，但 hidden 态仍补触发未消费的新建边回显
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "reopened");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu 3");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 3, "third extract done");
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS + 200);
    await click(view.byRole("button", "关闭"));
    await flushMicrotasks(3);
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-3"),
    ).toEqual({ stage: "holding" });

    // 切到 focused 前先推进过旧 hidden 回显周期，再验证 focused 模式下关闭查看器不触发 revealEdges
    await clock.advance(RECENTLY_CREATED_EDGE_HOLD_MS);
    await clock.advance(RECENTLY_CREATED_EDGE_FADE_MS + 10);
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);
    await act(async () => {
      harness.getVisibility().setMode("focused");
    });
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "focused open");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu 4");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 4, "fourth extract done");
    await clock.advance(1200);
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "focused notice shown");
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS - 1200 - 200);
    expect(view.queryTestID("canvas-notice")).not.toBeNull();
    await clock.advance(300);
    expect(view.queryTestID("canvas-notice")).toBeNull();
  });

  test("keeps pendingViewerReload as single source of truth across version switches and reopen until retry succeeds, then staggers next extract cleanly", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    let failReload = false;
    const harness = mountVideoViewerHandoffCanvas({
      onReloadAfterExtract: async (createdCount) => {
        if (createdCount === 2 && failReload) {
          throw new Error("reload timeout");
        }
      },
    });
    const view = await harness.ready();
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-1");
      harness.getVisibility().setMode("hidden");
    });

    // 1. 第 1 帧成功刷新 (360, 100)
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "viewer open");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu 1");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(
      () => view.queryTestID("viewer-extract-frame-feedback")?.getAttribute("role") === "status",
      "frame 1 extracted",
    );

    // 2. 第 2 帧写成功但刷新失败 → 阻塞后续抽帧（含切版、关闭重开查看器）
    failReload = true;
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-last")), "menu 2");
    await click(view.byTestID("viewer-extract-frame-last"));
    await waitFor(
      () => view.queryTestID("viewer-extract-frame-feedback")?.dataset.state === "reload-failed",
      "reload-failed alert shown",
    );
    expect(view.byTestID<HTMLButtonElement>("viewer-extract-frame-button").disabled).toBe(true);

    // 切版到 V2 仍保持阻塞
    await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(view.byTestID<HTMLButtonElement>("viewer-extract-frame-button").disabled).toBe(true);
    expect(view.byTestID("viewer-extract-frame-feedback").dataset.state).toBe("reload-failed");

    // 关闭查看器：持久化可点击重读失败轻提示接管，不提前触发 revealEdges
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "persistent reload notice");
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS + 1000);
    expect(view.byTestID("canvas-notice").tagName).toBe("BUTTON");
    expect(view.byTestID("canvas-notice").textContent).toContain("画布刷新失败");
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);

    // 重开查看器：单一真相源仍保持阻塞，直调 extractVideoFrameFromViewer 同样返回 blocked
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "reopened");
    expect(view.byTestID<HTMLButtonElement>("viewer-extract-frame-button").disabled).toBe(true);
    expect(view.byTestID("viewer-extract-frame-feedback").dataset.state).toBe("reload-failed");
    const blockedOutcome = await harness.getSlot().extractVideoFrameFromViewer({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      mode: "first",
      timestampMS: 0,
    });
    expect(blockedOutcome.status).toBe("blocked");
    expect(harness.extractCalls).toHaveLength(2);

    // 3. 点击查看器内「重新读取画布」恢复 → 解除阻塞且查看器打开期间保持画布选区不变
    failReload = false;
    await click(view.byTestID("viewer-extract-frame-retry-reload"));
    await waitFor(
      () =>
        harness.getSlot().pendingViewerVideoFrameReload === null &&
        view.byTestID<HTMLButtonElement>("viewer-extract-frame-button").disabled === false,
      "viewer reload recovered",
    );
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["vid-1"]);

    // 4. 再次抽帧读取最新快照避开 frame-1 & frame-2 落到 (360, 400)；关闭查看器一次性回显 3 条边
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu 3");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 3, "third extract after recovery");
    await flushMicrotasks(2);
    expect(harness.extractCalls[2]).toMatchObject({ position_x: 360, position_y: 400 });

    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "final handoff notice");
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-1"),
    ).toEqual({ stage: "holding" });
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-2"),
    ).toEqual({ stage: "holding" });
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-3"),
    ).toEqual({ stage: "holding" });
    await view.unmount();

    // 5. 关闭查看器后在画布底部点击持久化重读失败轻提示恢复：自动定位新节点并在 hidden 态补触发 revealEdges
    let failCanvasRetry = true;
    const canvasRetryHarness = mountVideoViewerHandoffCanvas({
      onReloadAfterExtract: async () => {
        if (failCanvasRetry) throw new Error("offline");
      },
    });
    const canvasRetryView = await canvasRetryHarness.ready();
    await act(async () => {
      canvasRetryHarness.getVisibility().setMode("hidden");
    });
    canvasRetryHarness.openViewerInSlot("v1");
    await waitFor(
      () => Boolean(canvasRetryView.queryTestID("viewer-extract-frame-button")),
      "retry viewer open",
    );
    await click(canvasRetryView.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(canvasRetryView.queryTestID("viewer-extract-frame-first")),
      "retry menu open",
    );
    await click(canvasRetryView.byTestID("viewer-extract-frame-first"));
    await waitFor(
      () =>
        canvasRetryView.queryTestID("viewer-extract-frame-feedback")?.dataset.state ===
        "reload-failed",
      "retry reload failed",
    );
    await click(canvasRetryView.byRole("button", "关闭"));
    await waitFor(
      () => Boolean(canvasRetryView.queryTestID("canvas-notice")),
      "canvas persistent retry notice",
    );
    failCanvasRetry = false;
    await click(canvasRetryView.byTestID("canvas-notice"));
    await waitFor(
      () =>
        canvasRetryHarness.getSlot().pendingViewerVideoFrameReload === null &&
        canvasStore.getState().nodes.some((node) => node.id === "frame-1"),
      "canvas retry recovered",
    );
    expect(
      canvasStore
        .getState()
        .nodes.filter((node) => node.selected)
        .map((node) => node.id),
    ).toEqual(["frame-1"]);
    expect(
      canvasRetryHarness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-1"),
    ).toEqual({ stage: "holding" });
  });

  test("handles late success, extract failure, and reload failure after closing viewer early, and drops stale cross-project responses", async () => {
    setLocaleForTest("zh-Hans");
    const makeCreatedNode = (id: string, name: string, req: ExtractVideoFrameNodeRequest) =>
      makeCanvasNode({
        node: makeNode({
          id,
          type: "image",
          name,
          name_is_auto: true,
          type_locked: true,
          current_asset_id: `asset-${id}`,
          node_references: [
            {
              source_node_id: req.source_node_id,
              source_type: "video",
              current_asset_id: req.source_asset_id,
              media: videoMediaFor(2),
            },
          ],
          media: makeMediaPreview({
            name: `${id}.png`,
            media_url: `/media/${id}.png`,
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

    // 1. 提前关闭后迟到成功 → 立即展示可点击轻提示并在 hidden 态触发 revealEdges
    let resolveLateSuccess: ((node: CanvasNode) => void) | null = null;
    let lastReq: ExtractVideoFrameNodeRequest | null = null;
    const lateOkHarness = mountVideoViewerHandoffCanvas({
      onExtract: (req) => {
        lastReq = req;
        return new Promise((resolve) => {
          resolveLateSuccess = resolve;
        });
      },
    });
    const lateOkView = await lateOkHarness.ready();
    await act(async () => {
      lateOkHarness.getVisibility().setMode("hidden");
    });
    lateOkHarness.openViewerInSlot("v1");
    await waitFor(
      () => Boolean(lateOkView.queryTestID("viewer-extract-frame-button")),
      "late ok open",
    );
    await click(lateOkView.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(lateOkView.queryTestID("viewer-extract-frame-first")),
      "late ok menu",
    );
    await click(lateOkView.byTestID("viewer-extract-frame-first"));
    await click(lateOkView.byRole("button", "关闭"));
    await waitFor(() => lateOkView.queryTestID("media-viewer") === null, "viewer closed early");
    resolveLateSuccess!(makeCreatedNode("frame-late-ok", "迟到成功帧", lastReq!));
    await waitFor(
      () => Boolean(lateOkView.queryTestID("canvas-notice")),
      "late success notice shown",
    );
    expect(lateOkView.byTestID("canvas-notice").textContent).toBe("已创建抽帧节点「迟到成功帧」");
    expect(
      lateOkHarness
        .getVisibility()
        .store.getState()
        .recentlyCreatedEdges.get("vid-1->frame-late-ok"),
    ).toEqual({ stage: "holding" });
    await lateOkView.unmount();

    // 2. 提前关闭后迟到提取失败 → 回落 canvas-error
    const failDeferred = Promise.withResolvers<CanvasNode>();
    const lateFailHarness = mountVideoViewerHandoffCanvas({ onExtract: () => failDeferred.promise });
    const lateFailView = await lateFailHarness.ready();
    lateFailHarness.openViewerInSlot("v1");
    await waitFor(
      () => Boolean(lateFailView.queryTestID("viewer-extract-frame-button")),
      "late fail open",
    );
    await click(lateFailView.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(lateFailView.queryTestID("viewer-extract-frame-first")),
      "late fail menu",
    );
    await click(lateFailView.byTestID("viewer-extract-frame-first"));
    await click(lateFailView.byRole("button", "关闭"));
    await waitFor(() => lateFailView.queryTestID("media-viewer") === null, "closed before fail");
    failDeferred.reject(new Error('kurobako_err:{"code":"invalid_video_frame_timestamp"}'));
    await waitFor(
      () => Boolean(lateFailView.queryTestID("canvas-error")),
      "late extract failure routed to canvas-error",
    );
    expect(lateFailView.queryTestID("canvas-notice")).toBeNull();
    await lateFailView.unmount();

    // 3. 提前关闭后迟到重读失败 → 写入 pendingViewerVideoFrameReload 并展示持久化重读失败轻提示
    const reloadGate = Promise.withResolvers<void>();
    const lateReloadHarness = mountVideoViewerHandoffCanvas({
      onReloadAfterExtract: () => reloadGate.promise,
    });
    const lateReloadView = await lateReloadHarness.ready();
    lateReloadHarness.openViewerInSlot("v1");
    await waitFor(
      () => Boolean(lateReloadView.queryTestID("viewer-extract-frame-button")),
      "late reload open",
    );
    await click(lateReloadView.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(lateReloadView.queryTestID("viewer-extract-frame-first")),
      "late reload menu",
    );
    await click(lateReloadView.byTestID("viewer-extract-frame-first"));
    await click(lateReloadView.byRole("button", "关闭"));
    await waitFor(() => lateReloadView.queryTestID("media-viewer") === null, "closed before reload");
    reloadGate.reject(new Error("timeout"));
    await waitFor(
      () => Boolean(lateReloadView.queryTestID("canvas-notice")),
      "late reload fail notice",
    );
    expect(lateReloadHarness.getSlot().pendingViewerVideoFrameReload).not.toBeNull();
    expect(lateReloadView.byTestID("canvas-notice").tagName).toBe("BUTTON");
    expect(lateReloadView.byTestID("canvas-notice").textContent).toContain("画布刷新失败");
    await lateReloadView.unmount();

    // 4. 跨项目切换后迟到响应静默丢弃
    let resolveStale: ((node: CanvasNode) => void) | null = null;
    let staleReq: ExtractVideoFrameNodeRequest | null = null;
    const staleHarness = mountVideoViewerHandoffCanvas({
      onExtract: (req) => {
        staleReq = req;
        return new Promise((resolve) => {
          resolveStale = resolve;
        });
      },
    });
    const staleView = await staleHarness.ready();
    staleHarness.openViewerInSlot("v1");
    await waitFor(
      () => Boolean(staleView.queryTestID("viewer-extract-frame-button")),
      "stale open",
    );
    await click(staleView.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(staleView.queryTestID("viewer-extract-frame-first")),
      "stale menu",
    );
    await click(staleView.byTestID("viewer-extract-frame-first"));
    await staleView.rerender(staleHarness.renderCanvas("proj-other"));
    await flushMicrotasks(2);
    resolveStale!(makeCreatedNode("frame-stale", "旧项目帧", staleReq!));
    await flushMicrotasks(3);
    expect(staleView.queryTestID("canvas-notice")).toBeNull();
    expect(staleView.queryTestID("canvas-error")).toBeNull();
    expect(staleHarness.getSlot().pendingViewerVideoFrameReload).toBeNull();
  });

  test("places historical 9:16 frame extraction using preview dimensions to avoid overlapping nodes below", async () => {
    setLocaleForTest("zh-Hans");
    const portraitV1: NodeVersion = {
      ...videoVersionFor(1),
      media: makeMediaPreview({
        name: "竖版历史.mp4",
        media_url: "/media/video-v1-portrait.mp4",
        mime_type: "video/mp4",
        width: 720,
        height: 1280,
        duration_ms: 12_000,
        fps: 24,
        size_bytes: 2048,
      }),
    };
    const blockerTop = makeCanvasNode({
      node: makeNode({
        id: "blocker-top",
        type: "image",
        name: "上方障碍",
        current_asset_id: "asset-top",
        media: makeMediaPreview({ name: "top.png", media_url: "/media/top.png", width: 1280, height: 720 }),
      }),
      x: 360,
      y: 100,
      width: 224,
      height: 126,
    });
    // 16:9 尺寸 (224x126) 在 row 1 (y=250..376) 不会撞到 y=400 障碍，但 9:16 尺寸 (224x398.22) 在 row 1 (y=522..920) 会撞到 y=400..526，必须退到 row 2
    const blockerBelow = makeCanvasNode({
      node: makeNode({
        id: "blocker-below",
        type: "image",
        name: "下方障碍",
        current_asset_id: "asset-below",
        media: makeMediaPreview({ name: "below.png", media_url: "/media/below.png", width: 1280, height: 720 }),
      }),
      x: 360,
      y: 400,
      width: 224,
      height: 126,
    });
    const harness = mountVideoViewerHandoffCanvas({
      versions: [portraitV1, videoVersionFor(2)],
      extraNodes: [blockerTop, blockerBelow],
    });
    const view = await harness.ready();
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "portrait viewer open");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "portrait menu open");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 1, "portrait extraction sent");

    const req = harness.extractCalls[0]!;
    const portraitHeight = 224 / (720 / 1280);
    const placed = { x: req.position_x, y: req.position_y, width: 224, height: portraitHeight };
    const overlaps = (box: { x: number; y: number; width: number; height: number }) =>
      placed.x < box.x + box.width &&
      placed.x + placed.width > box.x &&
      placed.y < box.y + box.height &&
      placed.y + placed.height > box.y;
    expect(req.position_x).toBe(360);
    expect(req.position_y).toBeGreaterThan(blockerBelow.y + blockerBelow.height);
    expect(overlaps({ x: blockerTop.x, y: blockerTop.y, width: blockerTop.width, height: blockerTop.height })).toBe(false);
    expect(overlaps({ x: blockerBelow.x, y: blockerBelow.y, width: blockerBelow.width, height: blockerBelow.height })).toBe(false);
  });

  test("reveals newly created edge in hidden mode when viewer closes while canvas reload is in flight", async () => {
    setLocaleForTest("zh-Hans");
    const reloadGate = Promise.withResolvers<void>();
    const harness = mountVideoViewerHandoffCanvas({
      onReloadAfterExtract: () => reloadGate.promise,
    });
    const view = await harness.ready();
    await act(async () => {
      harness.getVisibility().setMode("hidden");
    });
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "viewer open");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu open");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => harness.extractCalls.length === 1, "extract finished, reload in flight");

    // 在 reloadCanvas 尚未完成时关闭查看器，完成后仍应补触发隐藏态成线回显
    await click(view.byRole("button", "关闭"));
    await waitFor(() => view.queryTestID("media-viewer") === null, "viewer closed mid-reload");
    expect(harness.getVisibility().store.getState().recentlyCreatedEdges.size).toBe(0);

    reloadGate.resolve();
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "handoff notice after reload");
    expect(
      harness.getVisibility().store.getState().recentlyCreatedEdges.get("vid-1->frame-1"),
    ).toEqual({ stage: "holding" });
  });

  test("dismisses stale persistent reload-failed canvas notice after retrying inside viewer without clearing unrelated notices", async () => {
    setLocaleForTest("zh-Hans");
    const clock = installFakeClock(150);
    let failReload = true;
    const harness = mountVideoViewerHandoffCanvas({
      onReloadAfterExtract: async () => {
        if (failReload) throw new Error("temporary failure");
      },
    });
    const view = await harness.ready();
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "viewer open");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu open");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(
      () => view.queryTestID("viewer-extract-frame-feedback")?.dataset.state === "reload-failed",
      "reload failed inside viewer",
    );

    // 关闭查看器挂载持久化失败提示，等待超过 VIDEO_FRAME_NOTICE_DURATION_MS 仍驻留
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "persistent notice shown");
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS + 500);
    expect(view.byTestID("canvas-notice").textContent).toContain("画布刷新失败");

    // 重开查看器重试重读成功，等待超过 VIDEO_FRAME_NOTICE_DURATION_MS 后关闭查看器，旧持久化提示不得残留
    failReload = false;
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-retry-reload")), "retry ready");
    await click(view.byTestID("viewer-extract-frame-retry-reload"));
    await waitFor(
      () => harness.getSlot().pendingViewerVideoFrameReload === null,
      "retry succeeded in viewer",
    );
    await clock.advance(VIDEO_FRAME_NOTICE_DURATION_MS + 500);
    await click(view.byRole("button", "关闭"));
    await flushMicrotasks(3);
    expect(view.queryTestID("canvas-notice")).toBeNull();

    // 若外部新通知已覆盖持久化重读失败提示，重试成功不得误清无关通知
    failReload = true;
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-button")), "reopened 2");
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-last")), "menu 2");
    await click(view.byTestID("viewer-extract-frame-last"));
    await waitFor(
      () => view.queryTestID("viewer-extract-frame-feedback")?.dataset.state === "reload-failed",
      "second reload failed",
    );
    await click(view.byRole("button", "关闭"));
    await waitFor(() => Boolean(view.queryTestID("canvas-notice")), "second persistent notice");

    await act(async () => {
      harness.getSlot().showNotice("无关的新提示", undefined, { durationMs: 10_000 });
    });
    expect(view.byTestID("canvas-notice").textContent).toBe("无关的新提示");
    failReload = false;
    harness.openViewerInSlot("v1");
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-retry-reload")), "retry 2 ready");
    await click(view.byTestID("viewer-extract-frame-retry-reload"));
    await waitFor(
      () => harness.getSlot().pendingViewerVideoFrameReload === null,
      "second retry succeeded",
    );
    expect(view.byTestID("canvas-notice").textContent).toBe("无关的新提示");
  });
});
