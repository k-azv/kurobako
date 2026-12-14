import { act, createRef } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { ConfigOverwriteDialog } from "@/components/shared/ConfigOverwriteDialog";
import { MediaAssetVisual, VersionVisual } from "@/components/shared/MediaAssetVisual";
import { VersionDeleteDialog, VersionSwitchDialog } from "@/components/shared/VersionSwitchDialog";
import { MediaExportFeedback } from "@/components/shared/MediaExportFeedback";
import { NodeNameControl, NodeNameContext } from "@/components/shared/NodeNameControl";
import { VolumeControl } from "@/components/shared/VolumeControl";
import { TaskAbandonDialog } from "@/components/tasks/TaskAbandonDialog";
import { TaskActionErrorNotice, TaskFailureGuidance } from "@/components/tasks/TaskFeedback";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type { TaskSummary } from "@/mygo";
import { createStore } from "zustand/vanilla";
import { flushMicrotasks, render } from "./helpers/dom";
import { makeMediaPreview, makeTaskSummary, makeVersion } from "./helpers/factories";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const task = (over: Partial<TaskSummary> = {}) =>
  makeTaskSummary({
    id: "task-1",
    node_id: "node-1",
    model_id: "model-1",
    status: "running",
    ...over,
  });

describe("shared component bilingual rendering and live locale updates", () => {
  test("ConfigOverwriteDialog renders localized sections, plurals, and aria labels across locales", async () => {
    setLocaleForTest("en");
    const longPreview = {
      sourceLabel: "Version V2",
      beforeModel: {
        providerID: "provider-a",
        providerLabel: "Provider A",
        modelID: "model-a",
        modelLabel: "Model A",
        inputMode: "text-to-image",
        inputModeLabel: "Text to Image",
      },
      afterModel: {
        providerID: "provider-b",
        providerLabel: "Provider B",
        modelID: "model-b",
        modelLabel: "Model B",
        inputMode: "reference",
        inputModeLabel: "Reference to Image",
      },
      modelChanged: true,
      promptBefore: "",
      promptAfter: "Incoming prompt",
      promptChanged: true,
      changedParameterKeys: ["duration", "resolution"],
      preservedWireCount: 2,
      replaced: [
        {
          key: "r1",
          assetID: "a1",
          blobID: "b1",
          name: "Old asset",
          kind: "image",
          role: "reference",
        },
      ],
      added: [
        {
          key: "a1",
          assetID: "a2",
          blobID: "b2",
          name: "New asset",
          kind: "video",
          role: "first_frame",
        },
      ],
      skipped: [
        {
          key: "s1",
          assetID: "",
          blobID: "",
          name: "Text input",
          kind: "text",
          role: "reference",
          reason: "unwired_text" as const,
        },
      ],
    };
    const view = await render(
      <ConfigOverwriteDialog preview={longPreview} onCancel={() => {}} onConfirm={() => {}} />,
    );
    const dialog = view.byTestID("config-overwrite-dialog");
    expect(dialog.textContent).toContain("Overwrite current config?");
    expect(dialog.textContent).toContain("Applying Version V2 will replace the current config");
    expect(dialog.textContent).toContain("Model & Input Mode");
    expect(dialog.textContent).toContain("Input mode: Text to Image");
    expect(dialog.textContent).toContain("Current");
    expect(dialog.textContent).toContain("Empty prompt");
    expect(dialog.textContent).toContain("After");
    expect(dialog.textContent).toContain("2 parameters will be updated");
    expect(dialog.textContent).toContain("Replace independent assets");
    expect(dialog.textContent).toContain("Add independent assets");
    expect(dialog.textContent).toContain("Skipped inputs");
    expect(dialog.textContent).toContain("Unlinked text");
    expect(dialog.textContent).toContain("Keep current canvas links (2)");
    expect(dialog.textContent).toContain("Overwrite & Apply");
    expect(dialog.textContent).toContain("Image · Reference");
    expect(dialog.textContent).toContain("Video · First Frame");
    expect(dialog.querySelector('[aria-label="Config changes summary"]')).not.toBeNull();

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(dialog.textContent).toContain("覆盖当前配置？");
    expect(dialog.textContent).toContain("应用Version V2会改写当前配置");
    expect(dialog.textContent).toContain("模型与输入模式");
    expect(dialog.textContent).toContain("输入模式：Text to Image");
    expect(dialog.textContent).toContain("空提示词");
    expect(dialog.textContent).toContain("2 项参数将更新");
    expect(dialog.textContent).toContain("保留当前画布连线（2 条）");
    expect(dialog.textContent).toContain("覆盖并应用");
    expect(dialog.querySelector('[aria-label="配置变更摘要"]')).not.toBeNull();
    await view.unmount();

    const viewOne = await render(
      <ConfigOverwriteDialog
        preview={{
          ...longPreview,
          changedParameterKeys: ["duration"],
          preservedWireCount: 1,
          replaced: [],
          added: [],
          skipped: [],
        }}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    await act(async () => {
      setLocaleForTest("en");
    });
    const dialogOne = viewOne.byTestID("config-overwrite-dialog");
    expect(dialogOne.textContent).toContain("1 parameter will be updated");
    expect(dialogOne.textContent).toContain("Keep current canvas link (1)");
  });

  test("VersionSwitchDialog and VersionDeleteDialog localize chrome and update on locale switch", async () => {
    setLocaleForTest("en");
    const anchorRef = createRef<HTMLDivElement>();
    const version = makeVersion({ version_number: 2 });
    const switchView = await render(
      <>
        <div ref={anchorRef} />
        <VersionSwitchDialog
          anchorRef={anchorRef}
          version={version}
          onClose={() => {}}
          onPreviewApply={async () => ({
            basis: { revision: 0, wires: [] },
            preview: null,
            versionNumber: 2,
          })}
          onConfirm={async () => ({ apply: null })}
          onRetryApply={async () => ({ status: "applied", message: "" })}
          onRetryCanvasReload={async () => ({ status: "applied", message: "" })}
        />
      </>,
    );
    const switchDialog = switchView.byTestID("version-switch-dialog");
    expect(switchDialog.textContent).toContain("Switch to Version V2");
    expect(switchDialog.textContent).toContain("Also apply this version's config");
    expect(switchDialog.textContent).toContain("Switch Version");
    expect(switchDialog.textContent).toContain("Cancel");

    const deleteView = await render(
      <>
        <div ref={anchorRef} />
        <VersionDeleteDialog
          anchorRef={anchorRef}
          version={version}
          kind="image"
          onClose={() => {}}
          onConfirm={async () => ({ remaining: [], collapsed: true })}
        />
      </>,
    );
    const deleteDialog = deleteView.byTestID("version-delete-dialog");
    expect(deleteDialog.textContent).toContain("Delete Version V2");
    expect(deleteDialog.textContent).toContain(
      "Removes only this generation version entry; the project asset itself is kept",
    );
    expect(deleteDialog.textContent).toContain("Delete Version");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(switchDialog.textContent).toContain("切换至版本 V2");
    expect(switchDialog.textContent).toContain("同时应用此版本配置");
    expect(switchDialog.textContent).toContain("确认切换");
    expect(deleteDialog.textContent).toContain("删除版本 V2");
    expect(deleteDialog.textContent).toContain("仅移除此生成版本记录，本项目素材本体仍会保留");
    expect(deleteDialog.textContent).toContain("删除版本");
  });

  test("MediaAssetVisual and VersionVisual localize fallback labels and alt text", async () => {
    setLocaleForTest("en");
    const placeholder = await render(<MediaAssetVisual kind="image" />);
    expect(placeholder.container.textContent).toContain("No media");
    const image = await render(
      <MediaAssetVisual kind="image" media={makeMediaPreview({ media_url: "/a.png", name: "" })} />,
    );
    expect(image.container.querySelector("img")?.getAttribute("alt")).toBe("Image asset");
    const video = await render(
      <MediaAssetVisual kind="video" media={makeMediaPreview({ media_url: "/v.mp4", name: "" })} />,
    );
    expect(video.container.querySelector("video")?.getAttribute("aria-label")).toBe("Video asset");
    const version = await render(
      <VersionVisual
        kind="video"
        version={makeVersion({
          version_number: 2,
          media: makeMediaPreview({ media_url: "/v2.mp4", name: "" }),
        })}
      />,
    );
    expect(version.container.querySelector("video")?.getAttribute("aria-label")).toBe(
      "Version V2",
    );

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(placeholder.container.textContent).toContain("空媒体");
    expect(image.container.querySelector("img")?.getAttribute("alt")).toBe("图片素材");
    expect(version.container.querySelector("video")?.getAttribute("aria-label")).toBe(
      "版本 V2",
    );
  });

  test("MediaExportFeedback renders all four states in both locales", async () => {
    setLocaleForTest("en");
    const source = { kind: "asset" as const, id: "asset-1" };
    const choosing = await render(
      <MediaExportFeedback
        state={{ status: "choosing", source, fileName: "shot.png" }}
        placement="viewer"
      />,
    );
    expect(choosing.container.textContent).toContain("Choosing save location: shot.png");
    const saved = await render(
      <MediaExportFeedback
        state={{
          status: "saved",
          receipt: { source, fileName: "", path: "/tmp/out.png" },
        }}
        placement="canvas"
      />,
    );
    expect(saved.container.textContent).toContain("Saved");
    const failed = await render(
      <MediaExportFeedback
        state={{
          status: "failed",
          source,
          fileName: "shot.png",
          path: "/tmp/shot.png",
          message: "Permission denied",
        }}
        placement="viewer"
      />,
    );
    expect(failed.container.textContent).toContain("Save as failed: Permission denied");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(choosing.container.textContent).toContain("正在选择保存位置：shot.png");
    expect(saved.container.textContent).toContain("已保存");
    expect(failed.container.textContent).toContain("另存为失败：Permission denied");
  });

  test("NodeNameControl, VolumeControl, and MarkdownPreview update aria labels and copy on locale switch", async () => {
    setLocaleForTest("en");
    const editorStore = createStore(() => ({ editor: null }));
    const name = await render(
      <NodeNameContext
        value={{
          editorStore,
          nameFor: () => undefined,
          beginRename: () => {},
          closeRename: () => {},
          saveRename: async () => true,
        }}
      >
        <NodeNameControl nodeID="node-a" name="Image 1" />
      </NodeNameContext>,
    );
    const trigger = name.byTestID("node-name-label-floating-node-a");
    expect(trigger.getAttribute("aria-label")).toBe("Rename node Image 1");

    const volume = await render(<VolumeControl variant="horizontal" testID="vol" />);
    expect(volume.byTestID("vol-mute").getAttribute("aria-label")).toBe("Mute");
    expect(volume.byTestID("vol-popover").getAttribute("aria-label")).toBe("Playback volume");
    expect(volume.byTestID("vol-value").textContent).toBe("50%");

    const markdown = await render(<MarkdownPreview source=" " />);
    expect(markdown.container.textContent).toContain("Double-click to edit");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(trigger.getAttribute("aria-label")).toBe("重命名节点 Image 1");
    expect(volume.byTestID("vol-mute").getAttribute("aria-label")).toBe("静音");
    expect(volume.byTestID("vol-popover").getAttribute("aria-label")).toBe("播放音量");
    expect(markdown.container.textContent).toContain("双击编辑正文");
  });

  test("TaskAbandonDialog, TaskActionErrorNotice, and TaskFailureGuidance switch live", async () => {
    setLocaleForTest("en");
    const abandon = await render(
      <TaskAbandonDialog
        open
        task={task({ node_kind: "video", model_id: "video-model" })}
        onClose={() => {}}
        onRefresh={async () => ({})}
        onConfirm={async () => ({})}
      />,
    );
    await flushMicrotasks();
    const dialog = abandon.byTestID("task-abandon-dialog");
    expect(dialog.textContent).toContain("Abandon tracking this task?");
    expect(dialog.textContent).toContain(
      "This only unlocks the node and stops local tracking. The remote task may continue running and incur charges",
    );
    expect(dialog.textContent).toContain("Latest status");
    expect(dialog.textContent).toContain("Recheck Status First");
    expect(dialog.textContent).toContain("Abandon Tracking");
    expect(dialog.textContent).toContain("Back");

    const failure = { action: "cancel" as const, message: "busy" };
    const notice = await render(
      <TaskActionErrorNotice
        task={task({
          status: "queued",
          supports_cancel: true,
          remote_task_id: "remote-1",
        })}
        failure={failure}
        onRetry={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(notice.byTestID("task-action-error-task-1").textContent).toContain(
      "Cancel failed: busy",
    );
    expect(notice.byTestID("task-action-error-retry-task-1").textContent).toBe("Retry Cancel");
    expect(
      notice.byTestID("task-action-error-dismiss-task-1").getAttribute("aria-label"),
    ).toBe("Dismiss Cancel error");

    const guidance = await render(
      <TaskFailureGuidance
        task={task({ status: "failed", error_code: "auth_failed" })}
        onEditConfig={() => {}}
        onOpenProviders={() => {}}
      />,
    );
    expect(guidance.byTestID("task-failure-guidance-task-1").getAttribute("aria-label")).toBe(
      "Generation failure recovery suggestions",
    );
    expect(guidance.byTestID("task-failure-guidance-task-1").textContent).toContain(
      "Check the provider API key and connection settings, then resubmit",
    );
    expect(guidance.byTestID("task-failure-providers-task-1").textContent).toBe("Open Providers");

    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(dialog.textContent).toContain("放弃跟踪生成任务？");
    expect(dialog.textContent).toContain("最新状态");
    expect(dialog.textContent).toContain("先重新查询状态");
    expect(notice.byTestID("task-action-error-task-1").textContent).toContain("取消失败：busy");
    expect(notice.byTestID("task-action-error-retry-task-1").textContent).toBe("重试取消");
    expect(guidance.byTestID("task-failure-guidance-task-1").textContent).toContain(
      "检查服务商的 API Key 与连接信息后重新提交",
    );
    expect(guidance.byTestID("task-failure-providers-task-1").textContent).toBe("打开服务商");
  });
});
