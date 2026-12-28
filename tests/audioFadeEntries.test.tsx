import { afterEach, describe, expect, test } from "bun:test";
import { act, type ComponentProps } from "react";
import type { AudioFadeTarget } from "@/components/shared/audioFade";
import { menuPointAnchor } from "@/components/ui/menu";
import { CanvasContextMenu } from "@/features/canvas/CanvasContextMenu";
import { NodeActionBar } from "@/features/canvas/NodeActionBar";
import type { CanvasFlowNode } from "@/features/canvas/nodes/NodeFrame";
import { canvasStore } from "@/features/canvas/canvasStore";
import { MediaViewer } from "@/features/media/MediaViewer";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { CanvasNode, NodeVersion, TaskSummary } from "@/mygo";
import { createWorkspaceBackend, mountWorkspace } from "./helpers/coordinators";
import { cleanupDom, click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import {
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

describe("audio fade dual entry points", () => {
  test("canvas NodeActionBar exposes fade-audio inside Edit dropdown while slimmed context menu preserves source info", async () => {
    setLocaleForTest("zh-Hans");
    const faded: string[] = [];
    const audioFlowNode = (record: CanvasNode, taskLocked = false): CanvasFlowNode =>
      ({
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
      }) as CanvasFlowNode;

    const record = makeAudioRecord();
    const view = await render(
      <NodeActionBar
        node={audioFlowNode(record, true)}
        anchor={{
          nodeID: record.node.id,
          type: "audio",
          x: 160,
          y: 120,
          width: 260,
          height: 64,
          right: 420,
          bottom: 184,
          centerX: 290,
          centerY: 152,
          nameTop: 97,
          bottomHudInset: 72,
        }}
        configurationNode={null}
        exportBusy={false}
        onPreview={noop}
        onExport={noop}
        onOpenImageEdit={noop}
        onTrimVideo={noop}
        onSpeedVideo={noop}
        onMuxAudio={noop}
        onOverlayText={noop}
        onWatermarkVideo={noop}
        onFadeAudio={(nodeID) => faded.push(nodeID)}
        onExtractFrame={noop}
        getVideoTimeMs={() => 0}
      />,
    );
    await click(view.byTestID("node-action-bar-edit"));
    await waitFor(
      () => Boolean(view.queryTestID("node-action-bar-fade-audio")),
      "audio fade action bar item opened",
    );
    const fadeItem = view.byTestID("node-action-bar-fade-audio");
    expect(fadeItem.textContent).toContain("音频淡入淡出");
    expect(fadeItem.hasAttribute("data-disabled")).toBe(false);
    await click(fadeItem);
    expect(faded).toEqual(["aud-1"]);
    await view.unmount();

    const derivedView = await render(
      <CanvasContextMenu
        {...menuBaseProps}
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
    expect(derivedView.queryTestID("node-context-fade-audio")).toBeNull();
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

    const editBtn = view.byTestID<HTMLButtonElement>("viewer-edit-button");
    expect(editBtn.disabled).toBe(false);
    await click(editBtn);
    await waitFor(() => Boolean(view.queryTestID("viewer-edit-fade-audio")), "edit menu open");
    await click(view.byTestID("viewer-edit-fade-audio"));
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({
      sourceNodeID: "aud-1",
      sourceAssetID: "asset-v1",
      media: audioMediaFor(1),
    });

    const stage = view.byTestID("media-viewer-stage");
    await act(async () => {
      stage.focus();
    });
    await pressKey(stage, "F10", { shiftKey: true });
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-edit")), "stage menu opened");
    const editSubTrigger = view.byTestID("viewer-stage-edit");
    await act(async () => {
      editSubTrigger.focus();
    });
    await pressKey(editSubTrigger, "ArrowRight");
    await waitFor(() => Boolean(view.queryTestID("viewer-stage-fade-audio")), "edit submenu open");
    const stageFade = view.byTestID("viewer-stage-fade-audio");
    expect(stageFade.textContent).toContain("音频淡入淡出");
    await click(stageFade);
    expect(requested).toHaveLength(2);
    expect(requested[1]?.sourceAssetID).toBe("asset-v1");

    await click(view.byTestID("viewer-grid-toggle"));
    await waitFor(() => Boolean(view.queryTestID("media-viewer-grid")), "grid view entered");
    expect(view.queryTestID("viewer-edit-button")).toBeNull();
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
    expect(standalone.queryTestID("viewer-edit-button")).toBeNull();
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
    expect(videoView.queryTestID("viewer-edit-button")).toBeNull();
    await videoView.unmount();
  });
});

describe("audio fade source-node deletion cleanup", () => {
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
    let resolveStaleSubmit!: (task: TaskSummary) => void;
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
        if (method === "Tasks.SubmitAudioFade") {
          submitCalls += 1;
          return new Promise<TaskSummary>((resolve) => {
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
      await act(async () => {
        canvasStore.getState().selectOnlyNode(nodeID);
      });
      await waitFor(
        () => view.queryTestID("node-action-bar")?.dataset.nodeId === nodeID,
        "audio action bar visible",
      );
      await click(view.byTestID("node-action-bar-edit"));
      await waitFor(
        () => Boolean(view.queryTestID("node-action-bar-fade-audio")),
        "fade menu item",
      );
      await click(view.byTestID("node-action-bar-fade-audio"));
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

    // Trigger Canvas onNodeDeleted -> closeMatchingNodeUI -> clearDerivedMediaMatchingRef -> submission.clearMatching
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
      resolveStaleSubmit(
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
    const runningTask = makeDerivedTask({
      id: "job-audio-fade",
      project_id: project.id,
      operation: "audio_fade",
      node_kind: "audio",
      status: "running",
      progress: 0.45,
      source_node_id: "aud-src",
      allowed_actions: ["cancel"],
      created_at: 300,
      updated_at: 1000,
    });
    const cancelTask = makeDerivedTask({
      id: "job-audio-cancel",
      project_id: project.id,
      operation: "audio_fade",
      node_kind: "audio",
      status: "queued",
      progress: 0,
      source_node_id: "aud-src",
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
          expect(args).toEqual(["job-audio-cancel"]);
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
    await waitFor(() => Boolean(document.querySelector('[data-id="aud-src"]')), "source audio node");

    expect(document.querySelector('[data-id="aud-src"] [data-task-locked="true"]')).toBeNull();

    await click(view.byTestID("task-list-trigger"));
    await waitFor(() => Boolean(view.queryTestID("task-item-job-audio-fade")), "fade row");
    const row = view.byTestID("task-item-job-audio-fade");
    expect(row.textContent).toContain("音频淡入淡出");
    expect(row.textContent).toContain("生成中 · 45%");

    await click(view.byTestID("task-action-cancel-job-audio-cancel"));
    await flushMicrotasks(3);
    expect(view.byTestID("task-list-recent").textContent).toContain("音频淡入淡出");

    serverNodes = [srcNode, outNode];
    serverTasks = serverTasks.map((item) =>
      item.id === runningTask.id
        ? {
            ...item,
            status: "succeeded",
            progress: 1,
            allowed_actions: [],
            output_node_id: "aud-out",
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
      () => view.queryTestID("canvas-notice")?.textContent?.includes("音频淡入淡出完成") ?? false,
      "audio fade completion notice",
    );
    expect(view.byTestID("canvas-notice").textContent).toContain("旁白音轨 · 淡入淡出");
    await view.unmount();
  });
});
