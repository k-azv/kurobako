import { afterEach, describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { DerivedMediaToolTarget } from "@/components/shared/workspaceContracts";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { canvasStore } from "@/features/canvas/canvasStore";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest } from "@/lib/i18n";
import { assetPreview } from "@/lib/mediaAssets";
import type { CanvasNode, NodeVersion, TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, setInput, waitFor } from "./helpers/dom";
import {
  makeAsset,
  makeCanvasNode,
  makeDerivedTask,
  makeMediaPreview,
  makeNode,
  makeProject,
  makeVersion,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(async () => {
  await cleanupDom();
  resetLocaleForTest();
  canvasStore.getState().reset();
});

const noop = () => {};
const anchor = menuPointAnchor(24, 32);

const menuBaseProps = {
  onClose: noop,
  onAdd: noop,
  onImportLocal: noop,
  onFitView: noop,
  onPreview: noop,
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

const videoMediaFor = (num: number, durationMs = 12_000) =>
  makeMediaPreview({
    name: `镜头视频 V${num}.mp4`,
    media_url: `/media/video-v${num}.mp4`,
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: durationMs,
    fps: 24,
    size_bytes: 2048,
  });

const audioMediaFor = (num: number, durationMs = 6_000) =>
  makeMediaPreview({
    name: `配音 V${num}.wav`,
    media_url: `/media/audio-v${num}.wav`,
    mime_type: "audio/wav",
    width: 0,
    height: 0,
    duration_ms: durationMs,
    size_bytes: 4096,
  });

const versionFor = (kind: "video" | "audio", num: number): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: kind === "video" ? "vid-1" : "aud-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: kind === "video" ? videoMediaFor(num) : audioMediaFor(num),
  });

function makeRecord(
  kind: "video" | "audio",
  overrides?: {
    id?: string;
    currentAssetID?: string;
    hasMetadata?: boolean;
    hasDerivation?: boolean;
    durationMs?: number;
    videoDurationMs?: number;
    x?: number;
    y?: number;
  },
): CanvasNode {
  const isVideo = kind === "video";
  return makeCanvasNode({
    node: makeNode({
      id: overrides?.id ?? (isVideo ? "vid-1" : "aud-1"),
      type: kind,
      name: isVideo ? "镜头视频" : "旁白音轨",
      type_locked: true,
      current_asset_id: overrides?.currentAssetID ?? (isVideo ? "asset-vid-1" : "asset-aud-1"),
      media: makeMediaPreview({
        name: isVideo ? "clip.mp4" : "voice.wav",
        media_url: isVideo ? "/media/clip.mp4" : "/media/voice.wav",
        mime_type: isVideo ? "video/mp4" : "audio/wav",
        width: isVideo ? 1280 : 0,
        height: isVideo ? 720 : 0,
        duration_ms: overrides?.durationMs ?? (isVideo ? 10_000 : 6_000),
        video_duration_ms: overrides?.videoDurationMs,
        has_metadata: overrides?.hasMetadata ?? false,
        has_derivation: overrides?.hasDerivation ?? false,
      }),
    }),
    x: overrides?.x ?? 120,
    y: overrides?.y ?? 80,
    width: isVideo ? 224 : 260,
    height: isVideo ? 126 : 64,
    z_index: 1,
  });
}

function makeFlowNode(record: CanvasNode, taskLocked = true): CanvasFlowNode {
  return {
    id: record.node.id,
    type: record.node.type,
    position: { x: record.x, y: record.y },
    selected: true,
    data: {
      name: record.node.name,
      currentAssetID: record.node.current_asset_id,
      media: record.node.media ?? null,
      taskLocked,
      layoutWidth: record.width,
      layoutHeight: record.height,
      revision: 0,
      versionCount: 0,
      selectedVersionID: "",
    },
  } as CanvasFlowNode;
}

const menuSequence = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((el) => (el.getAttribute("role") === "separator" ? "separator" : (el.dataset.testid ?? "")));

