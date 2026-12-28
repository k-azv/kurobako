import { afterEach, describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { VideoSpeedTarget } from "@/components/shared/videoSpeed";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { canvasStore } from "@/features/canvas/canvasStore";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest } from "@/lib/i18n";
import { assetPreview } from "@/lib/mediaAssets";
import type { CanvasNode, NodeVersion, TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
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

const videoVersionFor = (num: number): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: "vid-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: videoMediaFor(num),
  });

const makeVideoRecord = (overrides?: {
  id?: string;
  currentAssetID?: string;
  mediaURL?: string;
  media?: boolean;
  positionX?: number;
  positionY?: number;
  width?: number;
  height?: number;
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
              duration_ms: 10_000,
              has_metadata: false,
              has_derivation: false,
            }),
    }),
    x: overrides?.positionX ?? 120,
    y: overrides?.positionY ?? 80,
    width: overrides?.width ?? 224,
    height: overrides?.height ?? 126,
    z_index: 1,
  });

const menuSeq = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((element) =>
    element.getAttribute("role") === "separator" ? "separator" : (element.dataset.testid ?? ""),
  );

async function openViewer(
  value: Partial<ComponentProps<typeof MediaViewer>["value"]>,
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const view = await render(
    <MediaViewer
      value={{
        nodeID: "vid-1",
        assetID: "asset-v2",
        kind: "video",
        media: videoMediaFor(2),
        taskLocked: true,
        ...value,
      }}
      close={noop}
      exportMedia={noop}
      exportState={{ status: "idle" }}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}

describe("video speed dual entries", () => {
  test("shows Speed & Reverse inside NodeActionBar Edit dropdown for ready video nodes even when task-locked", async () => {
    const speeded: string[] = [];
    const record = makeVideoRecord();
    const videoFlowNode: CanvasFlowNode = {
      id: record.node.id,
      type: "video",
      position: { x: record.x, y: record.y },
      selected: true,
      data: {
        name: record.node.name,
        currentAssetID: record.node.current_asset_id,
        media: record.node.media ?? null,
        taskLocked: true,
        layoutWidth: record.width,
        layoutHeight: record.height,
        revision: 0,
        versionCount: 0,
        selectedVersionID: "",
      },
    } as CanvasFlowNode;

    const view = await render(
      <NodeActionBar
        node={videoFlowNode}
        anchor={{
          nodeID: record.node.id,
          type: "video",
          x: 120,
          y: 120,
          width: 224,
          height: 126,
          right: 344,
          bottom: 246,
          centerX: 232,
          centerY: 183,
          nameTop: 97,
          bottomHudInset: 72,
        }}
        configurationNode={null}
        exportBusy={false}
        onPreview={noop}
        onExport={noop}
        onOpenImageEdit={noop}
        onTrimVideo={noop}
        onSpeedVideo={(nodeID) => speeded.push(nodeID)}
        onMuxAudio={noop}
        onOverlayText={noop}
        onWatermarkVideo={noop}
        onFadeAudio={noop}
        onExtractFrame={noop}
        getVideoTimeMs={() => 0}
      />,
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-speed-video")),
      "speed action bar item opened",
    );
    expect(menuSeq("node-action-bar-edit-menu")).toEqual([
      "node-action-bar-trim-video",
      "node-action-bar-speed-video",
      "node-action-bar-mux-audio",
      "separator",
      "node-action-bar-overlay-text",
      "node-action-bar-watermark-video",
    ]);

    const item = view.byTestID("node-action-bar-speed-video");
    expect(item.textContent).toContain("变速与倒放");
    expect(item.hasAttribute("data-disabled")).toBe(false);
    await click(item);
    expect(speeded).toEqual(["vid-1"]);
    await view.unmount();
  });

  test("MediaViewer exposes top-right orb and stage menu for historical Version Quick Preview while hiding on grid view and library items", async () => {
    const targets: VideoSpeedTarget[] = [];
    const versions = [videoVersionFor(1), videoVersionFor(2)];
    const view = await openViewer(
      {
        versionID: "v1",
        selectedVersionID: "v2",
        versions,
        taskLocked: true,
      },
      {
        onTrimVideo: noop,
        onSpeedVideo: (target) => targets.push(target),
      },
    );

    await click(view.byTestID("viewer-edit-button"));
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-speed-video")), "edit menu open");
    const editItem = view.byTestID("viewer-edit-speed-video");
    expect(editItem.textContent).toContain("变速与倒放");
    await click(editItem);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.sourceNodeID).toBe("vid-1");
    expect(targets[0]?.sourceAssetID).toBe("asset-v1");

    // Stage context menu also opens Speed & Reverse for the active historical version
    const stage = view.byTestID("media-viewer-stage");
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-edit")), "stage menu open");
    const editSubTrigger = view.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-speed-video")), "submenu open");
    const menuItem = view.byTestID("viewer-stage-speed-video");
    expect(menuItem.textContent).toContain("变速与倒放");
    await click(menuItem);
    expect(targets).toHaveLength(2);
    expect(targets[1]?.sourceAssetID).toBe("asset-v1");

    // Grid view hides the edit dropdown
    await click(view.byTestID("viewer-grid-toggle"));
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-edit-button")).toBeNull();
    await view.unmount();

    // Standalone library video item (no nodeID) hides the edit dropdown
    const libraryView = await openViewer(
      {
        nodeID: undefined,
        source: "library-item",
        assetID: "asset-lib-1",
      },
      { onSpeedVideo: (target) => targets.push(target) },
    );
    expect(libraryView.queryTestID("viewer-edit-button")).toBeNull();
    await libraryView.unmount();
  });
});

