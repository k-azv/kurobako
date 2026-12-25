import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef, useState, type ComponentProps } from "react";
import {
  AUDIO_FADE_NOTICE_DURATION_MS,
  type AudioFadeTarget,
} from "@/components/shared/audioFade";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { canvasStore } from "@/features/canvas/canvasStore";
import { useCanvasAudioFade } from "@/features/canvas/useCanvasAudioFade";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  MediaJobs,
  type CanvasNode,
  type JobSummary,
  type NodeVersion,
  type SubmitAudioFadeRequest,
} from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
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

const audioVersionFor = (num: number): NodeVersion =>
  makeVersion({
    id: `v${num}`,
    node_id: "aud-1",
    version_number: num,
    output_asset_id: `asset-v${num}`,
    created_at: num,
    media: audioMediaFor(num),
  });

const makeAudioRecord = (overrides?: {
  id?: string;
  currentAssetID?: string;
  mediaURL?: string;
  hasMetadata?: boolean;
  hasDerivation?: boolean;
  media?: boolean;
  positionX?: number;
  positionY?: number;
  width?: number;
  height?: number;
}): CanvasNode =>
  makeCanvasNode({
    node: makeNode({
      id: overrides?.id ?? "aud-1",
      type: "audio",
      name: "旁白音轨",
      type_locked: true,
      current_asset_id: overrides?.currentAssetID ?? "asset-aud-1",
      media:
        overrides?.media === false
          ? undefined
          : makeMediaPreview({
              name: "voice.wav",
              media_url: overrides?.mediaURL ?? "/media/voice.wav",
              mime_type: "audio/wav",
              width: 0,
              height: 0,
              duration_ms: 6000,
              has_metadata: overrides?.hasMetadata ?? false,
              has_derivation: overrides?.hasDerivation ?? false,
            }),
    }),
    x: overrides?.positionX ?? 160,
    y: overrides?.positionY ?? 90,
    width: overrides?.width ?? 260,
    height: overrides?.height ?? 64,
    z_index: 1,
  });

const menuSeq = (testID: string): string[] =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      `[data-testid="${testID}"] [role="menuitem"], [data-testid="${testID}"] [role="separator"]`,
    ),
  ).map((entry) =>
    entry.getAttribute("role") === "separator" ? "separator" : (entry.dataset.testid ?? ""),
  );

