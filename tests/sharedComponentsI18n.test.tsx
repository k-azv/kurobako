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
import { makeMediaPreview, makeTaskSummary, makeTaskUnit, makeVersion } from "./helpers/factories";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const CJK = /[一-鿿]/;
const noop = () => {};

async function switchLocale(locale: "en" | "zh-Hans"): Promise<void> {
  await act(async () => {
    setLocaleForTest(locale);
  });
}

function expectText(node: Element | null, ...fragments: string[]): void {
  const text = node?.textContent ?? "";
  for (const fragment of fragments) expect(text).toContain(fragment);
}

function expectAttr(node: Element | null, name: string, value: string): void {
  expect(node?.getAttribute(name)).toBe(value);
}

const task = (over: Partial<TaskSummary> = {}) =>
  makeTaskSummary({ id: "task-1", node_id: "node-1", model_id: "model-1", status: "running", ...over });

const assetItem = (key: string, name: string, kind: string, role: string) => ({
  key, assetID: key, blobID: `blob-${key}`, name, kind, role,
});

const longPreview = {
  sourceLabel: "Version V2",
  beforeModel: { providerID: "provider-a", providerLabel: "Provider A", modelID: "model-a", modelLabel: "Model A", inputMode: "text-to-image", inputModeLabel: "Text to Image" },
  afterModel: { providerID: "provider-b", providerLabel: "Provider B", modelID: "model-b", modelLabel: "Model B", inputMode: "reference", inputModeLabel: "Reference to Image" },
  modelChanged: true,
  promptBefore: "",
  promptAfter: "Incoming prompt",
  promptChanged: true,
  changedParameterKeys: ["duration", "resolution"],
  preservedWireCount: 2,
  replaced: [assetItem("r1", "Old asset", "image", "reference")],
  added: [assetItem("a1", "New asset", "video", "first_frame")],
  skipped: [{ key: "s1", assetID: "", blobID: "", name: "Text input", kind: "text", role: "reference", reason: "unwired_text" as const }],
};