describe("unified task list video_speed registration", () => {
  test("displays localized video_speed operation, progress, cancel, and completion notice without locking source video node", async () => {
    const project = makeProject({ name: "变速与倒放队列", node_count: 1 });
    const srcNode = makeVideoRecord({ id: "vid-src", currentAssetID: "asset-src" });
    const outNode = makeCanvasNode({
      node: makeNode({
        id: "vid-out",
        project_id: project.id,
        name: "镜头视频 · 倒放",
        type: "video",
        media: videoMediaFor(2),
      }),
      x: 460,
      y: 80,
      width: 224,
      height: 126,
    });
    let serverNodes: CanvasNode[] = [srcNode];
    const runningTask = makeDerivedTask({
      id: "job-video-speed",
      project_id: project.id,
      operation: "video_speed",
      status: "running",
      progress: 0.6,
      source_node_id: "vid-src",
      allowed_actions: ["cancel"],
      created_at: 300,
      updated_at: 1000,
    });
    const cancelTask = makeDerivedTask({
      id: "job-video-speed-cancel",
      project_id: project.id,
      operation: "video_speed",
      status: "queued",
      progress: 0,
      source_node_id: "vid-src",
      allowed_actions: ["cancel"],
      created_at: 290,
      updated_at: 990,
    });
    let serverTasks: TaskSummary[] = [runningTask, cancelTask];

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      tasks: serverTasks,
      handle: async (method, args) => {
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
        if (method === "Generation.CancelTask") {
          expect(args).toEqual(["job-video-speed-cancel"]);
          const settled: TaskSummary = {
            ...cancelTask,
            status: "cancelled",
            allowed_actions: [],
            updated_at: 1100,
            finished_at: 1100,
          };
          serverTasks = serverTasks.map((row) => (row.id === settled.id ? settled : row));
          return { outcome: "cancelled", task: settled };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="vid-src"]')), "source video node");

    expect(document.querySelector('[data-id="vid-src"] [data-task-locked="true"]')).toBeNull();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("task-item-job-video-speed")),
      "speed row",
    );
    const row = view.byTestID("task-item-job-video-speed");
    expect(row.textContent).toContain("变速与倒放");
    expect(row.textContent).toContain("生成中 · 60%");

    await click(view.byTestID("task-action-cancel-job-video-speed-cancel"));
    await flushMicrotasks(3);
    expect(view.byTestID("task-list-recent").textContent).toContain("变速与倒放");

    serverNodes = [srcNode, outNode];
    serverTasks = serverTasks.map((item) =>
      item.id === runningTask.id
        ? {
            ...item,
            status: "succeeded",
            progress: 1,
            allowed_actions: [],
            output_node_id: "vid-out",
            updated_at: 1200,
            finished_at: 1200,
          }
        : item,
    );
    await act(async () => {
      backend.emit("resourceChanged", {
        resource: "task",
        kind: "updated",
        id: runningTask.id,
        project_id: project.id,
        revision: 1,
      });
    });
    await waitFor(
      () =>
        Boolean(
          view.queryTestID("canvas-notice")?.textContent?.includes("变速与倒放完成：镜头视频 · 倒放"),
        ),
      "speed completion notice",
    );
    await view.unmount();
  });

  test("Workspace feeds effective video_duration_ms into VideoSpeedModal and assetPreview preserves it", async () => {
    const asset = makeAsset({
      id: "asset-av",
      kind: "video",
      mime_type: "video/mp4",
      duration_ms: 62_000,
      video_duration_ms: 58_000,
    });
    expect(assetPreview(asset).video_duration_ms).toBe(58_000);

    const project = makeProject({ name: "音画不等长视频", node_count: 1 });
    const srcNode = makeCanvasNode({
      node: makeNode({
        id: "vid-av",
        project_id: project.id,
        name: "长音轨短视频",
        type: "video",
        type_locked: true,
        current_asset_id: "asset-av",
        media: makeMediaPreview({
          name: "av-mismatch.mp4",
          media_url: "/media/av-mismatch.mp4",
          mime_type: "video/mp4",
          width: 1280,
          height: 720,
          duration_ms: 62_000,
          video_duration_ms: 58_000,
          fps: 25,
        }),
      }),
      x: 120,
      y: 80,
      width: 224,
      height: 126,
    });

    const backend = createWorkspaceBackend({
      project,
      nodes: [srcNode],
    });
    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="vid-av"]')), "av video node");

    await act(async () => {
      canvasStore.getState().selectOnlyNode("vid-av");
    });
    await waitFor(
      () => view.queryTestID("node-action-bar")?.dataset.nodeId === "vid-av",
      "video action bar visible",
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-speed-video")),
      "video speed action bar item",
    );
    await click(view.byTestID("node-action-bar-speed-video"));
    await waitFor(() => Boolean(view.queryTestID("video-speed-modal")), "video speed modal");

    // Modal must use 58s effective video stream duration instead of 62s container duration
    expect(view.byTestID("video-speed-clock").textContent).toBe(
      "00:00.000 / 00:58.000 → 00:58.000",
    );
    await click(view.byTestID("video-speed-mode-reverse"));
    expect(view.queryTestID("video-speed-reverse-too-long")).toBeNull();
    expect(view.byTestID<HTMLButtonElement>("video-speed-confirm").disabled).toBe(false);

    await view.unmount();
  });
});
