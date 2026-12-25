import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ComponentProps } from "react";
import {
  VIDEO_FRAME_NOTICE_DURATION_MS,
  type ViewerVideoFrameExtractOutcome,
  type ViewerVideoFrameExtractRequest,
} from "@/components/shared/videoFrameExtract";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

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

async function openVideoViewer(
  val: Partial<ComponentProps<typeof MediaViewer>["value"]> = {},
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const base: ComponentProps<typeof MediaViewer>["value"] = {
    nodeID: "vid-1",
    source: "project-asset",
    assetID: "asset-v1",
    kind: "video",
    media: videoMediaFor(1),
    versionID: "v1",
    selectedVersionID: "v2",
    versions: [videoVersionFor(1), videoVersionFor(2)],
  };
  const view = await render(
    <MediaViewer
      value={{ ...base, ...val }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}

describe("MediaViewer video extract-frame entries and playback locking", () => {
  test("shows orb menu left of save-as and stage submenu below save-as only in single canvas video stage, covers history preview and task-locked nodes, and keeps chrome visible while open", async () => {
    setLocaleForTest("zh-Hans");
    const close = mock(() => {});
    const onExtractVideoFrame = mock(
      async (_req: ViewerVideoFrameExtractRequest): Promise<ViewerVideoFrameExtractOutcome> => ({
        status: "extracted",
        feedback: {
          createdNodeID: "frame-1",
          createdNodeName: "分镜视频 首帧",
          expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
        },
      }),
    );

    const view = await openVideoViewer(
      { taskLocked: true },
      { close, onExtractVideoFrame },
    );

    const extractOrb = view.byTestID<HTMLButtonElement>("viewer-extract-frame-button");
    const saveBtn = view.byRole<HTMLButtonElement>("button", "另存为");
    expect(extractOrb.disabled).toBe(false);
    expect(
      extractOrb.compareDocumentPosition(saveBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // 打开圆钮菜单时保活顶栏显隐并禁用自身 Tooltip；按 Escape 仅关闭菜单不关闭查看器
    await click(extractOrb);
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-menu")),
      "orb extract-frame menu opened",
    );
    expect(view.byTestID("media-viewer").dataset.chromeVisible).toBe("true");
    await act(async () => {
      extractOrb.dispatchEvent(new MouseEvent("pointerenter", { bubbles: true }));
    });
    await flushMicrotasks(2);
    expect(document.querySelector(".ui-tooltip-popup")).toBeNull();
    expect(view.byTestID("viewer-extract-frame-current").textContent).toContain("提取当前帧");
    expect(view.byTestID("viewer-extract-frame-current-time").textContent).toBe("00:00.0");
    expect(view.byTestID("viewer-extract-frame-first").textContent).toContain("提取首帧");
    expect(view.byTestID("viewer-extract-frame-last").textContent).toContain("提取尾帧");

    await pressKey(document.activeElement!, "Escape");
    await waitFor(
      () => view.queryTestID("viewer-extract-frame-menu") === null,
      "orb menu closed via Escape",
    );
    expect(close).not.toHaveBeenCalled();
    expect(view.queryTestID("media-viewer")).not.toBeNull();

    // 舞台右键菜单中「提取帧」子菜单位于「另存为」正下方
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-menu")),
      "stage context menu opened",
    );
    const stageItems = Array.from(
      view.byTestID("viewer-stage-menu").querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((entry) => entry.dataset.testid);
    expect(stageItems[0]).toBe("viewer-stage-export");
    expect(stageItems[1]).toBe("viewer-stage-extract-frame");

    // 切换到网格视图时隐藏圆钮菜单入口
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => view.queryTestID("viewer-stage-menu") === null, "stage menu closed");
    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-extract-frame-button")).toBeNull();

    // 资源库独立视频条目（无 nodeID）、图片与缺少媒体 URL 的视频均不展示入口
    const standalone = await openVideoViewer(
      { nodeID: undefined, versions: undefined, versionID: undefined },
      { onExtractVideoFrame },
    );
    expect(standalone.queryTestID("viewer-extract-frame-button")).toBeNull();

    const imageView = await openVideoViewer(
      {
        kind: "image",
        media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
        versions: undefined,
        versionID: undefined,
      },
      { onExtractVideoFrame },
    );
    expect(imageView.queryTestID("viewer-extract-frame-button")).toBeNull();

    const noUrlView = await openVideoViewer(
      {
        media: makeMediaPreview({ name: "broken.mp4", media_url: "", mime_type: "video/mp4" }),
        versions: undefined,
        versionID: undefined,
      },
      { onExtractVideoFrame },
    );
    expect(noUrlView.queryTestID("viewer-extract-frame-button")).toBeNull();
  });

  test("never pauses playback when opening menus, choosing first/last frame, or pressing Escape; pauses and locks currentTime only on current-frame click", async () => {
    setLocaleForTest("zh-Hans");
    const calls: ViewerVideoFrameExtractRequest[] = [];
    const onExtractVideoFrame = mock(
      async (req: ViewerVideoFrameExtractRequest): Promise<ViewerVideoFrameExtractOutcome> => {
        calls.push(req);
        return {
          status: "extracted",
          feedback: {
            createdNodeID: `frame-${calls.length}`,
            createdNodeName: `视频 抽帧 ${calls.length}`,
            expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
          },
        };
      },
    );

    const view = await openVideoViewer(
      { media: videoMediaFor(1, 4_000_000), versions: [videoVersionFor(1, true, 4_000_000)] },
      { onExtractVideoFrame },
    );

    const videoEl = document.querySelector<HTMLVideoElement>("video")!;
    let isPaused = false;
    let liveTime = 3661.4;
    let pauseCount = 0;
    Object.defineProperty(videoEl, "paused", { configurable: true, get: () => isPaused });
    Object.defineProperty(videoEl, "currentTime", { configurable: true, get: () => liveTime });
    videoEl.pause = () => {
      pauseCount += 1;
      isPaused = true;
    };
    await act(async () => {
      videoEl.dispatchEvent(new Event("play"));
      videoEl.dispatchEvent(new Event("timeupdate"));
    });

    // 1. 打开圆钮菜单并选「提取首帧」：不暂停播放，时间码显示 hh:mm:ss.S
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-menu")),
      "orb menu opened while playing",
    );
    expect(pauseCount).toBe(0);
    expect(view.byTestID("viewer-extract-frame-current-time").textContent).toBe("01:01:01.4");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(() => calls.length === 1, "first frame extracted");
    expect(pauseCount).toBe(0);
    expect(calls[0]).toEqual({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      mode: "first",
      timestampMS: 0,
      targetMedia: { width: 1280, height: 720 },
    });

    // 2. 打开舞台右键子菜单并按 Escape 取消：不暂停播放
    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-extract-frame")),
      "stage submenu trigger ready",
    );
    await act(async () => {
      view.byTestID("viewer-stage-extract-frame").focus();
    });
    await pressKey(view.byTestID("viewer-stage-extract-frame"), "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-extract-frame-menu")),
      "stage submenu opened",
    );
    expect(pauseCount).toBe(0);
    expect(view.byTestID("viewer-stage-extract-frame-current-time").textContent).toBe("01:01:01.4");
    await pressKey(document.activeElement!, "Escape");
    await waitFor(
      () => view.queryTestID("viewer-stage-extract-frame-menu") === null,
      "stage submenu closed via Escape",
    );
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => view.queryTestID("viewer-stage-menu") === null, "stage menu closed");
    expect(pauseCount).toBe(0);

    // 3. 舞台子菜单选择「提取尾帧」：不暂停播放
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-extract-frame")),
      "stage menu reopened",
    );
    await act(async () => {
      view.byTestID("viewer-stage-extract-frame").focus();
    });
    await pressKey(view.byTestID("viewer-stage-extract-frame"), "ArrowRight");
    await waitFor(
      () => Boolean(view.queryTestID("viewer-stage-extract-frame-last")),
      "stage submenu last ready",
    );
    await click(view.byTestID("viewer-stage-extract-frame-last"));
    await waitFor(() => calls.length === 2, "last frame extracted");
    expect(pauseCount).toBe(0);
    expect(calls[1]).toEqual({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      mode: "last",
      timestampMS: 0,
      targetMedia: { width: 1280, height: 720 },
    });

    // 4. 播放中点击「提取当前帧」瞬间自动暂停并锁定实时 currentTime
    liveTime = 2.46;
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-current")),
      "orb current ready",
    );
    expect(pauseCount).toBe(0);
    await click(view.byTestID("viewer-extract-frame-current"));
    await waitFor(() => calls.length === 3, "current frame extracted while playing");
    expect(pauseCount).toBe(1);
    expect(isPaused).toBe(true);
    expect(calls[2]).toEqual({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      mode: "current",
      timestampMS: 2460,
      targetMedia: { width: 1280, height: 720 },
    });

    // 5. 视频已暂停时直接取暂停处时间，不再多余调用 pause()
    liveTime = 5.125;
    await click(view.byTestID("viewer-extract-frame-button"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-current")),
      "orb current ready while paused",
    );
    await click(view.byTestID("viewer-extract-frame-current"));
    await waitFor(() => calls.length === 4, "current frame extracted while paused");
    expect(pauseCount).toBe(1);
    expect(calls[3]).toEqual({
      sourceNodeID: "vid-1",
      sourceAssetID: "asset-v1",
      mode: "current",
      timestampMS: 5125,
      targetMedia: { width: 1280, height: 720 },
    });
  });

  test("disables both entries with aria-busy while in-flight, isolates late results across version switches, clears feedback on switch, updates locale, and distinguishes reload-failed alert", async () => {
    setLocaleForTest("zh-Hans");
    const pendingV1 = Promise.withResolvers<ViewerVideoFrameExtractOutcome>();
    const requested: ViewerVideoFrameExtractRequest[] = [];
    let nextCall: () => Promise<ViewerVideoFrameExtractOutcome> = () => pendingV1.promise;
    const onExtractVideoFrame = mock((req: ViewerVideoFrameExtractRequest) => {
      requested.push(req);
      return nextCall();
    });

    const view = await openVideoViewer({}, { onExtractVideoFrame });
    const orb = view.byTestID<HTMLButtonElement>("viewer-extract-frame-button");

    // 1. V1 提取在途：圆钮禁用且 aria-busy="true"，显示加载图标，顶栏保活，舞台右键子菜单同样禁用
    await click(orb);
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "menu open");
    await click(view.byTestID("viewer-extract-frame-first"));
    expect(requested).toHaveLength(1);
    expect(requested[0]?.sourceAssetID).toBe("asset-v1");
    expect(orb.disabled).toBe(true);
    expect(orb.getAttribute("aria-busy")).toBe("true");
    expect(orb.querySelector(".spin")).not.toBeNull();
    expect(view.byTestID("media-viewer").dataset.chromeVisible).toBe("true");

    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-extract-frame")), "stage menu open");
    expect(view.byTestID("viewer-stage-extract-frame").hasAttribute("data-disabled")).toBe(true);
    await pressKey(document.activeElement!, "Escape");
    await waitFor(() => view.queryTestID("viewer-stage-menu") === null, "stage menu closed");

    // 2. 在途期间切换到 V2：仍保持禁用；V1 迟到成功不得污染 V2 行内结果条
    await pressKey(stage, "ArrowRight");
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 2 版");
    expect(orb.disabled).toBe(true);
    pendingV1.resolve({
      status: "extracted",
      feedback: {
        createdNodeID: "frame-1",
        createdNodeName: "视频版本 1 首帧",
        expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
      },
    });
    await flushMicrotasks(2);
    expect(orb.disabled).toBe(false);
    expect(orb.getAttribute("aria-busy")).toBeNull();
    expect(view.queryTestID("viewer-extract-frame-feedback")).toBeNull();

    // 3. V2 提取成功：展示 role="status"，随语言切换实时重渲染，切回 V1 时清空
    nextCall = async () => ({
      status: "extracted",
      feedback: {
        createdNodeID: "frame-2",
        createdNodeName: "视频版本 2 尾帧",
        expiresAt: Date.now() + VIDEO_FRAME_NOTICE_DURATION_MS,
      },
    });
    await click(orb);
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-last")), "v2 menu open");
    await click(view.byTestID("viewer-extract-frame-last"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-feedback")),
      "v2 inline success shown",
    );
    const successBanner = view.byTestID("viewer-extract-frame-feedback");
    expect(successBanner.getAttribute("role")).toBe("status");
    expect(successBanner.textContent).toBe("已创建抽帧节点「视频版本 2 尾帧」");
    await act(async () => {
      setLocaleForTest("en");
    });
    expect(view.byTestID("viewer-extract-frame-feedback").textContent).toBe(
      'Created frame node "视频版本 2 尾帧"',
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    await pressKey(stage, "ArrowLeft");
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-extract-frame-feedback")).toBeNull();

    // 4. 提取失败原位展示 role="alert"，Promise reject 也复位按钮并展示本地化错误
    nextCall = () => Promise.reject(new Error('kurobako_err:{"code":"invalid_video_frame_timestamp"}'));
    await click(orb);
    await waitFor(() => Boolean(view.queryTestID("viewer-extract-frame-first")), "err menu open");
    await click(view.byTestID("viewer-extract-frame-first"));
    await waitFor(
      () => Boolean(view.queryTestID("viewer-extract-frame-feedback")),
      "inline extract error shown",
    );
    expect(orb.disabled).toBe(false);
    expect(view.byTestID("viewer-extract-frame-feedback").getAttribute("role")).toBe("alert");
    expect(view.byTestID("viewer-extract-frame-feedback").textContent).toBeTruthy();

    // 5. pendingVideoFrameReload 存在时（单一真相源）即使切换版本仍阻塞入口并展示带重试按钮的告警
    const onRetryVideoFrameReload = mock(async () => {});
    const blockedView = await openVideoViewer(
      {},
      {
        onExtractVideoFrame,
        onRetryVideoFrameReload,
        pendingVideoFrameReload: {
          createdNodeID: "frame-3",
          createdNodeName: "视频 首帧",
          reason: "网络超时",
          renderReason: () => "网络超时",
          edges: [{ sourceID: "vid-1", targetID: "frame-3" }],
          retrying: false,
        },
      },
    );
    const blockedOrb = blockedView.byTestID<HTMLButtonElement>("viewer-extract-frame-button");
    expect(blockedOrb.disabled).toBe(true);
    expect(blockedOrb.getAttribute("aria-busy")).toBeNull();
    const alert = blockedView.byTestID("viewer-extract-frame-feedback");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("已创建抽帧节点「视频 首帧」，但画布刷新失败：网络超时");
    const retryBtn = blockedView.byTestID<HTMLButtonElement>("viewer-extract-frame-retry-reload");
    expect(retryBtn.textContent).toContain("重新读取画布");
    await click(retryBtn);
    expect(onRetryVideoFrameReload).toHaveBeenCalledTimes(1);

    await pressKey(blockedView.byTestID("media-viewer-stage"), "ArrowRight");
    await flushMicrotasks(2);
    expect(blockedView.byTestID("viewer-extract-frame-feedback").getAttribute("role")).toBe("alert");
    expect(blockedView.byTestID<HTMLButtonElement>("viewer-extract-frame-button").disabled).toBe(
      true,
    );
  });
});