async function renderActionBar(
  record: CanvasNode,
  handlers: Partial<
    Pick<
      ComponentProps<typeof NodeActionBar>,
      "onTrimVideo" | "onSpeedVideo" | "onMuxAudio" | "onOverlayText" | "onWatermarkVideo" | "onFadeAudio"
    >
  >,
) {
  return render(
    <NodeActionBar
      node={makeFlowNode(record, true)}
      anchor={{
        nodeID: record.node.id,
        type: record.node.type as "video" | "audio",
        x: record.x,
        y: record.y,
        width: record.width,
        height: record.height,
        right: record.x + record.width,
        bottom: record.y + record.height,
        centerX: record.x + record.width / 2,
        centerY: record.y + record.height / 2,
        nameTop: record.y - 23,
        bottomHudInset: 72,
      }}
      configurationNode={null}
      exportBusy={false}
      onPreview={noop}
      onExport={noop}
      onOpenImageEdit={noop}
      onTrimVideo={handlers.onTrimVideo ?? noop}
      onSpeedVideo={handlers.onSpeedVideo ?? noop}
      onMuxAudio={handlers.onMuxAudio ?? noop}
      onOverlayText={handlers.onOverlayText ?? noop}
      onWatermarkVideo={handlers.onWatermarkVideo ?? noop}
      onFadeAudio={handlers.onFadeAudio ?? noop}
      onExtractFrame={noop}
      getVideoTimeMs={() => 0}
    />,
  );
}

const VIDEO_ENTRIES = [
  { menu: "trim-video", tool: "trim", cancel: "video-trim-cancel", label: "截取视频片段" },
  { menu: "speed-video", tool: "speed", cancel: "video-speed-cancel", label: "变速与倒放" },
  { menu: "mux-audio", tool: "mux", cancel: "video-mux-cancel", label: "合入音轨" },
  { menu: "overlay-text", tool: "text", cancel: "video-overlay-cancel", label: "标题与字幕" },
  { menu: "watermark-video", tool: "watermark", cancel: "video-watermark-cancel", label: "图片水印" },
] as const;

