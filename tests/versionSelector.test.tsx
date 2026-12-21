import { StrictMode, act, useState } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createStore, type StoreApi } from "zustand/vanilla";
import { ConfigOverwriteDialog } from "@/components/shared/ConfigOverwriteDialog";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import {
  PlaybackSuspensionContext,
  VersionSelectorContext,
  type ExpandedVersionStoreState,
} from "@/features/canvas/contexts";
import { createCanvasPlaybackCoordinator } from "@/features/canvas/usePlaybackLifecycle";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import {
  createConfigPreviewChangedError,
  type ConfigOverwritePreview,
  type ConfigPreviewPlan,
} from "@/lib/configOverwrite";
import { Nodes, type NodeVersion } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, type RenderedView } from "./helpers/dom";
import { makeConfig, makeMediaPreview, makeNode, makeVersion } from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

let activeSpy: ReturnType<typeof spyOn<typeof Nodes, "listNodeVersions">> | undefined;
afterEach(() => {
  activeSpy?.mockRestore();
  activeSpy = undefined;
});

const audio = makeMediaPreview({
  duration_ms: 12_300,
  name: "版本音频",
  mime_type: "audio/mpeg",
  media_url: "/version-2.mp3",
  width: 0,
  height: 0,
});
const ver = (id: string, num: number) =>
  makeVersion({ id, version_number: num, media: num === 2 ? audio : undefined });
const diffPlan = (revision = 9): ConfigPreviewPlan => ({
  basis: { revision, wire_signature: "[]" },
  versionNumber: 2,
  preview: {
    sourceLabel: "版本 V2",
    beforeModel: {
      providerID: "provider-a",
      providerLabel: "供应商 A",
      modelID: "model-a",
      modelLabel: "模型 A",
      inputMode: "text-to-video",
      inputModeLabel: "文生视频",
    },
    afterModel: {
      providerID: "provider-b",
      providerLabel: "供应商 B",
      modelID: "model-b",
      modelLabel: "模型 B",
      inputMode: "first-last-frame",
      inputModeLabel: "首尾帧",
    },
    modelChanged: true,
    promptBefore: "当前镜头",
    promptAfter: "历史镜头",
    promptChanged: true,
    changedParameterKeys: ["duration"],
    preservedWireCount: 1,
    skipped: [],
    replaced: [
      {
        key: "old",
        assetID: "old",
        blobID: "blob-old",
        name: "旧参考",
        kind: "image",
        role: "reference",
      },
    ],
    added: [
      {
        key: "new",
        assetID: "new",
        blobID: "blob-new",
        name: "新参考",
        kind: "image",
        role: "first_frame",
      },
    ],
  },
});

type ApplyRes = {
  status: "applied" | "write-failed" | "reload-failed" | "preview-changed" | "cancelled";
  message: string;
};
type SwitchRes = { apply: ApplyRes | { status: "preview-changed"; message: string } | null };
interface Props {
  initialVersions: NodeVersion[];
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  expandedStore?: StoreApi<ExpandedVersionStoreState>;
  onApply?: (id: string) => Promise<ApplyRes>;
  onDelete?: (id: string) => Promise<{ remaining: NodeVersion[]; collapsed: boolean }>;
  onSwitch?: (id: string, applyConfig: boolean, plan?: ConfigPreviewPlan) => Promise<SwitchRes>;
  onPreview?: (id: string) => Promise<ConfigPreviewPlan>;
  onRetryApply?: (id: string, plan?: ConfigPreviewPlan) => Promise<ApplyRes>;
}

const noop = () => {};
const okApply = async (): Promise<ApplyRes> => ({ status: "applied", message: "已应用配置" });
function Harness({
  initialVersions,
  kind = "image",
  placement = "inline",
  expandedStore: providedStore,
  onApply = okApply,
  onDelete,
  onSwitch,
  onPreview,
  onRetryApply,
}: Props) {
  const [versions, setVersions] = useState(initialVersions);
  const [expandedStore] = useState(
    () =>
      providedStore ??
      createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
  );
  const [arbitrator] = useState(() => createCanvasPlaybackCoordinator());
  const del = onDelete ?? (async () => ({ remaining: versions.slice(0, 1), collapsed: true }));
  const sw = onSwitch ?? (async () => ({ apply: null }));
  return (
    <PlaybackSuspensionContext
      value={{
        suspended: false,
        selectedNodeID: null,
        arbitrator,
        registerFocusListener: () => () => {},
        registerPauseHandler: () => () => {},
      }}
    >
      <VersionSelectorContext
        value={{
          expandedStore,
          setExpandedNodeID: (next) => {
            if (expandedStore.getState().expandedNodeID !== next) {
              expandedStore.setState({ expandedNodeID: next });
            }
          },
          onRequestSwitchVersion: async (_n, target, apply, plan) => sw(target.id, apply, plan),
          onPreviewVersionConfig: async (_n, id) =>
            onPreview
              ? onPreview(id)
              : { basis: { revision: 0, wire_signature: "[]" }, preview: null, versionNumber: 2 },
          onApplyVersionConfig: async (_n, id) => onApply(id),
          onDeleteVersion: async (_n, id) => {
            const res = await del(id);
            setVersions(res.remaining);
            return res;
          },
          onRetryVersionConfig: async (_n, target, plan) =>
            onRetryApply ? onRetryApply(target.id, plan) : onApply(target.id),
          onRetryVersionCanvasReload: async () => ({ status: "applied", message: "已重新读取画布" }),
          onOpenVersionViewer: noop,
          onVersionListChange: noop,
          onAudioDrawerResize: noop,
        }}
      >
        <div data-canvas-main-card="node" tabIndex={-1}>
          节点
        </div>
        <VersionSelector
          nodeID="node"
          kind={kind}
          versionCount={versions.length}
          selectedVersionID="v1"
          taskLocked={false}
          placement={placement}
        />
      </VersionSelectorContext>
    </PlaybackSuspensionContext>
  );
}