describe("audio fade dual entry points", () => {
  test("canvas node context menu places fade-audio below preview, exempts task lock, and hides it on ineligible nodes", async () => {
    setLocaleForTest("zh-Hans");
    const faded: string[] = [];
    const view = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onFadeAudio={(nodeID) => faded.push(nodeID)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "aud-1",
          selectedIDs: ["aud-1"],
          taskLocked: true,
        }}
        record={makeAudioRecord()}
      />,
    );
    await flushMicrotasks(2);

    expect(menuSeq("node-context-menu")).toEqual([
      "node-context-preview",
      "node-context-fade-audio",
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

    const fadeItem = view.byTestID("node-context-fade-audio");
    expect(fadeItem.textContent).toContain("音频淡入淡出");
    expect(fadeItem.hasAttribute("data-disabled")).toBe(false);
    await click(fadeItem);
    expect(faded).toEqual(["aud-1"]);
    await view.unmount();

    const ineligibleRecords: CanvasNode[] = [
      makeAudioRecord({ id: "aud-empty", media: false }),
      makeAudioRecord({ id: "aud-no-asset", currentAssetID: "" }),
      makeAudioRecord({ id: "aud-no-url", mediaURL: "" }),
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
          id: "vid-1",
          type: "video",
          name: "镜头视频",
          current_asset_id: "asset-vid-1",
          media: makeMediaPreview({
            name: "clip.mp4",
            media_url: "/media/clip.mp4",
            mime_type: "video/mp4",
          }),
        }),
      }),
      makeCanvasNode({
        node: makeNode({ id: "txt-1", type: "text", name: "剧本", text_body: "第一场" }),
      }),
    ];
    for (const record of ineligibleRecords) {
      const other = await render(
        <CanvasContextMenu
          {...menuBaseProps}
          onFadeAudio={(nodeID) => faded.push(nodeID)}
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
      expect(other.queryTestID("node-context-fade-audio")).toBeNull();
      await other.unmount();
    }

    const derivedView = await render(
      <CanvasContextMenu
        {...menuBaseProps}
        onFadeAudio={(nodeID) => faded.push(nodeID)}
        menu={{
          kind: "node",
          anchor,
          returnFocus: null,
          nodeID: "aud-derived",
          selectedIDs: ["aud-derived"],
          taskLocked: false,
        }}
        record={makeAudioRecord({ id: "aud-derived", hasMetadata: false, hasDerivation: true })}
      />,
    );
    await flushMicrotasks(2);
    expect(derivedView.byTestID("node-context-metadata").textContent).toContain("来源信息");
    expect(derivedView.queryTestID("node-context-save-prompt")).toBeNull();
    await derivedView.unmount();
  });

  test("MediaViewer shows audio-fade orb and stage menu item for single canvas audio (locking history preview version) and hides them in grid/library/video", async () => {
    const requested: AudioFadeTarget[] = [];
    const base: ComponentProps<typeof MediaViewer>["value"] = {
      nodeID: "aud-1",
      source: "project-asset",
      assetID: "asset-v1",
      kind: "audio",
      media: audioMediaFor(1),
      versionID: "v1",
      selectedVersionID: "v2",
      versions: [audioVersionFor(1), audioVersionFor(2)],
      taskLocked: true,
    };

    const view = await render(
      <MediaViewer
        value={base}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onFadeAudio={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);

    const orb = view.byTestID<HTMLButtonElement>("viewer-audio-fade-button");
    expect(orb.disabled).toBe(false);
    await click(orb);
    expect(requested).toEqual([
      {
        sourceNodeID: "aud-1",
        sourceAssetID: "asset-v1",
        media: audioMediaFor(1),
      },
    ]);

    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-menu")), "stage menu opened");
    const stageFade = view.byTestID("viewer-stage-fade-audio");
    expect(stageFade.textContent).toContain("音频淡入淡出");
    await click(stageFade);
    expect(requested).toHaveLength(2);
    expect(requested[1]?.sourceAssetID).toBe("asset-v1");

    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-audio-fade-button")).toBeNull();
    await view.unmount();

    await cleanupDom();
    const standalone = await render(
      <MediaViewer
        value={{ ...base, nodeID: undefined, versionID: undefined, versions: undefined }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onFadeAudio={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);
    expect(standalone.queryTestID("viewer-audio-fade-button")).toBeNull();
    await standalone.unmount();

    await cleanupDom();
    const videoView = await render(
      <MediaViewer
        value={{
          ...base,
          kind: "video",
          media: makeMediaPreview({
            name: "clip.mp4",
            media_url: "/media/clip.mp4",
            mime_type: "video/mp4",
          }),
          versionID: undefined,
          versions: undefined,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onFadeAudio={(target) => requested.push(target)}
      />,
    );
    await flushMicrotasks(2);
    expect(videoView.queryTestID("viewer-audio-fade-button")).toBeNull();
    await videoView.unmount();
  });
});

describe("useCanvasAudioFade controller", () => {
  test("closes viewer before opening, blocks missing source bounds without IPC, guards re-entry, and isolates stale responses across project switch", async () => {
    const events: string[] = [];
    const notices: Array<{ text: string; durationMs?: number }> = [];
    const focused: string[] = [];
    let submitResolve!: (job: JobSummary) => void;
    const submitSpy = spyOn(MediaJobs, "submitAudioFade").mockImplementation(
      (req: SubmitAudioFadeRequest) => {
        events.push(`submit:${req.project_id}:${req.source_asset_id}:${req.fade_in_ms}-${req.fade_out_ms}`);
        return new Promise<JobSummary>((resolve) => {
          submitResolve = resolve;
        });
      },
    );

    const record = makeAudioRecord({ positionX: 160, positionY: 90, width: 260, height: 64 });
    canvasStore.getState().applySnapshot(
      {
        project: makeProject({ id: "proj-1" }),
        nodes: [record],
        groups: [],
      },
      1,
    );

    let latestController!: ReturnType<typeof useCanvasAudioFade>;
    const latestTarget: { current: AudioFadeTarget | null } = { current: null };

    function Harness({ projectID }: { projectID: string }) {
      const [target, setTarget] = useState<AudioFadeTarget | null>(null);
      latestTarget.current = target;
      const flow = useRef(null);
      latestController = useCanvasAudioFade({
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
      return <div data-testid="fade-state">{target ? target.sourceAssetID : "closed"}</div>;
    }

    try {
      const view = await render(<Harness projectID="proj-1" />);
      events.length = 0;
      await act(async () => {
        latestController.openFromViewer({
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-history-v1",
          media: audioMediaFor(1),
        });
      });
      expect(events.slice(0, 2)).toEqual(["closeViewer", "setTarget"]);

      let firstPromise!: Promise<void>;
      await act(async () => {
        firstPromise = latestController.commit({
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-history-v1",
          fadeInMs: 500,
          fadeOutMs: 1000,
        });
        await latestController.commit({
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-history-v1",
          fadeInMs: 500,
          fadeOutMs: 1000,
        });
      });
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy.mock.calls[0]![0]).toEqual({
        project_id: "proj-1",
        source_node_id: "aud-1",
        source_asset_id: "asset-history-v1",
        fade_in_ms: 500,
        fade_out_ms: 1000,
        source_bounds: { x: 160, y: 90, width: 260, height: 64, valid: true },
      });

      await act(async () => {
        submitResolve({
          id: "job-fade-1",
          project_id: "proj-1",
          operation: "audio_fade",
          status: "queued",
          progress: 0,
          source_node_id: "aud-1",
          source_node_name: "旁白音轨",
          source_node_kind: "audio",
          source_asset_id: "asset-history-v1",
          created_at: 100,
          updated_at: 100,
        });
        await firstPromise;
      });
      expect(view.byTestID("fade-state").textContent).toBe("closed");
      expect(notices).toEqual([
        {
          text: "已将「旁白音轨」加入淡入淡出队列",
          durationMs: AUDIO_FADE_NOTICE_DURATION_MS,
        },
      ]);
      expect(focused).toEqual(["aud-1"]);

      // Missing source bounds MUST throw without sending valid: false request
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-1" }),
          nodes: [record],
          groups: [],
        },
        2,
      );
      await act(async () => {
        latestController.openFromNode("aud-1");
      });
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-1" }),
          nodes: [],
          groups: [],
        },
        3,
      );
      let missingBoundsError: unknown;
      await act(async () => {
        try {
          await latestController.commit({
            sourceNodeID: "aud-1",
            sourceAssetID: "asset-aud-1",
            fadeInMs: 500,
            fadeOutMs: 0,
          });
        } catch (cause) {
          missingBoundsError = cause;
        }
      });
      expect(missingBoundsError).toBeInstanceOf(Error);
      expect(submitSpy).toHaveBeenCalledTimes(1);

      // Delayed submit response from proj-1 must NOT close a newly opened workbench on proj-2 or emit notices
      const record2 = makeAudioRecord({ id: "aud-2", currentAssetID: "asset-aud-2" });
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-1" }),
          nodes: [record],
          groups: [],
        },
        4,
      );
      await act(async () => {
        latestController.openFromNode("aud-1");
      });
      let stalePromise!: Promise<void>;
      await act(async () => {
        stalePromise = latestController.commit({
          sourceNodeID: "aud-1",
          sourceAssetID: "asset-aud-1",
          fadeInMs: 500,
          fadeOutMs: 0,
        });
      });
      await view.rerender(<Harness projectID="proj-2" />);
      expect(view.byTestID("fade-state").textContent).toBe("closed");
      canvasStore.getState().applySnapshot(
        {
          project: makeProject({ id: "proj-2" }),
          nodes: [record2],
          groups: [],
        },
        5,
      );
      await act(async () => {
        latestController.openFromNode("aud-2");
      });
      expect(view.byTestID("fade-state").textContent).toBe("asset-aud-2");

      await act(async () => {
        submitResolve({
          id: "job-stale",
          project_id: "proj-1",
          operation: "audio_fade",
          status: "queued",
          progress: 0,
          source_node_id: "aud-1",
          source_node_name: "旁白音轨",
          source_node_kind: "audio",
          source_asset_id: "asset-aud-1",
          created_at: 101,
          updated_at: 101,
        });
        await stalePromise;
      });
      expect(view.byTestID("fade-state").textContent).toBe("asset-aud-2");
      expect(notices).toHaveLength(1);
      expect(focused).toHaveLength(1);
      await view.unmount();
    } finally {
      submitSpy.mockRestore();
    }
  });

  test("closes AudioFadeModal through Canvas source-node deletion cleanup and drops late in-flight submit responses", async () => {
    const project = makeProject({ name: "删除清理测试", node_count: 2 });
    const srcNode = makeAudioRecord({ id: "aud-src", currentAssetID: "asset-src" });
    const otherNode = makeAudioRecord({
      id: "aud-other",
      currentAssetID: "asset-other",
      positionX: 520,
      positionY: 90,
    });
    let serverNodes: CanvasNode[] = [srcNode, otherNode];
    let resolveStaleSubmit!: (job: JobSummary) => void;
    let submitCalls = 0;

    const backend = createWorkspaceBackend({
      project,
      nodes: serverNodes,
      handle: async (method) => {
        if (method === "Projects.GetCanvas") {
          return {
            project: structuredClone(project),
            nodes: structuredClone(serverNodes),
            groups: [],
          };
        }
        if (method === "MediaJobs.SubmitAudioFade") {
          submitCalls += 1;
          return new Promise<JobSummary>((resolve) => {
            resolveStaleSubmit = resolve;
          });
        }
        return undefined;
      },
    });

    const openFadeForNode = async (
      view: Awaited<ReturnType<typeof mountWorkspace>>,
      nodeID: string,
    ) => {
      const card = document.querySelector<HTMLElement>(`[data-id="${nodeID}"] .node-main-card`);
      if (!card) throw new Error(`node card not rendered: ${nodeID}`);
      await act(async () => {
        card.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: 200,
            clientY: 160,
          }),
        );
      });
      await waitFor(() => Boolean(view.queryTestID("node-context-fade-audio")), "fade menu item");
      await click(view.byTestID("node-context-fade-audio"));
      await waitFor(() => Boolean(view.queryTestID("audio-fade-modal")), "audio fade modal open");
    };

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(
      () => Boolean(document.querySelector('[data-id="aud-src"] .node-main-card')),
      "source audio card rendered",
    );

    await openFadeForNode(view, "aud-src");
    await click(view.byTestID("audio-fade-in-preset-1000"));
    await click(view.byTestID("audio-fade-confirm"));
    await waitFor(() => submitCalls === 1, "submit started");

    // Trigger Canvas onNodeDeleted -> closeMatchingNodeUI -> clearDerivedMediaMatchingRef -> audioFade.clearMatching
    serverNodes = [otherNode];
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

    // Re-open on another audio node so we can also confirm late resolution does not close/pollute new modal state
    await openFadeForNode(view, "aud-other");
    await click(view.byTestID("audio-fade-in-preset-500"));

    await act(async () => {
      resolveStaleSubmit({
        id: "job-fade-stale",
        project_id: project.id,
        operation: "audio_fade",
        status: "queued",
        progress: 0,
        source_node_id: "aud-src",
        source_node_name: "旁白音轨",
        source_node_kind: "audio",
        source_asset_id: "asset-src",
        created_at: 100,
        updated_at: 100,
      });
    });
    await flushMicrotasks(4);

    expect(view.queryTestID("audio-fade-modal")).not.toBeNull();
    expect(view.byTestID("audio-fade-handle-in").getAttribute("aria-valuenow")).toBe("500");
    expect(view.queryTestID("canvas-notice")).toBeNull();
    expect(view.queryTestID("canvas-error")).toBeNull();
    await view.unmount();
  });
});

