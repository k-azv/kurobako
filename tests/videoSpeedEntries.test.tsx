import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef, useState, type ComponentProps } from "react";
import {
  VIDEO_SPEED_NOTICE_DURATION_MS,
  type VideoSpeedTarget,
} from "@/components/shared/videoSpeed";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasVideoSpeed } from "@/features/canvas/useCanvasVideoSpeed";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest } from "@/lib/i18n";
import { assetPreview } from "@/lib/mediaAssets";
import {
  MediaJobs,
  type CanvasNode,
  type JobSummary,
  type NodeVersion,
  type SubmitVideoSpeedRequest,
} from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
  makeAsset,
  makeCanvasNode,
  makeLocalMediaJob,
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
  test("shows Speed & Reverse adjacent to Trim Video on ready video nodes even when task-locked, and hides it on ineligible nodes", async () => {
    const speeded: string[] = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onTrimVideo={noop}
        onSpeedVideo={(nodeID) => speeded.push(nodeID)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "vid-1",
          selectedIDs: ["vid-1"],
          taskLocked: true,
        }}
        record={makeVideoRecord()}
      />,
    );
    await flushMicrotasks(2);

    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-extract-frame",
      "node-context-trim-video",
      "node-context-speed-video",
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

    const item = view.byTestID("node-context-speed-video");
    expect(item.textContent).toContain("变速与倒放");
    expect(item.hasAttribute("data-disabled")).toBe(false);
    await click(item);
    expect(speeded).toEqual(["vid-1"]);
    await view.unmount();

    const ineligibleRecords: CanvasNode[] = [
      makeVideoRecord({ id: "vid-empty", media: false }),
      makeVideoRecord({ id: "vid-no-asset", currentAssetID: "" }),
      makeVideoRecord({ id: "vid-no-url", mediaURL: "" }),
      makeCanvasNode({
        node: makeNode({
          id: "img-1",
          type: "image",
          name: "静帧",
          current_asset_id: "asset-img-1",
          media: makeMediaPreview({ name: "still.png", media_url: "/media/still.png" }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({
          id: "aud-1",
          type: "audio",
          name: "配音",
          current_asset_id: "asset-aud-1",
          media: makeMediaPreview({
            name: "voice.wav",
            media_url: "/media/voice.wav",
            mime_type: "audio/wav",
          }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-1", type: "text", name: "旁白" }),
      }),
    ];
    for (const record of ineligibleRecords) {
      const other = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          onTrimVideo={noop}
          onSpeedVideo={(nodeID) => speeded.push(nodeID)}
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
      expect(other.queryTestID("node-context-speed-video")).toBeNull();
      await other.unmount();
    }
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

    const orb = view.byTestID("viewer-speed-video-button");
    expect(orb.getAttribute("aria-label")).toBe("变速与倒放");
    await click(orb);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.sourceNodeID).toBe("vid-1");
    expect(targets[0]?.sourceAssetID).toBe("asset-v1");

    // Stage context menu also opens Speed & Reverse for the active historical version
    const stage = view.byTestID("media-viewer-stage");
    await pressKey(stage, "F10", { shiftKey: true });
    await flushMicrotasks(2);
    const menuItem = view.byTestID("viewer-stage-speed-video");
    expect(menuItem.textContent).toContain("变速与倒放");
    await click(menuItem);
    expect(targets).toHaveLength(2);
    expect(targets[1]?.sourceAssetID).toBe("asset-v1");

    // Grid view hides the orb
    await click(view.byTestID("viewer-grid-toggle"));
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-speed-video-button")).toBeNull();
    await view.unmount();

    // Standalone library video item (no nodeID) hides the orb
    const libraryView = await openViewer(
      {
        nodeID: undefined,
        source: "library-item",
        assetID: "asset-lib-1",
      },
      { onSpeedVideo: (target) => targets.push(target) },
    );
    expect(libraryView.queryTestID("viewer-speed-video-button")).toBeNull();
    await libraryView.unmount();
  });
});

describe("useCanvasVideoSpeed lifecycle and fallback bounds", () => {
  test("closes viewer before opening modal, falls back to invalid source_bounds when live box is unavailable, prevents duplicate submit, drops stale callback after deletion, and clears on project switch", async () => {
    const events: string[] = [];
    const notices: Array<{ text: string; durationMs?: number }> = [];
    const focused: string[] = [];
    let submitResolve!: (job: JobSummary) => void;
    let submitReject!: (cause: unknown) => void;

    const submitSpy = spyOn(MediaJobs, "submitVideoSpeed").mockImplementation(
      (_req: SubmitVideoSpeedRequest) =>
        new Promise<JobSummary>((resolve, reject) => {
          submitResolve = resolve;
          submitReject = reject;
        }),
    );

    canvasStore.setState({ records: [makeVideoRecord()] });

    let latestController!: ReturnType<typeof useCanvasVideoSpeed>;
    function Harness({ projectID }: { projectID: string }) {
      const [target, setTarget] = useState<VideoSpeedTarget | null>(null);
      const flow = useRef(null);
      latestController = useCanvasVideoSpeed({
        projectID,
        target,
        setTarget: (next) => {
          events.push("setTarget");
          setTarget(next);
        },
        flow,
        setConfigurationNode: () => {},
        closeEditing: () => {},
        closeViewer: () => {
          events.push("closeViewer");
        },
        showNotice: (text, _target, options) => {
          notices.push({ text, durationMs: options?.durationMs });
        },
        handoffFocusToNodeCard: (nodeID) => {
          focused.push(nodeID);
        },
      });
      return <div data-testid="speed-state">{target ? target.sourceAssetID : "closed"}</div>;
    }

    try {
      const view = await render(<Harness projectID="proj-1" />);
      events.length = 0;
      await act(async () => {
        latestController.openFromViewer({
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-history-v1",
          media: videoMediaFor(1),
        });
      });
      expect(events.slice(0, 2)).toEqual(["closeViewer", "setTarget"]);

      let firstPromise!: Promise<void>;
      await act(async () => {
        firstPromise = latestController.commit({
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-history-v1",
          mode: "reverse",
          speedPercent: 200,
          audioMode: "mute",
        });
        await latestController.commit({
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-history-v1",
          mode: "reverse",
          speedPercent: 200,
          audioMode: "mute",
        });
      });
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy.mock.calls[0]![0]).toEqual({
        project_id: "proj-1",
        source_node_id: "vid-1",
        source_asset_id: "asset-history-v1",
        mode: "reverse",
        speed_percent: 200,
        audio_mode: "mute",
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });

      await act(async () => {
        submitResolve({
          id: "job-speed-1",
          project_id: "proj-1",
          operation: "video_speed",
          status: "queued",
          progress: 0,
          source_node_id: "vid-1",
          source_node_name: "镜头视频",
          source_node_kind: "video",
          source_asset_id: "asset-history-v1",
          created_at: 100,
          updated_at: 100,
        });
        await firstPromise;
      });
      expect(view.byTestID("speed-state").textContent).toBe("closed");
      expect(notices).toEqual([
        {
          text: "已将「镜头视频」加入变速与倒放队列",
          durationMs: VIDEO_SPEED_NOTICE_DURATION_MS,
        },
      ]);
      expect(focused).toEqual(["vid-1"]);

      // Missing live box -> sends valid: false so backend ResolveDerivedSourceBounds fills it in
      canvasStore.setState({ records: [] });
      await act(async () => {
        latestController.openFromViewer({
          sourceNodeID: "vid-missing-box",
          sourceAssetID: "asset-v1",
          media: videoMediaFor(1),
        });
      });
      let fallbackPromise!: Promise<void>;
      await act(async () => {
        fallbackPromise = latestController.commit({
          sourceNodeID: "vid-missing-box",
          sourceAssetID: "asset-v1",
          mode: "ping_pong",
          speedPercent: 100,
          audioMode: "sync",
        });
      });
      expect(submitSpy.mock.calls[1]![0].source_bounds).toEqual({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        valid: false,
      });

      // Source node removed while submit is in flight -> closes modal and drops late resolution
      await act(async () => {
        latestController.clearMatching((id) => id === "vid-missing-box");
      });
      expect(view.byTestID("speed-state").textContent).toBe("closed");
      await act(async () => {
        submitResolve({
          id: "job-speed-2",
          project_id: "proj-1",
          operation: "video_speed",
          status: "queued",
          progress: 0,
          source_node_id: "vid-missing-box",
          source_node_name: "镜头视频",
          source_node_kind: "video",
          source_asset_id: "asset-v1",
          created_at: 101,
          updated_at: 101,
        });
        await fallbackPromise;
      });
      expect(notices).toHaveLength(1);
      expect(focused).toHaveLength(1);

      // Failed submit rethrows without closing modal or emitting queued notice
      canvasStore.setState({ records: [makeVideoRecord()] });
      await act(async () => {
        latestController.openFromNode("vid-1");
      });
      let caught: unknown;
      await act(async () => {
        const failPromise = latestController
          .commit({
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            mode: "normal",
            speedPercent: 200,
            audioMode: "sync",
          })
          .catch((error) => {
            caught = error;
          });
        submitReject(new Error("boom"));
        await failPromise;
      });
      expect(caught).toBeInstanceOf(Error);
      expect(view.byTestID("speed-state").textContent).toBe("asset-vid-1");

      // Project switch clears active target
      await view.rerender(<Harness projectID="proj-2" />);
      expect(view.byTestID("speed-state").textContent).toBe("closed");
      await view.unmount();
    } finally {
      submitSpy.mockRestore();
    }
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
    const runningJob = makeLocalMediaJob({
      id: "job-video-speed",
      project_id: project.id,
      operation: "video_speed",
      status: "running",
      progress: 0.6,
      source_node_id: "vid-src",
      source_node_name: "镜头视频",
      source_node_kind: "video",
      source_asset_id: "asset-src",
      created_at: 300,
      updated_at: 1000,
    });
    const cancelJob = makeLocalMediaJob({
      id: "job-video-speed-cancel",
      project_id: project.id,
      operation: "video_speed",
      status: "queued",
      progress: 0,
      source_node_id: "vid-src",
      source_node_name: "镜头视频",
      source_node_kind: "video",
      source_asset_id: "asset-src",
      created_at: 290,
      updated_at: 990,
    });

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      localJobs: [runningJob, cancelJob],
      handle: async (method, args) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "MediaJobs.CancelJob") {
          expect(args).toEqual(["job-video-speed-cancel"]);
          return { ...cancelJob, status: "cancelled", updated_at: 1100, finished_at: 1100 };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="vid-src"]')), "source video node");

    expect(document.querySelector('[data-id="vid-src"] [data-task-locked="true"]')).toBeNull();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("local-job-item-job-video-speed")),
      "speed row",
    );
    const row = view.byTestID("local-job-item-job-video-speed");
    expect(row.textContent).toContain("变速与倒放");
    expect(row.textContent).toContain("处理中 · 60%");

    await click(view.byTestID("local-job-cancel-job-video-speed-cancel"));
    await flushMicrotasks(3);
    expect(view.byTestID("task-list-recent").textContent).toContain("变速与倒放");

    serverNodes = [srcNode, outNode];
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...runningJob,
        status: "succeeded",
        progress: 1,
        output_node_id: "vid-out",
        output_node_name: "镜头视频 · 倒放",
        output_node_kind: "video",
        updated_at: 1200,
        finished_at: 1200,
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

    const card = document.querySelector<HTMLElement>('[data-id="vid-av"]')!;
    await act(async () => {
      card.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 160, clientY: 120 }),
      );
    });
    await waitFor(
      () => Boolean(view.queryTestID("node-context-speed-video")),
      "video speed context item",
    );
    await click(view.byTestID("node-context-speed-video"));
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
