import { act, useState } from "react";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createStore } from "zustand/vanilla";
import { VersionSelector } from "@/features/canvas/nodes/VersionSelector";
import { VersionSelectorContext, type ExpandedVersionStoreState } from "@/features/canvas/contexts";
import { createDraftPreviewChangedError, type DraftPreviewPlan } from "@/lib/draftOverwrite";
import { Nodes, type NodeVersion } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, type RenderedView } from "./helpers/dom";
import { makeMediaPreview, makeVersion } from "./helpers/factories";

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
const diffPlan = (revision = 9): DraftPreviewPlan => ({
  basis: { revision, wires: [] },
  preview: {
    sourceLabel: "版本 V2",
    beforeModel: {
      providerID: "provider-a",
      providerLabel: "服务商 A",
      modelID: "model-a",
      modelLabel: "模型 A",
      inputMode: "text-to-video",
      inputModeLabel: "文生视频",
    },
    afterModel: {
      providerID: "provider-b",
      providerLabel: "服务商 B",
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

type ApplyRes = { status: "applied" | "write-failed" | "reload-failed"; message: string };
type SwitchRes = { apply: ApplyRes | { status: "preview-changed"; message: string } | null };
interface Props {
  initialVersions: NodeVersion[];
  kind?: "image" | "video" | "audio";
  placement?: "inline" | "audio";
  onApply?: (id: string) => Promise<ApplyRes>;
  onDelete?: (id: string) => Promise<{ remaining: NodeVersion[]; collapsed: boolean }>;
  onSwitch?: (id: string, applyConfig: boolean, plan?: DraftPreviewPlan) => Promise<SwitchRes>;
  onPreview?: (id: string) => Promise<DraftPreviewPlan>;
  onRetryApply?: (id: string, plan?: DraftPreviewPlan) => Promise<ApplyRes>;
}

const noop = () => {};
const okApply = async (): Promise<ApplyRes> => ({ status: "applied", message: "已应用到草稿" });
function Harness({
  initialVersions,
  kind = "image",
  placement = "inline",
  onApply = okApply,
  onDelete,
  onSwitch,
  onPreview,
  onRetryApply,
}: Props) {
  const [versions, setVersions] = useState(initialVersions);
  const [expandedStore] = useState(() =>
    createStore<ExpandedVersionStoreState>(() => ({ expandedNodeID: null })),
  );
  const del = onDelete ?? (async () => ({ remaining: versions.slice(0, 1), collapsed: true }));
  const sw = onSwitch ?? (async () => ({ apply: null }));
  return (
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
          onPreview ? onPreview(id) : { basis: { revision: 0, wires: [] }, preview: null },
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
const [delDlg, swDlg, fbID] = [
  "version-delete-dialog",
  "version-switch-dialog",
  "version-apply-feedback",
];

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

  test("shows applying status then success, and renders write/reload failures as alerts", async () => {
    const pending = Promise.withResolvers<ApplyRes>();
    const results: Array<Promise<ApplyRes> | ApplyRes> = [
      pending.promise,
      { status: "write-failed", message: "草稿写入失败" },
      { status: "reload-failed", message: "配置已写入草稿，但画布重读失败：画布读取失败" },
    ];
    let step = 0;
    const view = await mount([ver("v1", 1), ver("v2", 2), ver("v3", 3)], {
      onApply: async () => results[step++]!,
    });
    await act(async () => void view.byTestID("version-apply-v2").click());
    await flushMicrotasks(1);
    expect(view.byTestID(fbID).getAttribute("role")).toBe("status");
    has(view, fbID, ["V2", "应用配置中"]);
    pending.resolve({ status: "applied", message: "已应用到草稿" });
    await flushMicrotasks(1);
    expect(txt(view, fbID)).toContain("已应用到草稿");

    await tap(view, "version-apply-v2");
    expect(view.byTestID(fbID).getAttribute("role")).toBe("alert");
    expect(txt(view, fbID)).toContain("草稿写入失败");
    await tap(view, "version-apply-v3");
    expect(txt(view, fbID)).toContain("画布重读失败");
  });

  test("shows inline draft diff before confirming and omits diff block when draft is empty", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    const calls: Array<{
      versionID: string;
      applyConfig: boolean;
      previewPlan?: DraftPreviewPlan;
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
      onPreview: async () => ({ basis: { revision: 3, wires: [] }, preview: null }),
    });
    await openSw(emptyView);
    expect(txt(emptyView, swDlg)).not.toContain("草稿变更摘要");
    expect(txt(emptyView, swDlg)).not.toContain("保留当前画布连线");
  });

  test("refreshes preview on revision conflict and handles partial retry gates", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    const switchCalls: Array<{ versionID: string; previewPlan?: DraftPreviewPlan }> = [];
    let previewCalls = 0;
    const committed: string[] = [];
    const viewR = await mount(versions, {
      onPreview: async () => diffPlan(++previewCalls),
      onSwitch: async (versionID, _apply, previewPlan) => {
        switchCalls.push({ versionID, previewPlan });
        if (switchCalls.length === 1) throw createDraftPreviewChangedError();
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
    const retryPlans: Array<DraftPreviewPlan | undefined> = [];
    const viewP = await mount(versions, {
      onPreview: async () =>
        ++previewCalls === 2
          ? Promise.reject(new Error("重读草稿差异失败"))
          : diffPlan(previewCalls),
      onSwitch: async () => ({
        apply: { status: "preview-changed", message: "草稿已更新，请重新确认覆盖内容" },
      }),
      onRetryApply: async (_id, plan) => (
        retryPlans.push(plan),
        { status: "applied", message: "已应用到草稿" }
      ),
    });
    await confirmSw(viewP);
    expect(txt(viewP, "version-switch-partial")).toContain("已选用 V2");
    expect(txt(viewP, swDlg)).toContain("重读草稿差异失败");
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
        { apply: { status: "write-failed", message: "草稿写入失败" } }
      ),
      onRetryApply: async (id) => (
        retryCalls.push(id),
        { status: "applied", message: "已应用到草稿" }
      ),
    });
    await confirmSw(viewA);
    expect(applySwitches).toEqual([{ versionID: "v2", applyConfig: true }]);
    has(viewA, "version-switch-partial", ["已选用 V2", "草稿写入失败"]);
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
    expect(viewRetry.queryTestID("version-loading-node")).toBeNull();
    await tap(viewRetry, "version-load-retry-node");
    await flushMicrotasks(2);
    expect(activeSpy).toHaveBeenCalledTimes(2);
    open(viewRetry, "version-load-error-node", false);
    expect(thumb(viewRetry, "v2")).not.toBeNull();
  });

  test("uses translate custom properties for collapsed stack and semantic unplayed waveform token", async () => {
    const versions = [ver("v1", 1), ver("v2", 2)];
    activeSpy?.mockRestore();
    activeSpy = spyOn(Nodes, "listNodeVersions").mockResolvedValue(versions);
    const imageView = await render(<Harness initialVersions={versions} kind="image" />);
    const trigger = imageView.byTestID("version-trigger-node");
    await act(async () => {
      trigger.focus();
    });
    await flushMicrotasks(2);
    const frames = trigger.querySelectorAll<HTMLElement>(":scope > span");
    expect(frames).toHaveLength(2);
    expect(frames[0]!.style.getPropertyValue("--stack-x")).toBe("-4px");
    expect(frames[0]!.style.getPropertyValue("--stack-y")).toBe("-3px");
    expect(frames[0]!.className).toContain("translate-x-(--stack-x)");
    expect(frames[0]!.className).toContain("group-hover/stack:translate-x-0");
    expect(frames[0]!.className).toContain("transition-[translate]");
    expect(frames[0]!.style.transform).toBe("");
    await imageView.unmount();

    const audioView = await mount(versions, { kind: "audio", placement: "audio" });
    const unselectedBars = audioView.container.querySelectorAll<HTMLElement>(
      '[data-version-id="v2"] .audio-version-wave > span',
    );
    expect(unselectedBars.length).toBeGreaterThan(0);
    expect(unselectedBars[0]!.className).toContain("bg-wave-unplayed");
    expect(unselectedBars[0]!.className).not.toContain("bg-ink-on-strong");
  });
});