describe("unified task list audio_fade registration", () => {
  test("displays localized audio_fade operation, progress, cancel, and completion notice without locking source audio node", async () => {
    const project = makeProject({ name: "音频淡入淡出队列", node_count: 1 });
    const srcNode = makeAudioRecord({ id: "aud-src", currentAssetID: "asset-src" });
    const outNode = makeCanvasNode({
      node: makeNode({
        id: "aud-out",
        project_id: project.id,
        name: "旁白音轨 · 淡入淡出",
        type: "audio",
        media: audioMediaFor(2),
      }),
      x: 460,
      y: 90,
      width: 224,
      height: 64,
    });
    let serverNodes: CanvasNode[] = [srcNode];
    const runningJob = makeLocalMediaJob({
      id: "job-audio-fade",
      project_id: project.id,
      operation: "audio_fade",
      status: "running",
      progress: 0.45,
      source_node_id: "aud-src",
      source_node_name: "旁白音轨",
      source_node_kind: "audio",
      source_asset_id: "asset-src",
      created_at: 300,
      updated_at: 1000,
    });
    const cancelJob = makeLocalMediaJob({
      id: "job-audio-cancel",
      project_id: project.id,
      operation: "audio_fade",
      status: "queued",
      progress: 0,
      source_node_id: "aud-src",
      source_node_name: "旁白音轨",
      source_node_kind: "audio",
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
          expect(args).toEqual(["job-audio-cancel"]);
          return { ...cancelJob, status: "cancelled", updated_at: 1100, finished_at: 1100 };
        }
        return undefined;
      },
    });

    const view = await mountWorkspace({ mygo: backend.mygo, project });
    await waitFor(() => Boolean(document.querySelector('[data-id="aud-src"]')), "source audio node");

    // Local audio_fade job must NOT lock source audio node
    expect(document.querySelector('[data-id="aud-src"] [data-task-locked="true"]')).toBeNull();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("local-job-item-job-audio-fade")), "fade row");
    const row = view.byTestID("local-job-item-job-audio-fade");
    expect(row.textContent).toContain("音频淡入淡出");
    expect(row.textContent).toContain("处理中 · 45%");

    await click(view.byTestID("local-job-cancel-job-audio-cancel"));
    await flushMicrotasks(3);
    expect(view.byTestID("task-list-recent").textContent).toContain("音频淡入淡出");

    serverNodes = [srcNode, outNode];
    await act(async () => {
      backend.emit("localMediaJobEvent", {
        ...runningJob,
        status: "succeeded",
        progress: 1,
        output_node_id: "aud-out",
        output_node_name: "旁白音轨 · 淡入淡出",
        output_node_kind: "audio",
        updated_at: 1200,
        finished_at: 1200,
      });
    });
    await waitFor(
      () => view.queryTestID("canvas-notice")?.textContent?.includes("音频淡入淡出完成") ?? false,
      "audio fade completion notice",
    );
    expect(view.byTestID("canvas-notice").textContent).toContain("旁白音轨 · 淡入淡出");
    await view.unmount();
  });
});