describe("shared component bilingual rendering and live locale updates", () => {
  test("ConfigOverwriteDialog localizes sections, plurals, and aria label live", async () => {
    setLocaleForTest("en");
    const view = await render(<ConfigOverwriteDialog preview={longPreview} onCancel={noop} onConfirm={noop} />);
    const dialog = view.byTestID("config-overwrite-dialog");
    expectText(dialog, "Overwrite current config?", "Applying Version V2 will replace the current config", "Empty prompt", "2 parameters will be updated", "Unlinked text", "Keep current canvas links (2)", "Image · Reference", "Video · First Frame");
    expect(dialog.querySelector('[aria-label="Config changes summary"]')).not.toBeNull();
    expect(dialog.textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expectText(dialog, "覆盖当前配置？", "应用Version V2会改写当前配置", "空提示词", "2 项参数将更新", "保留当前画布连线（2 条）");
    expect(dialog.querySelector('[aria-label="配置变更摘要"]')).not.toBeNull();
    await view.unmount();
    await switchLocale("en");
    const singlePreview = { ...longPreview, changedParameterKeys: ["duration"], preservedWireCount: 1, replaced: [], added: [], skipped: [] };
    const single = await render(<ConfigOverwriteDialog preview={singlePreview} onCancel={noop} onConfirm={noop} />);
    expectText(single.byTestID("config-overwrite-dialog"), "1 parameter will be updated", "Keep current canvas link (1)");
  });

  test("ConfigOverwriteDialog shows abnormal target model status even when model is unchanged", async () => {
    setLocaleForTest("en");
    const preview = {
      ...longPreview,
      modelChanged: false,
      promptChanged: false,
      changedParameterKeys: [],
      afterModel: {
        ...longPreview.beforeModel,
        modelStatus: "disabled",
      },
    };
    const view = await render(
      <ConfigOverwriteDialog preview={preview} onCancel={noop} onConfirm={noop} />,
    );
    const badge = view.byTestID("config-overwrite-model-status");
    expect(badge.textContent).toBe("Disabled");
    await view.unmount();
  });

  test("VersionSwitchDialog and VersionDeleteDialog localize chrome live", async () => {
    setLocaleForTest("en");
    const anchorRef = createRef<HTMLDivElement>();
    const version = makeVersion({ version_number: 2 });
    const switchView = await render(
      <>
        <div ref={anchorRef} />
        <VersionSwitchDialog anchorRef={anchorRef} version={version} onClose={noop}
          onPreviewApply={async () => ({ basis: { revision: 0, wire_signature: "[]" }, preview: null, versionNumber: 2 })}
          onConfirm={async () => ({ apply: null })}
          onRetryApply={async () => ({ status: "applied", message: "" })}
          onRetryCanvasReload={async () => ({ status: "applied", message: "" })} />
      </>,
    );
    const switchDialog = switchView.byTestID("version-switch-dialog");
    expectText(switchDialog, "Switch to Version V2", "Also apply this version's config", "Switch Version");
    expect(switchDialog.textContent).not.toMatch(CJK);
    const deleteView = await render(
      <>
        <div ref={anchorRef} />
        <VersionDeleteDialog anchorRef={anchorRef} version={version} kind="image" onClose={noop}
          onConfirm={async () => ({ remaining: [], collapsed: true })} />
      </>,
    );
    const deleteDialog = deleteView.byTestID("version-delete-dialog");
    expectText(deleteDialog, "Delete Version V2", "Delete Version");
    expect(deleteDialog.textContent).not.toMatch(CJK);
    await switchLocale("zh-Hans");
    expectText(switchDialog, "切换至版本 V2", "同时应用此版本配置", "确认切换");
    expectText(deleteDialog, "删除版本 V2", "仅移除此生成版本记录，本项目素材本体仍会保留", "删除版本");
  });

  test("MediaAssetVisual and VersionVisual localize fallback labels and alt text", async () => {
    const originalObserver = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
    try {
      setLocaleForTest("en");
      const placeholder = await render(<MediaAssetVisual kind="image" />);
      const image = await render(<MediaAssetVisual kind="image" media={makeMediaPreview({ media_url: "/a.png", name: "" })} />);
      const video = await render(<MediaAssetVisual kind="video" media={makeMediaPreview({ media_url: "/v.mp4", name: "" })} />);
      const version = await render(<VersionVisual kind="video" version={makeVersion({ version_number: 2, media: makeMediaPreview({ media_url: "/v2.mp4", name: "" }) })} />);
      expectText(placeholder.container, "No media");
      expectAttr(image.container.querySelector("img"), "alt", "Image asset");
      expectAttr(video.container.querySelector("video"), "aria-label", "Video asset");
      expectAttr(version.container.querySelector("video"), "aria-label", "Version V2");
      await switchLocale("zh-Hans");
      expectText(placeholder.container, "空媒体");
      expectAttr(image.container.querySelector("img"), "alt", "图片素材");
      expectAttr(version.container.querySelector("video"), "aria-label", "版本 V2");
    } finally {
      globalThis.IntersectionObserver = originalObserver;
    }
  });

  test("MediaExportFeedback localizes all states live", async () => {
    setLocaleForTest("en");
    const source = { kind: "asset" as const, id: "asset-1" };
    const choosing = await render(<MediaExportFeedback state={{ status: "choosing", source, fileName: "shot.png" }} placement="viewer" />);
    const saved = await render(<MediaExportFeedback state={{ status: "saved", receipt: { source, fileName: "", path: "/tmp/out.png" } }} placement="canvas" />);
    const failed = await render(<MediaExportFeedback state={{ status: "failed", source, fileName: "shot.png", path: "/tmp/shot.png", message: "Permission denied" }} placement="viewer" />);
    expectText(choosing.container, "Choosing save location: shot.png");
    expectText(saved.container, "Saved");
    expectText(failed.container, "Save as failed: Permission denied");
    await switchLocale("zh-Hans");
    expectText(choosing.container, "正在选择保存位置：shot.png");
    expectText(saved.container, "已保存");
    expectText(failed.container, "另存为失败：Permission denied");
  });

  test("NodeNameControl, VolumeControl, and MarkdownPreview update live", async () => {
    setLocaleForTest("en");
    const name = await render(
      <NodeNameContext
        value={{ editorStore: createStore(() => ({ editor: null })), nameFor: () => undefined, beginRename: noop, closeRename: noop, saveRename: async () => true }}
      >
        <NodeNameControl nodeID="node-a" name="Image 1" />
      </NodeNameContext>,
    );
    const trigger = name.byTestID("node-name-label-floating-node-a");
    const volume = await render(<VolumeControl variant="horizontal" testID="vol" />);
    const markdown = await render(<MarkdownPreview source=" " />);
    expectAttr(trigger, "aria-label", "Rename node Image 1");
    expectAttr(volume.byTestID("vol-popover"), "aria-label", "Playback volume");
    expect(volume.byTestID("vol-value").textContent).toBe("50%");
    expectText(markdown.container, "Double-click to edit");
    await switchLocale("zh-Hans");
    expectAttr(trigger, "aria-label", "重命名节点 Image 1");
    expectAttr(volume.byTestID("vol-mute"), "aria-label", "静音");
    expectText(markdown.container, "双击编辑正文");
  });

  test("Task feedback components switch locale live", async () => {
    setLocaleForTest("en");
    const abandon = await render(
      <TaskAbandonDialog open target={{ kind: "task", taskID: "task-1" }} unit={null} member={task({ node_kind: "video", model_id: "video-model", allowed_actions: ["refresh", "abandon"] })} onClose={noop}
        onRefresh={async () => ({})} onConfirm={async () => ({})} />,
    );
    await flushMicrotasks();
    const dialog = abandon.byTestID("task-abandon-dialog");
    expectText(dialog, "Abandon tracking this task?", "Recheck Status First", "Abandon Tracking");
    const notice = await render(
      <TaskActionErrorNotice unit={makeTaskUnit({ id: "task-1", node_id: "node-1", model_id: "model-1", status: "queued", allowed_actions: ["cancel", "refresh", "abandon"], remote_task_id: "remote-1" })}
        failure={{ action: "cancel", message: "busy" }} onRetry={noop} onDismiss={noop} />,
    );
    expectText(notice.byTestID("task-action-error-task-1"), "Cancel failed: busy");
    expectAttr(notice.byTestID("task-action-error-dismiss-task-1"), "aria-label", "Dismiss Cancel error");
    const guidance = await render(
      <TaskFailureGuidance unit={makeTaskUnit({ id: "task-1", node_id: "node-1", model_id: "model-1", status: "failed", error_code: "auth_failed" })} onEditConfig={noop} onOpenProviders={noop} />,
    );
    expectAttr(guidance.byTestID("task-failure-guidance-task-1"), "aria-label", "Generation failure recovery suggestions");
    await switchLocale("zh-Hans");
    expectText(dialog, "放弃跟踪生成任务？", "先重新查询状态");
    expectText(notice.byTestID("task-action-error-task-1"), "取消失败：busy");
    expect(notice.byTestID("task-action-error-retry-task-1").textContent).toBe("重试取消");
    expectText(guidance.byTestID("task-failure-guidance-task-1"), "检查供应商的 API Key 与连接信息后重新提交");
    expect(guidance.byTestID("task-failure-providers-task-1").textContent).toBe("打开供应商");
  });
});
