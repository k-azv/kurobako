import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef } from "react";
import { AUDIO_FADE_NOTICE_DURATION_MS } from "@/components/shared/audioFade";
import { VIDEO_MUX_NOTICE_DURATION_MS } from "@/components/shared/videoMux";
import { VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS } from "@/components/shared/videoOverlayText";
import { VIDEO_SPEED_NOTICE_DURATION_MS } from "@/components/shared/videoSpeed";
import { VIDEO_TRIM_NOTICE_DURATION_MS } from "@/components/shared/videoTrim";
import { VIDEO_WATERMARK_NOTICE_DURATION_MS } from "@/components/shared/videoWatermark";
import type {
  DerivedMediaSubmission,
  DerivedMediaToolKind,
  DerivedMediaToolTarget,
} from "@/components/shared/workspaceContracts";
import { canvasStore } from "@/features/canvas/canvasStore";
import {
  useCanvasDerivedMediaSubmission,
  type CanvasDerivedMediaSubmissionController,
} from "@/features/canvas/useCanvasDerivedMediaSubmission";
import { useDerivedOutputSync } from "@/features/workspace/useDerivedOutputSync";
import { activeMessages } from "@/lib/i18n";
import { Tasks, type TaskSummary } from "@/mygo";
import { cleanupDom, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeDerivedTask, makeMediaPreview, makeNode, makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

afterEach(async () => {
  await cleanupDom();
  canvasStore.getState().reset();
});

function videoMedia(name = "镜头视频.mp4") {
  return makeMediaPreview({
    name,
    media_url: "/media/video.mp4",
    mime_type: "video/mp4",
    width: 1280,
    height: 720,
    duration_ms: 10_000,
    fps: 24,
  });
}

function audioMedia(name = "旁白音轨.wav") {
  return makeMediaPreview({
    name,
    media_url: "/media/audio.wav",
    mime_type: "audio/wav",
    width: 0,
    height: 0,
    duration_ms: 8_000,
  });
}

function videoRecord(id = "vid-1", currentAssetID = "asset-vid-1") {
  return makeCanvasNode({
    node: makeNode({
      id,
      project_id: "proj-1",
      name: "镜头视频",
      type: "video",
      current_asset_id: currentAssetID,
      media: videoMedia(),
    }),
    x: 120,
    y: 80,
    width: 224,
    height: 126,
  });
}

function audioRecord(id = "aud-1", currentAssetID = "asset-aud-1") {
  return makeCanvasNode({
    node: makeNode({
      id,
      project_id: "proj-1",
      name: "旁白音轨",
      type: "audio",
      current_asset_id: currentAssetID,
      media: audioMedia(),
    }),
    x: 160,
    y: 90,
    width: 260,
    height: 64,
  });
}

function makeDerivedTaskSummary(
  operation: DerivedMediaToolKind,
  sourceNodeID: string,
): TaskSummary {
  return makeDerivedTask({
    id: `task-${operation}`,
    project_id: "proj-1",
    operation,
    node_kind: operation === "audio_fade" ? "audio" : "video",
    source_node_id: sourceNodeID,
    status: "queued",
    progress: 0,
    created_at: 100,
    updated_at: 100,
  });
}

interface HarnessOptions {
  readonly projectID?: string;
  readonly events: string[];
  readonly notices: Array<{
    text: string;
    durationMs?: number;
    renderMessage?: () => string;
  }>;
  readonly focused: string[];
  readonly onTaskSubmitted?: (task: TaskSummary) => void;
}

async function mountCoordinator(options: HarnessOptions) {
  let controller!: CanvasDerivedMediaSubmissionController;

  function Harness({ projectID }: { projectID: string }) {
    const flow = useRef(null);
    controller = useCanvasDerivedMediaSubmission({
      projectID,
      flow,
      setConfigurationNode: () => {
        options.events.push("close-config");
      },
      closeEditing: () => {
        options.events.push("close-editing");
      },
      closeViewer: () => {
        options.events.push("close-viewer");
      },
      showNotice: (text, _target, noticeOptions) => {
        options.events.push(`notice:${text}`);
        options.notices.push({
          text,
          durationMs: noticeOptions?.durationMs,
          renderMessage: noticeOptions?.renderMessage,
        });
      },
      handoffFocusToNodeCard: (nodeID) => {
        options.events.push(`focus:${nodeID}`);
        options.focused.push(nodeID);
      },
      onTaskSubmitted: options.onTaskSubmitted,
    });
    return (
      <div data-testid="active-tool">
        {controller.active
          ? `${controller.active.kind}:${controller.active.target.sourceNodeID}:${controller.active.target.sourceAssetID}`
          : "closed"}
      </div>
    );
  }

  const view = await render(<Harness projectID={options.projectID ?? "proj-1"} />);
  return {
    view,
    getController: () => controller,
    rerenderProject: (projectID: string) => view.rerender(<Harness projectID={projectID} />),
  };
}

describe("useCanvasDerivedMediaSubmission", () => {
  test("handles viewer handoff, node eligibility, IPC payloads, queued notices, focus restoration, and uniform missing-bounds delegation across all six operations", async () => {
    const messages = activeMessages();
    const trimSpy = spyOn(Tasks, "submitVideoTrim").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_trim", req.source_node_id),
    );
    const speedSpy = spyOn(Tasks, "submitVideoSpeed").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_speed", req.source_node_id),
    );
    const fadeSpy = spyOn(Tasks, "submitAudioFade").mockImplementation(async (req) =>
      makeDerivedTaskSummary("audio_fade", req.source_node_id),
    );
    const muxSpy = spyOn(Tasks, "submitVideoMuxAudio").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_mux_audio", req.source_node_id),
    );
    const textSpy = spyOn(Tasks, "submitVideoOverlayText").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_overlay_text", req.source_node_id),
    );
    const watermarkSpy = spyOn(Tasks, "submitVideoOverlayWatermark").mockImplementation(
      async (req) => makeDerivedTaskSummary("video_overlay_watermark", req.source_node_id),
    );
    const spies = [trimSpy, speedSpy, fadeSpy, muxSpy, textSpy, watermarkSpy];
    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [videoRecord(), audioRecord()],
        groups: [],
      },
      1,
    );

    const events: string[] = [];
    const notices: HarnessOptions["notices"] = [];
    const focused: string[] = [];
    const mounted = await mountCoordinator({ events, notices, focused });

    try {
      // Ineligible node types are ignored without closing panels or opening a modal
      await act(async () => {
        mounted.getController().openFromNode("video_trim", "aud-1");
        mounted.getController().openFromNode("audio_fade", "vid-1");
        mounted.getController().openFromNode("video_trim", "missing-node");
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
      expect(events).toEqual([]);

      const cases: Array<{
        kind: DerivedMediaToolKind;
        target: DerivedMediaToolTarget;
        submission: DerivedMediaSubmission;
        openVia: "node" | "viewer";
        expectedNotice: string;
        expectedDurationMs: number;
      }> = [
        {
          kind: "video_trim",
          target: {
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-v1",
            media: videoMedia("镜头 V1.mp4"),
          },
          submission: {
            kind: "video_trim",
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-v1",
            startMs: 1000,
            endMs: 4000,
          },
          openVia: "viewer",
          expectedNotice: messages.canvasVideoTrimQueued("镜头视频"),
          expectedDurationMs: VIDEO_TRIM_NOTICE_DURATION_MS,
        },
        {
          kind: "video_speed",
          target: {
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            media: videoMedia(),
          },
          submission: {
            kind: "video_speed",
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            mode: "reverse",
            speedPercent: 200,
            audioMode: "mute",
          },
          openVia: "node",
          expectedNotice: messages.canvasVideoSpeedQueued("镜头视频"),
          expectedDurationMs: VIDEO_SPEED_NOTICE_DURATION_MS,
        },
        {
          kind: "audio_fade",
          target: {
            sourceNodeID: "aud-1",
            sourceAssetID: "asset-aud-v1",
            media: audioMedia("旁白 V1.wav"),
          },
          submission: {
            kind: "audio_fade",
            sourceNodeID: "aud-1",
            sourceAssetID: "asset-aud-v1",
            fadeInMs: 500,
            fadeOutMs: 1000,
          },
          openVia: "viewer",
          expectedNotice: messages.canvasAudioFadeQueued("旁白音轨"),
          expectedDurationMs: AUDIO_FADE_NOTICE_DURATION_MS,
        },
        {
          kind: "video_mux_audio",
          target: {
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            media: videoMedia(),
          },
          submission: {
            kind: "video_mux_audio",
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            audioSource: { kind: "library_item", libraryItemID: "lib-aud-1" },
            mode: "mix",
            originalVolumePct: 80,
            audioVolumePct: 60,
            audioOffsetMs: 500,
            durationPolicy: "shortest",
          },
          openVia: "node",
          expectedNotice: messages.canvasVideoMuxQueued("镜头视频"),
          expectedDurationMs: VIDEO_MUX_NOTICE_DURATION_MS,
        },
        {
          kind: "video_overlay_text",
          target: {
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            media: videoMedia(),
          },
          submission: {
            kind: "video_overlay_text",
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            items: [
              {
                text: "开场标题",
                start_ms: 0,
                end_ms: 2000,
                position_x_permille: 500,
                position_y_permille: 180,
                font_family: "Noto Sans CJK SC",
                font_size_pct: 8,
                font_weight: "bold",
                color: "white",
                backdrop: "outline",
                opacity_pct: 100,
              },
            ],
          },
          openVia: "node",
          expectedNotice: messages.canvasVideoOverlayTextQueued("镜头视频"),
          expectedDurationMs: VIDEO_OVERLAY_TEXT_NOTICE_DURATION_MS,
        },
        {
          kind: "video_overlay_watermark",
          target: {
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            media: videoMedia(),
          },
          submission: {
            kind: "video_overlay_watermark",
            sourceNodeID: "vid-1",
            sourceAssetID: "asset-vid-1",
            imageSource: { kind: "library_item", libraryItemID: "lib-img-1" },
            scalePct: 25,
            opacityPct: 70,
            positionXPermille: 40,
            positionYPermille: 960,
          },
          openVia: "viewer",
          expectedNotice: messages.canvasVideoWatermarkQueued("镜头视频"),
          expectedDurationMs: VIDEO_WATERMARK_NOTICE_DURATION_MS,
        },
      ];

      for (const entry of cases) {
        events.length = 0;
        notices.length = 0;
        focused.length = 0;

        await act(async () => {
          if (entry.openVia === "viewer") {
            mounted.getController().openFromViewer(entry.kind, entry.target);
          } else {
            mounted.getController().openFromNode(entry.kind, entry.target.sourceNodeID);
          }
        });
        expect(mounted.view.byTestID("active-tool").textContent).toBe(
          `${entry.kind}:${entry.target.sourceNodeID}:${entry.target.sourceAssetID}`,
        );
        if (entry.openVia === "viewer") {
          expect(events[0]).toBe("close-viewer");
        } else {
          expect(events.slice(0, 2)).toEqual(["close-config", "close-editing"]);
        }

        await act(async () => {
          await mounted.getController().commit(entry.submission);
        });
        expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.text).toBe(entry.expectedNotice);
        expect(notices[0]?.durationMs).toBe(entry.expectedDurationMs);
        expect(notices[0]?.renderMessage?.()).toBe(entry.expectedNotice);
        expect(focused).toEqual([entry.target.sourceNodeID]);
      }

      expect(trimSpy.mock.calls[0]![0]).toEqual({
        project_id: "proj-1",
        source_node_id: "vid-1",
        source_asset_id: "asset-vid-v1",
        start_ms: 1000,
        end_ms: 4000,
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });
      expect(speedSpy.mock.calls[0]![0]).toEqual({
        project_id: "proj-1",
        source_node_id: "vid-1",
        source_asset_id: "asset-vid-1",
        mode: "reverse",
        speed_percent: 200,
        audio_mode: "mute",
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });
      expect(fadeSpy.mock.calls[0]![0]).toEqual({
        project_id: "proj-1",
        source_node_id: "aud-1",
        source_asset_id: "asset-aud-v1",
        fade_in_ms: 500,
        fade_out_ms: 1000,
        source_bounds: { x: 160, y: 90, width: 260, height: 64, valid: true },
      });
      expect(muxSpy.mock.calls[0]![0]).toMatchObject({
        project_id: "proj-1",
        audio_library_item_id: "lib-aud-1",
        mode: "mix",
        original_volume_pct: 80,
        audio_volume_pct: 60,
        audio_offset_ms: 500,
        duration_policy: "shortest",
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });
      expect(muxSpy.mock.calls[0]![0].audio_asset_id).toBeUndefined();
      expect(textSpy.mock.calls[0]![0]).toMatchObject({
        project_id: "proj-1",
        source_node_id: "vid-1",
        source_asset_id: "asset-vid-1",
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });
      expect(watermarkSpy.mock.calls[0]![0]).toMatchObject({
        project_id: "proj-1",
        watermark_library_item_id: "lib-img-1",
        scale_pct: 25,
        opacity_pct: 70,
        position_x_permille: 40,
        position_y_permille: 960,
        source_bounds: { x: 120, y: 80, width: 224, height: 126, valid: true },
      });
      expect(watermarkSpy.mock.calls[0]![0].watermark_asset_id).toBeUndefined();

      // Missing canvas bounds on audio_fade must pass valid: false for backend resolution instead of throwing
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-1" }),
          nodes: [],
          groups: [],
        },
        2,
      );
      await act(async () => {
        mounted.getController().openFromViewer("audio_fade", {
          sourceNodeID: "aud-unmeasured",
          sourceAssetID: "asset-aud-unmeasured",
          media: audioMedia(),
        });
      });
      await act(async () => {
        await mounted.getController().commit({
          kind: "audio_fade",
          sourceNodeID: "aud-unmeasured",
          sourceAssetID: "asset-aud-unmeasured",
          fadeInMs: 500,
          fadeOutMs: 0,
        });
      });
      expect(fadeSpy).toHaveBeenCalledTimes(2);
      expect(fadeSpy.mock.calls[1]![0].source_bounds).toEqual({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        valid: false,
      });

      await mounted.view.unmount();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("guards duplicate submit, supports retry after failure, restores focus on close, and isolates stale callbacks across deletion, project switch, and tool handoff", async () => {
    const pendingTrim: Array<{
      resolve: (task: TaskSummary) => void;
      reject: (cause: unknown) => void;
    }> = [];
    const trimSpy = spyOn(Tasks, "submitVideoTrim").mockImplementation(
      () =>
        new Promise<TaskSummary>((resolve, reject) => {
          pendingTrim.push({ resolve, reject });
        }),
    );
    const fadeSpy = spyOn(Tasks, "submitAudioFade").mockImplementation(async (req) =>
      makeDerivedTaskSummary("audio_fade", req.source_node_id),
    );

    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [videoRecord(), audioRecord()],
        groups: [],
      },
      1,
    );

    const events: string[] = [];
    const notices: HarnessOptions["notices"] = [];
    const focused: string[] = [];
    const mounted = await mountCoordinator({ events, notices, focused });

    try {
      // Duplicate submit while in-flight and mismatched kind/asset are ignored
      await act(async () => {
        mounted.getController().openFromNode("video_trim", "vid-1");
      });
      let firstCommit!: Promise<void>;
      await act(async () => {
        await mounted.getController().commit({
          kind: "audio_fade",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          fadeInMs: 100,
          fadeOutMs: 0,
        });
        firstCommit = mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 500,
          endMs: 3000,
        });
        await mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 500,
          endMs: 3000,
        });
      });
      expect(trimSpy).toHaveBeenCalledTimes(1);

      // Failed submit rethrows without closing modal and resets submitting guard for retry
      let caught: unknown;
      await act(async () => {
        const failPromise = firstCommit.catch((cause) => {
          caught = cause;
        });
        pendingTrim[0]!.reject(new Error("boom"));
        await failPromise;
      });
      expect(caught).toBeInstanceOf(Error);
      expect(mounted.view.byTestID("active-tool").textContent).toBe(
        "video_trim:vid-1:asset-vid-1",
      );
      expect(notices).toHaveLength(0);

      // Explicit close restores focus and drops late resolution
      let closedCommit!: Promise<void>;
      await act(async () => {
        closedCommit = mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 500,
          endMs: 3000,
        });
      });
      expect(trimSpy).toHaveBeenCalledTimes(2);
      await act(async () => {
        mounted.getController().close();
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
      expect(focused).toEqual(["vid-1"]);
      await act(async () => {
        pendingTrim[1]!.resolve(makeDerivedTaskSummary("video_trim", "vid-1"));
        await closedCommit;
      });
      expect(notices).toHaveLength(0);
      expect(focused).toEqual(["vid-1"]);

      // clearMatching drops late response on source deletion
      await act(async () => {
        mounted.getController().openFromNode("video_trim", "vid-1");
      });
      let deletedCommit!: Promise<void>;
      await act(async () => {
        deletedCommit = mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 100,
          endMs: 2000,
        });
        mounted.getController().clearMatching((nodeID) => nodeID === "vid-1");
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
      await act(async () => {
        pendingTrim[2]!.resolve(makeDerivedTaskSummary("video_trim", "vid-1"));
        await deletedCommit;
      });
      expect(notices).toHaveLength(0);

      // Opening another tool replaces active tool, invalidates prior in-flight submit, and unlocks submit for the new tool
      await act(async () => {
        mounted.getController().openFromNode("video_trim", "vid-1");
      });
      let handedOffCommit!: Promise<void>;
      await act(async () => {
        handedOffCommit = mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 100,
          endMs: 2000,
        });
        mounted.getController().openFromNode("audio_fade", "aud-1");
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe(
        "audio_fade:aud-1:asset-aud-1",
      );
      await act(async () => {
        pendingTrim[3]!.resolve(makeDerivedTaskSummary("video_trim", "vid-1"));
        await handedOffCommit;
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe(
        "audio_fade:aud-1:asset-aud-1",
      );
      expect(notices).toHaveLength(0);
      await act(async () => {
        await mounted.getController().commit({
          kind: "audio_fade",
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-aud-1",
          fadeInMs: 250,
          fadeOutMs: 250,
        });
      });
      expect(fadeSpy).toHaveBeenCalledTimes(1);
      expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
      expect(notices).toHaveLength(1);
      expect(focused).toEqual(["vid-1", "aud-1"]);

      // Project switch clears active tool and isolates stale response from polluting proj-2
      notices.length = 0;
      focused.length = 0;
      await act(async () => {
        mounted.getController().openFromNode("video_trim", "vid-1");
      });
      let staleProjectCommit!: Promise<void>;
      await act(async () => {
        staleProjectCommit = mounted.getController().commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 100,
          endMs: 2000,
        });
      });
      await mounted.rerenderProject("proj-2");
      expect(mounted.view.byTestID("active-tool").textContent).toBe("closed");
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-2" }),
          nodes: [audioRecord("aud-2", "asset-aud-2")],
          groups: [],
        },
        2,
      );
      await act(async () => {
        mounted.getController().openFromNode("audio_fade", "aud-2");
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe(
        "audio_fade:aud-2:asset-aud-2",
      );
      await act(async () => {
        pendingTrim[4]!.resolve(makeDerivedTaskSummary("video_trim", "vid-1"));
        await staleProjectCommit;
      });
      expect(mounted.view.byTestID("active-tool").textContent).toBe(
        "audio_fade:aud-2:asset-aud-2",
      );
      expect(notices).toHaveLength(0);
      expect(focused).toHaveLength(0);

      await mounted.view.unmount();
    } finally {
      trimSpy.mockRestore();
      fadeSpy.mockRestore();
    }
  });

  test("seeds useDerivedOutputSync with submitted task so fast completion before first snapshot poll triggers notice and reload", async () => {
    const fastTask = makeDerivedTask({
      id: "task-fast-trim",
      project_id: "proj-1",
      operation: "video_trim",
      node_kind: "video",
      source_node_id: "vid-1",
      status: "pending",
      created_at: 100,
      updated_at: 100,
    });
    const trimSpy = spyOn(Tasks, "submitVideoTrim").mockResolvedValue(fastTask);
    const notices: string[] = [];
    let reloadCalls = 0;
    let submitController!: CanvasDerivedMediaSubmissionController;

    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [videoRecord()],
        groups: [],
      },
      1,
    );

    const initialProjection = new Map([
      ["vid-1", { name: "镜头视频", kind: "video" as const, media: null }],
    ]);
    const reloadedProjection = new Map([
      ["vid-1", { name: "镜头视频", kind: "video" as const, media: null }],
      ["node-out-fast", { name: "镜头视频 · 片段", kind: "video" as const, media: null }],
    ]);

    function FastHarness({
      tasks,
      tasksReady,
      nodeProjection,
    }: {
      tasks: TaskSummary[];
      tasksReady: boolean;
      nodeProjection: Map<string, { name: string; kind: "video"; media: null }>;
    }) {
      const flow = useRef(null);
      const { seedDerivedStatus } = useDerivedOutputSync({
        projectID: "proj-1",
        tasks,
        tasksReady,
        nodeProjection,
        reloadCanvas: async () => {
          reloadCalls += 1;
          return {
            accepted: true,
            projection: reloadedProjection,
          };
        },
        showCanvasNotice: (text) => {
          notices.push(text);
        },
        setLocalMediaReloadError: () => {},
        focusCanvasNode: () => true,
        closeTaskList: () => {},
      });
      submitController = useCanvasDerivedMediaSubmission({
        projectID: "proj-1",
        flow,
        setConfigurationNode: () => {},
        closeEditing: () => {},
        closeViewer: () => {},
        showNotice: () => {},
        handoffFocusToNodeCard: () => {},
        onTaskSubmitted: (task) => seedDerivedStatus(task.id, task.status),
      });
      return <div />;
    }

    const view = await render(
      <FastHarness tasks={[]} tasksReady nodeProjection={initialProjection} />,
    );
    try {
      await act(async () => {
        submitController.openFromNode("video_trim", "vid-1");
      });
      await act(async () => {
        await submitController.commit({
          kind: "video_trim",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          startMs: 500,
          endMs: 2500,
        });
      });
      // Next snapshot poll already contains the completed task (never observed pending/running).
      await view.rerender(
        <FastHarness
          tasks={[
            {
              ...fastTask,
              status: "succeeded",
              output_node_id: "node-out-fast",
              progress: 1,
              updated_at: 200,
              finished_at: 200,
            },
          ]}
          tasksReady
          nodeProjection={initialProjection}
        />,
      );
      await waitFor(() => reloadCalls === 1 && notices.length === 1, "reload and notice fired");
      expect(reloadCalls).toBe(1);
      expect(notices).toEqual([
        activeMessages().tasksLocalCompletedNotice(
          activeMessages().tasksLocalOpVideoTrim(),
          activeMessages().tasksNodeTitleVideo(),
        ),
      ]);
      await view.unmount();
    } finally {
      trimSpy.mockRestore();
    }
  });

  test("allows submitting a different video tool from the same workbench session while preserving audio isolation and source binding", async () => {
    const speedSpy = spyOn(Tasks, "submitVideoSpeed").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_speed", req.source_node_id),
    );
    const trimSpy = spyOn(Tasks, "submitVideoTrim").mockImplementation(async (req) =>
      makeDerivedTaskSummary("video_trim", req.source_node_id),
    );
    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [videoRecord(), audioRecord()],
        groups: [],
      },
      1,
    );

    const events: string[] = [];
    const notices: HarnessOptions["notices"] = [];
    const focused: string[] = [];
    let clearedViewerReturn = 0;

    function ViewerSwitchHarness() {
      const flow = useRef(null);
      controller = useCanvasDerivedMediaSubmission({
        projectID: "proj-1",
        flow,
        setConfigurationNode: () => {
          events.push("close-config");
        },
        closeEditing: () => {
          events.push("close-editing");
        },
        closeViewer: () => {
          events.push("close-viewer");
        },
        clearViewerReturn: () => {
          clearedViewerReturn += 1;
        },
        showNotice: (text, _target, noticeOptions) => {
          notices.push({
            text,
            durationMs: noticeOptions?.durationMs,
            renderMessage: noticeOptions?.renderMessage,
          });
        },
        handoffFocusToNodeCard: (nodeID) => {
          focused.push(nodeID);
        },
      });
      return (
        <div data-testid="active-tool">
          {controller.active
            ? `${controller.active.kind}:${controller.active.target.sourceNodeID}:${controller.active.target.sourceAssetID}`
            : "closed"}
        </div>
      );
    }

    let controller!: CanvasDerivedMediaSubmissionController;
    const view = await render(<ViewerSwitchHarness />);

    try {
      await act(async () => {
        controller.openFromViewer("video_trim", {
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          media: videoMedia(),
        });
      });

      // Mismatched source asset must still be rejected across video tools
      await act(async () => {
        await controller.commit({
          kind: "video_speed",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-other",
          mode: "reverse",
          speedPercent: 100,
          audioMode: "mute",
        });
      });
      expect(speedSpy).toHaveBeenCalledTimes(0);
      expect(view.byTestID("active-tool").textContent).toBe("video_trim:vid-1:asset-vid-1");

      // Switching from video_trim to video_speed on the same video source must submit
      await act(async () => {
        await controller.commit({
          kind: "video_speed",
          sourceNodeID: "vid-1",
          sourceAssetID: "asset-vid-1",
          mode: "reverse",
          speedPercent: 150,
          audioMode: "mute",
        });
      });
      expect(speedSpy).toHaveBeenCalledTimes(1);
      expect(clearedViewerReturn).toBe(1);
      expect(view.byTestID("active-tool").textContent).toBe("closed");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toBe(activeMessages().canvasVideoSpeedQueued("镜头视频"));
      expect(focused).toEqual(["vid-1"]);

      // Audio fade session must reject video submissions even on matching IDs
      await act(async () => {
        controller.openFromNode("audio_fade", "aud-1");
      });
      await act(async () => {
        await controller.commit({
          kind: "video_trim",
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-aud-1",
          startMs: 100,
          endMs: 500,
        });
      });
      expect(trimSpy).toHaveBeenCalledTimes(0);
      expect(view.byTestID("active-tool").textContent).toBe("audio_fade:aud-1:asset-aud-1");

      await view.unmount();
    } finally {
      speedSpy.mockRestore();
      trimSpy.mockRestore();
    }
  });
});