const tap = async (view: RenderedView, id: string) => {
  await click(view.byTestID(id));
  await flushMicrotasks(1);
};
const txt = (view: RenderedView, id: string) => view.byTestID(id).textContent ?? "";
const has = (view: RenderedView, id: string, tokens: string[]) =>
  tokens.forEach((tk) => expect(txt(view, id)).toContain(tk));
const thumb = (view: RenderedView, id: string) =>
  view.container.querySelector<HTMLElement>(`[data-version-id="${id}"] .version-thumbnail-select`)!;
const open = (view: RenderedView, id: string, shown = true) =>
  shown ? expect(view.queryTestID(id)).not.toBeNull() : expect(view.queryTestID(id)).toBeNull();
const mount = async (versions: NodeVersion[], props: Omit<Props, "initialVersions"> = {}) => {
  activeSpy?.mockRestore();
  activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
  const view = await render(<Harness initialVersions={versions} {...props} />);
  await tap(view, "version-trigger-node");
  return view;
};
const openSw = async (view: RenderedView) => {
  await click(thumb(view, "v2"));
  await flushMicrotasks(1);
  await tap(view, "version-switch-apply-checkbox");
};
const confirmSw = async (view: RenderedView) => {
  await openSw(view);
  await tap(view, "version-switch-confirm");
};
const [delDlg, swDlg] = ["version-delete-dialog", "version-switch-dialog"];