describe("media editor outer entries and slimmed context menu", () => {
  test("NodeActionBar exposes all 5 video items + separator and 1 audio item exempt from task lock while CanvasNodeMenu stays clean", async () => {
    const calls: string[] = [];
    const videoView = await renderActionBar(makeRecord("video"), {
      onTrimVideo: (id) => calls.push(`trim:${id}`),
      onSpeedVideo: (id) => calls.push(`speed:${id}`),
      onMuxAudio: (id) => calls.push(`mux:${id}`),
      onOverlayText: (id) => calls.push(`text:${id}`),
      onWatermarkVideo: (id) => calls.push(`watermark:${id}`),
    });

    for (const entry of VIDEO_ENTRIES) {
      await click(videoView.byTestID("node-action-bar-edit"));
      await waitFor(
        () => Boolean(videoView.queryTestID(`node-action-bar-${entry.menu}`)),
        `${entry.menu} visible`,
      );
      expect(menuSequence("node-action-bar-edit-menu")).toEqual([
        "node-action-bar-trim-video",
        "node-action-bar-speed-video",
        "node-action-bar-mux-audio",
        "separator",
        "node-action-bar-overlay-text",
        "node-action-bar-watermark-video",
      ]);
      const item = videoView.byTestID(`node-action-bar-${entry.menu}`);
      expect(item.textContent).toContain(entry.label);
      expect(item.hasAttribute("data-disabled")).toBe(false);
      await click(item);
    }
    expect(calls).toEqual([
      "trim:vid-1",
      "speed:vid-1",
      "mux:vid-1",
      "text:vid-1",
      "watermark:vid-1",
    ]);
    await videoView.unmount();

    const audioCalls: string[] = [];
    const audioView = await renderActionBar(makeRecord("audio"), {
      onFadeAudio: (id) => audioCalls.push(id),
    });
    await click(audioView.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(audioView.queryTestID("node-action-bar-fade-audio")),
      "fade audio menu item visible",
    );
    expect(audioView.queryTestID("node-action-bar-watermark-video")).toBeNull();
    expect(audioView.byTestID("node-action-bar-fade-audio").textContent).toContain("音频淡入淡出");
    await click(audioView.byTestID("node-action-bar-fade-audio"));
    expect(audioCalls).toEqual(["aud-1"]);
    await audioView.unmount();

    for (const kind of ["video", "audio"] as const) {
      const ctxView = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          menu={{
            kind: "node",
            anchor,
            returnFocus: null,
            nodeID: `${kind}-derived`,
            selectedIDs: [`${kind}-derived`],
            taskLocked: false,
          }}
          record={makeRecord(kind, {
            id: `${kind}-derived`,
            hasMetadata: false,
            hasDerivation: true,
          })}
        />,
      );
      await flushMicrotasks(2);
      expect(ctxView.byTestID("node-context-metadata").textContent).toContain("来源信息");
      expect(ctxView.queryTestID("node-context-save-prompt")).toBeNull();
      for (const forbidden of [
        "node-context-extract-frame",
        "node-context-trim-video",
        "node-context-speed-video",
        "node-context-mux-audio",
        "node-context-overlay-text",
        "node-context-watermark-video",
        "node-context-fade-audio",
      ]) {
        expect(ctxView.queryTestID(forbidden)).toBeNull();
      }
      await ctxView.unmount();
    }
  });

  test("MediaViewer toolbar and stage submenu target active historical version for all 5 video + 1 audio entries and hide in grid/library/wrong kind", async () => {
    const received: Array<{ op: string; target: DerivedMediaToolTarget }> = [];
    const v1 = versionFor("video", 1);
    const v2 = versionFor("video", 2);
    const videoView = await render(
      <MediaViewer
        value={{
          nodeID: "vid-1",
          source: "project-asset",
          assetID: "asset-v1",
          kind: "video",
          media: videoMediaFor(1),
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [v1, v2],
          taskLocked: true,
        }}
        close={noop}
        exportMedia={noop}
        exportState={{ status: "idle" }}
        onTrimVideo={(target) => received.push({ op: "trim", target })}
        onSpeedVideo={(target) => received.push({ op: "speed", target })}
        onMuxAudio={(target) => received.push({ op: "mux", target })}
        onOverlayText={(target) => received.push({ op: "text", target })}
        onWatermarkVideo={(target) => received.push({ op: "watermark", target })}
      />,
    );
    await flushMicrotasks(2);

    for (const entry of VIDEO_ENTRIES) {
      await click(videoView.byTestID("viewer-edit-button"));
      await waitFor(
        () => Boolean(videoView.queryTestID(`viewer-edit-${entry.menu}`)),
        `viewer edit ${entry.menu}`,
      );
      expect(menuSequence("viewer-edit-menu")).toEqual([
        "viewer-edit-trim-video",
        "viewer-edit-speed-video",
        "viewer-edit-mux-audio",
        "separator",
        "viewer-edit-overlay-text",
        "viewer-edit-watermark-video",
      ]);
      await click(videoView.byTestID(`viewer-edit-${entry.menu}`));
    }

    const stage = videoView.byTestID("media-viewer-stage");
    for (const entry of VIDEO_ENTRIES) {
      await act(async () => {
        stage.focus();
      });
      await pressKey(stage, "F10", { shiftKey: true });
      await waitFor(() => Boolean(videoView.queryTestID("viewer-stage-edit")), "stage edit open");
      const subTrigger = videoView.byTestID("viewer-stage-edit");
      await act(async () => {
        subTrigger.focus();
      });
      await pressKey(subTrigger, "ArrowRight");
      await waitFor(
        () => Boolean(videoView.queryTestID(`viewer-stage-${entry.menu}`)),
        `stage ${entry.menu} open`,
      );
      await click(videoView.byTestID(`viewer-stage-${entry.menu}`));
    }

    expect(received).toHaveLength(10);
    for (const call of received) {
      expect(call.target.sourceNodeID).toBe("vid-1");
      expect(call.target.sourceAssetID).toBe("asset-v1");
    }

    await click(videoView.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(videoView.queryTestID("media-viewer-grid")), "grid view entered");
    expect(videoView.queryTestID("viewer-edit-button")).toBeNull();
    await videoView.unmount();

    const audioReceived: DerivedMediaToolTarget[] = [];
    const av1 = versionFor("audio", 1);
    const av2 = versionFor("audio", 2);
    const audioView = await render(
      <MediaViewer
        value={{
          nodeID: "aud-1",
          source: "project-asset",
          assetID: "asset-v1",
          kind: "audio",
          media: audioMediaFor(1),
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [av1, av2],
          taskLocked: true,
        }}
        close={noop}
        exportMedia={noop}
        exportState={{ status: "idle" }}
        onFadeAudio={(target) => audioReceived.push(target)}
      />,
    );
    await flushMicrotasks(2);
    await click(audioView.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(audioView.queryTestID("viewer-edit-fade-audio")), "audio edit");
    await click(audioView.byTestID("viewer-edit-fade-audio"));
    expect(audioReceived).toHaveLength(1);
    expect(audioReceived[0]?.sourceAssetID).toBe("asset-v1");
    await audioView.unmount();

    // Library standalone media and mismatched kind hide the edit dropdown
    for (const value of [
      {
        nodeID: undefined,
        source: "library-item" as const,
        assetID: "asset-lib",
        kind: "video" as const,
        media: videoMediaFor(1),
      },
      {
        nodeID: "img-1",
        source: "project-asset" as const,
        assetID: "asset-img",
        kind: "image" as const,
        media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
      },
    ]) {
      const hiddenView = await render(
        <MediaViewer
          value={value}
          close={noop}
          exportMedia={noop}
          exportState={{ status: "idle" }}
          onTrimVideo={noop}
          onFadeAudio={noop}
        />,
      );
      expect(hiddenView.queryTestID("viewer-edit-button")).toBeNull();
      await hiddenView.unmount();
    }
  });
});