describe("version selector deletion, feedback, and switch preview", () => {
  test("handles deletion confirmation, Escape focus restore, context menu delete, and collapse fallback", async () => {
    const versions = [ver("v1", 1), ver("v2", 2), ver("v3", 3)];
    const viewA = await mount(versions, {
      kind: "audio",
      placement: "audio",
      onDelete: async () => ({ remaining: versions, collapsed: false }),
    });
    const delBtn = viewA.byTestID("version-delete-v2");
    const trigger = delBtn.closest<HTMLElement>("[data-version-id]")!;
    expect(trigger.className).toContain("audio-version-track");
    await act(async () => {
      trigger.focus();
      delBtn.click();
    });
    await flushMicrotasks(1);
    has(viewA, delDlg, ["V2", "仅移除此生成版本记录", "本项目素材本体仍会保留", "00:12.3"]);
    await pressKey(viewA.byTestID("version-delete-confirm"), "Escape");
    await flushMicrotasks(1);
    open(viewA, delDlg, false);
    expect(document.activeElement).toBe(trigger);
    await viewA.unmount();

    const deleted: string[] = [];
    const viewM = await mount(versions, {
      onDelete: async (id) => (
        deleted.push(id),
        { remaining: versions.filter((it) => it.id !== id), collapsed: false }
      ),
    });
    const evt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 24,
    });
    await act(
      async () =>
        void viewM.container
          .querySelector<HTMLElement>('[data-version-id="v2"]')!
          .dispatchEvent(evt),
    );
    await flushMicrotasks(1);
    open(viewM, "version-context-menu");
    await tap(viewM, "version-context-delete");
    expect(viewM.byTestID(delDlg).contains(document.activeElement)).toBe(true);
    expect(deleted).toEqual([]);
    await tap(viewM, "version-delete-confirm");
    expect(deleted).toEqual(["v2"]);
    open(viewM, delDlg, false);
    expect(document.activeElement).toBe(thumb(viewM, "v3"));
    await viewM.unmount();

    const two = [ver("v1", 1), ver("v2", 2)];
    const viewC = await mount(two, {
      onDelete: async () => ({ remaining: [two[0]!], collapsed: true }),
    });
    await tap(viewC, "version-delete-v2");
    await tap(viewC, "version-delete-confirm");
    open(viewC, "version-strip-node", false);
    expect(document.activeElement).toBe(
      viewC.container.querySelector('[data-canvas-main-card="node"]'),
    );
  });

  test("removes inline apply feedback, drives button microstate on image and audio, and guards in-flight apply", async () => {
    const clock = installFakeClock();
    const pendingImg = Promise.withResolvers<ApplyRes>();
    const imgResults: Array<Promise<ApplyRes> | ApplyRes> = [
      pendingImg.promise,
      { status: "cancelled", message: "已取消应用配置" },
      { status: "write-failed", message: "配置写入失败" },
      { status: "reload-failed", message: "配置已写入，但画布重读失败：连接超时" },
    ];
    let imgStep = 0;
    const imgAppliedCalls: string[] = [];
    const imgView = await mount([ver("v1", 1), ver("v2", 2), ver("v3", 3)], {
      onApply: async (id) => {
        imgAppliedCalls.push(id);
        return imgResults[imgStep++]!;
      },
    });
    const imgV2Btn = () => imgView.byTestID<HTMLButtonElement>("version-apply-v2");
    const imgV3Btn = () => imgView.byTestID<HTMLButtonElement>("version-apply-v3");

    expect(imgView.queryTestID("version-apply-feedback")).toBeNull();
    expect(imgView.container.querySelector(".version-apply-feedback")).toBeNull();
    expect(imgV2Btn().dataset.applyState).toBe("idle");
    expect(imgV2Btn().className).toContain("opacity-0");
    expect(imgV2Btn().className).toContain("pointer-events-none");
    expect(imgV2Btn().getAttribute("data-media-focus")).toBe("inset");

    // 发起应用：按钮原位旋转加载并标记 aria-busy="true"，禁用同节点其他版本按钮与右键菜单项
    await act(async () => void imgV2Btn().click());
    await flushMicrotasks(1);
    expect(imgView.queryTestID("version-apply-feedback")).toBeNull();
    expect(imgView.container.querySelector(".version-apply-feedback")).toBeNull();
    expect(imgV2Btn().dataset.applyState).toBe("applying");
    expect(imgV2Btn().disabled).toBe(true);
    expect(imgV2Btn().getAttribute("aria-busy")).toBe("true");
    expect(imgV2Btn().querySelector(".spin")).not.toBeNull();
    expect(imgV2Btn().className).toContain("opacity-100");
    expect(imgV2Btn().className).toContain("pointer-events-auto");
    expect(imgV3Btn().disabled).toBe(true);
    await click(imgV3Btn());
    expect(imgAppliedCalls).toEqual(["v2"]);

    // 同节点在途期间右键菜单「应用配置」项同步禁用
    await act(
      async () =>
        void imgView.container
          .querySelector<HTMLElement>('[data-version-id="v3"]')!
          .dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 16,
              clientY: 16,
            }),
          ),
    );
    await flushMicrotasks(1);
    const applyMenuItem = imgView.byTestID("version-context-apply");
    expect(applyMenuItem.getAttribute("aria-disabled")).toBe("true");
    await pressKey(applyMenuItem, "Escape");
    await flushMicrotasks(1);

    // 同步成功：按钮原位显示 --status-done 绿色勾选 1500ms 后回到 idle
    pendingImg.resolve({ status: "applied", message: "已应用 V2 配置" });
    await flushMicrotasks(1);
    expect(imgView.queryTestID("version-apply-feedback")).toBeNull();
    expect(imgV2Btn().dataset.applyState).toBe("applied");
    expect(imgV2Btn().disabled).toBe(false);
    expect(imgV2Btn().getAttribute("aria-busy")).toBeNull();
    expect(imgV2Btn().className).toContain("text-status-done");
    expect(imgV2Btn().className).toContain("opacity-100");
    expect(imgV2Btn().className).toContain("pointer-events-auto");
    expect(imgV3Btn().disabled).toBe(false);
    await clock.advance(1400);
    expect(imgV2Btn().dataset.applyState).toBe("applied");
    await clock.advance(150);
    expect(imgV2Btn().dataset.applyState).toBe("idle");
    expect(imgV2Btn().className).not.toContain("text-status-done");
    expect(imgV2Btn().className).toContain("opacity-0");

    // 取消、写入失败与重读失败均立即回到 idle 且不残留文字反馈
    for (const id of ["version-apply-v2", "version-apply-v2", "version-apply-v3"]) {
      await tap(imgView, id);
      const btn = imgView.byTestID<HTMLButtonElement>(id);
      expect(btn.dataset.applyState).toBe("idle");
      expect(btn.className).not.toContain("text-status-done");
      expect(imgView.queryTestID("version-apply-feedback")).toBeNull();
      expect(imgView.container.querySelector(".version-apply-feedback")).toBeNull();
    }
    await imgView.unmount();

    // 音频抽屉通过按钮及右键菜单触发同一原位微反馈，抽屉下方零局部反馈条
    const pendingAudio = Promise.withResolvers<ApplyRes>();
    const audioView = await mount([ver("v1", 1), ver("v2", 2)], {
      kind: "audio",
      placement: "audio",
      onApply: async () => pendingAudio.promise,
    });
    const audioDrawer = () => audioView.byTestID("audio-version-drawer-node");
    const audioV2Btn = () => audioView.byTestID<HTMLButtonElement>("version-apply-v2");
    expect(audioDrawer().querySelector(".version-apply-feedback")).toBeNull();

    await act(
      async () =>
        void audioView.container
          .querySelector<HTMLElement>('[data-version-id="v2"]')!
          .dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 18,
              clientY: 22,
            }),
          ),
    );
    await flushMicrotasks(1);
    await tap(audioView, "version-context-apply");
    expect(audioV2Btn().dataset.applyState).toBe("applying");
    expect(audioV2Btn().disabled).toBe(true);
    expect(audioV2Btn().getAttribute("aria-busy")).toBe("true");
    expect(audioV2Btn().querySelector(".spin")).not.toBeNull();
    expect(audioView.byTestID<HTMLButtonElement>("version-apply-v1").disabled).toBe(true);
    expect(audioDrawer().querySelector(".version-apply-feedback")).toBeNull();

    pendingAudio.resolve({ status: "applied", message: "已应用 V2 配置" });
    await flushMicrotasks(1);
    expect(audioV2Btn().dataset.applyState).toBe("applied");
    expect(audioV2Btn().className).toContain("text-status-done");
    expect(audioV2Btn().className).toContain("bg-status-done-soft");
    await clock.advance(1500);
    expect(audioV2Btn().dataset.applyState).toBe("idle");
    expect(audioV2Btn().className).not.toContain("text-status-done");
  });

  test("keeps same-node in-flight guard across collapse and reopen while suppressing late flash", async () => {
    const clock = installFakeClock();
    const pendingLate = Promise.withResolvers<ApplyRes>();
    const applyCalls: string[] = [];
    const view = await mount([ver("v1", 1), ver("v2", 2)], {
      onApply: async (id) => {
        applyCalls.push(id);
        return pendingLate.promise;
      },
    });

    await act(async () => void view.byTestID("version-apply-v2").click());
    await flushMicrotasks(1);
    expect(view.byTestID<HTMLButtonElement>("version-apply-v2").dataset.applyState).toBe("applying");

    // 在途期间收起并立即重新展开：同节点按钮与右键菜单「应用配置」保持禁用、无法重复提交，且迟到成功不补闪
    await tap(view, "version-collapse-node");
    await tap(view, "version-trigger-node");
    await flushMicrotasks(2);
    const reopenedV2 = view.byTestID<HTMLButtonElement>("version-apply-v2");
    const reopenedV1 = view.byTestID<HTMLButtonElement>("version-apply-v1");
    expect(reopenedV2.dataset.applyState).toBe("applying");
    expect(reopenedV2.disabled).toBe(true);
    expect(reopenedV2.getAttribute("aria-busy")).toBe("true");
    expect(reopenedV1.disabled).toBe(true);
    await click(reopenedV2);
    await click(reopenedV1);
    await act(
      async () =>
        void view.container
          .querySelector<HTMLElement>('[data-version-id="v1"]')!
          .dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 14,
              clientY: 14,
            }),
          ),
    );
    await flushMicrotasks(1);
    const menuApply = view.byTestID("version-context-apply");
    expect(menuApply.getAttribute("aria-disabled")).toBe("true");
    await tap(view, "version-context-apply");
    await pressKey(menuApply, "Escape");
    await flushMicrotasks(1);
    expect(applyCalls).toEqual(["v2"]);

    pendingLate.resolve({ status: "applied", message: "已应用 V2 配置" });
    await flushMicrotasks(2);
    expect(reopenedV2.dataset.applyState).toBe("idle");
    expect(reopenedV2.disabled).toBe(false);
    expect(reopenedV1.disabled).toBe(false);
    expect(reopenedV2.className).not.toContain("text-status-done");
    await clock.advance(1600);
    expect(reopenedV2.dataset.applyState).toBe("idle");
    await view.unmount();

    // applied 1.5s 期内收起并重开，定时器已清理、不会残留勾选态
    const switchView = await mount([ver("v1", 1), ver("v2", 2)], {
      onApply: async () => ({ status: "applied", message: "已应用 V2 配置" }),
    });
    await tap(switchView, "version-apply-v2");
    expect(switchView.byTestID<HTMLButtonElement>("version-apply-v2").dataset.applyState).toBe(
      "applied",
    );
    await tap(switchView, "version-collapse-node");
    await tap(switchView, "version-trigger-node");
    await flushMicrotasks(2);
    expect(switchView.byTestID<HTMLButtonElement>("version-apply-v2").dataset.applyState).toBe(
      "idle",
    );
    await clock.advance(1600);
    expect(switchView.byTestID<HTMLButtonElement>("version-apply-v2").dataset.applyState).toBe(
      "idle",
    );
  });

  test("restores thumbnail apply button focus after cancelling overwrite dialog despite disabled state", async () => {
    function DialogHarness() {
      const [overwritePreview, setOverwritePreview] = useState<ConfigOverwritePreview | null>(null);
      const [resolveConfirm, setResolveConfirm] = useState<((accepted: boolean) => void) | null>(
        null,
      );
      return (
        <>
          <Harness
            initialVersions={[ver("v1", 1), ver("v2", 2)]}
            onApply={async () => {
              const accepted = await new Promise<boolean>((resolve) => {
                setOverwritePreview(diffPlan().preview);
                setResolveConfirm(() => resolve);
              });
              return accepted
                ? { status: "applied", message: "已应用 V2 配置" }
                : { status: "cancelled", message: "已取消应用配置" };
            }}
          />
          {overwritePreview ? (
            <ConfigOverwriteDialog
              preview={overwritePreview}
              onCancel={() => {
                setOverwritePreview(null);
                resolveConfirm?.(false);
              }}
              onConfirm={() => {
                setOverwritePreview(null);
                resolveConfirm?.(true);
              }}
            />
          ) : null}
        </>
      );
    }

    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue([ver("v1", 1), ver("v2", 2)]);
    const view = await render(<DialogHarness />);
    await tap(view, "version-trigger-node");
    await flushMicrotasks(2);

    const applyBtn = view.byTestID<HTMLButtonElement>("version-apply-v2");
    await act(async () => {
      applyBtn.focus();
      applyBtn.click();
      // 模拟真实浏览器在按钮变为 disabled 时立即失焦回落到 body 的行为
      applyBtn.blur();
    });
    await flushMicrotasks(2);
    expect(view.queryTestID("config-overwrite-dialog")).not.toBeNull();
    expect(applyBtn.disabled).toBe(true);

    await tap(view, "config-overwrite-cancel");
    await flushMicrotasks(2);
    expect(view.queryTestID("config-overwrite-dialog")).toBeNull();
    expect(applyBtn.disabled).toBe(false);
    expect(applyBtn.dataset.applyState).toBe("idle");
    expect(document.activeElement).toBe(applyBtn);
  });

  test("shows inline config diff before confirming and omits diff block when config is empty", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    const calls: Array<{
      versionID: string;
      applyConfig: boolean;
      previewPlan?: ConfigPreviewPlan;
    }> = [];
    const view = await mount(versions, {
      onPreview: async () => diffPlan(),
      onSwitch: async (versionID, applyConfig, previewPlan) => (
        calls.push({ versionID, applyConfig, previewPlan }),
        { apply: null }
      ),
    });
    await openSw(view);
    has(view, swDlg, [
      "模型 A",
      "模型 B",
      "当前镜头",
      "历史镜头",
      "旧参考",
      "新参考",
      "保留当前画布连线（1 条）",
    ]);
    await tap(view, "version-switch-confirm");
    expect(calls).toEqual([{ versionID: "v2", applyConfig: true, previewPlan: diffPlan() }]);

    const emptyView = await mount(versions, {
      onPreview: async () => ({ basis: { revision: 3, wire_signature: "[]" }, preview: null }),
    });
    await openSw(emptyView);
    expect(txt(emptyView, swDlg)).not.toContain("配置变更摘要");
    expect(txt(emptyView, swDlg)).not.toContain("保留当前画布连线");
  });

  test("refreshes preview on revision conflict and handles partial retry gates", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    const switchCalls: Array<{ versionID: string; previewPlan?: ConfigPreviewPlan }> = [];
    let previewCalls = 0;
    const committed: string[] = [];
    const viewR = await mount(versions, {
      onPreview: async () => diffPlan(++previewCalls),
      onSwitch: async (versionID, _apply, previewPlan) => {
        switchCalls.push({ versionID, previewPlan });
        if (switchCalls.length === 1) throw createConfigPreviewChangedError();
        committed.push(versionID);
        return { apply: null };
      },
    });
    await confirmSw(viewR);
    open(viewR, swDlg);
    expect(committed).toEqual([]);
    expect(viewR.queryTestID("version-switch-partial")).toBeNull();
    expect(previewCalls).toBe(2);
    await tap(viewR, "version-switch-confirm");
    expect(committed).toEqual(["v2"]);
    expect(switchCalls).toEqual([
      { versionID: "v2", previewPlan: diffPlan(1) },
      { versionID: "v2", previewPlan: diffPlan(2) },
    ]);
    open(viewR, swDlg, false);
    await viewR.unmount();

    previewCalls = 0;
    const retryPlans: Array<ConfigPreviewPlan | undefined> = [];
    const viewP = await mount(versions, {
      onPreview: async () =>
        ++previewCalls === 2
          ? Promise.reject(new Error("读取配置差异失败"))
          : diffPlan(previewCalls),
      onSwitch: async () => ({
        apply: { status: "preview-changed", message: "当前配置已更新，请重新确认覆盖内容" },
      }),
      onRetryApply: async (_id, plan) => (
        retryPlans.push(plan),
        { status: "applied", message: "已应用配置" }
      ),
    });
    await confirmSw(viewP);
    expect(txt(viewP, "version-switch-partial")).toContain("已选用 V2");
    expect(txt(viewP, swDlg)).toContain("读取配置差异失败");
    open(viewP, "version-switch-retry-preview");
    open(viewP, "version-switch-retry-apply", false);
    await tap(viewP, "version-switch-retry-preview");
    expect(previewCalls).toBe(3);
    open(viewP, "version-switch-retry-apply");
    expect(retryPlans).toEqual([]);
    await tap(viewP, "version-switch-retry-apply");
    expect(retryPlans).toEqual([diffPlan(3)]);
    open(viewP, swDlg, false);
    await viewP.unmount();

    const applySwitches: Array<{ versionID: string; applyConfig: boolean }> = [];
    const retryCalls: string[] = [];
    const viewA = await mount(versions, {
      onSwitch: async (versionID, applyConfig) => (
        applySwitches.push({ versionID, applyConfig }),
        { apply: { status: "write-failed", message: "配置写入失败" } }
      ),
      onRetryApply: async (id) => (
        retryCalls.push(id),
        { status: "applied", message: "已应用配置" }
      ),
    });
    await confirmSw(viewA);
    expect(applySwitches).toEqual([{ versionID: "v2", applyConfig: true }]);
    has(viewA, "version-switch-partial", ["已选用 V2", "配置写入失败"]);
    await tap(viewA, "version-switch-retry-apply");
    expect(retryCalls).toEqual(["v2"]);
    open(viewA, swDlg, false);
    expect(document.activeElement).toBe(thumb(viewA, "v2"));
  });

  test("resets failed prefetch for expand reload and renders retry control when expanded load fails", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions")
      .mockRejectedValueOnce(new Error("网络繁忙"))
      .mockResolvedValueOnce(versions);
    const viewPrefetch = await render(<Harness initialVersions={versions} />);
    await act(async () => {
      viewPrefetch.byTestID("version-trigger-node").focus();
    });
    await flushMicrotasks(2);
    expect(activeSpy).toHaveBeenCalledTimes(1);

    await tap(viewPrefetch, "version-trigger-node");
    await flushMicrotasks(2);
    expect(activeSpy).toHaveBeenCalledTimes(2);
    expect(thumb(viewPrefetch, "v2")).not.toBeNull();
    await viewPrefetch.unmount();

    activeSpy.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions")
      .mockRejectedValueOnce(new Error("版本服务暂不可用"))
      .mockResolvedValueOnce(versions);
    const viewRetry = await render(<Harness initialVersions={versions} />);
    await tap(viewRetry, "version-trigger-node");
    await flushMicrotasks(2);
    open(viewRetry, "version-load-error-node");
    expect(viewRetry.byTestID("version-load-error-node").getAttribute("role")).toBe("alert");
    expect(viewRetry.byTestID("version-load-error-node").className).toContain("version-load-error");
    expect(viewRetry.byTestID("version-load-error-node").className).not.toContain(
      "version-apply-feedback",
    );
    expect(viewRetry.queryTestID("version-loading-node")).toBeNull();
    await tap(viewRetry, "version-load-retry-node");
    await flushMicrotasks(2);
    expect(activeSpy).toHaveBeenCalledTimes(2);
    open(viewRetry, "version-load-error-node", false);
    expect(thumb(viewRetry, "v2")).not.toBeNull();
  });

  test("uses translate custom properties for collapsed stack, smaller thumbnails, and semantic unplayed waveform token", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const imageView = await render(<Harness initialVersions={versions} kind="image" />);
    const trigger = imageView.byTestID("version-trigger-node");
    expect(trigger.className).toContain("h-[34px]");
    expect(trigger.className).toContain("w-[52px]");
    await act(async () => {
      trigger.focus();
    });
    await flushMicrotasks(2);
    const frames = trigger.querySelectorAll<HTMLElement>(":scope > span");
    expect(frames).toHaveLength(2);
    expect(frames[0]!.className).toContain("h-[26px]");
    expect(frames[0]!.className).toContain("w-[42px]");
    expect(frames[0]!.className).toContain("version-stack-card");
    expect(frames[0]!.style.getPropertyValue("--stack-x")).toBe("-3px");
    expect(frames[0]!.style.getPropertyValue("--stack-y")).toBe("-2px");
    expect(frames[0]!.style.getPropertyValue("--stack-hover-x")).toBe("-5px");
    expect(frames[0]!.style.getPropertyValue("--stack-hover-y")).toBe("-2px");
    expect(frames[0]!.style.transform).toBe("");
    const nodesCss = readFileSync(join(import.meta.dir, "../src/styles/nodes.css"), "utf8");
    expect(nodesCss).toContain("translate: var(--stack-x, 0px) var(--stack-y, 0px)");
    expect(nodesCss).toContain("translate: var(--stack-hover-x, 0px) var(--stack-hover-y, 0px)");
    await tap(imageView, "version-trigger-node");
    const thumbBox = imageView.container.querySelector<HTMLElement>('[data-version-id="v1"]')!;
    expect(thumbBox.className).toContain("h-[29px]");
    expect(thumbBox.className).toContain("w-[44px]");
    expect(imageView.byTestID("version-apply-v1").className).toContain("h-[14px]");
    expect(imageView.byTestID("version-apply-v1").className).toContain("w-[16px]");
    expect(imageView.byTestID("version-apply-v1").className).toContain("bottom-0");
    expect(imageView.byTestID("version-delete-v2").className).toContain("h-[14px]");
    expect(imageView.byTestID("version-delete-v2").className).toContain("w-[16px]");
    expect(imageView.byTestID("version-delete-v2").className).toContain("top-0");
    expect(thumbBox.querySelector(".sr-only")).toBeNull();
    expect(
      thumbBox.querySelector(".version-thumbnail-select > span:last-child")?.className,
    ).toContain("max-w-[calc(100%-18px)]");
    await imageView.unmount();

    const audioView = await mount(versions, { kind: "audio", placement: "audio" });
    const audioTrack = audioView.container.querySelector<HTMLElement>('[data-version-id="v2"]')!;
    expect(audioTrack.getAttribute("role")).toBe("group");
    expect(audioTrack.querySelector(".sr-only")).toBeNull();
    const unselectedBars = audioView.container.querySelectorAll<HTMLElement>(
      '[data-version-id="v2"] .audio-version-wave > span',
    );
    expect(unselectedBars.length).toBeGreaterThan(0);
    expect(unselectedBars[0]!.className).toContain("bg-wave-unplayed");
    expect(unselectedBars[0]!.className).not.toContain("bg-ink-on-strong");
  });

  test("mounts audio audition on demand while preserving DOM identity/focus and reusing cached list", async () => {
    const audio1 = makeMediaPreview({
      duration_ms: 12_300,
      name: "音频 1",
      mime_type: "audio/mpeg",
      media_url: "/version-1.mp3",
      width: 0,
      height: 0,
    });
    const audio2 = makeMediaPreview({
      duration_ms: 4_500,
      name: "音频 2",
      mime_type: "audio/mpeg",
      media_url: "/version-2.mp3",
      width: 0,
      height: 0,
    });
    const versions = [
      makeVersion({ id: "v1", version_number: 1, media: audio1 }),
      makeVersion({ id: "v2", version_number: 2, media: audio2 }),
    ];
    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);

    const playCalls: HTMLMediaElement[] = [];
    const playSpy = spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playCalls.push(this);
      Object.defineProperty(this, "paused", { configurable: true, value: false });
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    const pauseSpy = spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { configurable: true, value: true });
      this.dispatchEvent(new Event("pause"));
    });

    try {
      const view = await render(
        <StrictMode>
          <Harness initialVersions={versions} kind="audio" placement="audio" />
        </StrictMode>,
      );

      // 未悬停直接展开：首次请求 1 次，抽屉默认 0 个 <audio> 并展示 duration_ms 格式化时长
      await tap(view, "version-trigger-node");
      await flushMicrotasks(2);
      expect(activeSpy).toHaveBeenCalledTimes(1);
      expect(view.container.querySelectorAll("audio")).toHaveLength(0);
      expect(view.container.querySelector('[data-version-id="v1"]')?.textContent).toContain("00:12.3");
      expect(view.container.querySelector('[data-version-id="v2"]')?.textContent).toContain("00:04.5");

      // 收起后再次展开复用预取缓存，不再重复请求 listNodeVersions
      await tap(view, "version-collapse-node");
      expect(view.queryTestID("audio-version-drawer-node")).toBeNull();
      await tap(view, "version-trigger-node");
      await flushMicrotasks(2);
      expect(activeSpy).toHaveBeenCalledTimes(1);
      expect(view.container.querySelectorAll("audio")).toHaveLength(0);

      // 首次点击 v1 播放键挂载单个 <audio>，保持行与按钮 DOM 身份及焦点
      const rowV1 = view.container.querySelector<HTMLElement>('[data-version-id="v1"]')!;
      const playBtnV1 = view.byTestID<HTMLButtonElement>("version-audio-play-v1");
      await act(async () => {
        playBtnV1.focus();
      });
      await click(playBtnV1);
      await flushMicrotasks(2);
      expect(view.container.querySelector('[data-version-id="v1"]')).toBe(rowV1);
      expect(view.byTestID("version-audio-play-v1")).toBe(playBtnV1);
      expect(document.activeElement).toBe(playBtnV1);
      expect(view.container.querySelectorAll("audio")).toHaveLength(1);
      expect(view.container.querySelector('[data-version-id="v1"] audio')).not.toBeNull();
      expect(playCalls.length).toBeGreaterThanOrEqual(1);

      // 再次点击 v1 播放键暂停并保留 <audio> 挂载
      await click(playBtnV1);
      await flushMicrotasks(1);
      expect(view.container.querySelectorAll("audio")).toHaveLength(1);
      expect(playBtnV1.getAttribute("aria-label")).toBe("播放试听");

      // 续播 v1 并模拟推进 currentTime 后切播 v2：保留 v1 <audio> 挂载（共 2 个 <audio>）且由仲裁器暂停 v1
      await click(playBtnV1);
      await flushMicrotasks(2);
      const audioV1 = view.container.querySelector<HTMLAudioElement>('[data-version-id="v1"] audio')!;
      audioV1.currentTime = 4.2;
      await click(view.byTestID("version-audio-play-v2"));
      await flushMicrotasks(2);
      expect(view.container.querySelectorAll("audio")).toHaveLength(2);
      expect(view.container.querySelector('[data-version-id="v1"] audio')).toBe(audioV1);
      const audioV2 = view.container.querySelector<HTMLAudioElement>('[data-version-id="v2"] audio')!;
      expect(audioV1.paused).toBe(true);
      expect(audioV1.currentTime).toBe(4.2);
      expect(audioV2.paused).toBe(false);

      // 切回 v1 试听：复用原 <audio> 保留原 currentTime 续播，并暂停 v2
      await click(playBtnV1);
      await flushMicrotasks(2);
      expect(view.container.querySelectorAll("audio")).toHaveLength(2);
      expect(view.container.querySelector('[data-version-id="v1"] audio')).toBe(audioV1);
      expect(audioV1.currentTime).toBe(4.2);
      expect(audioV1.paused).toBe(false);
      expect(audioV2.paused).toBe(true);

      // 收起抽屉释放全部 <audio>
      await tap(view, "version-collapse-node");
      expect(view.container.querySelectorAll("audio")).toHaveLength(0);
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  test("toggles CSS top/bottom drawer transition on audio drawer open/resize and disables it on canvas pan", async () => {
    const globals = globalThis as Record<string, unknown>;
    const prevMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "aud-1", type: "audio" });
        if (method === "Nodes.GetNodeConfig") return makeConfig();
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (prevMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = prevMygo;
    });

    const dockFor = (bottom: number, drawerBottom?: number) => (
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="aud-1"
          projectID="project"
          anchor={{
            nodeID: "aud-1",
            type: "audio",
            x: 100,
            y: 100,
            width: 224,
            height: 64,
            right: 324,
            bottom,
            centerX: 212,
            centerY: 132,
            drawerBottom,
          }}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>
    );

    const view = await render(dockFor(164));
    const dock = () => view.byTestID("node-configuration-dock");
    expect(dock().dataset.drawerTransition).toBe("false");
    expect(dock().className).toContain("data-[drawer-transition=true]:transition-[top,bottom]");
    expect(dock().className).toContain("motion-reduce:transition-none");

    await view.rerender(dockFor(188));
    expect(dock().dataset.drawerTransition).toBe("false");

    await view.rerender(dockFor(188, 328));
    expect(dock().dataset.drawerTransition).toBe("true");

    await view.rerender(dockFor(188.3, 368));
    expect(dock().dataset.drawerTransition).toBe("true");

    await view.rerender(dockFor(228, 408));
    expect(dock().dataset.drawerTransition).toBe("false");

    await view.rerender(dockFor(228));
    expect(dock().dataset.drawerTransition).toBe("true");
  });

  test("renders audio drawer full-width at rest, synchronizes 38px dual-slot expansion across drawer, and aligns selected spacer with uniform meta width", async () => {
    const clock = installFakeClock();
    const pendingApply = Promise.withResolvers<ApplyRes>();
    const timedAudio = (duration_ms: number, media_url: string) =>
      makeMediaPreview({ duration_ms, name: "音频", mime_type: "audio/mpeg", media_url, width: 0, height: 0 });
    const versions = [
      makeVersion({ id: "v1", version_number: 1, media: timedAudio(8_000, "/v1.mp3") }),
      makeVersion({ id: "v2", version_number: 12, media: timedAudio(754_500, "/v2.mp3") }),
      makeVersion({ id: "v3", version_number: 100, media: timedAudio(1_700, "/v3.mp3") }),
    ];

    const view = await mount(versions, {
      kind: "audio",
      placement: "audio",
      onApply: async () => pendingApply.promise,
    });
    const drawer = () => view.byTestID("audio-version-drawer-node");
    expect(drawer().dataset.actionsExpanded).toBe("false");
    expect(
      Array.from(view.container.querySelectorAll<HTMLElement>(".audio-version-track")).map(
        (track) => track.dataset.versionId,
      ),
    ).toEqual(["v3", "v2", "v1"]);

    for (const version of versions) {
      const track = view.container.querySelector<HTMLElement>(`[data-version-id="${version.id}"]`)!;
      const meta = track.querySelector<HTMLElement>(".audio-version-meta")!;
      expect(meta.className).toContain("min-w-12");
      expect(meta.className).toContain("flex-none");
      const applyBtn = view.byTestID<HTMLButtonElement>(`version-apply-${version.id}`);
      expect(track.querySelector(".audio-version-actions")?.contains(applyBtn)).toBe(true);
      expect(applyBtn.className).toContain("w-[18px]");
      expect(applyBtn.className).toContain("h-5");
    }

    expect(view.queryTestID("version-delete-v1")).toBeNull();
    const spacer = view.byTestID("version-delete-spacer-v1");
    expect([spacer.tagName, spacer.getAttribute("aria-hidden"), spacer.tabIndex]).toEqual(["SPAN", "true", -1]);
    expect(spacer.className).toContain("w-[18px]");
    expect(spacer.className).toContain("h-5");
    expect(spacer.className).toContain("pointer-events-none");
    expect(view.byTestID<HTMLButtonElement>("version-delete-v2").className).toContain("w-[18px]");

    await act(async () => void view.byTestID("version-apply-v2").click());
    await flushMicrotasks(1);
    expect(drawer().dataset.actionsExpanded).toBe("true");
    pendingApply.resolve({ status: "applied", message: "已应用 V12 配置" });
    await flushMicrotasks(1);
    expect(drawer().dataset.actionsExpanded).toBe("true");
    await clock.advance(1500);
    expect(drawer().dataset.actionsExpanded).toBe("false");
  });

  test("preserves audio drawer Tab order, expands slots via focus-within/tokens CSS, and restores focus to trigger on collapse", async () => {
    const nodesCss = readFileSync(join(import.meta.dir, "../src/styles/nodes.css"), "utf8");
    const tokensCss = readFileSync(join(import.meta.dir, "../src/styles/tokens.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss.replace(/@theme\s+inline\s*\{[\s\S]*?\n\}/, "")}\n${nodesCss}`;
    document.head.appendChild(styleEl);
    registerCleanup(() => {
      styleEl.remove();
    });
    for (const token of [
      "var(--motion-normal)",
      "var(--motion-fast)",
      "var(--motion-ease-optical)",
      ".audio-version-drawer:hover .audio-version-actions",
      ".audio-version-drawer:focus-within .audio-version-actions",
      '.audio-version-drawer[data-actions-expanded="true"] .audio-version-actions',
      ':where(:root[data-focus-modality="keyboard"]) .audio-version-actions:focus-within',
      "@media (hover: none)",
      "@media (prefers-reduced-motion: reduce)",
    ]) {
      expect(nodesCss).toContain(token);
    }

    const expandedStore = createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null }));
    const pendingApply = Promise.withResolvers<ApplyRes>();
    const view = await mount([ver("v1", 1), ver("v2", 2)], {
      kind: "audio",
      placement: "audio",
      expandedStore,
      onApply: async () => pendingApply.promise,
    });
    const drawer = () => view.byTestID("audio-version-drawer-node");
    const actionsList = () => Array.from(drawer().querySelectorAll<HTMLElement>(".audio-version-actions"));
    for (const actions of actionsList()) {
      const style = getComputedStyle(actions);
      expect([style.display, style.width, style.marginLeft, style.opacity, style.pointerEvents]).toEqual([
        "grid",
        "0px",
        "-5px",
        "0",
        "none",
      ]);
      expect(style.visibility).not.toBe("hidden");
    }
    expect(
      Array.from(drawer().querySelectorAll<HTMLElement>('[tabindex="0"], button')).map(
        (el) => el.dataset.testid ?? el.dataset.versionId,
      ),
    ).toEqual([
      "v2",
      "version-audio-play-v2",
      "version-apply-v2",
      "version-delete-v2",
      "v1",
      "version-audio-play-v1",
      "version-apply-v1",
      "version-collapse-node",
    ]);

    document.documentElement.dataset.focusModality = "keyboard";
    await act(async () => void view.byTestID("version-apply-v2").focus());
    expect(document.activeElement).toBe(view.byTestID("version-apply-v2"));
    await act(async () => void view.byTestID("version-apply-v2").click());
    await flushMicrotasks(1);
    expect(drawer().dataset.actionsExpanded).toBe("true");
    for (const actions of actionsList()) {
      const style = getComputedStyle(actions);
      expect([style.width, style.marginLeft, style.opacity, style.pointerEvents]).toEqual([
        "38px",
        "0px",
        "1",
        "auto",
      ]);
    }
    pendingApply.resolve({ status: "cancelled", message: "已取消应用配置" });
    await flushMicrotasks(1);
    expect(drawer().dataset.actionsExpanded).toBe("false");
    expect(document.activeElement).toBe(view.byTestID("version-apply-v2"));

    await act(async () => void expandedStore.setState({ expandedNodeID: null }));
    await flushMicrotasks(1);
    expect(document.activeElement).toBe(view.byTestID("version-trigger-node"));

    await tap(view, "version-trigger-node");
    const collapseBtn = view.byTestID("version-collapse-node");
    await act(async () => {
      collapseBtn.focus();
      collapseBtn.click();
    });
    await flushMicrotasks(1);
    expect(document.activeElement).toBe(view.byTestID("version-trigger-node"));

    await tap(view, "version-trigger-node");
    const externalFocus = view.container.querySelector<HTMLElement>('[data-canvas-main-card="node"]')!;
    await act(async () => {
      view.byTestID("version-apply-v2").focus();
      externalFocus.focus();
      expandedStore.setState({ expandedNodeID: null });
    });
    await flushMicrotasks(1);
    expect(document.activeElement).toBe(externalFocus);
  });
});