describe("Workspace unified workbench handoff, return, and task lifecycle", () => {
  test("opens all 5 video tools and audio fade from MediaViewer and restores MediaViewer on cancel", async () => {
    const project = makeProject({ name: "查看器接管验证", node_count: 2 });
    const vidNode = makeRecord("video", { id: "vid-h", currentAssetID: "asset-vid-h", x: 120, y: 80 });
    const audNode = makeRecord("audio", { id: "aud-h", currentAssetID: "asset-aud-h", x: 460, y: 80 });
    const backend = createWorkspaceBackend({
      project,
      nodes: [vidNode, audNode],
      handle: async (method) => {
        if (method === "Tasks.ProbeVideoAudio") {
          return { has_audio: true, display_width: 1280, display_height: 720 };
        }
        if (method === "Tasks.ListOverlayFonts") {
          return {
            default_family: "Noto Sans CJK SC",
            fonts: [{ family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true }],
          };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="vid-h"]')), "video node rendered");

    // Open MediaViewer for video node
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-h");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "vid-h",
      "video action bar visible",
    );
    await click(view.byTestID("node-action-bar-preview"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-button")), "video viewer opened");

    for (const entry of VIDEO_ENTRIES) {
      await click(view.byTestID("viewer-edit-button"));
      await waitFor(
        () => Boolean(view.queryTestID(`viewer-edit-${entry.menu}`)),
        `viewer ${entry.menu} item`,
      );
      await click(view.byTestID(`viewer-edit-${entry.menu}`));
      await waitFor(() => Boolean(view.queryTestID("video-editor-modal")), "workbench opened");
      expect(view.byTestID(`video-editor-tool-${entry.tool}`).getAttribute("aria-selected")).toBe(
        "true",
      );
      await click(view.byTestID(entry.cancel));
      await waitFor(() => !view.queryTestID("video-editor-modal"), "workbench closed");
      await waitFor(
        () => Boolean(view.queryTestID("viewer-edit-button")),
        `viewer restored after ${entry.tool} cancel`,
      );
    }
    await pressKey(view.byTestID("media-viewer-stage"), "Escape");
    await waitFor(() => !view.queryTestID("media-viewer"), "video viewer closed");

    // Audio node opens standalone AudioFadeModal and cancel restores MediaViewer
    await act(async () => {
      canvasStore.getState().selectOnlyNode("aud-h");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "aud-h",
      "audio action bar visible",
    );
    await click(view.byTestID("node-action-bar-preview"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-button")), "audio viewer opened");
    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-fade-audio")), "fade item visible");
    await click(view.byTestID("viewer-edit-fade-audio"));
    await waitFor(() => Boolean(view.queryTestID("audio-fade-modal")), "audio fade modal opened");
    await click(view.byTestID("audio-fade-cancel"));
    await waitFor(() => !view.queryTestID("audio-fade-modal"), "audio fade modal closed");
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-button")), "audio viewer restored");
    await view.unmount();
  });

  test("propagates video_duration_ms into speed tool, guards dirty switch across tools, and submits video_speed task", async () => {
    const asset = makeAsset({
      id: "asset-av",
      kind: "video",
      mime_type: "video/mp4",
      duration_ms: 62_000,
      video_duration_ms: 58_000,
    });
    expect(assetPreview(asset).video_duration_ms).toBe(58_000);

    const project = makeProject({ name: "跨工具切换工作台", node_count: 1 });
    const srcNode = makeRecord("video", {
      id: "vid-cross",
      currentAssetID: "asset-cross",
      durationMs: 62_000,
      videoDurationMs: 58_000,
    });
    const speedRequests: unknown[] = [];
    let serverTasks: TaskSummary[] = [];

    const backend = createWorkspaceBackend({
      project,
      nodes: [srcNode],
      tasks: serverTasks,
      handle: async (method, args) => {
        if (method === "Generation.GetProjectTasksSnapshot") {
          return { list_tasks: structuredClone(serverTasks), node_latest_tasks: [] };
        }
        if (method === "Tasks.SubmitVideoSpeed") {
          speedRequests.push(args[0]);
          const created = makeDerivedTask({
            id: "job-cross-speed",
            project_id: project.id,
            operation: "video_speed",
            status: "queued",
            progress: 0,
            source_node_id: "vid-cross",
            allowed_actions: ["cancel"],
            created_at: 500,
            updated_at: 500,
          });
          serverTasks = [created];
          return created;
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="vid-cross"]')), "cross node");
    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-cross");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "vid-cross",
      "cross action bar",
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(() => Boolean(view.queryTestID("node-action-bar-trim-video")), "trim entry");
    await click(view.byTestID("node-action-bar-trim-video"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-modal")), "workbench opened");

    // Clean switch to Speed immediately reads effective 58s video duration (allowing reverse)
    await click(view.byTestID("video-editor-tool-speed"));
    expect(view.queryTestID("video-editor-unsaved-dialog")).toBeNull();
    expect(view.byTestID("video-speed-source-duration").textContent).toBe("00:58.000");
    await click(view.byTestID("video-speed-mode-reverse"));
    expect(view.queryTestID("video-speed-reverse-too-long")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(false);

    // Discard dirty reverse change back to trim, dirty trim range, then confirm 3-key switch back to speed
    await click(view.byTestID("video-editor-tool-trim"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "unsaved guard");
    await click(view.byTestID("video-editor-unsaved-discard"));
    await waitFor(
      () => view.byTestID("video-editor-tool-trim").getAttribute("aria-selected") === "true",
      "switched to trim",
    );

    await setInput(view.byTestID<HTMLInputElement>("video-trim-start-input"), "00:01.000");
    await click(view.byTestID("video-editor-tool-speed"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "dirty trim guard");
    expect(view.byTestID("video-editor-unsaved-discard").textContent).toBe("放弃修改并切换");
    expect(view.byTestID("video-editor-unsaved-keep").textContent).toBe("继续编辑");
    expect(view.byTestID("video-editor-unsaved-commit").textContent).toBe("导出修剪");
    await click(view.byTestID("video-editor-unsaved-keep"));
    expect(view.byTestID("video-editor-tool-trim").getAttribute("aria-selected")).toBe("true");

    await click(view.byTestID("video-editor-tool-speed"));
    await waitFor(() => Boolean(view.queryTestID("video-editor-unsaved-dialog")), "guard reopened");
    await click(view.byTestID("video-editor-unsaved-discard"));
    await waitFor(
      () => view.byTestID("video-editor-tool-speed").getAttribute("aria-selected") === "true",
      "switched to speed",
    );

    await click(view.byTestID("video-speed-mode-ping_pong"));
    await click(view.byTestID("video-speed-preset-150"));
    await click(view.byTestID("video-speed-audio-mute"));
    await click(view.byTestID("video-speed-confirm"));
    await waitFor(() => !view.queryTestID("video-editor-modal"), "workbench closed on submit");
    expect(speedRequests).toHaveLength(1);
    expect(speedRequests[0]).toMatchObject({
      project_id: project.id,
      source_node_id: "vid-cross",
      source_asset_id: "asset-cross",
      mode: "ping_pong",
      speed_percent: 150,
      audio_mode: "mute",
    });

    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        kind: "created",
        id: "job-cross-speed",
        project_id: project.id,
        revision: 1,
      });
    });
    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-job-cross-speed")), "speed task listed");
    expect(view.byTestID("task-item-job-cross-speed").textContent).toContain("变速与倒放");
    await view.unmount();
  });

  test("registers video_speed and audio_fade tasks without locking source nodes and cleans up AudioFadeModal on source deletion", async () => {
    const project = makeProject({ name: "删除清理与队列", node_count: 3 });
    const vidSrc = makeRecord("video", { id: "vid-src", currentAssetID: "asset-vid-src", x: 120, y: 80 });
    const audSrc = makeRecord("audio", { id: "aud-src", currentAssetID: "asset-aud-src", x: 400, y: 80 });
    const audOther = makeRecord("audio", { id: "aud-other", currentAssetID: "asset-aud-other", x: 700, y: 80 });
    const audOut = makeRecord("audio", { id: "aud-out", currentAssetID: "asset-aud-out", x: 700, y: 200 });
    let serverNodes: CanvasNode[] = [vidSrc, audSrc, audOther];
    const runningSpeed = makeDerivedTask({
      id: "job-speed-run",
      project_id: project.id,
      operation: "video_speed",
      status: "running",
      progress: 0.6,
      source_node_id: "vid-src",
      allowed_actions: ["cancel"],
      created_at: 300,
      updated_at: 1000,
    });
    const runningFade = makeDerivedTask({
      id: "job-fade-run",
      project_id: project.id,
      operation: "audio_fade",
      node_kind: "audio",
      status: "running",
      progress: 0.45,
      source_node_id: "aud-src",
      allowed_actions: ["cancel"],
      created_at: 290,
      updated_at: 990,
    });
    let serverTasks: TaskSummary[] = [runningSpeed, runningFade];
    let resolveStaleFade!: (task: TaskSummary) => void;
    let fadeSubmitCount = 0;

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      tasks: serverTasks,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "Generation.GetProjectTasksSnapshot") {
          return { list_tasks: structuredClone(serverTasks), node_latest_tasks: [] };
        }
        if (method === "Tasks.SubmitAudioFade") {
          fadeSubmitCount += 1;
          return new Promise<TaskSummary>((resolve) => {
            resolveStaleFade = resolve;
          });
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="aud-src"] .node-main-card')), "nodes ready");
    expect(document.querySelector('[data-id="vid-src"] [data-task-locked="true"]')).toBeNull();
    expect(document.querySelector('[data-id="aud-src"] [data-task-locked="true"]')).toBeNull();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-job-speed-run")), "speed task row");
    expect(view.byTestID("task-item-job-speed-run").textContent).toContain("变速与倒放");
    expect(view.byTestID("task-item-job-fade-run").textContent).toContain("音频淡入淡出");
    await click(view.byTestID("task-list-trigger"));

    const openFadeFor = async (nodeID: string) => {
      await act(async () => {
        canvasStore.getState().selectOnlyNode(nodeID);
      });
      await waitFor(
        () => view.queryTestID("node-action-bar")?.dataset.nodeId === nodeID,
        `${nodeID} bar`,
      );
      await click(view.byTestID("node-action-bar-edit"));
      await waitFor(() => Boolean(view.queryTestID("node-action-bar-fade-audio")), "fade menu");
      await click(view.byTestID("node-action-bar-fade-audio"));
      await waitFor(() => Boolean(view.queryTestID("audio-fade-modal")), "fade modal opened");
    };

    await openFadeFor("aud-src");
    await click(view.byTestID("audio-fade-in-preset-1000"));
    await click(view.byTestID("audio-fade-confirm"));
    await waitFor(() => fadeSubmitCount === 1, "fade submit started");

    // Source node deletion closes modal and discards late submit response
    serverNodes = [vidSrc, audOther, audOut];
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "node",
        kind: "deleted",
        id: "aud-src",
        project_id: project.id,
        revision: 99,
      });
    });
    await waitFor(() => view.queryTestID("audio-fade-modal") === null, "modal auto-closed");

    await openFadeFor("aud-other");
    await click(view.byTestID("audio-fade-in-preset-500"));
    await act(async () => {
      resolveStaleFade(
        makeDerivedTask({
          id: "job-fade-stale",
          project_id: project.id,
          operation: "audio_fade",
          node_kind: "audio",
          source_node_id: "aud-src",
        }),
      );
    });
    await flushMicrotasks(4);
    expect(view.queryTestID("audio-fade-modal")).not.toBeNull();
    expect(view.byTestID("audio-fade-handle-in").getAttribute("aria-valuenow")).toBe("500");

    // Completion notice fires cleanly for finished audio_fade task
    serverTasks = serverTasks.map((task) =>
      task.id === runningFade.id
        ? {
            ...task,
            status: "succeeded",
            progress: 1,
            allowed_actions: [],
            output_node_id: "aud-out",
            updated_at: 1200,
            finished_at: 1200,
          }
        : task,
    );
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        kind: "updated",
        id: runningFade.id,
        project_id: project.id,
        revision: 100,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("音频淡入淡出完成") ?? false,
      "fade completion notice",
    );
    await view.unmount();
  });
});
